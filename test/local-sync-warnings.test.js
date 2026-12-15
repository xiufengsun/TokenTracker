"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { localSyncWarnings } = require("../src/lib/local-api");

test("sync notices keep only known codes, even before the last 4 KB of output", () => {
  const logs = [
    "Qoder (new) sync: 1 session path could not be read (EPERM); kept previously recorded usage instead of treating it as deleted.",
    "Qoder CN (new) sync: 4 session paths could not be read (EACCES); kept previously recorded usage instead of treating it as deleted.",
    "Cursor sync: failed to export usage at /private/path",
    "x".repeat(5000),
  ].join("\r\n");
  assert.deepEqual(localSyncWarnings(logs), ["qoder_unreadable", "cursor_export_failed"]);
  assert.deepEqual(localSyncWarnings(logs.split("\r\n")[1]), ["qoder_unreadable"]);
});

test("an empty scan or a different provider failure never blames the Cursor CSV or Qoder", () => {
  assert.deepEqual(localSyncWarnings(""), []);
  assert.deepEqual(localSyncWarnings("Cursor Grok Bot sync: billing unavailable"), []);
  assert.deepEqual(localSyncWarnings("Unrelated: Qoder (new) sync: token error"), []);
});
