"use strict";

// Platform registry / alias conventions. Keeps the Sessions coverage matrix in
// sync with sync.js sources, product names and the dashboard source union.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const platforms = require("../src/lib/session-platforms.json");
const { sessionHealth } = require("../src/lib/usage-health");

const root = path.join(__dirname, "..");
const syncSource = fs.readFileSync(path.join(root, "src", "commands", "sync.js"), "utf8");
const autoSources = [...syncSource.match(/const AUTO_SYNC_SOURCES = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/"([a-z0-9-]+)"/g)].map((entry) => entry[1]);
const byId = new Map(platforms.map((entry) => [entry[0], entry]));

test("registry covers every sync source and keeps canonical/alias ids consistent", () => {
  assert.equal(new Set(platforms.map((entry) => entry[0])).size, platforms.length, "duplicate registry id");
  for (const source of autoSources) {
    assert.equal(byId.has(source), true, `auto-sync source ${source} missing from session-platforms.json`);
  }
  const statuses = new Set(["supported", "alias", "routed", "request_only", "account_only", "reconciliation_required"]);
  for (const entry of platforms) {
    assert.ok(entry.length === 3 || entry.length === 4, `bad registry shape for ${entry[0]}`);
    assert.equal(statuses.has(entry[2]), true, `unknown status for ${entry[0]}: ${entry[2]}`);
    if (entry[2] === "alias" || entry[2] === "routed") {
      assert.equal(typeof entry[3], "string", `${entry[0]} needs a canonical alias target`);
      const target = byId.get(entry[3]);
      assert.ok(target, `${entry[0]} alias target ${entry[3]} missing`);
      assert.equal(target[2], "supported", `${entry[0]} alias target must be a supported source`);
    } else {
      assert.equal(entry.length, 3, `${entry[0]} should not carry an alias target`);
    }
  }
});

test("platform names and aliases follow the existing product conventions", () => {
  const expected = {
    acode: "AStudio",
    "every-code": "Every Code",
    "kilo-cli": "Kilo CLI",
    "kilo-code": "Kilo Code",
    mimo: "Mimo Code",
    dumate: "DuMate",
    kimi: "Kimi Code",
    "kimi-code": "Kimi Code (alias)",
    kilocode: "Kilo Code (alias)",
    "claude-science": "Claude Science",
    codebuddy: "CodeBuddy",
    workbuddy: "WorkBuddy",
    "workbuddy-ai": "WorkBuddy AI",
    "free-pi": "free-pi",
    deepai: "DeepAI Code",
    "prime-agent": "Prime Agent",
    omo: "OmO",
    dsh: "DeepSeek Harness",
    opensquilla: "OpenSquilla",
  };
  for (const [id, label] of Object.entries(expected)) {
    assert.equal(byId.get(id)?.[1], label, `unexpected label for ${id}`);
  }
  // The unreleased misspelling is gone; Claude Science uses the sync id.
  assert.equal(byId.has("claudescience"), false);
  assert.equal(byId.get("claude-science")[2], "request_only");
  // Kimi Code's two roots share the canonical `kimi` source; kimi-code is an alias.
  assert.equal(byId.get("kimi")[2], "supported");
  assert.deepEqual(byId.get("kimi-code"), ["kimi-code", "Kimi Code (alias)", "alias", "kimi"]);
  // Kilo Code keeps its existing `kilo-code` source id; sync id kilocode aliases it.
  assert.equal(byId.get("kilo-code")[2], "supported");
  assert.deepEqual(byId.get("kilocode"), ["kilocode", "Kilo Code (alias)", "alias", "kilo-code"]);
  // OpenSquilla stays request-only and is never given a session id.
  assert.equal(byId.get("opensquilla")[2], "request_only");
  assert.equal(byId.get("dots")[2], "routed");
});

test("dashboard source union includes every supported registry source", () => {
  const api = fs.readFileSync(path.join(root, "dashboard", "src", "lib", "sessions-api.ts"), "utf8");
  const union = api.match(/export type SessionSource =([\s\S]*?);/)[1];
  const declared = new Set([...union.matchAll(/"([a-z0-9-]+)"/g)].map((entry) => entry[1]));
  for (const [id, , status] of platforms) {
    if (status === "supported") assert.equal(declared.has(id), true, `SessionSource missing ${id}`);
  }
  for (const alias of ["kimi-code", "kilocode"]) {
    assert.equal(declared.has(alias), false, `alias ${alias} must not be a session row source`);
  }
});

test("coverage API exposes alias targets and documentation records the conventions", () => {
  const health = sessionHealth([], {});
  const claudeScience = health.session_platforms.find((entry) => entry.source === "claude-science");
  assert.equal(claudeScience?.status, "request_only");
  const kimiAlias = health.session_platforms.find((entry) => entry.source === "kimi-code");
  assert.equal(kimiAlias?.status, "alias");
  assert.equal(kimiAlias?.alias_of, "kimi");
  const kiloAlias = health.session_platforms.find((entry) => entry.source === "kilocode");
  assert.equal(kiloAlias?.alias_of, "kilo-code");

  const docs = fs.readFileSync(path.join(root, "docs", "session-platform-coverage.md"), "utf8");
  for (const phrase of ["claude-science", "kimi-code", "kilocode", "Kilo Code", "Parent-child lineage", "orphaned_subagent", "topic", "session_info", "30-minute"]) {
    assert.equal(docs.includes(phrase), true, `coverage docs missing ${phrase}`);
  }
});
