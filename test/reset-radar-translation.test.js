"use strict";

const { before, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
let radarLanguage;
let watchRadarTranslation;

before(async () => {
  ({ radarLanguage, watchRadarTranslation } = await import("../dashboard/src/lib/reset-radar-translation.js"));
});

afterEach(() => {
  delete globalThis.Translator;
  delete globalThis.LanguageDetector;
});

function request(text, locale, activated = false) {
  return new Promise((resolve) => watchRadarTranslation([text], locale, resolve, activated));
}

it("maps all resolved locales, including both Chinese scripts and future RTL tags", () => {
  assert.deepEqual(
    ["en", "zh-CN", "zh-TW", "ja", "ko", "de", "fr", "ar-eg"].map(radarLanguage),
    ["en", "zh-Hans", "zh-Hant", "ja", "ko", "de", "fr", "ar-EG"],
  );
});

it("deduplicates local work, skips links, and keeps separate results per locale", async () => {
  const calls = [];
  let destroyed = 0;
  globalThis.Translator = {
    availability: async () => "available",
    create: async ({ sourceLanguage, targetLanguage }) => ({
      translate: async (text) => {
        calls.push([sourceLanguage, targetLanguage, text]);
        return targetLanguage === "de" ? "Zurückgesetzt" : "更新済み";
      },
      destroy: () => destroyed++,
    }),
  };
  const text = "Reset https://example.org/source";
  assert.equal(await request(text, "en-US"), null);
  const [a, b] = await Promise.all([request(text, "de"), request(text, "de")]);
  assert.equal(a, b);
  assert.deepEqual(a.fields, ["Zurückgesetzt https://example.org/source"]);
  assert.equal(await request(text, "de"), a);
  assert.deepEqual((await request(text, "ja")).fields, ["更新済み https://example.org/source"]);
  assert.deepEqual(calls, [["en", "de", "Reset"], ["en", "ja", "Reset"]]);
  assert.equal(destroyed, 2);
});

it("requires activation for downloads and falls back on missing, failed or identical output", async () => {
  const text = "Weekly quota";
  assert.equal((await request(text, "ko")).status, "unavailable");
  let created = 0;
  globalThis.Translator = {
    availability: async () => "downloadable",
    create: async () => {
      created++;
      throw new Error("model failed");
    },
  };
  assert.equal((await request(text, "ko")).status, "downloadable");
  assert.equal(created, 0);
  assert.equal((await request(text, "ko", true)).status, "unavailable");
  assert.equal(created, 1);
  globalThis.Translator.create = async () => ({ translate: async (input) => input });
  assert.equal(await request(text, "ko", true), null);
});

it("requires confident detection for non-English prose and skips the same language", async () => {
  const text = "Réinitialisation des crédits";
  assert.equal((await request(text, "de")).status, "unavailable");
  globalThis.LanguageDetector = {
    availability: async () => "available",
    create: async () => ({ detect: async () => [{ detectedLanguage: "fr", confidence: 0.99 }] }),
  };
  assert.equal(await request(text, "fr-CA"), null);
  let pair;
  globalThis.Translator = {
    availability: async (options) => {
      pair = options;
      return "unavailable";
    },
    create: () => assert.fail(),
  };
  assert.equal((await request(text, "de")).status, "unavailable");
  assert.deepEqual(pair, { sourceLanguage: "fr", targetLanguage: "de" });
});

it("aborts detached entries and discards late model results", async () => {
  let finish;
  let signal;
  let destroyed = false;
  globalThis.Translator = {
    availability: async () => "available",
    create: async (options) => ({
      translate: () => new Promise((resolve) => {
        signal = options.signal;
        finish = resolve;
      }),
      destroy: () => { destroyed = true; },
    }),
  };
  const seen = [];
  const stop = watchRadarTranslation(["Delayed reset"], "fr", (result) => seen.push(result));
  await new Promise(setImmediate);
  stop();
  assert.ok(signal.aborted);
  finish("Trop tard");
  await new Promise(setImmediate);
  assert.ok(destroyed);
  delete globalThis.Translator;
  assert.equal((await request("Delayed reset", "fr")).status, "unavailable");
  assert.deepEqual(seen, []);
});
