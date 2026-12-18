const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function read(rel) {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
}

test("the dashboard links to the current annual review without a hardcoded year in the header", () => {
  const src = read("dashboard/src/pages/DashboardPage.jsx");
  assert.doesNotMatch(src, /wrappedEntryLabel/);
  assert.doesNotMatch(src, /showWrappedEntry/);
  assert.doesNotMatch(src, /Wrapped 2025/i);
  assert.match(read("dashboard/src/ui/dashboard/views/DashboardView.jsx"), /\/wrapped\?from=dashboard/);
});

test("annual poster module is removed", () => {
  const appSrc = read("dashboard/src/App.jsx");
  assert.doesNotMatch(appSrc, /AnnualPosterPage/);
  assert.doesNotMatch(appSrc, /poster/);
  const posterPath = path.join(__dirname, "..", "dashboard/src/pages/AnnualPosterPage.jsx");
  assert.equal(fs.existsSync(posterPath), false);
});

test("the year-independent review and announcement are localized in the shared registry", () => {
  const src = read("dashboard/src/content/copy.csv");
  assert.doesNotMatch(src, /dashboard\.wrapped\.entry/);
  assert.match(src, /^wrapped\.open,/m);
  assert.match(src, /^wrapped\.account_announcement,.*\{\{year\}\}/m);
});
