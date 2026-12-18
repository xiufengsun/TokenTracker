"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createLocalApiHandler } = require("../src/lib/local-api");
const { wrappedLocales } = require("../src/lib/wrapped-locale");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-wrapped-locale-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const trackerDataDir = path.join(home, ".tokentracker", "tracker");
  const queuePath = path.join(trackerDataDir, "queue.jsonl");
  fs.mkdirSync(trackerDataDir, { recursive: true });
  fs.writeFileSync(queuePath, JSON.stringify({
    hour_start: "2026-05-01T01:00:00Z", source: "codex", model: "gpt-5", total_tokens: 10,
  }) + "\n");
  return { home, trackerDataDir, queuePath };
}

function checkLocale(html, locale) {
  assert.equal(html.match(/<html lang="([^"]+)">/)?.[1], locale);
  const payload = JSON.parse(html.match(/__TOKENTRACKER_WRAPPED__ = (.*);/)[1]);
  assert.equal(payload.lang, locale);
}

test("every offline chapter and badge has complete translations with matching placeholders", () => {
  const keys = new Set();
  const placeholders = text => [...new Set(text.match(/\{\w+\}/g))].sort();
  for (const name of ["film", "panels", "awards"]) {
    const messages = require(`../src/lib/wrapped/i18n/${name}.json`);
    for (const [key, values] of Object.entries(messages)) {
      assert.ok(!keys.has(key), `duplicate key ${key}`);
      keys.add(key);
      assert.equal(values.length, wrappedLocales.length, key);
      for (const [i, value] of values.entries()) {
        const label = `${key} (${wrappedLocales[i]})`;
        assert.ok(value.trim(), label);
        assert.deepEqual(placeholders(value), placeholders(values[0]), label);
      }
    }
  }
});

test("wrapped --html respects locale precedence and an explicit language override", (t) => {
  const { home } = fixture(t);
  const render = (overrides, ...args) => execFileSync(process.execPath, [
    path.resolve(__dirname, "../bin/tracker.js"), "wrapped", "--local", "--html", "--out", "-", ...args,
  ], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    env: {
      HOME: home, USERPROFILE: home, TOKENTRACKER_NO_TELEMETRY: "1",
      LANG: "fr_FR.UTF-8", LC_MESSAGES: "de_DE.UTF-8", ...overrides,
    },
  });
  checkLocale(render({}), "de");
  checkLocale(render({ LC_ALL: "zh_HK.UTF-8" }), "zh-TW");
  checkLocale(render({ LC_ALL: "zh_HK.UTF-8" }, "--lang", "fr"), "fr");
});

test("the local Wrapped endpoint preserves the dashboard language, including both Chinese scripts", async (t) => {
  const { trackerDataDir, queuePath } = fixture(t);
  const handler = createLocalApiHandler({ queuePath, trackerDataDir });
  for (const language of [...wrappedLocales, "zh", "unsupported"]) {
    const url = new URL("/functions/tokentracker-wrapped-html", "http://127.0.0.1:7680");
    url.searchParams.set("lang", language);
    const req = { method: "GET", headers: { host: url.host }, url: url.pathname + url.search };
    let html;
    const res = {
      writeHead(status) { assert.equal(status, 200); },
      end(chunk) { html = String(chunk); },
    };
    assert.equal(await handler(req, res, url), true);
    checkLocale(html, language === "unsupported" ? "en" : language === "zh" ? "zh-CN" : language);
  }
});
