"use strict";

// Regression tests for the round-4 review findings on PR #1244 (#1242).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  parseQoderNewIncremental,
  parseQoderDbIncremental,
  parseDroidIncremental,
  parseClaudeIncremental,
  resolveQoderProjectsDir,
  resolveQoderCnProjectsDir,
} = require("../src/lib/rollout");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tt-1242-r5-"));
}

function denyPaths(t, paths) {
  const denied = new Set(paths);
  const fail = (p) => Object.assign(new Error("EPERM"), { code: "EPERM", path: p });
  const orig = { readFile: fsp.readFile, stat: fsp.stat };
  fsp.readFile = async (p, ...r) => { if (denied.has(p)) throw fail(p); return orig.readFile(p, ...r); };
  fsp.stat = async (p, ...r) => { if (denied.has(p)) throw fail(p); return orig.stat(p, ...r); };
  const restore = () => { fsp.readFile = orig.readFile; fsp.stat = orig.stat; };
  t.after(restore);
  return restore;
}

function makeRepo(root) {
  const repo = path.join(root, "repo");
  const config = path.join(repo, ".git", "config");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, '[remote "origin"]\n\turl = https://github.com/acme/repo.git\n');
  return { repo, config };
}

const projectTotal = (cursors) =>
  Object.values(cursors.projectHourly?.buckets || {}).reduce((a, b) => a + (b.totals.total_tokens || 0), 0);

function qrec(n, id, sessionId, cwd) {
  return {
    type: "assistant", timestamp: "2026-09-10T08:00:00.000Z", uuid: id, sessionId, cwd,
    message: { id, role: "assistant", model: "qfmodel", usage: { input_tokens: n, output_tokens: 0 } },
  };
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

test("#1242 r5 Droid keeps its project baseline while the Git config is unreadable", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { repo, config } = makeRepo(root);
  const sp = path.join(root, "factory", "sessions", "p", "s1.settings.json");
  fs.mkdirSync(path.dirname(sp), { recursive: true });
  fs.writeFileSync(sp.replace(/\.settings\.json$/, ".jsonl"), JSON.stringify({ type: "session_start", id: "s1", cwd: repo }) + "\n");
  const t0 = Date.UTC(2026, 6, 31, 5, 30);
  const write = (n, at) => {
    fs.writeFileSync(sp, JSON.stringify({ model: "kimi-k3", tokenUsage: { inputTokens: n, outputTokens: 0 } }));
    fs.utimesSync(sp, new Date(at), new Date(at));
  };
  const cursors = {};
  const run = () => parseDroidIncremental({
    settingsFiles: [sp], cursors,
    queuePath: path.join(root, "queue.jsonl"),
    projectQueuePath: path.join(root, "project.queue.jsonl"),
  });
  write(100, t0);
  await run();
  assert.equal(projectTotal(cursors), 100);

  const restore = denyPaths(t, [config]);
  write(110, t0 + 60000);
  await run();
  assert.equal(projectTotal(cursors), 100);
  assert.equal(cursors.droid.projectSessionTotals.s1.input, 100, "baseline must not reset to zero");
  restore();

  write(120, t0 + 120000);
  await run();
  assert.equal(projectTotal(cursors), 120, "recovery adds only the delta since the preserved baseline");
});

test("#1242 r5 legacy Qoder DB rows keep their project attribution on a Git config access failure", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { repo, config } = makeRepo(root);
  const queuePath = path.join(root, "queue.jsonl");
  const projectQueuePath = path.join(root, "project.queue.jsonl");
  const jf = path.join(root, "projects", "p", "s.jsonl");
  writeJsonl(jf, [qrec(100, "m1", "sess-1", repo)]);
  const dbMessages = [{
    row_id: 1, id: "a1", session_id: "ds1", request_id: "r1", gmt_create: Date.UTC(2026, 8, 10, 8, 0),
    token_info: JSON.stringify({ prompt_tokens: 50, completion_tokens: 0 }), model_info: "{}", project_uri: repo,
  }];
  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [jf], cursors, queuePath, projectQueuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  const db = () => parseQoderDbIncremental({ dbMessages, dbPath: path.join(root, "local.db"), cursors, queuePath, projectQueuePath });
  await db();
  assert.equal(projectTotal(cursors), 150);

  const restore = denyPaths(t, [config]);
  await db();
  assert.equal(Object.values(cursors.qoder.messages)[0].projectKey, "acme/repo");
  assert.equal(projectTotal(cursors), 150, "DB contribution must not be retracted from the shared project bucket");
  restore();
  await db();
  assert.equal(projectTotal(cursors), 150);
});

test("#1242 r5 Claude keeps its project attribution when the Git config is unreadable", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { repo, config } = makeRepo(root);
  const f = path.join(root, "store", "session.jsonl");
  const usage = (ts, id, input) => JSON.stringify({ type: "assistant", timestamp: ts, uuid: id, message: { id, role: "assistant", model: "claude-sonnet-4", usage: { input_tokens: input, output_tokens: 0 } } });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ type: "attachment", cwd: repo, timestamp: "2025-12-25T01:00:00.000Z" }) + "\n" + usage("2025-12-25T01:10:00.000Z", "a1", 100) + "\n");
  const cursors = { version: 1, files: {} };
  const run = () => parseClaudeIncremental({
    projectFiles: [{ path: f, source: "claude" }], cursors,
    queuePath: path.join(root, "q.jsonl"), projectQueuePath: path.join(root, "p.jsonl"),
  });
  await run();
  assert.equal(projectTotal(cursors), 100);
  const restore = denyPaths(t, [config]);
  fs.appendFileSync(f, usage("2025-12-25T01:20:00.000Z", "a2", 50) + "\n");
  await run();
  assert.equal(cursors.files[f].projectKey, "acme/repo");
  assert.notEqual(cursors.files[f].projectFileContext?.absent, true, "an access failure is not confirmed absence");
  assert.equal(projectTotal(cursors), 150);
  restore();
  await run();
  fs.appendFileSync(f, usage("2025-12-25T01:30:00.000Z", "a3", 25) + "\n");
  await run();
  assert.equal(projectTotal(cursors), 175);
});

function syncFixture(t) {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const trackerDir = path.join(home, "tracker");
  const savedEnv = process.env;
  process.env = {
    PATH: savedEnv.PATH, HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
    TOKENTRACKER_WSL_MODE: "native-only",
    QODER_DB_PATH: path.join(home, "qoder.db"), QODER_CN_DB_PATH: path.join(home, "qoder-cn.db"),
  };
  t.after(() => { process.env = savedEnv; });
  t.mock.method(os, "homedir", () => home);
  const { cmdSync } = require("../src/commands/sync");
  const sync = (args = []) => cmdSync(["--auto", ...args], { home, trackerDataDir: trackerDir, scanSources: ["qoder", "qoder-cn"] });
  return { home, trackerDir, sync };
}

test("#1242 r5 a project verified during a partial scan is not erased by an earlier pending purge", async (t) => {
  const { home, trackerDir, sync } = syncFixture(t);
  const repo = path.join(home, "repo");
  const config = path.join(repo, ".git", "config");
  const remote = '[remote "origin"]\nurl = https://example.com/fixture/shared.git\n';
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, remote);
  const intlFile = path.join(home, ".qoder", "projects", "intl.jsonl");
  const intlOther = path.join(home, ".qoder", "projects", "other.jsonl");
  const cnFile = path.join(home, ".qoder-cn", "projects", "cn.jsonl");
  writeJsonl(intlFile, [qrec(100, "m1", "sess-1", repo)]);
  writeJsonl(intlOther, [qrec(5, "o1", "sess-o", repo)]);
  writeJsonl(cnFile, [qrec(10, "m1", "sess-1", repo)]);
  const cursorsPath = path.join(trackerDir, "cursors.json");
  const buckets = () => {
    const s = JSON.parse(fs.readFileSync(cursorsPath, "utf8"));
    const out = {};
    for (const [k, v] of Object.entries(s.projectHourly?.buckets || {})) {
      const src = k.split("|")[1];
      out[src] = (out[src] || 0) + v.totals.total_tokens;
    }
    return out;
  };
  await sync();
  assert.deepEqual(buckets(), { qoder: 105, "qoder-cn": 10 });

  fs.writeFileSync(config, "[core]\n");
  await sync(["--from-notify", "--source", "qoder-cn"]);
  let state = JSON.parse(fs.readFileSync(cursorsPath, "utf8"));
  assert.equal(state.projectHourly.projects["fixture/shared"].purge_pending, true);

  fs.writeFileSync(config, remote);
  const restore = denyPaths(t, [cnFile, intlOther]);
  await sync();
  state = JSON.parse(fs.readFileSync(cursorsPath, "utf8"));
  assert.equal(state.projectHourly.projects["fixture/shared"].status, "public_verified");
  assert.deepEqual(buckets(), { qoder: 105, "qoder-cn": 0 }, "verified project history survives the partial scan");
  restore();
  await sync();
  assert.deepEqual(buckets(), { qoder: 105, "qoder-cn": 10 });
});

const wslErr = (code) => Object.assign(new Error(code), { code });
const DOLLAR = "\\\\wsl$\\Fixture\\home\\user\\.qoder";
const LOCALHOST = "\\\\wsl.localhost\\Fixture\\home\\user\\.qoder";
const NATIVE_HOME = "/native/home";
const NATIVE = path.join(NATIVE_HOME, ".qoder", "projects");
// Windows path.join rewrites "/native/home" with backslashes.
const isNative = (p) => String(p).replace(/\\/g, "/").startsWith(NATIVE_HOME);

function resolveWsl(mode, deps, unreadable) {
  return resolveQoderProjectsDir({ home: NATIVE_HOME, env: { TOKENTRACKER_WSL_MODE: mode }, platform: "win32", deps, unreadable });
}

for (const failAt of ["list", "whoami"]) {
  test(`#1242 r5 WSL ${failAt} failure is an incomplete scan, not a native fallback`, () => {
    const deps = {
      runWsl: (args) => { if (failAt === "list" || args[0] !== "-l") throw wslErr("EACCES"); return "* Fixture Running 2"; },
      statSync: (p) => { if (isNative(p)) return {}; throw wslErr("ENOENT"); },
    };
    for (const mode of ["wsl-first", "wsl-only"]) {
      const unreadable = [];
      resolveWsl(mode, deps, unreadable);
      assert.equal(unreadable.length, 1, `${mode} must report the discovery failure`);
      assert.equal(unreadable[0].code, "EACCES");
    }
    const unreadable = [];
    assert.equal(resolveWsl("native-first", deps, unreadable), NATIVE);
    assert.equal(unreadable.length, 0, "native-first with a readable native install prefers native");
  });
}

test("#1242 r5 a confirmed missing wsl.exe still falls back to native", () => {
  const deps = {
    runWsl: () => { throw wslErr("ENOENT"); },
    statSync: (p) => { if (isNative(p)) return {}; throw wslErr("ENOENT"); },
  };
  const unreadable = [];
  assert.equal(resolveWsl("wsl-first", deps, unreadable), NATIVE);
  assert.equal(unreadable.length, 0);
});

test("#1242 r5 an unreadable WSL alias does not hide a readable alternate spelling", () => {
  for (const resolve of [resolveQoderProjectsDir, resolveQoderCnProjectsDir]) {
    const provider = resolve === resolveQoderProjectsDir ? ".qoder" : ".qoder-cn";
    const dollar = DOLLAR.replace(".qoder", provider);
    const lh = LOCALHOST.replace(".qoder", provider);
    const deps = {
      runWsl: (args) => (args[0] === "-l" ? "* Fixture Running 2" : "user"),
      statSync: (p) => { if (p.startsWith(dollar)) throw wslErr("EACCES"); if (p.startsWith(lh)) return {}; throw wslErr("ENOENT"); },
    };
    for (const mode of ["wsl-first", "native-first"]) {
      const unreadable = [];
      const got = resolve({ home: NATIVE_HOME, env: { TOKENTRACKER_WSL_MODE: mode }, platform: "win32", deps, unreadable });
      assert.equal(got, path.join(lh, "projects"), `${provider} ${mode}`);
      assert.equal(unreadable.length, 0);
    }
  }
});

test("#1242 r5 native-first prefers a readable native install over WSL", () => {
  const deps = {
    runWsl: (args) => (args[0] === "-l" ? "* Fixture Running 2" : "user"),
    statSync: (p) => { if (p.startsWith(DOLLAR)) throw wslErr("EACCES"); if (p.startsWith(LOCALHOST) || isNative(p)) return {}; throw wslErr("ENOENT"); },
  };
  assert.equal(resolveWsl("native-first", deps, []), NATIVE);
  assert.equal(resolveWsl("wsl-first", deps, []), path.join(LOCALHOST, "projects"));
});

test("an unreadable WSL distro is not covered by a different readable distro", () => {
  const unreadable = [];
  resolveWsl("wsl-first", {
    runWsl: (args) => args[0] === "-l" ? "* Fixture Running 2\n  Second Running 2" : "user",
    statSync(p) {
      if (p.startsWith(DOLLAR) || p.startsWith(LOCALHOST)) throw wslErr("EACCES");
      if (p.includes("Second")) return {};
      throw wslErr("ENOENT");
    },
  }, unreadable);
  assert.equal(unreadable[0]?.code, "EACCES");
});

test("scanning a native install does not subtract a migrated WSL session", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "native.jsonl");
  const cursors = {};
  const scan = () => parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath: path.join(root, "queue.jsonl"),
  });
  writeJsonl(file, [qrec(100, "m", "wsl")]);
  await scan();
  cursors.qoder = { wsl: cursors.qoderNew };
  delete cursors.qoderNew;
  writeJsonl(file, [qrec(25, "n", "native")]);
  await scan();
  assert.equal(Object.values(cursors.hourly.buckets)[0].totals.total_tokens, 125);
  assert.equal((await scan()).eventsAggregated, 0);
});

test("a partial Qoder snapshot does not lose project history when a remote temporarily disappears", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { repo, config } = makeRepo(root);
  const files = ["one", "two"].map(name => path.join(root, name + ".jsonl"));
  files.forEach((f, i) => writeJsonl(f, [qrec(100, "m", String(i), repo)]));
  const cursors = {};
  const scan = () => parseQoderNewIncremental({
    sessionFiles: files, cursors, queuePath: path.join(root, "queue.jsonl"),
    projectQueuePath: path.join(root, "project.queue.jsonl"),
  });
  await scan();
  const original = fs.readFileSync(config);
  const restore = denyPaths(t, [files[0]]);
  fs.writeFileSync(config, "[core]\n");
  await scan();
  // A confirmed missing remote must still remove public project attribution.
  assert.equal(cursors.projectHourly.projects["acme/repo"].purge_pending, true);
  await require("../src/lib/project-usage-purge").purgeProjectUsage({
    projectKey: "acme/repo", projectQueuePath: path.join(root, "project.queue.jsonl"),
    projectQueueStatePath: path.join(root, "project.state.json"), projectState: cursors.projectHourly, cursors,
  });
  assert.equal(projectTotal(cursors), 0);
  restore();
  fs.writeFileSync(config, original);
  await scan();
  assert.equal(projectTotal(cursors), 200);
});
