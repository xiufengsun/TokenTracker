"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { buildGitOutcomes } = require("../src/lib/git-outcomes");

test("Git outcomes attributes only the single overlapping metadata-only session", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-git-home-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tt-git-repo-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_DATE: "2026-07-18T01:30:00Z", GIT_COMMITTER_DATE: "2026-07-18T01:30:00Z" } });
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "TokenTracker Test");
  fs.writeFileSync(path.join(repo, "file.txt"), "safe");
  git("add", "file.txt");
  git("commit", "-m", "implement metadata feature");
  const sessions = [{
    session_hash: "session-hash",
    project_ref: repo,
    started_at: "2026-07-18T01:00:00Z",
    ended_at: "2026-07-18T01:20:00Z",
    source: "codex",
    model: "gpt-test",
  }];
  const outcomes = await buildGitOutcomes(sessions, { home, force: true, maxAgeDays: 100_000 });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].session_hash, "session-hash");
  assert.equal(outcomes[0].accepted, true);
  assert.equal(Object.hasOwn(outcomes[0], "subject"), false);
  assert.equal(Object.hasOwn(outcomes[0], "diff"), false);
  const cached = await buildGitOutcomes(sessions, { home, maxAgeDays: 100_000 });
  assert.deepEqual(cached, outcomes);
});

// Attribution runs git inside every recent session's working directory. On
// macOS each protected location it touches (~/Documents, ~/Downloads, another
// app's container) raises its own TCC consent prompt, so a cached run must not
// enter those directories at all — the dashboard polls this endpoint often.
test("a cached attribution run never touches the project directory", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-git-quiet-home-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tt-git-quiet-repo-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_DATE: "2026-07-18T01:30:00Z", GIT_COMMITTER_DATE: "2026-07-18T01:30:00Z" } });
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "TokenTracker Test");
  fs.writeFileSync(path.join(repo, "file.txt"), "safe");
  git("add", "file.txt");
  git("commit", "-m", "work");
  const sessions = [{
    session_hash: "quiet-hash",
    project_ref: repo,
    started_at: "2026-07-18T01:00:00Z",
    ended_at: "2026-07-18T01:20:00Z",
    source: "codex",
    model: "gpt-test",
  }];

  const first = await buildGitOutcomes(sessions, { home, force: true, maxAgeDays: 100_000 });
  assert.equal(first.length, 1);

  // Renaming the directory away makes any probe observable: the old code called
  // fs.existsSync(project_ref) and spawned git there before consulting the
  // cache, so it would have lost the attribution. A quiet run keeps it.
  const moved = `${repo}-moved`;
  fs.renameSync(repo, moved);
  try {
    const cached = await buildGitOutcomes(sessions, { home, maxAgeDays: 100_000 });
    assert.deepEqual(cached, first, "cached run must serve the sidecar without probing project_ref");
  } finally {
    fs.renameSync(moved, repo);
  }
});

// macOS raises a separate TCC consent dialog per protected location, and ad-hoc
// signing resets that consent on every update, so an opt-in beta must not walk
// into ~/Documents or ~/Downloads on its own.
test("attribution never enters a TCC-protected location", { skip: process.platform !== "darwin" ? "macOS-only guard" : false }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-git-tcc-home-"));
  const repo = path.join(home, "Documents", "project");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_DATE: "2026-07-18T01:30:00Z", GIT_COMMITTER_DATE: "2026-07-18T01:30:00Z" } });
  git("init");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "TokenTracker Test");
  fs.writeFileSync(path.join(repo, "file.txt"), "safe");
  git("add", "file.txt");
  git("commit", "-m", "work in a protected folder");
  const sessions = [{
    session_hash: "tcc-hash",
    project_ref: repo,
    started_at: "2026-07-18T01:00:00Z",
    ended_at: "2026-07-18T01:20:00Z",
    source: "codex",
    model: "gpt-test",
  }];

  const probed = [];
  const realExistsSync = fs.existsSync;
  fs.existsSync = (target) => {
    if (typeof target === "string" && target.startsWith(path.join(home, "Documents"))) probed.push(target);
    return realExistsSync(target);
  };
  try {
    assert.deepEqual(await buildGitOutcomes(sessions, { home, force: true, maxAgeDays: 100_000 }), []);
    assert.deepEqual(probed, [], "a protected directory must not be probed at all");

    // Opting in restores attribution for anyone who keeps repos there.
    process.env.TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS = "1";
    const optedIn = await buildGitOutcomes(sessions, { home, force: true, maxAgeDays: 100_000 });
    assert.equal(optedIn.length, 1);
    assert.equal(optedIn[0].session_hash, "tcc-hash");
  } finally {
    delete process.env.TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS;
    fs.existsSync = realExistsSync;
  }
});

test("TOKENTRACKER_DISABLE_GIT_ATTRIBUTION keeps attribution out of project directories", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-git-off-home-"));
  const missing = path.join(os.tmpdir(), "tt-git-off-nonexistent");
  const sessions = [{
    session_hash: "off-hash",
    project_ref: missing,
    started_at: "2026-07-18T01:00:00Z",
    ended_at: "2026-07-18T01:20:00Z",
    source: "codex",
    model: "gpt-test",
  }];
  const previous = process.env.TOKENTRACKER_DISABLE_GIT_ATTRIBUTION;
  process.env.TOKENTRACKER_DISABLE_GIT_ATTRIBUTION = "1";
  try {
    assert.deepEqual(await buildGitOutcomes(sessions, { home, force: true, maxAgeDays: 100_000 }), []);
    // Nothing was written, so nothing was probed.
    assert.equal(fs.existsSync(`${path.join(home, ".tokentracker", "tracker", "auto-outcomes.jsonl")}.meta.json`), false);
  } finally {
    if (previous === undefined) delete process.env.TOKENTRACKER_DISABLE_GIT_ATTRIBUTION;
    else process.env.TOKENTRACKER_DISABLE_GIT_ATTRIBUTION = previous;
  }
});

// One session, 01:00 to 01:20. Commits default to 01:30, inside its window.
function outcomeFixture(name) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `tt-git-${name}-home-`));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `tt-git-${name}-repo-`));
  const gitAt = (date, ...args) => execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  }).trim();
  const git = (...args) => gitAt("2026-07-18T01:30:00Z", ...args);
  const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
  git("init");
  git("config", "user.email", "me@example.com");
  git("config", "user.name", "Local Author");
  write("file.txt", "base");
  git("add", "file.txt");
  // Hours before the session, so it is never an outcome.
  gitAt("2026-07-17T12:00:00Z", "commit", "-m", "base");
  git("branch", "-M", "main");
  const commit = (text, ...extra) => {
    write("file.txt", text);
    git("add", "file.txt");
    git("commit", "-m", text, ...extra);
    return git("rev-parse", "HEAD").slice(0, 12);
  };
  const sessions = [{
    session_hash: `${name}-hash`,
    project_ref: repo,
    started_at: "2026-07-18T01:00:00Z",
    ended_at: "2026-07-18T01:20:00Z",
    source: "codex",
    model: "gpt-test",
  }];
  const build = (options = {}) => buildGitOutcomes(sessions, { home, maxAgeDays: 100_000, ...options });
  const sidecar = path.join(home, ".tokentracker", "tracker", "auto-outcomes.jsonl");
  return { git, gitAt, write, commit, build, sessions, repo, sidecar, meta: `${sidecar}.meta.json` };
}

const hashes = (outcomes) => outcomes.map((row) => row.commit_hash).sort();

test("a stash made during a session is not an outcome", async () => {
  const { git, write, commit, build, sidecar, meta } = outcomeFixture("stash");
  const own = commit("own work");
  write("file.txt", "unfinished");
  write("new.txt", "untracked");
  git("stash", "push", "-u");
  // Guard the fixture: git stores this stash as a merge, an index and an untracked commit.
  assert.equal(git("rev-parse", "refs/stash^@").split("\n").length, 3);

  assert.deepEqual(hashes(await build({ force: true })), [own]);

  const saved = fs.readFileSync(sidecar, "utf8") + fs.readFileSync(meta, "utf8");
  for (const secret of ["me@example.com", "Local Author", "own work"]) {
    assert.equal(saved.includes(secret), false, `${secret} must not be saved`);
  }
});

test("a merge commit is not an outcome, the commits it brings in are", async () => {
  const { git, commit, build } = outcomeFixture("merge");
  git("checkout", "-b", "feature");
  const first = commit("first");
  const second = commit("second");
  git("checkout", "main");
  git("merge", "--no-ff", "-m", "Merge feature", "feature");
  git("branch", "-D", "feature");

  assert.deepEqual(hashes(await build({ force: true })), [first, second].sort());
});

test("a fetched squash merge under another address still counts once its branch is gone", async () => {
  const { git, commit, build } = outcomeFixture("squash");
  git("checkout", "-b", "squashed");
  const squash = commit("own work (#1)", "--author=Local Author <1+me@users.noreply.example>");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "main");
  git("branch", "-D", "squashed");

  assert.deepEqual(hashes(await build({ force: true })), [squash]);
});

test("a revert is still listed as not accepted", async () => {
  const { git, commit, build } = outcomeFixture("revert");
  const own = commit("own work");
  git("revert", "--no-edit", "HEAD");
  const revert = git("rev-parse", "HEAD").slice(0, 12);

  const accepted = Object.fromEntries((await build({ force: true })).map((row) => [row.commit_hash, row.accepted]));
  assert.deepEqual(accepted, { [own]: true, [revert]: false });
});

test("results saved under older rules are rebuilt, current ones are served", async () => {
  const { commit, build, sidecar, meta } = outcomeFixture("version");
  const own = commit("own work");
  await build({ force: true });
  const current = JSON.parse(fs.readFileSync(meta, "utf8"));
  const marker = { timestamp: "2026-07-18T01:30:00Z", commit_hash: "saved-earlier" };
  const reopen = (overrides) => {
    fs.writeFileSync(sidecar, `${JSON.stringify(marker)}\n`);
    fs.writeFileSync(meta, JSON.stringify({ ...current, ...overrides }));
    return build();
  };
  const now = new Date().toISOString();
  const expired = "2026-07-18T02:00:00Z";

  // Sessions and refs are unchanged in all four cases. A fresh timestamp meets
  // the first cache check, an expired one the second.
  assert.deepEqual(hashes(await reopen({ version: 2, generated_at: now })), [own]);
  assert.deepEqual(hashes(await reopen({ version: 2, generated_at: expired })), [own]);
  assert.deepEqual(hashes(await reopen({ version: 3, generated_at: now })), [own]);
  assert.deepEqual(hashes(await reopen({ version: 3, generated_at: expired })), [own]);
  assert.deepEqual(hashes(await reopen({ generated_at: now })), ["saved-earlier"]);
  assert.deepEqual(hashes(await reopen({ generated_at: expired })), ["saved-earlier"]);
});

test("corrected session start invalidates both levels of cached attribution", async () => {
  const {git, gitAt, write, sessions, build}=outcomeFixture("correct-start");
  write("file.txt", "earlier work");
  git("add","file.txt");
  gitAt("2026-07-18T00:40:00Z","commit","-m","earlier work");
  const own=git("rev-parse","HEAD").slice(0,12);
  assert.deepEqual(hashes(await build({force:true})),[]);
  sessions[0].started_at="2026-07-18T00:30:00Z";
  assert.deepEqual(hashes(await build()),[own]);
});

test("corrected source and model are reflected even within the cheap cache TTL", async () => {
  const {commit,sessions,build}=outcomeFixture("correct-labels");
  commit("work");
  assert.equal((await build({force:true}))[0].model,"gpt-test");
  sessions[0].source="claude";
  const sourceRows=await build();
  assert.equal(sourceRows[0].tool,"claude");
  assert.equal(sourceRows[0].model,"gpt-test");
  sessions[0].model="gpt-corrected";
  const modelRows=await build();
  assert.equal(modelRows[0].tool,"claude");
  assert.equal(modelRows[0].model,"gpt-corrected");
});

test("after the probe TTL, commits on detached HEAD are visible without any ref moving", async () => {
  const {git,commit,build,meta}=outcomeFixture("detached");
  const first=commit("first");
  assert.deepEqual(hashes(await build({force:true})),[first]);
  const refs=git("for-each-ref","--format=%(objectname)");
  git("checkout","--detach");
  const detached=commit("detached work");
  assert.equal(git("for-each-ref","--format=%(objectname)"),refs);
  const saved=JSON.parse(fs.readFileSync(meta,"utf8"));
  fs.writeFileSync(meta,JSON.stringify({...saved,generated_at:"2026-07-18T02:00:00Z"}));
  assert.deepEqual(hashes(await build()),[first,detached].sort());
});

test("after the probe TTL, work in another detached linked worktree invalidates cache", async () => {
  const {git,commit,build,meta,repo}=outcomeFixture("linked-detached");
  const first=commit("first");
  assert.deepEqual(hashes(await build({force:true})),[first]);
  const refs=git("for-each-ref","--format=%(objectname)");
  const linked=repo+"-linked";
  git("worktree","add","--detach",linked,"HEAD");
  const linkedGit=(...args)=>execFileSync("git",args,{cwd:linked,encoding:"utf8",stdio:["ignore","pipe","ignore"],env:{...process.env,GIT_AUTHOR_DATE:"2026-07-18T01:30:00Z",GIT_COMMITTER_DATE:"2026-07-18T01:30:00Z"}}).trim();
  fs.writeFileSync(path.join(linked,"file.txt"),"linked work");
  linkedGit("add","file.txt");
  linkedGit("commit","-m","linked");
  const detached=linkedGit("rev-parse","HEAD").slice(0,12);
  assert.equal(git("for-each-ref","--format=%(objectname)"),refs);
  assert.ok(git("log","--all","--format=%h").includes(detached.slice(0,7)));
  const saved=JSON.parse(fs.readFileSync(meta,"utf8"));
  fs.writeFileSync(meta,JSON.stringify({...saved,generated_at:"2026-07-18T02:00:00Z"}));
  assert.deepEqual(hashes(await build()),[first,detached].sort());
});
