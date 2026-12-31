const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../dashboard/src/content/i18n/ru/core.json");
const dashboard = require("../dashboard/src/content/i18n/ru/dashboard.json");

test("native OAuth return bundles the three Russian messages", async () => {
  const { nativeReturnDefine } = await import("../cloudflare/worker/native-return-copy.mjs");
  const messages = JSON.parse(nativeReturnDefine.__NATIVE_RETURN_COPY__);
  assert.deepEqual(messages.ru, [core["auth.callback.success"], core["auth.callback.redirecting"], dashboard["cloud.action.open_app"]]);
});
