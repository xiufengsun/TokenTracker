const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { withHome } = require("./helpers/with-home");
const { cmdUninstall } = require("../src/commands/uninstall");

test("uninstall retains notify and runtime when a lifecycle settings file cannot be verified", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-uninstall-hooks-"));
  const restoreHome = withHome(dir);
  const env = { CODEX_HOME: ".codex", TOKENTRACKER_ACODE_HOME: ".acode", CODE_HOME: ".code",
    CODEBUDDY_HOME: ".codebuddy", WORKBUDDY_HOME: ".workbuddy", WORKBUDDY_AI_HOME: ".workbuddy-ai",
    GEMINI_HOME: ".gemini", OPENCODE_CONFIG_DIR: ".opencode" };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(env)) process.env[key] = path.join(dir, value);
    const handler = path.join(dir, ".tokentracker", "bin", "notify.cjs");
    const app = path.join(dir, ".tokentracker", "tracker", "app", "marker");
    for (const file of [handler, app]) {
      fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, "synthetic");
    }
    for (const harness of [".claude", ".codebuddy", ".workbuddy", ".workbuddy-ai", ".gemini"]) {
      const settings = path.join(dir, harness, "settings.json");
      fs.mkdirSync(path.dirname(settings), {recursive:true}); fs.writeFileSync(settings, "{ broken");
      await assert.rejects(cmdUninstall(["--purge"]), /Cannot verify.*hooks/i);
      assert.equal(fs.readFileSync(handler, "utf8"), "synthetic");
      assert.equal(fs.readFileSync(app, "utf8"), "synthetic");
      assert.equal(fs.readFileSync(settings, "utf8"), "{ broken");
      fs.rmSync(settings);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    restoreHome(); fs.rmSync(dir, {recursive:true, force:true});
  }
});
