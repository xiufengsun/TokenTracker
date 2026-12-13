const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const pagePath = path.join(__dirname, "..", "dashboard", "src", "pages", "DashboardPage.jsx");

test("local dashboard reload scans all local sources before refreshing usage snapshots", () => {
  const source = fs.readFileSync(pagePath, "utf8");
  assert.match(
    source,
    /triggerLocalSync\(\{\s*auto:\s*true,\s*background:\s*true,\s*allLocalSources:\s*true,?\s*\}\)/,
    "DMG page reloads should request the all-local background sync path",
  );
  const start = source.search(/localReloadSyncPromiseRef\.current\s*\.then\(/);
  const end = source.indexOf(".catch(", start);
  assert.ok(start >= 0 && end > start, "reload handler should have a bounded success path");
  const handler = source.slice(start, end);
  const warning = handler.indexOf("setSyncWarnings((previous) => localSyncWarnings(result, previous))");
  const refresh = handler.search(/refreshUsageStats(?:Ref\.current)?\(\)/);
  assert.ok(handler.includes(".then((result) => {"));
  assert.ok(warning >= 0 && refresh > warning,
    "reload must publish the scan outcome before it refreshes usage");
});
