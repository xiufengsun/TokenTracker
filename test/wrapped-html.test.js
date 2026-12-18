"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { aggregateWrapped } = require("../src/lib/wrapped-aggregator");
const { renderWrappedHtml, serializeForScript } = require("../src/lib/wrapped-html");
const { parseArgs } = require("../src/commands/wrapped");
const { createLocalApiHandler } = require("../src/lib/local-api");

function sampleRows() {
  return [
    {
      source: "claude",
      model: "claude-opus-4-6",
      hour_start: "2026-03-10T02:00:00.000Z",
      input_tokens: 100_000,
      cached_input_tokens: 900_000,
      cache_creation_input_tokens: 50_000,
      output_tokens: 20_000,
      reasoning_output_tokens: 5_000,
      total_tokens: 1_075_000,
      conversation_count: 4,
    },
    {
      source: "codex",
      model: "gpt-5.4",
      hour_start: "2026-06-15T14:30:00.000Z",
      input_tokens: 200_000,
      cached_input_tokens: 400_000,
      cache_creation_input_tokens: 0,
      output_tokens: 50_000,
      reasoning_output_tokens: 12_000,
      total_tokens: 650_000,
      conversation_count: 3,
    },
    {
      source: "cursor",
      model: "claude-opus-4-6",
      hour_start: "2025-11-20T08:00:00.000Z",
      input_tokens: 10_000,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 2_000,
      reasoning_output_tokens: 0,
      total_tokens: 12_000,
      conversation_count: 1,
    },
  ];
}

test("aggregateWrapped populates enriched monthly, hourly, weekday, daily, flows, and persona fields", () => {
  const w = aggregateWrapped(sampleRows(), { year: 2026, tzOffsetMinutes: 480 });
  assert.equal(w.year, 2026);
  assert.deepEqual(w.available_years, [2026, 2025]);
  assert.equal(w.monthly.length, 12);
  assert.equal(w.weekday.length, 7);
  assert.equal(w.hourly.length, 24);
  assert.equal(w.daily.length, 2);
  assert.ok(w.flows.length >= 2);
  assert.equal(w.flows[0].source, "claude");
  assert.equal(w.flows[0].model, "claude-opus-4-6");
  // 02:00 UTC + 8h = 10:00 local
  assert.equal(w.peak_hour.hour, 10);
  assert.ok(w.totals.cache_hit_ratio > 0.7);
  assert.ok(w.totals.estimated_cost_usd > 0);
  assert.ok(w.totals.cache_saved_usd > 0);
  assert.ok(w.persona && w.persona.id && w.persona.title_en && w.persona.title_zh);
});

test("renderWrappedHtml builds a self-contained, XSS-safe HTML document with zero external resources", () => {
  const w = aggregateWrapped(sampleRows(), { year: 2026 });
  const maliciousHandle = '</script><img src=x onerror="alert(1)">';
  const html = renderWrappedHtml(w, { handle: maliciousHandle, lang: "zh" });

  assert.match(html, /^<!DOCTYPE html>/i);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /window\.__TOKENTRACKER_WRAPPED__/);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href="https?:/i);
  // Embedded JSON must escape angle brackets so </script> cannot break out
  assert.doesNotMatch(html, /<\/script><img src=x/);
  assert.match(html, /\\u003c\/script\\u003e/);
  // Every inline script block must parse as valid JS
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 2);
  for (const [, code] of scripts) {
    assert.doesNotThrow(() => new Function(code));
  }
});

test("serializeForScript escapes dangerous characters", () => {
  const out = serializeForScript({ s: "</script>&\u2028\u2029" });
  assert.ok(!out.includes("</script>"));
  assert.ok(!out.includes("&"));
  assert.ok(!out.includes("\u2028"));
  assert.ok(!out.includes("\u2029"));
});

test("wrapped CLI parseArgs handles html export flags and rejects conflicts", () => {
  const opts = parseArgs(["--year", "2026", "--html", "--out", "/tmp/w.html", "--open", "--handle", "alice", "--lang", "zh", "--utc"]);
  assert.equal(opts.year, 2026);
  assert.equal(opts.html, true);
  assert.equal(opts.out, "/tmp/w.html");
  assert.equal(opts.open, true);
  assert.equal(opts.handle, "alice");
  assert.equal(opts.lang, "zh");
  assert.equal(opts.utc, true);

  // --out implies --html
  const implied = parseArgs(["--out", "report.html"]);
  assert.equal(implied.html, true);
  assert.equal(implied.out, "report.html");

  assert.throws(() => parseArgs(["--json", "--html"]), /cannot be combined/);
  for (const lang of ["en", "zh-CN", "zh-TW", "ja", "ko", "de", "fr"]) {
    assert.equal(parseArgs(["--lang", lang]).lang, lang);
  }
  assert.equal(parseArgs(["--lang", "zh-Hant-HK"]).lang, "zh-TW");
  assert.throws(() => parseArgs(["--lang", "unknown"]), /--lang expects/);
  assert.throws(() => parseArgs(["--lang"]), /--lang expects/);
});

test("local API serves /functions/tokentracker-wrapped-html with optional attachment header", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-wrapped-api-"));
  const queuePath = path.join(tmpDir, "queue.jsonl");
  fs.writeFileSync(
    queuePath,
    sampleRows().map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8",
  );

  try {
    const handler = createLocalApiHandler({ queuePath });
    const req = {
      method: "GET",
      url: "/functions/tokentracker-wrapped-html?year=2026&tz=480&lang=zh&handle=demo&download=1",
      headers: { host: "127.0.0.1:7680" },
    };
    let statusCode = 0;
    let headers = {};
    let body = "";
    const res = {
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      writeHead(code, h) {
        statusCode = code;
        for (const [k, v] of Object.entries(h || {})) headers[k.toLowerCase()] = v;
      },
      end(chunk) { body += chunk ? String(chunk) : ""; },
    };

    const url = new URL(req.url, "http://127.0.0.1:7680");
    const handled = await handler(req, res, url);
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    assert.match(headers["content-type"], /text\/html/i);
    assert.match(headers["content-disposition"], /tokentracker-wrapped-2026\.html/);
    assert.match(body, /<!DOCTYPE html>/i);
    assert.match(body, /"handle":"demo"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("the shared file includes only the selected calendar and public display fields", () => {
  const w = aggregateWrapped([{
    ...sampleRows()[0],
    source: "claude@private-profile",
    model: "private-router/claude-opus-4-6",
    hour_start: "2024-02-29T06:00:00Z",
  }]);
  w.extra = "private-note";
  w.available_years.push(2021);
  const html = renderWrappedHtml(w);
  const payload = JSON.parse(html.match(/__TOKENTRACKER_WRAPPED__ = (.*);/)[1]);
  assert.doesNotMatch(html, /private-note|private-profile|private-router/);
  assert.equal(payload.data.available_years, undefined);
  assert.equal(payload.data.daily.length, 366);
  assert.equal(payload.data.daily[59], w.totals.tokens);
  assert.equal(payload.data.daily.reduce((a, b) => a + b, 0), w.totals.tokens);
  assert.ok(payload.brands.sources.claude);
  assert.ok(payload.brands.models["claude-opus-4-6"]);
  assert.match(html, /Copyright \(c\) 2023 LobeHub/);
});

test("reading Wrapped with a different instance marker never resets local session or upload state", async (t) => {
  for (const endpoint of ["tokentracker-wrapped", "tokentracker-wrapped-html"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-wrapped-read-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const queuePath = path.join(dir, "queue.jsonl");
    fs.writeFileSync(queuePath, JSON.stringify(sampleRows()[0]) + "\n");
    const state = {
      "runtime-instance.json": { fingerprint: "previous" },
      "relay-cookies.json": {},
      "queue.state.json": { offset: 123, cloudBaselineOffset: 100 },
      "cloud-upload-owner.json": { owner: "local" },
      "upload.throttle.json": { lastSuccessAtMs: 1000 },
    };
    for (const [name, value] of Object.entries(state)) {
      fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
    }
    const handler = createLocalApiHandler({ queuePath, trackerDataDir: dir });
    const url = new URL(`http://127.0.0.1:7680/functions/${endpoint}?year=2026`);
    const req = { method:"GET", headers:{ host: url.host }, url: url.pathname + url.search };
    let status;
    const res = { setHeader() {}, writeHead(code) { status=code; }, end() {} };
    await handler(req, res, url);
    assert.equal(status, 200);
    for (const [name, value] of Object.entries(state)) {
      assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), JSON.stringify(value), name);
    }
    req.headers["x-tokentracker-instance"] = "https://wrong.example.invalid";
    await handler(req, res, url);
    assert.equal(status, 409);
  }
});

test("each annual distinction has a unique engraving and survives the offline export", () => {
  const base = {
    source: "codex", model: "gpt-5.4", hour_start: "2026-03-10T12:00:00Z",
    total_tokens: 100, input_tokens: 100,
  };
  const cases = [
    ["token_titan", [{ ...base, total_tokens: 50_000_000_000, input_tokens: 50_000_000_000 }]],
    ["night_architect", [{ ...base, hour_start: "2026-03-10T23:00:00Z" }]],
    ["polyglot_conductor", Array.from({ length: 5 }, (_, i) => ({ ...base, source: "tool" + i }))],
    ["relentless_builder", Array.from({ length: 30 }, (_, i) => ({
      ...base, hour_start: new Date(Date.UTC(2026, 2, i + 1, 12)).toISOString(),
    }))],
    ["deep_thinker", [{ ...base, input_tokens: 90, output_tokens: 10, reasoning_output_tokens: 10 }]],
    ["cache_whisperer", [{ ...base, input_tokens: 20, cached_input_tokens: 80 }]],
    ["weekend_alchemist", [{ ...base, hour_start: "2026-03-07T12:00:00Z" }]],
    ["frontier_explorer", Array.from({ length: 8 }, (_, i) => ({ ...base, model: "model" + i }))],
    ["flow_crafter", [base]],
  ];
  const shapes = new Set();
  const motifs = new Set();
  for (const [id, rows] of cases) {
    const wrapped = aggregateWrapped(rows);
    const html = renderWrappedHtml(wrapped);
    const { data } = JSON.parse(html.match(/__TOKENTRACKER_WRAPPED__ = (.*);/)[1]);
    assert.equal(data.persona.id, id);
    assert.ok(data.persona.zh && data.persona.en && data.persona.reasonEn && data.persona.reasonZh);
    assert.equal(data.persona.zh, wrapped.persona.title_zh);
    const { src, cx, cy, radius } = data.persona.emblem;
    assert.equal(html.split("data:image/webp;base64,").length, 2);
    assert.match(src, /^data:image\/webp;base64,/);
    const bytes = Buffer.from(src.split(",")[1], "base64");
    assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
    assert.deepEqual(bytes, fs.readFileSync(path.join(__dirname, "../src/lib/wrapped/artwork", id + ".webp")));
    assert.ok(radius > 0 && radius <= Math.min(cx, cy, 1 - cx, 1 - cy));
    motifs.add(src);
    assert.equal(data.daily.length, 365);
    assert.deepEqual(data.longest_streak, wrapped.longest_streak);
    assert.match(data.asOf, /^\d{4}-\d{2}-\d{2}$/);
    shapes.add(data.persona.order);
  }
  assert.equal(shapes.size, cases.length);
  assert.equal(motifs.size, cases.length);
});
