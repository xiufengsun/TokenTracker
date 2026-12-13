const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const serverManagerPath = path.join(
  __dirname,
  "..",
  "TokenTrackerBar",
  "TokenTrackerBar",
  "Services",
  "ServerManager.swift",
);

function readServerManager() {
  return fs.readFileSync(serverManagerPath, "utf8");
}

test("macOS app launches local CLI on the same fixed port that WKWebView loads", () => {
  const source = readServerManager();

  assert.match(
    source,
    /process\.arguments\s*=\s*\[entryPath,\s*"serve",\s*"--port",\s*"\\\(Constants\.serverPort\)",\s*"--no-sync",\s*"--no-open"\]/,
    "embedded server launch should explicitly bind Constants.serverPort",
  );
  assert.match(
    source,
    /serve --port \\\(Constants\.serverPort\) --no-sync --no-open/,
    "system CLI fallback should bind the dashboard port without opening a browser",
  );
});

test("macOS embedded server opts into system CAs via NODE_USE_SYSTEM_CA, not a Node argv flag", () => {
  const source = readServerManager();
  const statusBar = fs.readFileSync(
    path.join(__dirname, "..", "TokenTrackerBar", "TokenTrackerBar", "Services", "StatusBarController.swift"),
    "utf8",
  );
  const strings = fs.readFileSync(
    path.join(__dirname, "..", "TokenTrackerBar", "TokenTrackerBar", "Utilities", "Strings.swift"),
    "utf8",
  );

  assert.match(
    source,
    /enum SystemCATrustPreference/,
    "the preference should live next to the launcher that applies it",
  );
  assert.match(source, /static let defaultsKey = "UseSystemCACertificates"/);
  assert.match(
    source,
    /defaults\.bool\(forKey: defaultsKey\)/,
    "missing UserDefaults keys must stay off (UserDefaults.bool defaults to false)",
  );
  assert.match(
    source,
    /if SystemCATrustPreference\.isEnabled\(\) \{\s*env\["NODE_USE_SYSTEM_CA"\]\s*=\s*"1"/s,
    "enabling the preference should set NODE_USE_SYSTEM_CA=1 on the embedded Node process",
  );
  assert.match(
    source,
    /else \{\s*env\.removeValue\(forKey: "NODE_USE_SYSTEM_CA"\)/s,
    "disabling the preference should drop an inherited NODE_USE_SYSTEM_CA from the embedded child",
  );
  assert.doesNotMatch(
    source,
    /"--use-system-ca"/,
    "a Node argv flag would break stale-listener ownership and is dropped on proxy relaunch",
  );
  assert.doesNotMatch(source, /NODE_TLS_REJECT_UNAUTHORIZED/);
  assert.doesNotMatch(source, /rejectUnauthorized/);
  assert.doesNotMatch(
    source,
    /restartEmbeddedServerForSystemCATrustChange/,
    "the setting is applied on the next app launch, not by restarting mid-session",
  );

  const fallbackStart = source.indexOf("private func launchServer(at binaryPath: String)");
  assert.ok(fallbackStart > 0, "system CLI fallback launcher should exist");
  assert.equal(
    /NODE_USE_SYSTEM_CA/.test(source.slice(fallbackStart)),
    false,
    "the system CLI fallback should not set or clear NODE_USE_SYSTEM_CA; document it instead",
  );

  assert.match(
    source,
    /guard terminated === self\.serverProcess else \{ return \}/,
    "an outgoing child's exit must not mark a replacement server failed",
  );

  assert.match(statusBar, /Strings\.menuUseSystemCertificates/);
  assert.match(statusBar, /#selector\(toggleUseSystemCertificates\)/);
  assert.match(statusBar, /alertUseSystemCAMessage/);
  assert.match(statusBar, /alertUseSystemCAOffMessage/);
  assert.doesNotMatch(statusBar, /restartEmbeddedServerForSystemCATrustChange/);
  assert.match(
    strings,
    /Quit and reopen TokenTracker for this to take effect/,
    "the confirmation should tell the user when the setting applies",
  );
});
