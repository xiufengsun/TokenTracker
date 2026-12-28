const assert = require("node:assert/strict");
const { test } = require("node:test");
const { loadDashboardModule } = require("./helpers/load-dashboard-module");

// Presentation only. Totals stay on the row; these helpers decide whether a
// short-period bar is one brand color or a stack of the tooltip's model colors.
// Colors below stand in for getModelColor: the slice must use that function's
// result, not a second palette.

const tooltipColor = (name) => `tooltip:${name}`;

test("model-colored bars stack tooltip colors and leave gaps one color", async () => {
  const { modelColorSlices } = await loadDashboardModule("dashboard/src/lib/trend-stats.js");

  const models = [
    { type: "model", name: "gpt-5", value: 70 },
    { type: "model", name: "claude-sonnet", value: 30 },
  ];

  assert.equal(modelColorSlices(models, tooltipColor), null, "uniform stays the default");
  assert.equal(modelColorSlices(models, tooltipColor, { colorMode: "uniform" }), null);
  assert.equal(modelColorSlices([], tooltipColor, { colorMode: "model" }), null);
  assert.equal(modelColorSlices(null, tooltipColor, { colorMode: "model" }), null);
  assert.equal(modelColorSlices(models, null, { colorMode: "model" }), null);
  // A token-type fallback is not a model breakdown, so it is not stacked.
  assert.equal(
    modelColorSlices([{ type: "token_type", name: "Input", value: 70 }], tooltipColor, { colorMode: "model" }),
    null,
  );

  const slices = modelColorSlices(models, tooltipColor, { colorMode: "model" });
  assert.deepEqual(slices.map((slice) => slice.name), ["gpt-5", "claude-sonnet"]);
  assert.deepEqual(slices.map((slice) => slice.color), ["tooltip:gpt-5", "tooltip:claude-sonnet"]);
  assert.equal(
    slices.reduce((sum, slice) => sum + slice.share, 0),
    100,
    "the stack fills the bar without changing its total",
  );
  assert.deepEqual(slices.map((slice) => slice.value), [70, 30]);

  // Rounding must not leave a gap: 1 + 1 + 1 of 3 is 33.3 three times.
  const thirds = modelColorSlices(
    [
      { type: "model", name: "a", value: 1 },
      { type: "model", name: "b", value: 1 },
      { type: "model", name: "c", value: 1 },
    ],
    tooltipColor,
    { colorMode: "model" },
  );
  assert.equal(thirds.reduce((sum, slice) => sum + slice.share, 0), 100);
});

test("the color choice is remembered, and anything else stays uniform", async () => {
  const { readTrendColorMode, rememberTrendColorMode } = await loadDashboardModule(
    "dashboard/src/lib/trend-stats.js",
  );
  const stored = new Map();
  const storage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => stored.set(key, value),
  };

  assert.equal(readTrendColorMode(storage), "uniform");
  assert.equal(readTrendColorMode(null), "uniform");
  assert.equal(rememberTrendColorMode(storage, "model"), "model");
  assert.equal(stored.get("tt:trend-colors"), "model");
  assert.equal(readTrendColorMode(storage), "model");
  assert.equal(rememberTrendColorMode(storage, "nope"), "uniform");
  assert.equal(readTrendColorMode(storage), "uniform");

  const blocked = {
    getItem() { throw new Error("storage blocked"); },
    setItem() { throw new Error("storage blocked"); },
  };
  assert.equal(readTrendColorMode(blocked), "uniform");
  assert.equal(rememberTrendColorMode(blocked, "model"), "model");
});
