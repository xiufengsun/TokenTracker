const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { isUtf8 } = require("node:buffer");

const BACKLOG_BYTES = 1_000_000;
const CHUNK_BYTES = 64 * 1024;
const { TOKEN_COLUMNS } = require("./account-usage-dedup");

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
  if (Object.hasOwn(row, "kind")) return null;
  const hourly = hourlyUploadIdentity(row);
  return hourly?.hourStart ? { key: hourly.key, verifiedAt: null, bucketStart: hourly.hourStart } : null;
}

// A recovery replay groups complete snapshots by UTC day. Equal-day records
// retain their order, including alternate spellings of the same timestamp.
// Store byte ranges so sorting a large queue never buffers its bodies.
function addReplayRange(ranges, line, snapshot) {
  const day = snapshot ? Math.floor(Date.parse(snapshot.bucketStart) / 86_400_000) : -Infinity;
  const end = line.start + line.bytes.length;
  if (ranges.at(-1)?.day === day) ranges.at(-1).end = end;
  else ranges.push({ start: line.start, end, day });
}

// Caller holds sync.lock. Only rewrite pending snapshots; uploaded history and
// queue.state.json stay byte-for-byte unchanged across an atomic replacement.
async function compactPendingQueue({ queuePath, offset = 0, recentFirst = false, minPendingBytes = recentFirst ? 0 : BACKLOG_BYTES }) {
  let input;
  let output;
  let temporary;
  try {
    input = await fs.open(queuePath, "r");
    const before = await input.stat();
    const pendingBytesBefore = Math.max(0, before.size - offset);
    const unchanged = { compacted: false, removedRecords: 0, pendingBytesBefore, pendingBytesAfter: pendingBytesBefore };
    if (!before.isFile() || !Number.isSafeInteger(offset) || offset < 0 || offset >= before.size || pendingBytesBefore < minPendingBytes) return unchanged;
    if (offset > 0) {
      const boundary = Buffer.alloc(1);
      await input.read(boundary, 0, 1, offset - 1);
      if (boundary[0] !== 10) return unchanged;
    }
    const latest = new Map();
    let ranges = recentFirst ? [] : null;
    let removedRecords = 0;
    for await (const line of iterateQueueLines(input, offset, before.size)) {
      const snapshot = line.complete ? snapshotKey(line.bytes) : null;
      // An opaque complete record may depend on the surrounding records.
      // Preserve the existing order in that case. A torn tail stays last.
      if (ranges && line.complete && !snapshot) ranges = null;
      if (ranges) addReplayRange(ranges, line, snapshot);
      if (snapshot == null) continue;
      const previous = latest.get(snapshot.key);
      if (previous) removedRecords += 1;
      // Account truth uses a strictly newer fetch stamp; equal stamps retain
      // the first observation, even after a replay or local clock rollback.
      if (!previous || snapshot.verifiedAt === null || snapshot.verifiedAt > previous.verifiedAt) {
        latest.set(snapshot.key, { start: line.start, verifiedAt: snapshot.verifiedAt });
      }
    }
    const reorder = ranges?.some((range, i) => i > 0 && range.day > ranges[i - 1].day);
    if (!removedRecords && !reorder) return unchanged;

    temporary = `${queuePath}.compact.${crypto.randomUUID()}`;
    output = await fs.open(temporary, "wx", before.mode & 0o777);
    await output.chmod(before.mode & 0o777);
    for (let position = 0; position < offset;) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, offset - position));
      const { bytesRead } = await input.read(chunk, 0, chunk.length, position);
      if (!bytesRead) throw new Error("Queue changed while copying uploaded history");
      await output.writeFile(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    let pendingBytesAfter = 0;
    const ordered = reorder ? ranges.sort((a, b) => b.day - a.day) : [{ start: offset, end: before.size }];
    for (const range of ordered) {
      for await (const line of iterateQueueLines(input, range.start, range.end)) {
        const snapshot = line.complete ? snapshotKey(line.bytes) : null;
        if (snapshot != null && latest.get(snapshot.key).start !== line.start) continue;
        await output.writeFile(line.bytes);
        pendingBytesAfter += line.bytes.length;
      }
    }
    await output.sync();
    await output.close();
    output = null;
    // Windows cannot replace the destination while our read handle is open.
    await input.close();
    input = null;
    const current = await fs.stat(queuePath);
    if (current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs) {
      throw new Error("Queue changed during pending compaction");
    }
    await fs.rename(temporary, queuePath);
    temporary = null;
    return { compacted: true, removedRecords, pendingBytesBefore, pendingBytesAfter };
  } catch (error) {
    if (error.code === "ENOENT" && !input && !temporary) return { compacted: false, removedRecords: 0, pendingBytesBefore: 0, pendingBytesAfter: 0 };
    throw error;
  } finally {
    await input?.close();
    await output?.close();
    if (temporary) await fs.unlink(temporary).catch(() => {});
  }
}


// Prefix rows that share a worker bucket but used different hour_start spellings
// may have been sent in one pre-canonical request. The worker kept the larger
// total; the overlay's last row may be a downward correction. Callers must not
// treat that last row as the stored cloud winner until a later snapshot for
// the canonical key has been acknowledged.
async function findConflictingHourlySpellings(queuePath, offset) {
  const groups = new Map();
  if (!Number.isSafeInteger(offset) || offset <= 0) return [];
  let handle;
  try {
    handle = await fs.open(queuePath, "r");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  try {
    const size = (await handle.stat()).size;
    const end = Math.min(offset, size);
    if (end <= 0) return [];
    for await (const line of iterateQueueLines(handle, 0, end)) {
      if (!line.complete) break;
      const text = line.bytes.toString("utf8").replace(/\r?\n$/, "");
      if (!text.trim()) continue;
      let row;
      try { row = JSON.parse(text); } catch { continue; }
      if (!row || typeof row !== "object" || row.kind) continue;
      const hourly = hourlyUploadIdentity(row);
      if (!hourly?.hourStart || typeof row.hour_start !== "string") continue;
      const rec = groups.get(hourly.key) || { key: hourly.key, spellings: new Set(), lastRow: null, lastEnd: 0, hourStart: hourly.hourStart };
      rec.spellings.add(row.hour_start);
      rec.lastRow = row;
      rec.lastEnd = line.start + line.bytes.length;
      rec.hourStart = hourly.hourStart;
      groups.set(hourly.key, rec);
    }
  } finally {
    await handle.close();
  }
  return [...groups.values()].filter((rec) => rec.spellings.size > 1);
}

// Latest canonical snapshot for each conflicting prefix bucket, plus whether
// a later queue row for that key is still sitting after the cursor. Repairs
// are sent in the upload request; they are never appended to the local queue.
async function planCanonicalHourlyRepairs({ queuePath, offset = 0 } = {}) {
  const conflicts = await findConflictingHourlySpellings(queuePath, offset);
  if (conflicts.length === 0) return { keys: [], repairs: [], pendingKeys: [] };
  const wanted = new Map(conflicts.map((rec) => [rec.key, rec]));
  const pendingLatest = new Map();
  let size = 0;
  try {
    size = (await fs.stat(queuePath)).size;
  } catch (error) {
    if (error?.code === "ENOENT") return { keys: [], repairs: [], pendingKeys: [] };
    throw error;
  }
  if (size > offset) {
    const handle = await fs.open(queuePath, "r");
    try {
      for await (const line of iterateQueueLines(handle, offset, size)) {
        if (!line.complete) break;
        const text = line.bytes.toString("utf8").replace(/\r?\n$/, "");
        if (!text.trim()) continue;
        let row;
        try { row = JSON.parse(text); } catch { continue; }
        const hourly = hourlyUploadIdentity(row);
        if (!hourly || !wanted.has(hourly.key)) continue;
        pendingLatest.set(hourly.key, row);
      }
    } finally {
      await handle.close();
    }
  }
  const repairs = [];
  const pendingKeys = [];
  for (const rec of conflicts) {
    const pending = pendingLatest.get(rec.key);
    const sourceRow = pending || rec.lastRow;
    repairs.push({
      key: rec.key,
      row: { ...sourceRow, hour_start: rec.hourStart },
    });
    if (pending) pendingKeys.push(rec.key);
  }
  return { keys: conflicts.map((rec) => rec.key), repairs, pendingKeys };
}

function mergeCanonicalHourlyRepairs(existing, keys) {
  const next = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
  for (const key of keys) {
    if (!Object.hasOwn(next, key)) next[key] = "pending";
  }
  return next;
}

function releaseCanonicalHourlyRepairs(existing, { ackedKeys = [], pendingKeys = [] } = {}) {
  const next = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
  const pending = new Set(pendingKeys);
  for (const key of ackedKeys) {
    if (next[key] === "done") continue;
    next[key] = pending.has(key) ? "uploaded" : "done";
  }
  for (const key of Object.keys(next)) {
    if (next[key] === "uploaded" && !pending.has(key)) next[key] = "done";
  }
  return next;
}

function openCanonicalHourlyRepairs(existing) {
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return [];
  return Object.entries(existing)
    .filter(([, status]) => status === "pending" || status === "uploaded")
    .map(([key]) => key);
}

module.exports = { BACKLOG_BYTES, compactPendingQueue, findConflictingHourlySpellings, hourlyUploadIdentity, iterateQueueLines, mergeCanonicalHourlyRepairs, openCanonicalHourlyRepairs, planCanonicalHourlyRepairs, releaseCanonicalHourlyRepairs, sessionVerificationStamp };
