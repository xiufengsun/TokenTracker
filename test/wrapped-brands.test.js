"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { getWrappedBrands, brandNotice } = require("../src/lib/wrapped-brands");

test("Wrapped ships the dashboard bolt and only the required monochrome marks", () => {
  const { bolt, sources, models } = getWrappedBrands({
    top: { sources: [{ source: "cursor" }], models: [{ model: "gemini-3-pro" }] },
    flows: [{ source: "claude@work", model: "kimi/k3.1-pro" }, { source: null, model: null }],
  });
  const logo = fs.readFileSync(path.join(__dirname, "../dashboard/public/token-tracker-bolt.svg"), "utf8");
  assert.equal(bolt.match(/ d="([^"]+)"/)[1], logo.match(/ d="([^"]+)"/)[1]);
  assert.deepEqual(Object.keys(sources), ["cursor", "claude@work"]);
  assert.deepEqual(Object.keys(models), ["gemini-3-pro", "kimi/k3.1-pro"]);
  for (const svg of [bolt, ...Object.values(sources), ...Object.values(models)]) {
    assert.match(svg, /^<svg .*fill="currentColor".*<path .*<\/svg>$/);
    assert.doesNotMatch(svg, /href=|url\(|<image|<script|<rect|#[a-f0-9]{3}/i);
  }
  assert.match(brandNotice, /Copyright \(c\) 2023 LobeHub/);
});

test("Wrapped distinguishes tool, model and router logos, leaving unknowns blank", () => {
  const { sources, models } = getWrappedBrands({
    top: {
      sources: ["Codex@team", "openai", "claude", "grok", "xai", "pi", "pi-xai", "__proto__"]
        .map((source) => ({ source })),
      models: ["openai/gpt-5.4", "claude-opus-4-6", "xai/grok-4", "unknown", "constructor"]
        .map((model) => ({ model, primary_source: "claude" })),
    },
  });
  assert.equal(Object.keys(sources).length, 7);
  assert.equal(Object.keys(models).length, 3);
  assert.equal(models["openai/gpt-5.4"], sources.openai);
  assert.notEqual(models["openai/gpt-5.4"], sources["Codex@team"]);
  assert.equal(models["claude-opus-4-6"], sources.claude);
  assert.equal(models["xai/grok-4"], sources.grok);
  assert.notEqual(sources.xai, sources.grok);
  assert.equal(sources["pi-xai"], sources.pi);
  assert.equal(models.unknown, undefined);
  assert.equal(models.constructor, undefined);
  assert.equal(sources.__proto__, undefined);
});
