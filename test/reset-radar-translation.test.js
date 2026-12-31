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
it("stalled translator availability releases both run slots on deadline and preserves its API receiver", async () => {
  const held = [];
  let called = 0;
  const realTimeout = globalThis.setTimeout;
  const api = {
    availability() {
      assert.equal(this, api);
      if (++called <= 2) return new Promise(resolve => held.push(resolve));
      return Promise.resolve("available");
    },
    create: async () => ({ translate: async () => "Bereit nach Frist" }),
  };
  globalThis.Translator = api;
  globalThis.setTimeout = (fn, delay, ...args) => realTimeout(fn, delay === 120000 ? 20 : delay, ...args);
  try {
    const pending = [request("Stalled one", "de"), request("Stalled two", "de"), request("Pending three", "de")];
    const result = await Promise.race([Promise.all(pending), new Promise(resolve => realTimeout(() => resolve(null), 200))]);
    held.forEach(resolve => resolve("unavailable"));
    await Promise.all(pending);
    assert.ok(result, "two stalled availability checks must not starve the queued entry");
    assert.equal(result[0].status, "unavailable");
    assert.equal(result[1].status, "unavailable");
    assert.deepEqual(result[2].fields, ["Bereit nach Frist"]);
  } finally { globalThis.setTimeout = realTimeout; }
});

it("stalled detector availability releases slots when entries are detached", async () => {
  let calls = 0;
  const held = [];
  const detector = {
    availability() {
      assert.equal(this, detector);
      if (++calls <= 2) return new Promise(resolve => held.push(resolve));
      return Promise.resolve("unavailable");
    },
  };
  globalThis.LanguageDetector = detector;
  globalThis.Translator = { availability: async () => "available", create: async () => ({ translate: async () => "Dritter Eintrag" }) };
  const seen = [];
  const stop1 = watchRadarTranslation(["Detached detector one"], "de", value => seen.push(value));
  const stop2 = watchRadarTranslation(["Detached detector two"], "de", value => seen.push(value));
  const third = request("Queued detector three", "de");
  await new Promise(setImmediate);
  stop1();
  stop2();
  const result = await Promise.race([third, new Promise(resolve => setTimeout(() => resolve(null), 200))]);
  held.forEach(resolve => resolve("unavailable"));
  await third;
  assert.ok(result, "detached availability jobs must release both slots");
  assert.deepEqual(result.fields, ["Dritter Eintrag"]);
  assert.deepEqual(seen, []);
});

it("publishes confirmed model preparation even when the preparing row is detached, without publishing the cancelled result", async () => {
  const notifications = [], cancelled = [];
  let ready = false, started;
  const began = new Promise(resolve => { started = resolve; });
  globalThis.Translator = {
    availability: async () => ready ? "available" : "downloadable",
    create: async () => {
      ready = true;
      return {
        translate: (text, { signal }) => text === "Preparing row will disappear"
          ? new Promise((_resolve, reject) => {
            started();
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          })
          : Promise.resolve("Andere Zeile vorbereitet"),
      };
    },
  };
  let waitingResult;
  const unsubscribe = subscribeRadarTranslationReady(target => {
    notifications.push(target);
    waitingResult = request("Mounted waiting row", "de");
  });
  try {
    assert.equal((await request("Mounted waiting row", "de")).status, "downloadable");
    const stop = watchRadarTranslation(["Preparing row will disappear"], "de", value => cancelled.push(value), true);
    await began;
    stop();
    await new Promise(setImmediate);
    assert.deepEqual(notifications, ["de"]);
    assert.deepEqual((await waitingResult).fields, ["Andere Zeile vorbereitet"]);
    assert.deepEqual(cancelled, []);
  } finally { unsubscribe(); }
});

it("does not notify waiting entries when preparation never became ready or returned an unusable model", async () => {
  const notifications = [];
  const unsubscribe = subscribeRadarTranslationReady(target => notifications.push(target));
  try {
    let entered;
    const began = new Promise(resolve => { entered = resolve; });
    globalThis.Translator = {
      availability: async () => "downloadable",
      create: ({ signal }) => new Promise((_resolve, reject) => {
        entered();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    };
    const stop = watchRadarTranslation(["Cancelled before preparation"], "de", () => assert.fail("cancelled result"), true);
    await began;
    stop();
    await new Promise(setImmediate);
    assert.deepEqual(notifications, []);
    globalThis.Translator.create = async () => ({ destroy() {} });
    assert.equal((await request("Invalid prepared model", "de", true)).status, "unavailable");
    assert.deepEqual(notifications, []);
  } finally { unsubscribe(); }
});
it("discards a late translation when the implementation resolves after its deadline", async () => {
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => realTimeout(fn, delay === 120000 ? 15 : delay, ...args);
  globalThis.Translator = {
    availability: async () => "available",
    create: async () => ({ translate: () => new Promise(resolve => realTimeout(() => resolve("Zu spät"), 45)) }),
  };
  try {
    assert.equal((await request("Late after deadline", "de")).status, "unavailable");
  } finally { globalThis.setTimeout = realTimeout; }
});
