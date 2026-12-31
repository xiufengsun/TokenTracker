"use strict";

const { before, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
let radarLanguage;
let watchRadarTranslation;
let subscribeRadarTranslationReady;
const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

before(async () => {
  ({ radarLanguage, watchRadarTranslation, subscribeRadarTranslationReady } = await import("../dashboard/src/lib/reset-radar-translation.js"));
});

afterEach(() => {
  delete globalThis.Translator;
  delete globalThis.LanguageDetector;
  if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
  else delete globalThis.navigator;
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

it("offers a second preparation click when detector download consumes transient activation", async () => {
  let active = true, detectorReady = false, translatorReady = false, translatorCreates = 0;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userActivation: { get isActive() { return active; } } } });
  globalThis.LanguageDetector = {
    availability: async () => detectorReady ? "available" : "downloadable",
    create: async () => {
      if (!detectorReady) { assert.equal(active, true); detectorReady = true; active = false; }
      return { detect: async () => [{ detectedLanguage: "fr", confidence: 0.99 }] };
    },
  };
  globalThis.Translator = {
    availability: async () => translatorReady ? "available" : "downloadable",
    create: async () => {
      translatorCreates++;
      if (!active && !translatorReady) throw new DOMException("activation required", "NotAllowedError");
      translatorReady = true;
      return { translate: async () => "已重置" };
    },
  };
  const text = "Réinitialisation prévue";
  assert.equal((await request(text, "zh-CN", true)).status, "downloadable");
  assert.equal(translatorCreates, 0);
  active = true;
  const translated = await request(text, "zh-CN", true);
  assert.equal(translated.status, "translated");
  assert.deepEqual(translated.fields, ["已重置"]);
  assert.equal(translatorCreates, 1);
});

it("notifies waiting entries after successful preparation even if this text stays identical", async () => {
  let modelReady = false;
  const seen = [];
  const unsubscribe = subscribeRadarTranslationReady(target => seen.push(target));
  globalThis.Translator = {
    availability: async () => modelReady ? "available" : "downloadable",
    create: async () => { modelReady = true; return { translate: async text => text }; },
  };
  try {
    assert.equal((await request("First unchanged announcement", "fr")).status, "downloadable");
    assert.equal(await request("First unchanged announcement", "fr", true), null);
    assert.deepEqual(seen, ["fr"]);
  } finally { unsubscribe(); }
});

it("a trusted click joining a pending passive preflight can prepare the model", async () => {
  let release, creates=0;
  const availability = new Promise(resolve => { release = resolve; });
  globalThis.Translator = {
    availability: () => availability,
    create: async () => { creates++; return { translate: async () => "Bereit" }; },
  };
  const first = request("Joining preflight", "de");
  await new Promise(setImmediate);
  const second = request("Joining preflight", "de", true);
  release("downloadable");
  const [passive, clicked] = await Promise.all([first, second]);
  assert.equal(creates, 1);
  assert.equal(passive.status, "translated");
  assert.equal(clicked, passive);
});

it("an activation-specific create rejection preserves the preparation affordance", async () => {
  globalThis.Translator = {
    availability: async () => "downloadable",
    create: async () => { throw new DOMException("activation expired", "NotAllowedError"); },
  };
  assert.equal((await request("Activation expired", "ja", true)).status, "downloadable");
});
