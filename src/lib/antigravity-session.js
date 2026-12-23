"use strict";

// Antigravity Sessions uses the same parser as hourly Usage. Only scalar usage,
// event types/times, explicit workspace metadata and cascade ids leave this module.
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { parseAntigravityFile, resolveAntigravityDbPath, listAntigravityTranscriptsWithStatus, resolveAntigravityBrainDirs, findAntigravityTranscript } = require("./rollout");
const { readAntigravityNativeSession } = require("./antigravity-native");
const { readSqliteJsonRowsAsync } = require("./sqlite-reader");
const wsl = require("./wsl-probe");

const IDLE_GAP_MS = 30 * 60 * 1000;
const MAX_ANNOTATION_PBTXT_BYTES = 2 * 1024 * 1024;

const TOKEN_FIELDS = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
const empty = () => Object.fromEntries(TOKEN_FIELDS.map((key) => [key, 0]));
function add(target, value) {
  for (const key of TOKEN_FIELDS) target[key] += Number(value[key]) || 0;
}

function identity(file) {
  const match = file.match(/[/\\]((?:antigravity)(?:-ide|-cli|-insiders|-acp)?)[/\\](?:brain[/\\]([^/\\]+)|conversations[/\\]([^/\\]+)\.db)/);
  if (!match) throw new Error("Unrecognized Antigravity session path");
  return { variant: match[1], id: match[2] || match[3] };
}

function antigravitySessionIdentityKey(file) {
  const { variant, id } = identity(file);
  return `${variant}:${id}`;
}

function antigravityPerSessionDependencies(file, fallbackDeps = []) {
  const db = resolveAntigravityDbPath(file);
  const root = db && path.dirname(path.dirname(db));
  const deps = [file, db, db && `${db}-wal`];
  if (Array.isArray(fallbackDeps) && root) {
    if (fallbackDeps.includes("settings")) deps.push(path.join(root, "settings.json"));
    if (fallbackDeps.includes("cli_last_conversations") && path.basename(root) === "antigravity-cli") {
      deps.push(path.join(root, "cache", "last_conversations.json"));
    }
  }
  return [...new Set(deps.filter(Boolean))];
}

function antigravitySessionDependencies(files) {
  return [...new Set(files.flatMap((file) => {
    const db = resolveAntigravityDbPath(file);
    const root = db && path.dirname(path.dirname(db));
    return [file, db, db && `${db}-wal`, root && path.join(root, "settings.json"),
      root && path.basename(root) === "antigravity-cli" && path.join(root, "cache", "last_conversations.json")].filter(Boolean);
  }))];
}

// The sidecar requires only dependency identities, never absolute log paths.
function antigravityDependencyKey(file) {
  return crypto.createHash("sha256").update(file).digest("hex");
}

function antigravityRootForFile(file) {
  const db = resolveAntigravityDbPath(file);
  return db ? path.dirname(path.dirname(db)) : null;
}

function decodePbtxtString(raw) {
  if (typeof raw !== "string" || !raw) return "";
  const bytes = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= "0" && next <= "7") {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8) & 0xff);
        i += 1 + oct.length;
        continue;
      }
      if (next === "x" || next === "X") {
        const hex = raw.slice(i + 2).match(/^[0-9a-fA-F]{1,2}/)?.[0];
        if (hex) {
          bytes.push(parseInt(hex, 16) & 0xff);
          i += 2 + hex.length;
          continue;
        }
      }
      if (next === "u" && /^[0-9a-fA-F]{4}/.test(raw.slice(i + 2, i + 6))) {
        let cp = parseInt(raw.slice(i + 2, i + 6), 16);
        i += 6;
        if (cp >= 0xd800 && cp <= 0xdbff && raw.slice(i, i + 2) === "\\u" && /^[0-9a-fA-F]{4}/.test(raw.slice(i + 2, i + 6))) {
          const low = parseInt(raw.slice(i + 2, i + 6), 16);
          if (low >= 0xdc00 && low <= 0xdfff) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
            i += 6;
          }
        }
        bytes.push(...Buffer.from(String.fromCodePoint(cp), "utf8"));
        continue;
      }
      if (next === "U" && /^[0-9a-fA-F]{8}/.test(raw.slice(i + 2, i + 10))) {
        const cp = parseInt(raw.slice(i + 2, i + 10), 16);
        i += 10;
        if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
          bytes.push(...Buffer.from(String.fromCodePoint(cp), "utf8"));
        }
        continue;
      }
      const simple = { a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, '"': 0x22, "'": 0x27, "\\": 0x5c, "?": 0x3f };
      if (Object.prototype.hasOwnProperty.call(simple, next)) {
        bytes.push(simple[next]);
        i += 2;
        continue;
      }
      bytes.push(...Buffer.from(next, "utf8"));
      i += 2;
      continue;
    }
    const cp = raw.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    bytes.push(...Buffer.from(ch, "utf8"));
    i += ch.length;
  }
  return Buffer.from(bytes).toString("utf8");
}

function readPbtxtQuotedSequence(text, startIdx) {
  let i = startIdx;
  let combined = "";
  let matched = false;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    const quote = text[i];
    if (quote !== '"' && quote !== "'") break;
    matched = true;
    i += 1;
    const rawStart = i;
    while (i < text.length) {
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (text[i] === quote) break;
      i += 1;
    }
    combined += decodePbtxtString(text.slice(rawStart, i));
    if (i < text.length && text[i] === quote) i += 1;
    let lookahead = i;
    while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1;
    if (text[lookahead] !== '"' && text[lookahead] !== "'") break;
    i = lookahead;
  }
  return matched ? { value: combined, nextIdx: i } : null;
}

function readPbtxtBlock(text, openBraceIdx) {
  let i = openBraceIdx + 1;
  let depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const q = readPbtxtQuotedSequence(text, i);
      i = q ? q.nextIdx : i + 1;
      continue;
    }
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return { content: text.slice(openBraceIdx + 1, Math.max(openBraceIdx + 1, i - 1)), nextIdx: i };
}

function parseAnnotationPbtxt(text) {
  if (typeof text !== "string" || !text) return { title: null, sideQuestions: [] };
  let title = null;
  const sideQuestionMap = new Map();
  const upsertSideQuestion = (id, sqTitle) => {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId) return;
    const cleanSqTitle = typeof sqTitle === "string" ? sqTitle.trim() : "";
    if (!sideQuestionMap.has(cleanId) || cleanSqTitle) {
      sideQuestionMap.set(cleanId, cleanSqTitle || sideQuestionMap.get(cleanId) || null);
    }
  };
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = readPbtxtQuotedSequence(text, i);
      i = q ? q.nextIdx : i + 1;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && (i === 0 || !/[A-Za-z0-9_.]/.test(text[i - 1]))) {
      const slice = text.slice(i);
      const titleMatch = slice.match(/^title\s*:\s*(?=["'])/);
      if (titleMatch) {
        const q = readPbtxtQuotedSequence(text, i + titleMatch[0].length);
        if (q) {
          const cleaned = q.value.trim();
          if (cleaned) title = cleaned;
          i = q.nextIdx;
          continue;
        }
      }
      const sqIdMatch = slice.match(/^side_question_cascade_ids\s*:\s*(?=["'])/);
      if (sqIdMatch) {
        const q = readPbtxtQuotedSequence(text, i + sqIdMatch[0].length);
        if (q) {
          upsertSideQuestion(q.value, null);
          i = q.nextIdx;
          continue;
        }
      }
      const sqMapMatch = slice.match(/^side_question_titles\s*:\s*\{/);
      if (sqMapMatch) {
        const block = readPbtxtBlock(text, i + sqMapMatch[0].length - 1);
        let key = null;
        let value = null;
        let j = 0;
        while (j < block.content.length) {
          const bch = block.content[j];
          if (bch === "#") {
            const nl = block.content.indexOf("\n", j);
            j = nl === -1 ? block.content.length : nl + 1;
            continue;
          }
          if (bch === '"' || bch === "'") {
            const q = readPbtxtQuotedSequence(block.content, j);
            j = q ? q.nextIdx : j + 1;
            continue;
          }
          if (j === 0 || !/[A-Za-z0-9_.]/.test(block.content[j - 1])) {
            const bslice = block.content.slice(j);
            const kv = bslice.match(/^(key|value)\s*:\s*(?=["'])/);
            if (kv) {
              const q = readPbtxtQuotedSequence(block.content, j + kv[0].length);
              if (q) {
                if (kv[1] === "key") key = q.value;
                else value = q.value;
                j = q.nextIdx;
                continue;
              }
            }
          }
          j += 1;
        }
        if (key) upsertSideQuestion(key, value);
        i = block.nextIdx;
        continue;
      }
    }
    i += 1;
  }
  const sideQuestions = [...sideQuestionMap.entries()].map(([id, sqTitle]) => ({ id, title: sqTitle }));
  return { title, sideQuestions };
}

function antigravityMetadataDependencies(files) {
  const deps = [];
  const roots = new Set();
  for (const file of files || []) {
    const root = antigravityRootForFile(file);
    if (!root) continue;
    if (!roots.has(root)) {
      roots.add(root);
      const summariesDb = path.join(root, "conversation_summaries.db");
      const annotationsDir = path.join(root, "annotations");
      deps.push(summariesDb, `${summariesDb}-wal`, annotationsDir);
      try {
        const names = fs.readdirSync(annotationsDir, { withFileTypes: true })
          .filter((dirent) => dirent.name.endsWith(".pbtxt") && (dirent.isFile() || dirent.isSymbolicLink()))
          .map((dirent) => dirent.name)
          .sort();
        for (const name of names) {
          deps.push(path.join(annotationsDir, name));
        }
      } catch { /* missing or unreadable annotations dir */ }
    }
    try {
      const { id } = identity(file);
      deps.push(path.join(root, "annotations", `${id}.pbtxt`));
    } catch { /* ignore unrecognized path */ }
  }
  return [...new Set(deps.filter(Boolean))];
}

async function loadAntigravityMetadataForRoot(root) {
  const byId = new Map();
  let summariesReadable = true;
  let annotationsDirReadable = true;
  const unreadableAnnotationIds = new Set();
  const upsert = (id) => {
    let entry = byId.get(id);
    if (!entry) {
      entry = {
        title: null,
        titleSource: null,
        parent_session_id: null,
        parentSource: null,
        agent_nickname: null,
        agent_role: null,
        sideQuestionParentIds: new Set(),
      };
      byId.set(id, entry);
    }
    return entry;
  };

  const summariesDb = path.join(root, "conversation_summaries.db");
  let summariesExists = false;
  try {
    summariesExists = fs.existsSync(summariesDb);
  } catch {
    summariesReadable = false;
  }
  if (summariesExists) {
    let snapshot = null;
    try {
      snapshot = wsl.isUncPath(summariesDb) ? wsl.snapshotSqliteDb(summariesDb) : null;
      if (snapshot?.walCopyFailed) {
        summariesReadable = false;
      } else {
        const targetDb = snapshot?.path || summariesDb;
        const sqliteOpts = { readOnly: true, throwOnReadFailure: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024, label: "Antigravity summaries" };
        const colRows = await readSqliteJsonRowsAsync(targetDb, "PRAGMA table_info(conversation_summaries)", sqliteOpts);
        const cols = new Set(colRows.map((col) => col?.name).filter(Boolean));
        if (cols.has("conversation_id") && cols.has("title")) {
          const selectCols = ["conversation_id", "title"];
          if (cols.has("parent_conversation_id")) selectCols.push("parent_conversation_id");
          if (cols.has("agent_name")) selectCols.push("agent_name");
          const rows = await readSqliteJsonRowsAsync(targetDb, `SELECT ${selectCols.join(", ")} FROM conversation_summaries`, sqliteOpts);
          for (const row of rows) {
            const cid = typeof row?.conversation_id === "string" ? row.conversation_id.trim() : "";
            if (!cid) continue;
            const entry = upsert(cid);
            const dbTitle = typeof row.title === "string" ? row.title.trim() : "";
            if (dbTitle) {
              entry.title = dbTitle;
              entry.titleSource = "summary_db";
            }
            const parentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
            if (parentId && parentId !== cid) {
              entry.parent_session_id = parentId;
              entry.parentSource = "summary_db";
            }
            const agentName = typeof row.agent_name === "string" ? row.agent_name.trim() : "";
            if (parentId && agentName) entry.agent_nickname = agentName;
          }
        }
      }
    } catch {
      summariesReadable = false;
    } finally {
      if (snapshot) {
        try { snapshot.cleanup(); } catch { /* ignore cleanup failure */ }
      }
    }
  }

  const annotationsDir = path.join(root, "annotations");
  let dirents = [];
  try {
    dirents = await fs.promises.readdir(annotationsDir, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (err) {
    if (err?.code !== "ENOENT") annotationsDirReadable = false;
  }
  const ownTitleIds = new Set();
  const openFlags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NONBLOCK || 0);
  for (const dirent of dirents) {
    if (!dirent.name.endsWith(".pbtxt")) continue;
    if (!dirent.isFile() && !dirent.isSymbolicLink()) continue;
    const cid = dirent.name.slice(0, -6);
    if (!cid) continue;
    const filePath = path.join(annotationsDir, dirent.name);
    let text;
    let handle = null;
    let oversized = false;
    try {
      handle = await fs.promises.open(filePath, openFlags);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_ANNOTATION_PBTXT_BYTES) continue;
      const chunks = [];
      let totalBytes = 0;
      const chunkSize = Math.min(64 * 1024, Math.max(4096, (stat.size || 0) + 1));
      const buf = Buffer.allocUnsafe(chunkSize);
      while (true) {
        const toRead = Math.min(buf.length, MAX_ANNOTATION_PBTXT_BYTES + 1 - totalBytes);
        if (toRead <= 0) { oversized = true; break; }
        const { bytesRead } = await handle.read(buf, 0, toRead, null);
        if (!bytesRead) break;
        totalBytes += bytesRead;
        if (totalBytes > MAX_ANNOTATION_PBTXT_BYTES) {
          oversized = true;
          break;
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      if (oversized) continue;
      text = Buffer.concat(chunks, totalBytes).toString("utf8");
    } catch (err) {
      if (err?.code !== "EISDIR") unreadableAnnotationIds.add(cid);
      continue;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
    const parsed = parseAnnotationPbtxt(text);
    if (parsed.title) {
      const ownEntry = upsert(cid);
      ownEntry.title = parsed.title;
      ownEntry.titleSource = "own_annotation";
      ownTitleIds.add(cid);
    }
    for (const { id: sqId, title: sqTitle } of parsed.sideQuestions) {
      if (!sqId || sqId === cid) continue;
      const sq = upsert(sqId);
      sq.sideQuestionParentIds.add(cid);
      if (sqTitle && !ownTitleIds.has(sqId) && !sq.title) {
        sq.title = sqTitle;
        sq.titleSource = "parent_annotation";
      }
      if (!sq.parent_session_id) {
        sq.parent_session_id = cid;
        sq.parentSource = "parent_annotation";
      }
      if (sq.parent_session_id === cid) {
        sq.agent_nickname = null;
        sq.agent_role = null;
      }
    }
  }
  const annotationsReadable = annotationsDirReadable && unreadableAnnotationIds.size === 0;
  return {
    byId,
    readable: summariesReadable && annotationsReadable,
    summariesReadable,
    annotationsReadable,
    annotationsDirReadable,
    unreadableAnnotationIds,
  };
}

async function loadAntigravityMetadata(files) {
  const rootVariantPairs = new Map();
  for (const file of files || []) {
    let variant;
    try {
      ({ variant } = identity(file));
    } catch {
      continue;
    }
    const root = antigravityRootForFile(file);
    if (!root) continue;
    const pairKey = `${variant}\0${root}`;
    if (!rootVariantPairs.has(pairKey)) rootVariantPairs.set(pairKey, { root, variant });
  }
  const rootCache = new Map();
  const byKey = new Map();
  const unreadableVariants = new Set();
  const unreadableSummaryVariants = new Set();
  const unreadableAnnotationVariants = new Set();
  const unreadableAnnotationDirVariants = new Set();
  const unreadableAnnotationKeys = new Set();
  for (const { root, variant } of rootVariantPairs.values()) {
    let rootData = rootCache.get(root);
    if (!rootData) {
      rootData = await loadAntigravityMetadataForRoot(root);
      rootCache.set(root, rootData);
    }
    if (!rootData.summariesReadable) unreadableSummaryVariants.add(variant);
    if (!rootData.annotationsReadable) unreadableAnnotationVariants.add(variant);
    if (!rootData.annotationsDirReadable) unreadableAnnotationDirVariants.add(variant);
    for (const cid of rootData.unreadableAnnotationIds || []) {
      unreadableAnnotationKeys.add(`${variant}:${cid}`);
    }
    if (!rootData.readable) unreadableVariants.add(variant);
    for (const [id, meta] of rootData.byId) {
      const fullKey = `${variant}:${id}`;
      const prev = byKey.get(fullKey);
      if (!prev) {
        byKey.set(fullKey, {
          ...meta,
          sideQuestionParentIds: new Set(meta.sideQuestionParentIds || []),
        });
      } else {
        for (const pid of meta.sideQuestionParentIds || []) {
          prev.sideQuestionParentIds.add(pid);
        }
        if (meta.title && !prev.title) {
          prev.title = meta.title;
          prev.titleSource = meta.titleSource || null;
        }
        if (meta.parent_session_id && !prev.parent_session_id) {
          prev.parent_session_id = meta.parent_session_id;
          prev.parentSource = meta.parentSource || null;
        }
        if (meta.agent_nickname && !prev.agent_nickname) prev.agent_nickname = meta.agent_nickname;
        if (meta.agent_role && !prev.agent_role) prev.agent_role = meta.agent_role;
        if (prev.parent_session_id && prev.sideQuestionParentIds.has(prev.parent_session_id)) {
          prev.agent_nickname = null;
          prev.agent_role = null;
        }
      }
    }
  }
  return {
    byKey,
    unreadableVariants,
    unreadableSummaryVariants,
    unreadableAnnotationVariants,
    unreadableAnnotationDirVariants,
    unreadableAnnotationKeys,
  };
}

function antigravityDirectoryKey(file) {
  const db = resolveAntigravityDbPath(file);
  return antigravityDependencyKey(file.endsWith(".db") ? path.dirname(db) : path.join(path.dirname(path.dirname(db)), "brain"));
}

async function discoverAntigravitySessions(roots, incomplete, knownFiles = null) {
  const known = knownFiles instanceof Set ? knownFiles : new Set(knownFiles || []);
  const found = [];
  for (const root of roots) {
    const tracked = new Set();
    for (const brain of resolveAntigravityBrainDirs(root)) {
      for (const dir of [brain, path.join(path.dirname(brain), "conversations")]) {
        if (known.has(antigravityDependencyKey(dir))) tracked.add(path.join(dir, ".tracked"));
      }
    }
    const inventory = await listAntigravityTranscriptsWithStatus(root, tracked);
    // Hourly accounting uses a stable logical transcript path for all three
    // representations. Sessions must fingerprint the physical file instead.
    for (const file of inventory.files) {
      try {
        const transcript = await findAntigravityTranscript(file);
        const physical = transcript?.path || resolveAntigravityDbPath(file);
        if (!physical || !fs.existsSync(physical)) throw new Error("Source disappeared");
        found.push(physical);
      } catch {
        inventory.complete = false;
      }
    }
    if (!inventory.complete) incomplete.push({ path: root, error: "ANTIGRAVITY_INVENTORY_INCOMPLETE" });
  }
  return [...new Set(found)].sort();
}

async function readAntigravitySessions(files, { requiredDatabases = [], yieldEvery = 8, metadataIndex = null } = {}) {
  const rows = [];
  const seen = new Set();
  const required = new Set(requiredDatabases);
  const defaultModelCache = new Map();
  const cliLastConversationsCache = new Map();
  const metadata = metadataIndex || await loadAntigravityMetadata(files);
  let processed = 0;
  for (const file of [...new Set(files)]) {
    if (yieldEvery > 0 && processed > 0 && processed % yieldEvery === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    processed += 1;
    const { variant, id } = identity(file);
    const key = `${variant}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const db = resolveAntigravityDbPath(file);
    if ((required.has(db) || required.has(antigravityDependencyKey(db))) && !fs.existsSync(db)) {
      throw new Error("Previously observed Antigravity database is unavailable");
    }
    const native = db && fs.existsSync(db) ? await readAntigravityNativeSession(db) : null;
    const events = [];
    const transcript = file.endsWith(".db") ? null : await fs.promises.readFile(file);
    const result = await parseAntigravityFile({
      filePath: file,
      rawBuffer: transcript,
      applyBuckets: false,
      source: "antigravity",
      preloadedNative: native,
      defaultModelCache,
      onUsage: (event) => events.push(event),
    });
    // A database read failure must retain the previous complete sidecar, rather
    // than replacing reported usage with a text-length estimate.
    if (db && (native || (required.has(db) || required.has(antigravityDependencyKey(db))) || fs.existsSync(db)) && !result.dbReadOk) throw new Error("Antigravity database is unavailable");
    const fallbackDeps = [];
    if (result.usedSettingsDefaultModel) fallbackDeps.push("settings");
    let cwd = native?.cwd || null;
    if (!cwd && variant === "antigravity-cli") {
      fallbackDeps.push("cli_last_conversations");
      const cliRoot = path.dirname(path.dirname(db));
      const cachePath = path.join(cliRoot, "cache", "last_conversations.json");
      let cache = cliLastConversationsCache.get(cachePath);
      if (cache === undefined) {
        try {
          const parsed = JSON.parse(await fs.promises.readFile(cachePath, "utf8"));
          cache = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
        } catch {
          // This optional index only supplies a display path. Its absence,
          // permissions or partial write do not invalidate native token counters.
          cache = null;
        }
        cliLastConversationsCache.set(cachePath, cache);
      }
      if (cache) {
        cwd = Object.keys(cache).find((directory) =>
          (path.posix.isAbsolute(directory) || path.win32.isAbsolute(directory)) && cache[directory] === id) || null;
      }
    }
    const stepTimesMs = Array.isArray(native?.stepTimes)
      ? native.stepTimes.map((t) => Date.parse(t)).filter(Number.isFinite)
      : [];
    const activityTimes = [
      ...events.map((event) => Date.parse(event.timestamp)).filter(Number.isFinite),
      ...stepTimesMs,
    ];
    let turns = 0;
    if (transcript && result.transcriptStats) {
      turns = result.transcriptStats.turns || 0;
      if (Array.isArray(result.transcriptStats.eventTimesMs) && result.transcriptStats.eventTimesMs.length) {
        for (const atMs of result.transcriptStats.eventTimesMs) {
          if (Number.isFinite(atMs)) activityTimes.push(atMs);
        }
      } else {
        if (Number.isFinite(result.transcriptStats.minAtMs)) activityTimes.push(result.transcriptStats.minAtMs);
        if (Number.isFinite(result.transcriptStats.maxAtMs)) activityTimes.push(result.transcriptStats.maxAtMs);
      }
    }
    let activeMs = 0;
    if (!native?.timestampEstimated && activityTimes.length > 1) {
      const orderedTimes = activityTimes.slice().sort((a, b) => a - b);
      for (let i = 1; i < orderedTimes.length; i++) {
        const gap = orderedTimes[i] - orderedTimes[i - 1];
        if (gap > 0 && gap <= IDLE_GAP_MS) activeMs += gap;
      }
    }
    const times = activityTimes.slice();
    if (!times.length) times.push(Date.parse(native?.createdAt) || fs.statSync(file).mtimeMs);
    let startedAt = times[0], endedAt = times[0];
    for (const at of times) {
      startedAt = Math.min(startedAt, at);
      endedAt = Math.max(endedAt, at);
    }
    const tokens = empty(), models = new Map(), buckets = new Map();
    for (const event of events) {
      add(tokens, event);
      const model = models.get(event.model) || { model: event.model, ...empty(), usage_events: 0 };
      add(model, event); model.usage_events++;
      models.set(event.model, model);
      const at = new Date(Math.floor(Date.parse(event.timestamp) / 60_000) * 60_000).toISOString();
      const bucketKey = `${at}|${event.model}`;
      const bucket = buckets.get(bucketKey) || { timestamp: at, model: event.model, ...empty() };
      add(bucket, event); buckets.set(bucketKey, bucket);
    }
    const meta = metadata?.byKey?.get(key) || null;
    const reported = events.length > 0 && events.every((event) => event.usage_precision === "reported");
    const row = {
      identity: key, files: [...new Set([file, db, db && `${db}-wal`].filter(Boolean))],
      session_id: id, antigravity_variant: variant,
      title: meta?.title || null,
      parent_session_id: meta?.parent_session_id || null,
      agent_nickname: meta?.agent_nickname || null,
      agent_role: meta?.agent_role || null,
      project_ref: cwd, tokens, model_usage: [...models.values()],
      ...(events.length ? { usage_buckets: [...buckets.values()] } : {}),
      model: models.size > 1 ? "mixed" : [...models.keys()][0] || "unknown",
      started_at: new Date(startedAt).toISOString(), ended_at: new Date(endedAt).toISOString(),
      // Active duration accumulates gaps <= IDLE_GAP_MS across observed step/event timestamps.
      active_ms: activeMs, turns, edit_turns: 0, retry_turns: 0, subagent_calls: 0,
      usage_events: events.length, model_calls: events.length,
      usage_precision: !events.length ? "unavailable" : reported ? "reported"
        : events.some((event) => event.usage_precision === "reported") ? "mixed" : "estimated",
      usage_is_incomplete: !reported, cost_source: "model_pricing",
      provenance: { source: "local-session-metadata", confidence: reported ? "observed" : "partial",
        content_retained: false, retry_confidence: "unavailable", timing: native?.timestampEstimated ? "estimated" : "observed" },
    };
    Object.defineProperty(row, "_source_file", { value: file, enumerable: false });
    Object.defineProperty(row, "_fallback_deps", { value: fallbackDeps, enumerable: false });
    rows.push(row);
  }
  return rows;
}

module.exports = { antigravityDependencyKey, antigravityDirectoryKey, antigravityMetadataDependencies, antigravitySessionIdentityKey, discoverAntigravitySessions, antigravityPerSessionDependencies, antigravitySessionDependencies, loadAntigravityMetadata, parseAnnotationPbtxt, readAntigravitySessions };
