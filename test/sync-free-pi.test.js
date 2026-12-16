"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { parsePiIncremental, parseFreePiIncremental } = require("../src/lib/rollout");

for (const first of ["free-pi", "pi"]) {
  test(`CLI sync resumes shared Pi session after scoped ${first} sync`, (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pi-scope-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const agent = path.join(home, ".pi", "agent");
    const alias = path.join(home, "free-agent");
    const dir = path.join(agent, "sessions", "--repo--");
    let file = path.join(dir, "session.jsonl");
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(agent, alias, "junction");
    const repo = path.join(home, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n url = https://github.com/example/project.git\n');
    fs.writeFileSync(file, JSON.stringify({ type: "session", cwd: repo }) + "\n");
    const timestamp = "2026-11-17T09:00:00.000Z";
    function append(id, input) {
      const message = { role: "assistant", provider: "anthropic", model: "example", usage: { input } };
      fs.appendFileSync(file, JSON.stringify({ type: "message", id, timestamp, message }) + "\n");
    }
    const data = path.join(home, ".tokentracker", "tracker");
    function tracker(...args) {
      return execFileSync(process.execPath, [path.resolve(__dirname, "../bin/tracker.js"), ...args], {
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home, TOKENTRACKER_PI_AGENT_DIR: agent,
          TOKENTRACKER_FREE_PI_AGENT_DIR: alias },
      });
    }
    function sync(source) {
      tracker("sync", "--auto", "--from-notify", "--source=" + source);
    }
    if (first === "pi") {
      assert.match(tracker("status", "--light"), /Provider · free_pi[^|]*\| skipped \(shares sessions with pi\)/);
    }
    const rows = (name) => fs.readFileSync(path.join(data, name), "utf8").trim().split("\n").map(JSON.parse);
    const second = first === "pi" ? "free-pi" : "pi";
    const label = source => source === "pi" ? "pi-anthropic" : source;
    function verify(expected) {
      for (const name of ["queue.jsonl", "project.queue.jsonl"]) {
        assert.deepEqual(rows(name).map(r => [r.source, r.total_tokens]), expected, name);
      }
    }
    append("original", 11);
    const originalSize = fs.statSync(file).size;
    const legacyShrink = first === "pi";
    if (legacyShrink) append("legacy-suffix", 2);
    sync(first);
    const initialTotal = legacyShrink ? 13 : 11;
    const original = [[label(first), initialTotal]];
    verify(original);

    // Upgrade from the previous release's path/size/inode cursors.
    const cursorFile = path.join(data, "cursors.json");
    const cursors = JSON.parse(fs.readFileSync(cursorFile));
    const state = cursors[first === "pi" ? "pi" : "freePi"];
    for (const offsets of [state.fileOffsets, state.projectFileOffsets]) {
      for (const entry of Object.values(offsets)) {
        for (const field of ["dev", "birthtimeMs", "ctimeMs", "prefixHash", "sequence", "messageIds"]) {
          delete entry[field];
        }
      }
    }
    fs.writeFileSync(cursorFile, JSON.stringify(cursors));
    const renamed = path.join(dir, "renamed.jsonl");
    fs.renameSync(file, renamed);
    file = renamed;
    if (legacyShrink) fs.truncateSync(file, originalSize);
    sync(second);
    verify(original);
    append("appended", 7);
    sync(second);
    sync(first);
    verify([...original, [label(second), 7]]);

    // A retained prefix belongs to the first reader, while the second reader
    // must also remember its own suffix if that suffix is written again.
    fs.truncateSync(file, originalSize);
    sync(second);
    verify([...original, [label(second), 7]]);
    append("appended", 7);
    sync(first);
    verify([...original, [label(second), 7]]);

    // Renaming an already scanned session must preserve its physical cursor,
    // while a replacement at its old path starts a new session.
    fs.renameSync(file, path.join(dir, "rotated.jsonl"));
    fs.writeFileSync(file, JSON.stringify({ type: "session", cwd: repo }) + "\n");
    append("replacement", 5);
    sync(first);
    sync(second);
    verify([...original, [label(second), 7], [label(first), initialTotal + 5]]);

    // A truncation observed by the second reader must supersede the older
    // offset even when the filesystem mtime moves backwards.
    fs.truncateSync(file, 0);
    fs.utimesSync(file, 1, 1);
    sync(second);
    fs.writeFileSync(file, JSON.stringify({ type: "session", cwd: repo }) + "\n");
    const resetId = "reset-" + "x".repeat(256);
    append(resetId, 3);
    sync(first);
    sync(second);
    verify([...original, [label(second), 7], [label(first), initialTotal + 5], [label(first), initialTotal + 8]]);

    // Free Pi can also point to a genuinely independent install, even with
    // the same filename and message ID used by Pi.
    fs.unlinkSync(alias);
    fs.mkdirSync(path.join(alias, "sessions", "--repo--"), { recursive: true });
    fs.copyFileSync(file, path.join(alias, "sessions", "--repo--", "session.jsonl"));
    // Use an ID which belongs to Pi's namespace only.
    const independentFile = path.join(alias, "sessions", "--repo--", "session.jsonl");
    const piOnlyId = first === "pi" ? "original" : "appended";
    const independent = fs.readFileSync(independentFile, "utf8")
      .replace(JSON.stringify(resetId), JSON.stringify(piOnlyId))
      .replace('"usage":{"input":3}', '"usage":{"input":3,"output":2,"reasoningTokens":1}');
    fs.writeFileSync(independentFile, independent);
    sync("free-pi");
    const freeTotal = (first === "free-pi" ? initialTotal + 8 : 7) + 5;
    for (const name of ["queue.jsonl", "project.queue.jsonl"]) {
      assert.deepEqual(rows(name).at(-1).source, "free-pi");
      assert.equal(rows(name).at(-1).total_tokens, freeTotal);
    }
  });
}


function sessionHeader(cwd) {
  return JSON.stringify({ type: "session", cwd }) + "\n";
}

function assistantMessage(id, input) {
  const message = { role: "assistant", provider: "anthropic", model: "example", usage: { input } };
  return JSON.stringify({ type: "message", id, timestamp: "2026-11-17T09:00:00.000Z", message }) + "\n";
}

for (const [first, second] of [["pi", "free-pi"], ["free-pi", "pi"]]) {
  test(`scoped ${first} to ${second} counts a fork's new turn but not its copied parent`, (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pi-fork-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const agent = path.join(home, ".pi", "agent");
    const alias = path.join(home, ".free-pi", "agent");
    const sessions = path.join(agent, "sessions", "--repo--");
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(agent, alias, "junction");
    const cwd = path.join(home, "repo");
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "config"), '[remote "origin"]\n url = https://github.com/example/repo.git\n');
    const data = path.join(home, ".tokentracker", "tracker");
    function sync(source) {
      execFileSync(process.execPath, [path.resolve(__dirname, "../bin/tracker.js"),
        "sync", "--auto", "--from-notify", "--source=" + source], {
        env: { ...process.env, HOME: home, USERPROFILE: home, TOKENTRACKER_PI_AGENT_DIR: "",
          TOKENTRACKER_FREE_PI_AGENT_DIR: "", TOKENTRACKER_FREE_PI_HOME: "", PI_CODING_AGENT_DIR: "" },
      });
    }
    const parent = sessionHeader(cwd) + assistantMessage("m1", 100);
    fs.writeFileSync(path.join(sessions, "parent.jsonl"), parent);
    sync(first);
    if (first === "pi") {
      // Upgrade one queue from the main branch's offsets (no message IDs)
      // and the other from the preceding PR (per-file IDs, no origin map).
      const cursorFile = path.join(data, "cursors.json");
      const cursors = JSON.parse(fs.readFileSync(cursorFile));
      delete cursors.pi.seenIdsByRoot;
      delete cursors.pi.projectSeenIdsByRoot;
      for (const entry of Object.values(cursors.pi.fileOffsets)) {
        for (const field of ["dev", "birthtimeMs", "ctimeMs", "prefixHash", "sequence", "messageIds"]) delete entry[field];
      }
      fs.writeFileSync(cursorFile, JSON.stringify(cursors));
    }
    // The fork sorts before its parent, so correctness cannot depend on
    // rediscovering the original file's cursor earlier in the same scan.
    fs.writeFileSync(path.join(sessions, "fork.jsonl"), parent + assistantMessage("m2", 30));
    function expectForkTotal() {
      for (const queue of ["queue.jsonl", "project.queue.jsonl"]) {
        const rows = fs.readFileSync(path.join(data, queue), "utf8").trim().split("\n").map(JSON.parse);
        assert.deepEqual(rows.map(row => [row.source, row.total_tokens]), [
          [first === "pi" ? "pi-anthropic" : first, 100],
          [second === "pi" ? "pi-anthropic" : second, 30],
        ], queue);
      }
    }
    sync(second);
    expectForkTotal();
    sync(first);
    sync(second);
    expectForkTotal();
  });
}

for (const format of ["unterminated tail", "previously migrated tail", "home alias"]) {
  test("scoped Pi to Free Pi dedupes a fork from a legacy cursor with " + format, (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pi-upgrade-fork-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const home = path.join(temp, "home");
    const homeAlias = path.join(temp, "old-home");
    const agent = path.join(home, ".pi", "agent");
    const free = path.join(home, ".free-pi", "agent");
    const sessions = path.join(agent, "sessions", "--repo--");
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(path.dirname(free), { recursive: true });
    fs.symlinkSync(agent, free, "junction");
    fs.symlinkSync(home, homeAlias, "junction");
    const cwd = path.join(home, "repo");
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "config"), '[remote "origin"]\n url = https://github.com/example/repo.git\n');
    const parent = sessionHeader(cwd) + assistantMessage("m1", 100);
    const ended = format === "home alias";
    fs.writeFileSync(path.join(sessions, "2026-11-17T09-00-00_parent.jsonl"), ended ? parent : parent.trimEnd());
    const data = path.join(home, ".tokentracker", "tracker");
    const cursorFile = path.join(data, "cursors.json");
    function sync(source, syncHome = home) {
      execFileSync(process.execPath, [path.resolve(__dirname, "../bin/tracker.js"),
        "sync", "--auto", "--from-notify", "--source=" + source], {
        env: { ...process.env, HOME: syncHome, USERPROFILE: syncHome, TOKENTRACKER_PI_AGENT_DIR: "",
          TOKENTRACKER_FREE_PI_AGENT_DIR: "", TOKENTRACKER_FREE_PI_HOME: "", PI_CODING_AGENT_DIR: "" },
      });
    }
    function expectUsage(expected) {
      for (const queue of ["queue.jsonl", "project.queue.jsonl"]) {
        const rows = fs.readFileSync(path.join(data, queue), "utf8").trim().split("\n").map(JSON.parse);
        assert.deepEqual(rows.map(row => [row.source, row.total_tokens]), expected, queue);
      }
    }
    sync("pi", ended ? homeAlias : home);
    expectUsage([["pi-anthropic", 100]]);
    const cursors = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
    for (const [offsets, roots] of [
      ["fileOffsets", "seenIdsByRoot"], ["projectFileOffsets", "projectSeenIdsByRoot"],
    ]) {
      const [[file, { size, mtimeMs, ino }]] = Object.entries(cursors.pi[offsets]);
      if (!ended) assert.equal(size, Buffer.byteLength(sessionHeader(cwd)));
      // Match the installed main's real path/size/mtime/inode cursor format:
      // the seen IDs include the valid tail but its offset stops before it.
      cursors.pi[offsets] = { [file]: { size, mtimeMs, ino } };
      if (format === "previously migrated tail") cursors.pi[roots] = {};
      else delete cursors.pi[roots];
    }
    fs.writeFileSync(cursorFile, JSON.stringify(cursors));
    fs.writeFileSync(path.join(sessions, "2026-11-17T09-01-00_fork.jsonl"), parent + assistantMessage("m2", 30));
    sync("free-pi");
    expectUsage([["pi-anthropic", 100], ["free-pi", 30]]);
    sync("pi");
    sync("free-pi");
    expectUsage([["pi-anthropic", 100], ["free-pi", 30]]);
  });
}

function verifiedProject({ projectRef }) {
  return { projectRef, projectKey: projectRef.replace("https://github.com/", ""), status: "public_verified" };
}

function parserFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pi-file-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  function project(name) {
    const cwd = path.join(dir, name);
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "config"), '[remote "origin"]\n url = https://github.com/example/' + name + '.git\n');
    return cwd;
  }

  const queuePath = path.join(dir, "queue.jsonl");
  const projectQueuePath = path.join(dir, "project.queue.jsonl");
  const cursors = {};
  const options = { cursors, queuePath, projectQueuePath, publicRepoResolver: verifiedProject };
  function rows(file) {
    return fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
  }

  return { dir, project, options, rows };
}

for (const format of ["new", "unlabelled", "pre-upgrade"]) {
  test(`copied-turn dedupe with ${format} cursors isolates roots and project backfill`, async t => {
    const { dir, project, options, rows } = parserFixture(t);
    const cwd = project("repo");
    const solo = path.join(dir, "solo");
    const shared = path.join(dir, "shared");
    const files = {};
    for (const [key, root] of Object.entries({ solo, shared })) {
      const projectDir = path.join(root, "sessions", "--repo--");
      fs.mkdirSync(projectDir, { recursive: true });
      files[key] = path.join(projectDir, "parent.jsonl");
    }
    const env = { TOKENTRACKER_PI_AGENT_DIR: solo, TOKENTRACKER_FREE_PI_AGENT_DIR: shared };
    fs.writeFileSync(files.solo, sessionHeader(cwd) + assistantMessage("same-id-independent", 5));
    const usageOnly = { ...options, env, projectQueuePath: undefined };
    await parsePiIncremental({ ...usageOnly, sessionFiles: [files.solo] });
    env.TOKENTRACKER_PI_AGENT_DIR = shared;
    const parent = sessionHeader(cwd) + assistantMessage("shared-parent", 100) + assistantMessage("same-id-independent", 30);
    fs.writeFileSync(files.shared, parent);
    await parsePiIncremental({ ...usageOnly, sessionFiles: [files.shared] });
    const fork = path.join(path.dirname(files.shared), "fork.jsonl");
    fs.copyFileSync(files.shared, fork);
    if (format !== "new") {
      // No root labels: both old per-file histories contain the same ID, but
      // only the solo install actually counted it. Don't guess it was shared.
      delete options.cursors.pi.seenIdsByRoot;
      if (format === "pre-upgrade") {
        for (const entry of Object.values(options.cursors.pi.fileOffsets)) {
          for (const field of ["messageIds", "inoExact", "dev", "birthtimeMs", "ctimeMs", "prefixHash", "sequence"]) {
            delete entry[field];
          }
        }
      }
    } else {
      // Stored root provenance survives the original file's disappearance.
      fs.unlinkSync(files.shared);
    }
    await parseFreePiIncremental({ ...options, env, sessionFiles: [fork] });
    assert.deepEqual(rows(options.queuePath).map(r => [r.source, r.total_tokens]),
      [["pi-anthropic", 5], ["pi-anthropic", 105], ["free-pi", 30]]);
    assert.deepEqual(rows(options.projectQueuePath).map(r => [r.source, r.total_tokens]),
      [["free-pi", 130]]);
  });
}

test("Pi and Free Pi share progress when birthtime follows ctime, until the session prefix changes", async (t) => {
  const { dir, project, options, rows } = parserFixture(t);
  const filePath = path.join(dir, "session.jsonl");
  const oldProject = project("before");
  const newProject = project("after");
  // Force the same large, reused file ID on every platform so both the
  // numeric and exact stat reads exercise the fallback timestamp path.
  const reusedInode = (1n << 60n) + 41n;

  function fallbackBirthtime(stat) {
    const bigint = typeof stat.size === "bigint";
    stat.ctimeMs = bigint ? stat.size * 1000n : stat.size * 1000;
    stat.birthtimeMs = stat.ctimeMs;
    stat.ino = bigint ? reusedInode : Number(reusedInode);
    return stat;
  }

  const open = fsp.open;
  t.mock.method(fsp, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === filePath) {
      const stat = handle.stat.bind(handle);
      handle.stat = async (...args) => fallbackBirthtime(await stat(...args));
    }
    return handle;
  });
  const statSync = fs.statSync;
  t.mock.method(fs, "statSync", (file, ...args) => {
    const result = statSync(file, ...args);
    return file === filePath ? fallbackBirthtime(result) : result;
  });
  const stat = fsp.stat;
  t.mock.method(fsp, "stat", async (file, ...args) => {
    const result = await stat(file, ...args);
    return file === filePath ? fallbackBirthtime(result) : result;
  });

  const scan = { ...options, sessionFiles: [filePath] };
  const session = fs.openSync(filePath, "ax");
  try {
    fs.writeFileSync(session, sessionHeader(oldProject) + assistantMessage("a", 5));
    await parsePiIncremental(scan);
    fs.appendFileSync(session, assistantMessage("b", 7));
  } finally {
    fs.closeSync(session);
  }
  await parseFreePiIncremental(scan);

  // Simulate a replacement reusing the same inode on a filesystem without
  // creation timestamps. The new session header must invalidate the cursor.
  const replacement = path.join(dir, "replacement.jsonl");
  fs.writeFileSync(replacement, sessionHeader(newProject) + assistantMessage("c", 11), { flag: "wx" });
  fs.renameSync(replacement, filePath);
  await parsePiIncremental(scan);

  assert.deepEqual(rows(options.queuePath).map(row => [row.source, row.total_tokens]),
    [["pi-anthropic", 5], ["free-pi", 7], ["pi-anthropic", 16]]);
  assert.deepEqual(rows(options.projectQueuePath).map(row => [row.project_key, row.source, row.total_tokens]),
    [["example/before", "pi-anthropic", 5], ["example/before", "free-pi", 7], ["example/after", "pi-anthropic", 11]]);
});

test("a legacy session removed after open leaves its cursors intact and other sessions still sync", async (t) => {
  const { dir, project, options, rows } = parserFixture(t);
  const cwd = project("repo");
  const missing = path.join(dir, "missing.jsonl");
  const next = path.join(dir, "next.jsonl");
  fs.writeFileSync(missing, sessionHeader(cwd) + assistantMessage("prior", 5));
  await parsePiIncremental({ ...options, sessionFiles: [missing] });
  for (const offsets of [options.cursors.pi.fileOffsets, options.cursors.pi.projectFileOffsets]) {
    const { size, mtimeMs, ino } = offsets[missing];
    offsets[missing] = { size, mtimeMs, ino };
  }
  const previous = structuredClone(options.cursors.pi);
  fs.appendFileSync(missing, assistantMessage("removed", 7));
  fs.writeFileSync(next, sessionHeader(cwd) + assistantMessage("next", 11));

  const open = fsp.open;
  let removed = false;
  t.mock.method(fsp, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === missing && !removed) {
      await fsp.unlink(missing);
      removed = true;
    }
    return handle;
  });

  const createReadStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (file, ...args) => {
    if (file === missing && !removed) {
      fs.unlinkSync(missing);
      removed = true;
    }
    return createReadStream(file, ...args);
  });

  await parseFreePiIncremental({ ...options, sessionFiles: [missing, next] });
  assert.equal(removed, true);
  assert.deepEqual(options.cursors.pi, previous);
  assert.equal(options.cursors.freePi.fileOffsets[missing], undefined);
  assert.equal(options.cursors.freePi.projectFileOffsets[missing], undefined);
  for (const file of [options.queuePath, options.projectQueuePath]) {
    assert.deepEqual(rows(file).map(row => [row.source, row.total_tokens]), [["pi-anthropic", 5], ["free-pi", 11]]);
  }
});

test("project scan retries a replaced session with the replacement's own header", async (t) => {
  const { dir, project, options, rows } = parserFixture(t);
  const oldProject = project("before");
  const newProject = project("after");
  const filePath = path.join(dir, "session.jsonl");
  const renamed = path.join(dir, "rotated.jsonl");
  fs.writeFileSync(filePath, sessionHeader(oldProject) + assistantMessage("old", 5));
  let replaced = false;
  const publicRepoResolver = async (meta) => {
    if (!replaced && meta.projectRef.endsWith("/before")) {
      await fsp.rename(filePath, renamed);
      await fsp.writeFile(filePath, sessionHeader(newProject) + assistantMessage("new", 7));
      replaced = true;
    }
    return verifiedProject(meta);
  };

  const scan = { ...options, publicRepoResolver };
  await parsePiIncremental({ ...scan, sessionFiles: [filePath] });
  assert.equal(replaced, true);
  assert.deepEqual(options.cursors.pi.projectSeenIds, ["new"]);
  assert.deepEqual(rows(options.projectQueuePath).map(row => [row.project_key, row.total_tokens]), [["example/after", 7]]);
  assert.equal(options.cursors.projectHourly.projects["example/before"], undefined);

  await parsePiIncremental({ ...scan, sessionFiles: [filePath, renamed] });
  assert.deepEqual(rows(options.projectQueuePath).map(row => [row.project_key, row.total_tokens]),
    [["example/after", 7], ["example/before", 5]]);
});

test("free-pi restarts a reused inode when the session header changed", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-pi-rewrite-"));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, ".pi", "agent", "sessions", "--repo--");
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, "session.jsonl");
  const header = cwd => JSON.stringify({ type: "session", cwd });
  const message = (id, input) => JSON.stringify({
    type: "message",
    id,
    timestamp: "2026-11-17T09:00:00.000Z",
    message: { role: "assistant", provider: "anthropic", model: "example", usage: { input } },
  });
  const cursors = {};
  const queuePath = path.join(home, "queue.jsonl");

  const original = header("/a") + "\n" + message("m1", 11) + "\n";
  await fsp.writeFile(file, original);
  // Move ctime away from the creation time so the cursor records a usable
  // birthtime on filesystems that expose one.
  const touched = new Date(Date.now() - 1000);
  await fsp.utimes(file, touched, touched);
  await parsePiIncremental({ sessionFiles: [file], cursors, queuePath, env: {} });

  // Rewrite the same inode with a different header and an equally sized
  // message. A birthtime-only check would resume at EOF and skip the message.
  const rewritten = header("/b") + "\n" + message("m2", 22) + "\n";
  assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(original));
  await fsp.truncate(file, 0);
  await fsp.writeFile(file, rewritten);
  await parseFreePiIncremental({ sessionFiles: [file], cursors, queuePath, env: {} });

  const rows = (await fsp.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.filter(r => r.source === "free-pi").map(r => r.total_tokens), [22]);
});

test("one unreadable pi session does not abort the provider scan", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-pi-unreadable-"));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const bad = path.join(home, "bad.jsonl");
  const good = path.join(home, "good.jsonl");
  const timestamp = "2026-11-17T09:00:00.000Z";
  const record = JSON.stringify({
    type: "message",
    id: "good-1",
    timestamp,
    message: { role: "assistant", provider: "anthropic", model: "example", usage: { input: 5 } },
  });
  await fsp.writeFile(good, JSON.stringify({ type: "session", cwd: home }) + "\n" + record + "\n");

  const originalOpen = fsp.open;
  t.mock.method(fsp, "open", async (file, flags) => {
    if (file === bad) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return originalOpen(file, flags);
  });

  const cursors = {};
  const queuePath = path.join(home, "queue.jsonl");
  const result = await parsePiIncremental({ sessionFiles: [bad, good], cursors, queuePath, env: {} });
  assert.equal(result.recordsProcessed, 1);
  const rows = (await fsp.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map(r => r.total_tokens), [5]);
});

test("missing legacy transcript does not erase a readable parent's usage or project provenance", async (t) => {
  const { dir, project, options, rows } = parserFixture(t);
  const cwd = project("repo");
  const agent = path.join(dir, "agent");
  const sessions = path.join(agent, "sessions", "--repo--");
  fs.mkdirSync(sessions, { recursive: true });
  const env = { TOKENTRACKER_PI_AGENT_DIR: agent, TOKENTRACKER_FREE_PI_AGENT_DIR: agent };
  const parent = path.join(sessions, "parent.jsonl");
  const deleted = path.join(sessions, "deleted.jsonl");
  const fork = path.join(sessions, "fork.jsonl");
  const parentText = sessionHeader(cwd) + assistantMessage("parent-turn", 20);
  fs.writeFileSync(parent, parentText);
  fs.writeFileSync(deleted, sessionHeader(cwd) + assistantMessage("deleted-turn", 3));
  await parsePiIncremental({ ...options, env, sessionFiles: [parent, deleted] });
  const state = options.cursors.pi;
  delete state.seenIdsByRoot;
  delete state.projectSeenIdsByRoot;
  for (const offsets of [state.fileOffsets, state.projectFileOffsets]) {
    for (const entry of Object.values(offsets)) delete entry.messageIds;
  }
  // Create the fork before unlinking the stale path, so inode reuse can't
  // disguise this newly forked transcript as a previously consumed file.
  fs.writeFileSync(fork, parentText + assistantMessage("new-turn", 7));
  fs.unlinkSync(deleted);
  await parseFreePiIncremental({ ...options, env, sessionFiles: [fork] });
  for (const file of [options.queuePath, options.projectQueuePath]) {
    assert.deepEqual(rows(file).map(r => [r.source, r.total_tokens]), [["pi-anthropic", 23], ["free-pi", 7]]);
  }
});

test("an unchanged Pi transcript reuses saved replay IDs in both cursors", async (t) => {
  const { dir, project, options } = parserFixture(t);
  const cwd = project("repo");
  const file = path.join(dir, "parent.jsonl");
  fs.writeFileSync(file, sessionHeader(cwd) + assistantMessage("seen", 5));
  const parse = () => parsePiIncremental({ ...options, sessionFiles: [file] });
  await parse();
  const state = options.cursors.pi;
  const histories = ["fileOffsets", "projectFileOffsets"].map(key => state[key][file].messageIds);
  for (const ids of histories) {
    assert.deepEqual(ids, ["seen"]);
    Object.defineProperty(ids, Symbol.iterator, { value() { throw new Error("unchanged replay history traversed"); } });
  }
  const result = await parse();
  assert.equal(result.eventsAggregated, 0);
  assert.equal(result.projectBucketsQueued, 0);
  assert.strictEqual(options.cursors.pi.fileOffsets[file].messageIds, histories[0]);
  assert.strictEqual(options.cursors.pi.projectFileOffsets[file].messageIds, histories[1]);
});

for (const failing of ["projectQueuePath", "queuePath"]) {
  test("a partial append to " + failing + " restores both queues before retry", async (t) => {
    const { dir, project, options, rows } = parserFixture(t);
    const cwd = project("repo");
    const file = path.join(dir, "session.jsonl");
    fs.writeFileSync(file, sessionHeader(cwd) + assistantMessage("first", 5));
    const parse = () => parsePiIncremental({ ...options, sessionFiles: [file] });
    await parse();
    const paths = [options.queuePath, options.projectQueuePath];
    const before = paths.map(p => fs.readFileSync(p));
    const saved = JSON.stringify(options.cursors);
    fs.appendFileSync(file, assistantMessage("second", 7));
    const append = fsp.appendFile;
    const mock = t.mock.method(fsp, "appendFile", async (p, data, ...args) => {
      if (p !== options[failing]) return append(p, data, ...args);
      await append(p, data.slice(0, 10), ...args);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    await assert.rejects(parse(), { code: "ENOSPC" });
    mock.mock.restore();
    assert.equal(JSON.stringify(options.cursors), saved);
    for (const [i, p] of paths.entries()) assert.deepEqual(fs.readFileSync(p), before[i]);
    await parse();
    for (const p of paths) assert.deepEqual(rows(p).map(r => r.total_tokens), [5, 12]);
  });
}

test("Pi reports a failed rollback together with the original partial append error", async (t) => {
  const { dir, project, options } = parserFixture(t);
  const file = path.join(dir, "session.jsonl");
  fs.writeFileSync(file, sessionHeader(project("repo")) + assistantMessage("first", 5));
  await fsp.writeFile(options.projectQueuePath, '{"existing":true}\n');
  const append = fsp.appendFile;
  const originalError = new Error("injected partial append");
  const rollbackError = new Error("injected truncate failure");
  t.mock.method(fsp, "appendFile", async (p, data, ...args) => {
    assert.equal(p, options.projectQueuePath);
    await append(p, data.slice(0, 5), ...args);
    throw originalError;
  });
  t.mock.method(fsp, "truncate", async (p) => {
    assert.equal(p, options.projectQueuePath);
    throw rollbackError;
  });
  await assert.rejects(parsePiIncremental({ ...options, sessionFiles: [file] }), (err) => {
    assert.ok(err instanceof AggregateError);
    assert.equal(err.cause, originalError);
    assert.deepEqual(err.errors, [originalError, rollbackError]);
    return true;
  });
  assert.deepEqual(options.cursors, {});
});

test("distinct 64-bit file IDs do not collide after conversion to Number", async (t) => {
  const { dir, project, options, rows } = parserFixture(t);
  const cwd = project("repo");
  const first = path.join(dir, "a.jsonl");
  const second = path.join(dir, "b.jsonl");
  fs.writeFileSync(first, sessionHeader(cwd) + assistantMessage("first", 5));
  fs.writeFileSync(second, sessionHeader(cwd) + assistantMessage("other", 7));
  const ids = new Map([[first, 2n ** 54n], [second, 2n ** 54n + 1n]]);
  const decorate = (file, stat) => {
    if (!ids.has(file)) return stat;
    if (typeof stat.ino === "bigint") stat.ino = ids.get(file);
    else {
      stat.ino = Number(ids.get(file));
      stat.birthtimeMs = stat.ctimeMs;
    }
    return stat;
  };
  const open = fsp.open;
  t.mock.method(fsp, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    const stat = handle.stat.bind(handle);
    handle.stat = async (...opts) => decorate(file, await stat(...opts));
    return handle;
  });
  const stat = fsp.stat;
  t.mock.method(fsp, "stat", async (file, ...args) => decorate(file, await stat(file, ...args)));

  await parsePiIncremental({ ...options, sessionFiles: [first, second] });
  for (const queue of [options.queuePath, options.projectQueuePath]) {
    assert.equal(rows(queue).at(-1).total_tokens, 12);
  }
  const before = fs.readFileSync(options.queuePath, "utf8");
  await parsePiIncremental({ ...options, cursors: JSON.parse(JSON.stringify(options.cursors)),
    sessionFiles: [second, first] });
  assert.equal(fs.readFileSync(options.queuePath, "utf8"), before);
});
