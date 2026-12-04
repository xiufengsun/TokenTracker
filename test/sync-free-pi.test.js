"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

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
        for (const field of ["dev", "birthtimeMs", "sequence", "messageIds"]) delete entry[field];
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
