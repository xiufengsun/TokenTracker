const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { isUtf8 } = require("node:buffer");

const BACKLOG_BYTES = 1_000_000;
const CHUNK_BYTES = 64 * 1024;
const SUPERSEDED_HOURLY_FIELDS = Buffer.from(',"kind":"account_sync_watermark","superseded_hourly":true');
const { TOKEN_COLUMNS } = require("./account-usage-dedup");
const { isProfileSource } = require("./profile-source");

// The worker runs Date.parse in UTC. Supply that default on the client too,
// and retain the three fractional digits beyond Date's millisecond precision.
function uploadTimestamp(value) {
  if (typeof value !== "string") return null;
  let utc = value;
  if (/^(?:\d{4}|[+-]\d{6})(?:-\d{2}){0,2}t/i.test(value)) {
    if (!/(?:z|[+-]\d{2}:?\d{2})$/i.test(value)) utc += "Z";
  } else {
    // ISO date-only forms already use UTC. V8's legacy forms (including
    // space-separated date-times) accept a trailing GMT when no zone was given.
    const isoDate = /^(?:\d{4}|[+-]\d{6})(?:-\d{2}(?:-\d{2})?)?$/.test(value);
    const legacy = value.replace(/\([^()]*\)/g, " "); // RFC date comments carry no offset
    const afterNumber = legacy.slice(legacy.search(/\d/));
    const hasZone = /(?:z|ut|utc|gmt|[ecmp][ds]t)\b|:\d{2}(?:\.\d+)?(?:\s*[ap]m)?\s*[+-]\d/i.test(afterNumber);
    if (!isoDate && !hasZone) {
      if (!Number.isFinite(Date.parse(value))) return null;
      utc = legacy + " GMT";
    }
  }
  const ms = Date.parse(utc);
  if (!Number.isFinite(ms)) return null;
  const micros = value.match(/\.\d{3}(\d{1,3})/)?.[1]?.padEnd(3, "0") || "000";
  return new Date(ms).toISOString().replace("Z", micros + "Z");
}

function hourlyUploadIdentity(row) {
  if (typeof row?.hour_start !== "string" || !row.hour_start) return null;
  const source = (typeof row.source === "string" ? row.source.trim().toLowerCase() : "") || "codex";
  // Profile labels are local provenance, not part of the cloud identity.
  // Drop them in the shared classifier, including repair and replay paths.
  if (isProfileSource(source)) return null;
  const model = (typeof row.model === "string" ? row.model.trim() : "") || "unknown";
  const hourStart = uploadTimestamp(row.hour_start);
  return { source, model, hourStart, key: JSON.stringify(["hourly", source, model, hourStart ?? row.hour_start]) };
}

function sessionVerificationStamp(row) {
  if (typeof row?.source !== "string" || row.source.trim().toLowerCase() !== "trae-cn" ||
      typeof row.session_id !== "string" || !row.session_id.trim() || row.session_id.trim().length > 256 ||
      typeof row.model !== "string" || !row.model.trim() || row.model.trim().length > 200 ||
      uploadTimestamp(row.bucket_start) === null ||
      TOKEN_COLUMNS.some((column) => !Number.isSafeInteger(Number(row[column])) || Number(row[column]) < 0) ||
      Number(row.total_tokens) !== Number(row.input_tokens) + Number(row.output_tokens) + Number(row.cached_input_tokens) + Number(row.cache_creation_input_tokens)) return null;
  return uploadTimestamp(row.snapshot_verified_at);
}

// Keep raw bytes, including CRLF and incomplete tails. Upload offsets are
// byte positions, not JavaScript string lengths.
async function* iterateQueueLines(handle, start, end) {
  let position = start;
  let lineStart = start;
  let carry = Buffer.alloc(0);
  while (position < end) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - position));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (!bytesRead) throw new Error("Queue changed while reading");
    position += bytesRead;
    const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
    let consumed = 0;
    let newline;
    while ((newline = data.indexOf(10, consumed)) !== -1) {
      const bytes = data.subarray(consumed, newline + 1);
      yield { bytes, start: lineStart, complete: true };
      lineStart += bytes.length;
      consumed = newline + 1;
    }
    carry = Buffer.from(data.subarray(consumed));
  }
  if (carry.length) yield { bytes: carry, start: lineStart, complete: false };
}

// Winner ranges come from a completed scan. Use positioned reads so fetching
// one line leaves the surrounding sequential iterator alone.
async function readQueueLine(handle, { start, end }) {
  const bytes = Buffer.allocUnsafe(end - start);
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, start + offset);
    if (!bytesRead) throw new Error("Queue changed while reading a winning snapshot");
    offset += bytesRead;
  }
  if (!bytes.length || bytes.indexOf(10) !== bytes.length - 1) throw new Error("Invalid queue line range");
  return bytes;
}

function localHourlyKey(row) {
  return JSON.stringify(["hourly", row.source || "", row.model || "", row.hour_start]);
}

function isSupersededHourlySnapshot(row) {
  return row?.kind === "account_sync_watermark" && row.superseded_hourly === true;
}

function snapshotKey(bytes) {
  if (!isUtf8(bytes)) return null;
  let row;
  try { row = JSON.parse(bytes.toString("utf8")); } catch { return null; }
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  if (row.kind === "account_session_state") {
    const verifiedAt = sessionVerificationStamp(row);
    if (verifiedAt === null) return null;
    return { key: JSON.stringify(["session", row.source.trim().toLowerCase(), row.session_id.trim()]), verifiedAt, bucketStart: uploadTimestamp(row.bucket_start) };
  }
  // Preserve unknown control records even when they happen to carry a bucket.
  const localOnly = isSupersededHourlySnapshot(row);
  if (Object.hasOwn(row, "kind") && !localOnly) return null;
  const hourly = hourlyUploadIdentity(row);
  // Local daily usage retains one row per raw source/model/hour_start.
  // The upload reader separately picks the winner per worker identity.
  return hourly?.hourStart ? {
    key: localHourlyKey(row),
    uploadKey: localOnly ? null : hourly.key,
    verifiedAt: null,
    bucketStart: hourly.hourStart,
  } : null;
}

// Group complete snapshots by UTC day. Stable sorting preserves file order
// within a day, so the rewrite can fill a discarded slot with its winner.
function addReplayRange(ranges, line, snapshot) {
  const day = snapshot ? Math.floor(Date.parse(snapshot.bucketStart) / 86_400_000) : -Infinity;
  const end = line.start + line.bytes.length;
  if (ranges.at(-1)?.day === day) ranges.at(-1).end = end;
  else ranges.push({ start: line.start, end, day });
}

// Caller holds sync.lock. Recent-first recovery reorders the full pending
// range and receives the new positions of its repair lines. Other callers
// preserve the bytes through the last outstanding acknowledgment.
async function compactPendingQueue({ queuePath, offset = 0, repairs, plannedRepairs = [], expectedFileId,
  recentFirst = false, preserveFirstUploadSlot = recentFirst, minPendingBytes = recentFirst ? 0 : BACKLOG_BYTES }) {
  let input;
  let output;
  let temporary;
  try {
    input = await fs.open(queuePath, "r");
    const before = await input.stat({ bigint: true });
    const previousFileId = queueFileIdentityFromStat(before);
    if (expectedFileId !== undefined && expectedFileId !== previousFileId) {
      return { compacted: false, inputChanged: true };
    }
    const repairPositions = new Map();
    for (const entry of [...Object.values(repairs || {}), ...plannedRepairs]) {
      const end = entry?.uploadedThrough ?? entry?.end;
      if (recentFirst && end > offset) repairPositions.set(end, null);
      else if (!recentFirst && end > offset) offset = end;
    }
    const size = Number(before.size);
    const pendingBytesBefore = Math.max(0, size - offset);
    const unchanged = { compacted: false, removedRecords: 0, pendingBytesBefore, pendingBytesAfter: pendingBytesBefore };
    if (!before.isFile() || !Number.isSafeInteger(offset) || offset < 0 || offset >= size || pendingBytesBefore < minPendingBytes) return unchanged;
    if (offset > 0) {
      const boundary = Buffer.alloc(1);
      await input.read(boundary, 0, 1, offset - 1);
      if (boundary[0] !== 10) return unchanged;
    }
    const latest = new Map();
    // A recovery window can end between two local spellings of one worker
    // key. Keep both on disk and omit the losing spelling from this replay.
    const replayWinners = preserveFirstUploadSlot ? new Map() : null;
    const winnerRanges = preserveFirstUploadSlot ? new Map() : null;
    const firstUploadSlot = preserveFirstUploadSlot ? new Map() : null;
    const superseded = new Set();
    let ranges = recentFirst ? [] : null;
    let removedRecords = 0;
    for await (const line of iterateQueueLines(input, offset, size)) {
      const snapshot = line.complete ? snapshotKey(line.bytes) : null;
      // An opaque complete record may depend on the surrounding records.
      // Preserve the existing order in that case. A torn tail stays last.
      if (ranges && line.complete && !snapshot) ranges = null;
      if (ranges) addReplayRange(ranges, line, snapshot);
      if (snapshot == null) continue;
      const end = line.start + line.bytes.length;
      if (replayWinners && snapshot.uploadKey) {
        // A protected line is a suppression boundary. Only move a winner
        // into a discarded slot on its own side of that boundary.
        if (repairPositions.has(end)) firstUploadSlot.delete(snapshot.uploadKey);
        else if (!firstUploadSlot.has(snapshot.uploadKey)) {
          firstUploadSlot.set(snapshot.uploadKey, { key: snapshot.key, end });
        }
        const priorKey = replayWinners.get(snapshot.uploadKey);
        if (priorKey && priorKey !== snapshot.key) {
          superseded.add(priorKey);
          superseded.delete(snapshot.key);
        }
        replayWinners.set(snapshot.uploadKey, snapshot.key);
        winnerRanges.set(snapshot.uploadKey, { start: line.start, end });
      }
      const previous = latest.get(snapshot.key);
      // Keep a referenced repair line even when a newer snapshot has the
      // same local spelling. Its acknowledged boundary moves with that line.
      if (previous && !repairPositions.has(previous.end)) removedRecords += 1;
      // Account truth uses a strictly newer fetch stamp; equal stamps retain
      // the first observation, even after a replay or local clock rollback.
      if (!previous || snapshot.verifiedAt === null || snapshot.verifiedAt > previous.verifiedAt) {
        latest.set(snapshot.key, { end, verifiedAt: snapshot.verifiedAt });
      }
    }
    const reorder = ranges?.some((range, i) => i > 0 && range.day > ranges[i - 1].day);
    if (!removedRecords && !reorder) {
      if (recentFirst) unchanged.replay = { fileId: previousFileId, superseded, winners: winnerRanges, from: offset, end: size };
      return unchanged;
    }
    // A later raw row or a retained local-only watermark can discard the
    // first spelling. Decide after local dedup, using the actual upload winner.
    for (const [uploadKey, slot] of firstUploadSlot || []) {
      const winner = winnerRanges.get(uploadKey);
      if (latest.get(slot.key).end !== slot.end && winner.end > slot.end &&
          latest.get(replayWinners.get(uploadKey)).end === winner.end) {
        slot.winner = winner;
      }
    }

    temporary = `${queuePath}.compact.${crypto.randomUUID()}`;
    const mode = Number(before.mode) & 0o777;
    output = await fs.open(temporary, "wx", mode);
    await output.chmod(mode);
    for (let position = 0; position < offset;) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, offset - position));
      const { bytesRead } = await input.read(chunk, 0, chunk.length, position);
      if (!bytesRead) throw new Error("Queue changed while copying uploaded history");
      await output.writeFile(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    let pendingBytesAfter = 0;
    const ordered = reorder ? ranges.sort((a, b) => b.day - a.day) : [{ start: offset, end: size }];
    for (const range of ordered) {
      for await (const line of iterateQueueLines(input, range.start, range.end)) {
        const snapshot = line.complete ? snapshotKey(line.bytes) : null;
        const end = line.start + line.bytes.length;
        const slot = firstUploadSlot?.get(snapshot?.uploadKey);
        const latestLocal = snapshot && latest.get(snapshot.key).end === end;
        let writesWinner = latestLocal && replayWinners?.get(snapshot.uploadKey) === snapshot.key;
        const start = offset + pendingBytesAfter;
        let bytes = line.bytes;
        if (repairPositions.has(end)) {
          repairPositions.set(end, { start, end: start + bytes.length });
        } else if (slot?.winner && end === slot.end) {
          bytes = await readQueueLine(input, slot.winner);
          writesWinner = true;
        } else if (snapshot && (!latestLocal || (writesWinner && slot?.winner))) {
          continue;
        } else if (slot?.winner && end > slot.end) {
          // Keep the raw spelling for local totals. Older uploaders already
          // skip watermark records, even if they resume after the moved winner.
          const closingBrace = bytes.lastIndexOf(0x7d);
          bytes = Buffer.concat([bytes.subarray(0, closingBrace), SUPERSEDED_HOURLY_FIELDS, bytes.subarray(closingBrace)]);
        }
        if (writesWinner) winnerRanges.set(snapshot.uploadKey, { start, end: start + bytes.length });
        await output.writeFile(bytes);
        pendingBytesAfter += bytes.length;
      }
    }
    if ([...repairPositions.values()].includes(null)) throw new Error("Queue changed while relocating hourly repairs");
    const fileId = queueFileIdentityFromStat(await output.stat({ bigint: true }));
    await output.sync();
    await output.close();
    output = null;
    // Windows cannot replace the destination while our read handle is open.
    await input.close();
    input = null;
    const current = await fs.stat(queuePath, { bigint: true });
    if (queueFileIdentityFromStat(current) !== previousFileId || current.size !== before.size || current.mtimeNs !== before.mtimeNs) {
      throw new Error("Queue changed during pending compaction");
    }
    await fs.rename(temporary, queuePath);
    temporary = null;
    return {
      compacted: true, previousFileId, fileId, removedRecords, pendingBytesBefore, pendingBytesAfter,
      ...(recentFirst ? { repairPositions, replay: { fileId, superseded, winners: winnerRanges, from: offset, end: offset + pendingBytesAfter } } : {}),
    };
  } catch (error) {
    if (error.code === "ENOENT" && !input && !temporary && expectedFileId == null) return { compacted: false, removedRecords: 0, pendingBytesBefore: 0, pendingBytesAfter: 0 };
    throw error;
  } finally {
    await input?.close();
    await output?.close();
    if (temporary) await fs.unlink(temporary).catch(() => {});
  }
}

// Called with a finished repair plan under sync.lock. Translate all positions
// before the next state write. A restart between rename and checkpoint sees
// the old file identity and revalidates its saved acknowledgments.
async function prepareRecentFirstQueue(queuePath, state, send, expectedFileId = state.canonicalHourlyRepairFileId ?? null) {
  const offset = Number(state.offset || 0);
  const repairs = state.canonicalHourlyRepairs;
  const compact = await compactPendingQueue({
    queuePath, offset, repairs, plannedRepairs: send, expectedFileId, recentFirst: true,
  });
  if (!compact.compacted) return compact;

  for (const entry of [...Object.values(repairs), ...send]) {
    const range = compact.repairPositions.get(entry?.uploadedThrough ?? entry?.end);
    if (!range) continue; // Positions in the acknowledged prefix did not move.
    if (entry.uploadedThrough != null) entry.uploadedThrough = range.end;
    else Object.assign(entry, range);
  }
  state.canonicalHourlyRepairFileId = compact.fileId;
  const scan = state.canonicalHourlyRepairScan;
  if (scan) {
    // The torn tail stays last. A retry can resume at the first incomplete
    // byte even if the upload deadline interrupted the finished plan.
    scan.identity = state.canonicalHourlyRepairFileId;
    scan.through -= compact.pendingBytesBefore - compact.pendingBytesAfter;
    const size = offset + compact.pendingBytesAfter;
    if (scan.through < size) scan.partialEnd = size;
    else delete scan.partialEnd;
    scan.latest = {};
    for (const { key, start, end } of send) {
      if (end > offset) scan.latest[key] = { start, end };
    }
  }
  return compact;
}

function parseHourlyLine(bytes) {
  let row;
  try { row = JSON.parse(bytes); } catch { return null; }
  if (row?.kind) return null;
  const hourly = hourlyUploadIdentity(row);
  return hourly?.hourStart ? { key: hourly.key, rawHour: row.hour_start } : null;
}

// This watermark advances atomically with each canonical cursor commit. Older
// uploaders preserve it while moving offset, exposing exactly their byte range.
function canonicalHourlyRepairPrefix(state) {
  const prefix = state.canonicalHourlyRepairPrefix;
  const repairs = state.canonicalHourlyRepairs;
  return Number.isSafeInteger(prefix) && prefix >= 0 && prefix <= Number(state.offset || 0) &&
    repairs && typeof repairs === "object" && !Array.isArray(repairs) ? prefix : null;
}

function needsHourlyRepairDiscovery(state) {
  return canonicalHourlyRepairPrefix(state) !== Number(state.offset || 0);
}

function hasPendingHourlyRepairs(state) {
  return (state.offset > 0 && needsHourlyRepairDiscovery(state)) ||
    Object.values(state.canonicalHourlyRepairs || {}).some(entry => entry !== "done");
}

function queueFileIdentityFromStat(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

async function queueFileIdentity(queuePath) {
  try {
    return queueFileIdentityFromStat(await fs.stat(queuePath, { bigint: true }));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// A same-inode append keeps existing byte ranges. A rewrite is still valid
// when the measured line is intact (this client's compact copies the prefix).
// A legacy compact drops or shifts those lines and must not skip later rows.
async function readCompleteLineEndingAt(file, end) {
  if (!file || !Number.isSafeInteger(end) || end <= 0) return null;
  const tail = Buffer.alloc(1);
  if (!(await file.read(tail, 0, 1, end - 1)).bytesRead || tail[0] !== 10) return null;
  let start = end - 1;
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(start, 1)));
  while (start > 0) {
    const length = Math.min(buf.length, start);
    const { bytesRead } = await file.read(buf, 0, length, start - length);
    if (!bytesRead) break;
    const newline = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (newline !== -1) {
      start = start - bytesRead + newline + 1;
      break;
    }
    start -= bytesRead;
  }
  const line = Buffer.allocUnsafe(end - start);
  if ((await file.read(line, 0, line.length, start)).bytesRead !== line.length) return null;
  return { start, end, bytes: line };
}

function positionLooksStale(entry, size) {
  return entry?.uploadedThrough > size || entry?.end > size || entry?.start > size ||
    (entry?.start != null && entry?.end != null && entry.end <= entry.start);
}

function hourlyRepairLineFingerprint(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

async function lineStillMatches(file, key, end, fingerprint) {
  const line = await readCompleteLineEndingAt(file, end);
  if (line == null || parseHourlyLine(line.bytes)?.key !== key) return false;
  if (fingerprint) return hourlyRepairLineFingerprint(line.bytes) === fingerprint;
  return true;
}

async function clearStaleHourlyRepairPositions(file, state, identity, size) {
  const repairs = state.canonicalHourlyRepairs;
  const sameFile = identity && state.canonicalHourlyRepairFileId === identity;
  let stale = false;
  for (const [key, entry] of Object.entries(repairs || {})) {
    if (!entry || typeof entry !== "object") continue;
    const end = entry.uploadedThrough ?? entry.end;
    // Older acknowledgments identify only the bucket. After replacement the
    // same boundary can hold a different value, so rediscover its latest row.
    const unverifiedAck = !sameFile && entry.uploadedThrough != null && !entry.fingerprint;
    // An unchanged inode is already verified. Re-reading every fingerprint
    // would exhaust a short drain window when thousands of acks sit ahead.
    if (positionLooksStale(entry, size) || unverifiedAck ||
        (end != null && !sameFile && !await lineStillMatches(file, key, end, entry.fingerprint))) {
      repairs[key] = "uploaded";
      stale = true;
    }
  }
  if (stale) delete state.canonicalHourlyRepairScan;
  if (identity) state.canonicalHourlyRepairFileId = identity;
  return stale;
}

// Only legacy acknowledgments can have an unknown cloud winner. Store the
// last conflicting line's { start, end } until the repair is sent.
// After acknowledgment, { uploadedThrough } holds back covered queue rows.
// "done" releases the key for ordinary uploads and the account overlay.
async function discoverCanonicalHourlyRepairs(queuePath, state) {
  const offset = Number(state.offset || 0);
  const prefix = canonicalHourlyRepairPrefix(state);
  const repairs = prefix === null ? {} : { ...state.canonicalHourlyRepairs };
  const legacy = state.canonicalHourlyRepairPrefix == null ? state.canonicalHourlyRepairs : null;
  if (!Number.isSafeInteger(offset) || offset <= 0) return repairs;
  // The older writer may have compacted its pending tail before advancing.
  // Recheck outstanding out-of-order uploads against the remaining rows.
  for (const [key, entry] of Object.entries(repairs)) {
    if (entry?.uploadedThrough != null) repairs[key] = "uploaded";
  }
  const firstSpelling = new Map();
  let file;
  try {
    file = await fs.open(queuePath, "r");
    for await (const line of iterateQueueLines(file, prefix ?? 0, Math.min(offset, (await file.stat()).size))) {
      if (!line.complete) break;
      const entry = parseHourlyLine(line.bytes);
      if (!entry) continue;
      const { key, rawHour } = entry;
      if (!firstSpelling.has(key)) firstSpelling.set(key, rawHour);
      if ((!Object.hasOwn(repairs, key) || repairs[key] === "done") && firstSpelling.get(key) === rawHour) continue;
      // Older checkpoints also contained ordinary keys. Import only genuine
      // conflicts. An old "uploaded" marker has no corresponding byte range.
      repairs[key] = legacy?.[key] === "done" || legacy?.[key] === "uploaded"
        ? legacy[key] : { start: line.start, end: line.start + line.bytes.length };
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    await file?.close();
  }
  return repairs;
}

// The identity, size and bytes must all come from the same opened file,
// including when another writer replaces the path between planning and upload.
async function withQueueFile(queuePath, read) {
  let file;
  try {
    file = await fs.open(queuePath, "r");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    const stat = await file?.stat({ bigint: true });
    const identity = stat ? queueFileIdentityFromStat(stat) : null;
    return await read(file, identity, stat?.isFile() ? Number(stat.size) : 0);
  } finally {
    await file?.close();
  }
}

// Appends extend the scan. After replacement, plan from the acknowledged
// cursor and verify outstanding repair positions against the opened file.
function planCanonicalHourlyRepairs(queuePath, state, deadline) {
  return withQueueFile(queuePath, (file, identity, size) =>
    planHourlyRepairsForFile(file, state, identity, size, deadline));
}

async function planHourlyRepairsForFile(file, state, identity, size, deadline) {
  const offset = Number(state.offset || 0);
  await clearStaleHourlyRepairPositions(file, state, identity, size);
  const pending = new Map();
  const completed = [];
  for (const [key, entry] of Object.entries(state.canonicalHourlyRepairs)) {
    if (entry === "uploaded") pending.set(key, null);
    else if (entry?.uploadedThrough <= offset) completed.push(key);
    else if (entry?.start != null) pending.set(key, entry);
  }
  let checkpoint;
  if (pending.size && offset < size) {
    let scan = state.canonicalHourlyRepairScan;
    if (scan?.identity !== identity || scan.offset !== offset ||
        !Number.isSafeInteger(scan.through) || scan.through < offset || scan.through > size ||
        !scan.latest || typeof scan.latest !== "object" || Array.isArray(scan.latest)) {
      scan = { identity, offset, through: offset, latest: {} };
    }
    // A torn last line is reconsidered from its start once the file grows.
    const start = scan.partialEnd === size ? size : scan.through;
    for await (const line of iterateQueueLines(file, start, size)) {
      checkpoint = scan;
      if (!line.complete) {
        scan.partialEnd = size;
        break;
      }
      const entry = parseHourlyLine(line.bytes);
      scan.through = line.start + line.bytes.length;
      if (entry && pending.has(entry.key)) {
        scan.latest[entry.key] = { start: line.start, end: scan.through };
      }
      if (Date.now() >= deadline) return { checkpoint, paused: true };
    }
    for (const [key, range] of Object.entries(scan.latest)) {
      if (pending.has(key)) pending.set(key, range);
    }
  }
  const send = [];
  for (const [key, range] of pending) {
    if (range) send.push({ key, ...range });
    // Restart between an old cursor write and its separate release write.
    // An uploaded key with no remaining row needs no additional ingest.
    else completed.push(key);
  }
  return { send, completed, checkpoint, fileId: identity, size };
}

// Read just the selected batch. Later windows may choose newer snapshots for
// repairs that have yet to fit in the request budget.
async function readHourlyRepairBatch(file, ranges) {
  const rows = [];
  for (const range of ranges) {
    const bytes = await readQueueLine(file, range);
    const row = JSON.parse(bytes);
    const hourly = hourlyUploadIdentity(row);
    if (hourly?.key !== range.key) throw new Error("Queue changed while reading an hourly repair");
    rows.push({
      ...row, source: hourly.source, model: hourly.model, hour_start: hourly.hourStart,
      fingerprint: hourlyRepairLineFingerprint(bytes),
    });
  }
  return rows;
}

module.exports = {
  BACKLOG_BYTES, compactPendingQueue, discoverCanonicalHourlyRepairs, hasPendingHourlyRepairs, needsHourlyRepairDiscovery,
  hourlyUploadIdentity, isSupersededHourlySnapshot, iterateQueueLines, localHourlyKey, planCanonicalHourlyRepairs, prepareRecentFirstQueue, queueFileIdentity,
  readHourlyRepairBatch, readQueueLine, sessionVerificationStamp, uploadTimestamp, withQueueFile,
};
