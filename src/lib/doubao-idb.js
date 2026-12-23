// Doubao desktop — IndexedDB leveldb reader for the client-reported
// context-window usage records (exact per-call input tokens).
//
// The Doubao desktop app runs on a Chromium fork whose agent-mode UI keeps a
// redux store ("default-chat-im-protocol-store") inside IndexedDB. Every
// agent reply message carries `extra.ext.context_window_usage`: the exact
// input breakdown — `{"system_prompt":N,"messages":N,"skills":N,"tools":N}`
// — of the model call that produced it. One user round maps to many model
// calls (the agent loop), and the figure is overwritten call by call, but
// every intermediate state survives twice in the leveldb:
//   • as the IndexedDB record itself (key `;im-sdk:user:<uid>:…`), and
//   • in an im-sdk write journal: 0x0a + varint(len) + protobuf
//     { 1: idb-key, 2: idb-value } under sequence-numbered keys.
// Each distinct figure per message is one model call, so a full harvest
// yields the exact input side of every call. No output-token ledger exists
// anywhere on disk.
//
// This module only decodes and harvests; callers (rollout.js) own cursors,
// dedup, aggregation, and billing. Pure decode chain, bottom to top:
//   leveldb WAL/SSTable → write batch → IDB value or im-sdk journal entry →
//   Blink SSV envelope (optional Doubao snappy wrapper ff 11 02) →
//   V8 ValueSerializer stream → redux state → mainTaskDataMap.

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// ── snappy block/stream decompression (spec port, no dependencies) ─────────

function readVarintFrom(buf, pos) {
  let result = 0;
  let shift = 0;
  let p = pos;
  while (p < buf.length) {
    const b = buf[p++];
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return [result, p];
}

function snappyUncompress(input) {
  const [uncompressedLen, headerEnd] = readVarintFrom(input, 0);
  const out = Buffer.allocUnsafe(uncompressedLen);
  let op = 0;
  let ip = headerEnd;
  const len = input.length;
  while (ip < len) {
    const tag = input[ip++];
    const type = tag & 3;
    if (type === 0) {
      // literal: length in the tag (60..63 mean 1..4 extra little-endian bytes)
      let literalLen = tag >> 2;
      if (literalLen >= 60) {
        const extra = literalLen - 59;
        literalLen = 0;
        for (let i = 0; i < extra; i++) literalLen += input[ip + i] * 2 ** (8 * i);
        ip += extra;
      }
      literalLen += 1;
      input.copy(out, op, ip, ip + literalLen);
      ip += literalLen;
      op += literalLen;
    } else {
      let copyLen;
      let offset;
      if (type === 1) {
        copyLen = 4 + ((tag >> 2) & 7);
        offset = ((tag >> 5) << 8) | input[ip];
        ip += 1;
      } else if (type === 2) {
        copyLen = (tag >> 2) + 1;
        offset = input[ip] | (input[ip + 1] << 8);
        ip += 2;
      } else {
        copyLen = (tag >> 2) + 1;
        offset = input[ip] | (input[ip + 1] << 8) | (input[ip + 2] << 16) | (input[ip + 3] << 24);
        ip += 4;
      }
      if (offset <= 0 || offset > op) throw new Error(`snappy: bad offset ${offset}`);
      const from = op - offset;
      for (let i = 0; i < copyLen; i++) out[op + i] = out[from + i];
      op += copyLen;
    }
  }
  if (op !== uncompressedLen) throw new Error(`snappy: wrote ${op}, expected ${uncompressedLen}`);
  return out;
}

// ── leveldb write-ahead log (.log) ─────────────────────────────────────────

const LEVELDB_BLOCK_SIZE = 32768;

// Walk the WAL's 32 KiB blocks and emit complete logical records (headers:
// crc(4) + len(2) + type(1); types 1=full 2=first 3=middle 4=last). Returns
// the byte offset after the last COMPLETE record, so a torn tail (crash or
// mid-write scan) is retried on the next run.
function parseLevelDbLogChunk(buffer, onRecord, startOffset = 0) {
  let pos = 0;
  let fragments = [];
  let recordStart = null;
  let consumed = 0;
  while (pos + 7 <= buffer.length) {
    const blockOffset = (startOffset + pos) % LEVELDB_BLOCK_SIZE;
    if (LEVELDB_BLOCK_SIZE - blockOffset < 7) {
      pos += LEVELDB_BLOCK_SIZE - blockOffset;
      continue;
    }
    const length = buffer.readUInt16LE(pos + 4);
    const type = buffer[pos + 6];
    if (length === 0 && type === 0) {
      pos += LEVELDB_BLOCK_SIZE - blockOffset;
      continue;
    }
    const end = pos + 7 + length;
    if (end > buffer.length) break;
    const data = buffer.subarray(pos + 7, end);
    if (type === 1) {
      onRecord(data, { start: startOffset + pos, end: startOffset + end });
      fragments = [];
      recordStart = null;
      consumed = end;
    } else if (type === 2) {
      recordStart = startOffset + pos;
      fragments = [data];
    } else if (type === 3) {
      if (recordStart === null) recordStart = startOffset + pos;
      fragments.push(data);
    } else if (type === 4) {
      if (recordStart === null) recordStart = startOffset + pos;
      fragments.push(data);
      onRecord(Buffer.concat(fragments), {
        start: recordStart,
        end: startOffset + end,
      });
      fragments = [];
      recordStart = null;
      consumed = end;
    }
    pos = end;
  }
  return consumed;
}

// Write batch: sequence(8) + count(4) + entries. kTypeValue (0x01) entries
// carry varint-prefixed key + value; we only ever need the values.
function* writeBatchValues(record) {
  if (!record || record.length < 12) return;
  const count = record.readUInt32LE(8);
  let p = 12;
  for (let e = 0; e < count && p < record.length; e++) {
    const type = record[p++];
    if (p > record.length) return;
    const [keyLen, keyEnd] = readVarintFrom(record, p);
    p = keyEnd + keyLen;
    if (p > record.length) return;
    if (type === 0) continue; // kTypeDeletion: consume the key, no value
    if (type !== 1) continue;
    const [valueLen, valueStart] = readVarintFrom(record, p);
    if (valueStart > record.length) return;
    p = valueStart + valueLen;
    if (p > record.length) return;
    yield record.subarray(valueStart, valueStart + valueLen);
  }
}

// ── leveldb SSTable (.ldb) ─────────────────────────────────────────────────

const LEVELDB_SSTABLE_MAGIC = 0xdb4775248b80fb57n;

function readSstableBlock(file, offset, size) {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(size) ||
    offset < 0 ||
    size < 0 ||
    offset + size + 5 > file.length
  ) {
    throw invalidSstableError("SSTable block handle out of range");
  }
  const raw = file.subarray(offset, offset + size + 5);
  const type = raw[size];
  const data = raw.subarray(0, size);
  if (type === 0) return data; // no compression
  if (type === 1) {
    try {
      return snappyUncompress(data);
    } catch (err) {
      throw invalidSstableError(
        `SSTable block decompression failed: ${err && err.message ? err.message : String(err)}`,
      );
    }
  }
  throw invalidSstableError(`SSTable block has unsupported compression type ${type}`);
}

function readSstableBlockVarint(block, pos, limit) {
  let result = 0;
  let shift = 0;
  for (let p = pos; p < limit && p < pos + 5; p += 1) {
    const b = block[p];
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [result, p + 1];
    shift += 7;
  }
  throw invalidSstableError("SSTable block entry has an invalid varint");
}

// Data blocks use the restart-point format: entries of
// (shared varint, non-shared varint, value len varint, key delta, value).
function* sstableBlockEntries(block) {
  if (block.length < 4) throw invalidSstableError("SSTable block is too short");
  const restartCount = block.readUInt32LE(block.length - 4);
  if (restartCount === 0) throw invalidSstableError("SSTable block has no restart points");
  if (restartCount > Math.floor((block.length - 4) / 4)) {
    throw invalidSstableError("SSTable block restart count exceeds block size");
  }
  const restartsStart = block.length - 4 - restartCount * 4;
  const restartOffsets = new Set();
  let prevRestart = -1;
  for (let i = 0; i < restartCount; i += 1) {
    const offset = block.readUInt32LE(restartsStart + i * 4);
    if (offset > restartsStart) {
      throw invalidSstableError("SSTable block restart offset exceeds block data");
    }
    if (offset === restartsStart && restartsStart > 0) {
      throw invalidSstableError("SSTable block restart offset points past the entries");
    }
    if (i === 0 && offset !== 0) {
      throw invalidSstableError("SSTable block first restart offset is not zero");
    }
    if (offset <= prevRestart) {
      throw invalidSstableError("SSTable block restart offsets are not increasing");
    }
    restartOffsets.add(offset);
    prevRestart = offset;
  }
  let pos = 0;
  let prevKey = Buffer.alloc(0);
  const seenEntryStarts = new Set();
  while (pos < restartsStart) {
    const start = pos;
    seenEntryStarts.add(start);
    let p = pos;
    let shared;
    let nonShared;
    let valueLen;
    [shared, p] = readSstableBlockVarint(block, p, restartsStart);
    [nonShared, p] = readSstableBlockVarint(block, p, restartsStart);
    [valueLen, p] = readSstableBlockVarint(block, p, restartsStart);
    if (shared > prevKey.length) {
      throw invalidSstableError("SSTable block entry shared prefix exceeds previous key");
    }
    if (restartOffsets.has(start) && shared !== 0) {
      throw invalidSstableError("SSTable block restart entry has a shared prefix");
    }
    if (nonShared > 1000000 || valueLen > 100000000) {
      throw invalidSstableError("SSTable block entry is too large");
    }
    if (p + nonShared + valueLen > restartsStart) {
      throw invalidSstableError("SSTable block entry exceeds block data");
    }
    const key = Buffer.concat([prevKey.subarray(0, shared), block.subarray(p, p + nonShared)]);
    p += nonShared;
    const value = block.subarray(p, p + valueLen);
    prevKey = key;
    yield value;
    pos = p + valueLen;
    if (pos <= start) throw invalidSstableError("SSTable block entry did not advance");
  }
  if (pos !== restartsStart) {
    throw invalidSstableError("SSTable block entries do not match restart table");
  }
  for (const offset of restartOffsets) {
    if (restartsStart > 0 && !seenEntryStarts.has(offset)) {
      throw invalidSstableError("SSTable block restart offset does not point to an entry");
    }
  }
}

function invalidSstableError(message) {
  const err = new Error(message);
  err.code = "INVALID_SSTABLE";
  return err;
}

function* sstableValues(fileBuf) {
  if (fileBuf.length < 53) throw invalidSstableError("SSTable file is too short");
  const footer = fileBuf.subarray(fileBuf.length - 48);
  if (footer.readBigUInt64LE(40) !== LEVELDB_SSTABLE_MAGIC) {
    throw invalidSstableError("SSTable footer magic mismatch");
  }
  let p = 0;
  let [metaOffset, p1] = readVarintFrom(footer, p);
  let [metaSize, p2] = readVarintFrom(footer, p1);
  let [indexOffset, p3] = readVarintFrom(footer, p2);
  let [indexSize] = readVarintFrom(footer, p3);
  void metaOffset;
  void metaSize;
  const indexBlock = readSstableBlock(fileBuf, indexOffset, indexSize);
  for (const value of sstableBlockEntries(indexBlock)) {
    let [dataOffset, q] = readVarintFrom(value, 0);
    let [dataSize] = readVarintFrom(value, q);
    const dataBlock = readSstableBlock(fileBuf, dataOffset, dataSize);
    yield* sstableBlockEntries(dataBlock);
  }
}

// ── im-sdk write journal (protobuf) ────────────────────────────────────────

// value = 0x0a + varint(payloadLen) + protobuf { 1: wrapped idb key, 2: idb value }
function imSdkJournalValue(buf) {
  if (buf[0] !== 0x0a) return null;
  const [payloadLen, payloadStart] = readVarintFrom(buf, 1);
  if (payloadStart + payloadLen > buf.length) return null;
  let p = payloadStart;
  const end = payloadStart + payloadLen;
  while (p < end) {
    const [tag, tagEnd] = readVarintFrom(buf, p);
    const fieldNum = tag >> 3;
    const wireType = tag & 7;
    if (wireType === 2) {
      const [len, lenEnd] = readVarintFrom(buf, tagEnd);
      if (lenEnd + len > end) return null;
      if (fieldNum === 2) return buf.subarray(lenEnd, lenEnd + len);
      p = lenEnd + len;
    } else if (wireType === 0) {
      const [, lenEnd] = readVarintFrom(buf, tagEnd);
      p = lenEnd;
    } else {
      return null;
    }
  }
  return null;
}

// ── Chromium IndexedDB value → V8 ValueSerializer decode ───────────────────

class V8ValueReader {
  constructor(buf, pos) {
    this.buf = buf;
    this.pos = pos;
    this.ids = [];
    this.nextId = 0;
  }

  readVarint() {
    let v = 0;
    let shift = 0;
    while (this.pos < this.buf.length) {
      const b = this.buf[this.pos++];
      v += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return v;
  }

  readZigZag() {
    const n = this.readVarint();
    return (n % 2 === 1 ? -(n + 1) : n) / 2;
  }

  readDouble() {
    const v = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return v;
  }

  readRaw(n) {
    const v = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }

  readOneByteString() {
    return this.readRaw(this.readVarint()).toString("latin1");
  }

  readTwoByteString() {
    const byteLen = this.readVarint(); // byte length, not code-unit count
    return this.readRaw(byteLen).toString("utf16le");
  }

  readUtf8String() {
    return this.readRaw(this.readVarint()).toString("utf8");
  }

  readValue() {
    if (this.pos >= this.buf.length) throw new Error("V8 stream overrun");
    const tag = this.buf[this.pos++];
    switch (tag) {
      case 0x5f: return undefined; // '_' undefined
      case 0x30: return null; // '0' null
      case 0x54: return true; // 'T' true
      case 0x46: return false; // 'F' false
      case 0x2d: return undefined; // '-' the hole
      case 0x49: return this.readZigZag(); // 'I' int32 (zigzag varint)
      case 0x55: return this.readVarint(); // 'U' uint32
      case 0x4e: return this.readDouble(); // 'N' double
      case 0x22: return this.readOneByteString(); // '"' one-byte string
      case 0x63: return this.readTwoByteString(); // 'c' two-byte string
      case 0x53: return this.readUtf8String(); // 'S' utf8 string
      case 0x6f: return this.readJSObject(); // 'o'
      case 0x61: return this.readSparseArray(); // 'a'
      case 0x41: return this.readDenseArray(); // 'A'
      case 0x3b: return this.readJSMap(); // ';'
      case 0x27: return this.readJSSet(); // "'"
      case 0x44: { // 'D' date
        const id = this.nextId++;
        const d = new Date(this.readDouble());
        this.ids[id] = d;
        return d;
      }
      case 0x5e: { // '^' object reference
        const id = this.readVarint();
        if (this.ids[id] === undefined) throw new Error(`bad object reference ${id}`);
        return this.ids[id];
      }
      case 0x73: return this.readUtf8String(); // 's' string object
      case 0x6e: return this.readDouble(); // 'n' number object
      case 0x42: { // 'B' array buffer
        const id = this.nextId++;
        const len = this.readVarint();
        this.ids[id] = this.readRaw(len);
        return this.ids[id];
      }
      case 0x3f: { // '?' verify object count
        this.readVarint();
        return this.readValue();
      }
      case 0x00: return this.readValue(); // padding
      default:
        throw new Error(`unhandled V8 tag 0x${tag.toString(16)}`);
    }
  }

  readJSObject() {
    const id = this.nextId++;
    const obj = {};
    this.ids[id] = obj;
    while (this.pos < this.buf.length) {
      if (this.buf[this.pos] === 0x7b) {
        this.pos++;
        this.readVarint(); // numProperties
        return obj;
      }
      const key = this.readValue();
      const value = this.readValue();
      obj[key] = value;
    }
    throw new Error("object not terminated");
  }

  readSparseArray() {
    const id = this.nextId++;
    const arr = [];
    this.ids[id] = arr;
    this.readVarint(); // length up front
    while (this.pos < this.buf.length) {
      if (this.buf[this.pos] === 0x40) {
        this.pos++;
        this.readVarint(); // numProperties
        this.readVarint(); // length
        return arr;
      }
      const key = this.readValue();
      arr[key] = this.readValue();
    }
    throw new Error("sparse array not terminated");
  }

  readDenseArray() {
    const id = this.nextId++;
    const len = this.readVarint();
    const arr = new Array(len);
    this.ids[id] = arr;
    for (let i = 0; i < len; i++) arr[i] = this.readValue();
    while (this.pos < this.buf.length) {
      if (this.buf[this.pos] === 0x24) {
        this.pos++;
        this.readVarint(); // numProperties
        this.readVarint(); // length
        return arr;
      }
      const key = this.readValue();
      arr[key] = this.readValue();
    }
    throw new Error("dense array not terminated");
  }

  readJSMap() {
    const id = this.nextId++;
    const map = new Map();
    this.ids[id] = map;
    while (this.pos < this.buf.length) {
      if (this.buf[this.pos] === 0x3a) {
        this.pos++;
        this.readVarint(); // length
        return map;
      }
      map.set(this.readValue(), this.readValue());
    }
    throw new Error("map not terminated");
  }

  readJSSet() {
    const id = this.nextId++;
    const set = new Set();
    this.ids[id] = set;
    while (this.pos < this.buf.length) {
      if (this.buf[this.pos] === 0x2c) {
        this.pos++;
        this.readVarint(); // length
        return set;
      }
      set.add(this.readValue());
    }
    throw new Error("set not terminated");
  }
}

// IDB value: varint(version) + Blink SerializedScriptValue bits. The Doubao
// fork wraps larger values with snappy: ff 11 02 <snappy stream>. The SSV
// itself: ff <version> [fe + 12-byte trailer offset] ff <V8 version> <V8 data>.
function decodeIdbValue(valueBuf) {
  let p = 0;
  while (p < valueBuf.length && valueBuf[p] & 0x80) p++;
  p++;
  let bits = valueBuf.subarray(p);
  if (bits[0] === 0xff && bits[1] === 0x11 && bits[2] === 0x02) {
    bits = snappyUncompress(bits.subarray(3));
  }
  if (bits[0] !== 0xff) throw new Error("not an SSV value");
  let q = 1;
  [, q] = readVarintFrom(bits, q);
  if (bits[q] === 0xfe) q += 13; // trailer offset (v17+): fe + 12 bytes
  if (bits[q] !== 0xff) throw new Error("no V8 envelope");
  q++;
  [, q] = readVarintFrom(bits, q);
  return new V8ValueReader(bits, q).readValue();
}

// ── usage event harvest ────────────────────────────────────────────────────

const DOUBAO_IDB_STORE_NAMES = [
  "chrome_doubao-general-agent-cot_0.indexeddb.leveldb",
  "chrome_doubao-launcher_0.indexeddb.leveldb",
  "chrome_doubao-text-picker_0.indexeddb.leveldb",
  // Main chat window's active general-task state. LevelDB compaction keeps
  // only the latest snapshot per key here, so it mostly yields the live call.
  "chrome_doubao-chat_0.indexeddb.leveldb",
];

function resolveDoubaoIndexedDbRoot(env = process.env) {
  const override = env && env.TOKENTRACKER_DOUBAO_INDEXEDDB;
  if (typeof override === "string" && override.trim()) return override.trim();
  const localAppData =
    (env && typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) ||
    (process.platform === "win32" ? path.join(os.homedir(), "AppData", "Local") : null);
  if (!localAppData) return null;
  return path.join(localAppData, "Doubao", "User Data", "Default", "IndexedDB");
}

function resolveDoubaoIdbStoreDiscovery(env = process.env) {
  const root = resolveDoubaoIndexedDbRoot(env);
  const result = { dirs: [], errors: [] };
  if (!root) return result;
  for (const name of DOUBAO_IDB_STORE_NAMES) {
    const dir = path.join(root, name);
    try {
      const stat = fs.statSync(dir);
      if (stat.isDirectory()) {
        result.dirs.push(dir);
      } else {
        const err = new Error("Doubao IndexedDB store path is not a directory");
        err.code = "ENOTDIR";
        result.errors.push({
          scope: "discovery",
          path: dir,
          code: err.code,
          message: err.message,
        });
      }
    } catch (err) {
      const code = err && typeof err.code === "string" ? err.code : null;
      // Missing optional stores are normal: the desktop app creates them lazily.
      if (code === "ENOENT") continue;
      result.errors.push({
        scope: "discovery",
        path: dir,
        code,
        message: err && err.message ? String(err.message) : String(err),
      });
    }
  }
  return result;
}

function resolveDoubaoIdbStoreDirs(env = process.env) {
  return resolveDoubaoIdbStoreDiscovery(env).dirs;
}

function parseContextWindowUsage(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object") {
    const systemPrompt = Number(raw.system_prompt);
    const messages = Number(raw.messages);
    const skills = Number(raw.skills);
    const tools = Number(raw.tools);
    if (![systemPrompt, messages, skills, tools].every(Number.isFinite)) return null;
    return { systemPrompt, messages, skills, tools };
  }
  try {
    return parseContextWindowUsage(JSON.parse(String(raw)));
  } catch {
    return null;
  }
}

// One event per (session, message, usage figure): the message's context
// usage after one model call.
const DOUBAO_MAX_DATE_MS = 8640000000000000;
function collectDoubaoUsageEvents(value, out) {
  if (!value || typeof value !== "object") return;
  const state = value.state;
  const map = state && state.mainTaskDataMap;
  if (!map || typeof map !== "object") return;
  for (const [sessionId, task] of Object.entries(map)) {
    if (!task || typeof task !== "object") continue;
    const received = task.receivedMessages;
    if (!received || typeof received !== "object") continue;
    for (const [messageId, message] of Object.entries(received)) {
      if (!message || typeof message !== "object") continue;
      const extra = message.extra;
      const ext = extra && extra.ext;
      if (!ext || typeof ext !== "object") continue;
      const usage = parseContextWindowUsage(ext.context_window_usage);
      if (!usage) continue;
      const localInfo = extra.local_info && typeof extra.local_info === "object" ? extra.local_info : {};
      const round = Number(ext.user_question_round);
      const createTime = Number(extra.create_time ?? localInfo.create_time ?? message.create_time);
      out.push({
        sessionId,
        messageId,
        conversationId:
          (typeof message.conversationId === "string" && message.conversationId) ||
          (typeof ext.conversation_id === "string" && ext.conversation_id) ||
          null,
        round: Number.isFinite(round) ? round : null,
        createTimeMs:
          Number.isFinite(createTime) && createTime > 0 && createTime <= DOUBAO_MAX_DATE_MS
            ? createTime
            : null,
        agentName: typeof ext.agent_name === "string" ? ext.agent_name : null,
        modelId: typeof ext.model_id === "string" ? ext.model_id : null,
        usage,
      });
    }
  }
}

// Decode one raw leveldb value — an IndexedDB record or an im-sdk journal
// entry — into usage events. Non-decoding values (index records, metadata,
// other databases) yield nothing.
function doubaoValueUsageEvents(valueBuf, out) {
  if (!valueBuf || valueBuf.length < 200) return;
  let idbValue = valueBuf;
  if (valueBuf[0] === 0x0a) {
    const inner = imSdkJournalValue(valueBuf);
    // Version 10 direct IDB values also start with 0x0a; only switch to the
    // journal decoder when it actually yields an envelope.
    if (inner) idbValue = inner;
  }
  let decoded;
  try {
    decoded = decodeIdbValue(idbValue);
  } catch {
    return;
  }
  collectDoubaoUsageEvents(decoded, out);
}

function usageSignature(usage) {
  return `${usage.systemPrompt},${usage.messages},${usage.skills},${usage.tools}`;
}

// Scan one store directory without mutating `filesState`. Each returned
// descriptor lists the events still to be processed together with the
// checkpoint cursor before and after each event, so the caller can stop a file
// at its first deferred event and resume exactly there on the next sync.
// `harvestDoubaoIdbStore` below is the eager wrapper used by the audit tool
// and tests.
function scanDoubaoIdbStore(storeDir, filesState, nowMs, options = {}) {
  const descriptors = [];
  const state = filesState && typeof filesState === "object" ? filesState : {};
  const diagnostics = Array.isArray(options && options.diagnostics) ? options.diagnostics : null;
  const onError = options && typeof options.onError === "function" ? options.onError : null;
  const recordError = (scope, targetPath, err) => {
    const entry = {
      scope,
      path: targetPath,
      code: err && typeof err.code === "string" ? err.code : null,
      message: err && err.message ? String(err.message) : String(err),
    };
    if (diagnostics) diagnostics.push(entry);
    if (onError) onError(entry);
  };
  let names;
  try {
    names = fs.readdirSync(storeDir);
  } catch (err) {
    recordError("store", storeDir, err);
    return descriptors;
  }
  for (const name of names) {
    if (!name.endsWith(".log") && !name.endsWith(".ldb")) continue;
    const filePath = path.join(storeDir, name);
    const isSstable = name.endsWith(".ldb");
    const prev = state[filePath] && typeof state[filePath] === "object" ? state[filePath] : null;
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
      // fstat the opened descriptor so the size and bytes come from the same
      // file identity (no path-based TOCTOU between stat and read).
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        recordError("file", filePath, new Error("not a regular file"));
        continue;
      }
      if (isSstable) {
        const prevSameSize = prev && prev.size === stat.size;
        const prevHasCursor =
          prevSameSize &&
          (Number.isInteger(prev.valueIndex) || Number.isInteger(prev.eventIndex));
        if (prevSameSize && !prevHasCursor) continue;
        const buf = fs.readFileSync(fd);
        // Structural validation still walks the whole table; usage decoding is
        // deferred until the resume cursor so a retry does not re-deserialize
        // thousands of already-consumed values before reaching the first new
        // one.
        const values = [];
        for (const value of sstableValues(buf)) values.push(value);
        let startValue = 0;
        let startEvent = 0;
        if (prevHasCursor) {
          startValue = Number.isInteger(prev.valueIndex) ? Math.max(0, prev.valueIndex) : 0;
          startEvent = Number.isInteger(prev.eventIndex) ? Math.max(0, prev.eventIndex) : 0;
          if (startValue > values.length) {
            startValue = values.length;
            startEvent = 0;
          }
        }
        const valueEventsAt = (valueIndex) => {
          const events = [];
          doubaoValueUsageEvents(values[valueIndex], events);
          return events;
        };
        const makeCursor = (valueIndex, eventIndex) => {
          if (valueIndex >= values.length) {
            return { size: stat.size, lastSeenAt: nowMs };
          }
          const cursor = { size: stat.size, valueIndex, lastSeenAt: nowMs };
          if (eventIndex > 0) cursor.eventIndex = eventIndex;
          return cursor;
        };
        const events = [];
        let progressCursor = prev || undefined;
        for (let valueIndex = startValue; valueIndex < values.length; valueIndex += 1) {
          const eventList = valueEventsAt(valueIndex);
          const fromEvent = valueIndex === startValue ? startEvent : 0;
          if (fromEvent >= eventList.length) {
            progressCursor = makeCursor(valueIndex + 1, 0);
            continue;
          }
          for (let j = fromEvent; j < eventList.length; j += 1) {
            const cursorBefore = progressCursor;
            const cursorAfter =
              j + 1 < eventList.length
                ? makeCursor(valueIndex, j + 1)
                : makeCursor(valueIndex + 1, 0);
            events.push({ event: eventList[j], cursorBefore, cursorAfter });
            progressCursor = cursorAfter;
          }
        }
        descriptors.push({
          filePath,
          events,
          finalState: { size: stat.size, lastSeenAt: nowMs },
        });
        continue;
      }
      let offset =
        prev && Number.isFinite(prev.offset) ? Math.max(0, Math.floor(prev.offset)) : 0;
      let skipEvents =
        prev && Number.isFinite(prev.skipEvents) ? Math.max(0, Math.floor(prev.skipEvents)) : 0;
      let skipRecordHash =
        skipEvents > 0 && prev && typeof prev.skipRecordHash === "string"
          ? prev.skipRecordHash
          : null;
      let skipPrefixHash =
        skipEvents > 0 && prev && typeof prev.skipPrefixHash === "string"
          ? prev.skipPrefixHash
          : null;
      if (skipEvents > 0 && !skipRecordHash) {
        // A partial checkpoint without a record identity cannot be matched
        // safely; replay through ordinary dedup instead of skipping blindly.
        skipEvents = 0;
        skipPrefixHash = null;
      }
      if (stat.size < offset) {
        offset = 0;
        skipEvents = 0;
        skipRecordHash = null;
        skipPrefixHash = null;
      }
      const makeCursor = (offsetValue, skip, recordHash, prefixHash) => {
        const cursor = { ...(prev || {}), offset: offsetValue, lastSeenAt: nowMs };
        delete cursor.skipEvents;
        delete cursor.skipRecordHash;
        delete cursor.skipPrefixHash;
        if (skip > 0) {
          cursor.skipEvents = skip;
          if (recordHash) cursor.skipRecordHash = recordHash;
          if (prefixHash) cursor.skipPrefixHash = prefixHash;
        }
        return cursor;
      };
      const hashFilePrefix = (length) => {
        const hash = crypto.createHash("sha256");
        if (length <= 0) return hash.digest("hex");
        const scratch = Buffer.allocUnsafe(Math.min(length, 64 * 1024));
        let pos = 0;
        while (pos < length) {
          const want = Math.min(scratch.length, length - pos);
          const read = fs.readSync(fd, scratch, 0, want, pos);
          if (read <= 0) break;
          hash.update(scratch.subarray(0, read));
          pos += read;
        }
        return hash.digest("hex");
      };
      if (stat.size <= offset) {
        const prefixMatches =
          skipEvents <= 0 ||
          (skipPrefixHash !== null
            ? hashFilePrefix(offset) === skipPrefixHash
            : offset === 0);
        if (prefixMatches) {
          descriptors.push({
            filePath,
            events: [],
            finalState: makeCursor(offset, skipEvents, skipRecordHash, skipPrefixHash),
          });
          continue;
        }
        // A replaced WAL can be exactly the old checkpoint offset size. The
        // prefix hash no longer matches, so replay it from byte zero instead
        // of preserving a checkpoint for bytes that no longer exist.
        offset = 0;
        skipEvents = 0;
        skipRecordHash = null;
        skipPrefixHash = null;
      }
      const readRecords = (startOffset) => {
        const length = stat.size - startOffset;
        const buffer = Buffer.allocUnsafe(length);
        const read = fs.readSync(fd, buffer, 0, length, startOffset);
        const chunk = buffer.subarray(0, read);
        const parsed = [];
        let prefixHasher = null;
        let prefixHashedTo = startOffset;
        const prefixHashFor = (byteOffset) => {
          if (!prefixHasher) {
            prefixHasher = crypto.createHash("sha256");
            if (startOffset > 0) {
              const scratch = Buffer.allocUnsafe(Math.min(startOffset, 64 * 1024));
              let pos = 0;
              while (pos < startOffset) {
                const want = Math.min(scratch.length, startOffset - pos);
                const n = fs.readSync(fd, scratch, 0, want, pos);
                if (n <= 0) break;
                prefixHasher.update(scratch.subarray(0, n));
                pos += n;
              }
            }
          }
          if (byteOffset > prefixHashedTo) {
            const from = prefixHashedTo - startOffset;
            const to = Math.min(byteOffset - startOffset, chunk.length);
            if (to > from) prefixHasher.update(chunk.subarray(from, to));
            prefixHashedTo = startOffset + to;
          }
          return prefixHasher.copy().digest("hex");
        };
        const consumed = parseLevelDbLogChunk(
          chunk,
          (record, meta) => {
            const events = [];
            for (const value of writeBatchValues(record)) {
              doubaoValueUsageEvents(value, events);
            }
            const recordStart = meta ? meta.start : startOffset;
            const recordEnd = meta ? meta.end : startOffset;
            const entry = {
              data: record,
              start: recordStart,
              end: recordEnd,
              events,
            };
            if (events.length > 1) entry.prefixHash = prefixHashFor(recordStart);
            parsed.push(entry);
          },
          startOffset,
        );
        return { records: parsed, end: consumed };
      };
      const recordHash = (record) => {
        if (!record.hash) {
          record.hash = crypto.createHash("sha256").update(record.data).digest("hex");
        }
        return record.hash;
      };
      let { records, end } = readRecords(offset);
      let appliedSkip = 0;
      if (skipEvents > 0) {
        const first = records[0];
        const prefixMatches =
          skipPrefixHash !== null
            ? hashFilePrefix(offset) === skipPrefixHash
            : offset === 0;
        if (!first) {
          if (prefixMatches) {
            // A short read of the same WAL prefix is a genuine torn tail.
            // Preserve the partial checkpoint until a complete record can be
            // compared.
            descriptors.push({
              filePath,
              events: [],
              finalState: makeCursor(offset, skipEvents, skipRecordHash, skipPrefixHash),
            });
            continue;
          }
          // The bytes before offset changed, so this is a replaced/truncated
          // WAL rather than a torn tail of the checkpointed file. Replay from
          // byte 0 so complete records before offset are not hidden.
        } else if (
          prefixMatches &&
          first.start === offset &&
          recordHash(first) === skipRecordHash
        ) {
          appliedSkip = skipEvents;
        }
        if (!first || appliedSkip === 0) {
          // The WAL at this offset is no longer the record that produced the
          // partial checkpoint. Replay from a valid WAL boundary instead;
          // ordinary event dedup absorbs anything already accepted.
          if (offset !== 0) {
            ({ records, end } = readRecords(0));
            offset = 0;
          }
          skipEvents = 0;
          skipRecordHash = null;
          skipPrefixHash = null;
        }
      }
      const events = [];
      let progressCursor =
        appliedSkip > 0 ? prev || undefined : prev ? makeCursor(offset, 0) : undefined;
      let pendingSkip = appliedSkip;
      for (const record of records) {
        const recordEvents = record.events;
        let startIdx = 0;
        if (pendingSkip > 0) {
          startIdx = Math.min(pendingSkip, recordEvents.length);
          pendingSkip = 0;
        }
        if (startIdx >= recordEvents.length) {
          progressCursor = makeCursor(record.end, 0);
          continue;
        }
        for (let j = startIdx; j < recordEvents.length; j += 1) {
          const cursorBefore = progressCursor;
          const cursorAfter =
            j + 1 < recordEvents.length
              ? makeCursor(record.start, j + 1, recordHash(record), record.prefixHash)
              : makeCursor(record.end, 0);
          events.push({ event: recordEvents[j], cursorBefore, cursorAfter });
          progressCursor = cursorAfter;
        }
      }
      descriptors.push({
        filePath,
        events,
        finalState: makeCursor(offset + end, 0),
      });
    } catch (err) {
      recordError("file", filePath, err);
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }
  return descriptors;
}

function harvestDoubaoIdbStore(storeDir, filesState, nowMs, options = {}) {
  const events = [];
  const state = filesState && typeof filesState === "object" ? filesState : {};
  const descriptors = scanDoubaoIdbStore(storeDir, state, nowMs, options);
  for (const descriptor of descriptors) {
    for (const item of descriptor.events) events.push(item.event);
    if (descriptor.finalState) state[descriptor.filePath] = descriptor.finalState;
  }
  return events;
}

module.exports = {
  snappyUncompress,
  parseLevelDbLogChunk,
  writeBatchValues,
  sstableValues,
  imSdkJournalValue,
  decodeIdbValue,
  resolveDoubaoIndexedDbRoot,
  resolveDoubaoIdbStoreDiscovery,
  resolveDoubaoIdbStoreDirs,
  scanDoubaoIdbStore,
  harvestDoubaoIdbStore,
  collectDoubaoUsageEvents,
  doubaoValueUsageEvents,
  usageSignature,
  parseContextWindowUsage,
  DOUBAO_IDB_STORE_NAMES,
};
