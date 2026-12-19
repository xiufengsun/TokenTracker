"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { cmdStatus } = require("../src/commands/status");

test("status reports Doubao IndexedDB discovery errors", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-status-doubao-"));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevDoubaoHome = process.env.TOKENTRACKER_DOUBAO_HOME;
  const prevDoubaoIdb = process.env.TOKENTRACKER_DOUBAO_INDEXEDDB;
  const prevWrite = process.stdout.write;
  try {
    process.env.HOME = tmp;
    process.env.USERPROFILE = tmp;
    process.env.TOKENTRACKER_DOUBAO_HOME = path.join(tmp, "doubao-workspace");
    const indexRoot = path.join(tmp, "doubao-indexeddb");
    process.env.TOKENTRACKER_DOUBAO_INDEXEDDB = indexRoot;
    const trackerDir = path.join(tmp, ".tokentracker", "tracker");
    await fs.mkdir(trackerDir, { recursive: true });
    await fs.mkdir(indexRoot, { recursive: true });
    const broken = path.join(indexRoot, "chrome_doubao-launcher_0.indexeddb.leveldb");
    await fs.writeFile(broken, "not a directory", "utf8");

    let out = "";
    process.stdout.write = (chunk, enc, cb) => {
      out += typeof chunk === "string" ? chunk : chunk.toString(enc || "utf8");
      if (typeof cb === "function") cb();
      return true;
    };

    await cmdStatus(["--json"]);
    const status = JSON.parse(out);
    assert.equal(status.providers.doubao.installed, true);
    assert.equal(status.providers.doubao.indexeddb_stores, 0);
    assert.equal(status.providers.doubao.discovery_errors.length, 1);
    assert.equal(status.providers.doubao.discovery_errors[0].scope, "discovery");
    assert.equal(status.providers.doubao.discovery_errors[0].path, broken);
    assert.equal(status.providers.doubao.discovery_errors[0].code, "ENOTDIR");

    out = "";
    await cmdStatus([]);
    assert.match(out, /- Doubao work-task agent: .*1 discovery error/);
    assert.match(out, /chrome_doubao-launcher_0\.indexeddb\.leveldb/);

    out = "";
    await cmdStatus(["--light"]);
    assert.match(
      out,
      /Provider · doubao[^\n]*installed, 0 files, 0 IndexedDB stores, 1 discovery error: [^\n]*chrome_doubao-launcher_0\.indexeddb\.leveldb \(ENOTDIR\)/,
    );
  } finally {
    process.stdout.write = prevWrite;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevDoubaoHome === undefined) delete process.env.TOKENTRACKER_DOUBAO_HOME;
    else process.env.TOKENTRACKER_DOUBAO_HOME = prevDoubaoHome;
    if (prevDoubaoIdb === undefined) delete process.env.TOKENTRACKER_DOUBAO_INDEXEDDB;
    else process.env.TOKENTRACKER_DOUBAO_INDEXEDDB = prevDoubaoIdb;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
