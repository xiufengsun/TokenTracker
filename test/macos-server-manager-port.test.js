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
    /var arguments = \[entryPath,\s*"serve",\s*"--port",\s*"\\\(Constants\.serverPort\)",\s*"--no-sync",\s*"--no-open"\]/,
    "embedded server launch should explicitly bind Constants.serverPort",
  );
  assert.match(
    source,
    /if !replaceExisting \{\s*arguments\.append\("--no-replace"\)/s,
    "--no-replace is only for the system-CA restart, not ordinary app startup",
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

  const fallbackStart = source.indexOf("private func launchServer(at binaryPath: String)");
  assert.ok(fallbackStart > 0, "system CLI fallback launcher should exist");
  assert.equal(
    /NODE_USE_SYSTEM_CA/.test(source.slice(fallbackStart)),
    false,
    "the system CLI fallback should not set or clear NODE_USE_SYSTEM_CA; document it instead",
  );

  assert.match(
    source,
    /func restartEmbeddedServerForSystemCATrustChange\(\) async -> Bool/,
  );
  const restartStart = source.indexOf("func restartEmbeddedServerForSystemCATrustChange()");
  const retryStart = source.indexOf("func retry() async");
  assert.ok(restartStart > 0 && retryStart > restartStart, "dedicated restart should be defined before generic retry()");
  const restart = source.slice(restartStart, retryStart);
  assert.match(
    restart,
    /launchKind == \.embedded/,
    "toggling the setting must not restart a fallback or stale launch",
  );
  assert.match(
    restart,
    /process\.isRunning else \{ return false \}/,
    "a dead embedded process must not authorize a restart after an external CLI takes the port",
  );
  assert.doesNotMatch(
    restart,
    /\bretry\(\)/,
    "the preference toggle must not reuse retry(), which evicts any TokenTracker listener",
  );
  assert.doesNotMatch(
    restart,
    /killExistingServerOnPort/,
    "the preference toggle must not evict a standalone CLI that bound the port during drain",
  );
  assert.match(
    restart,
    /terminateRecordedListeners/,
    "only listeners snapshotted from the app-owned process may be signalled",
  );
  assert.match(
    restart,
    /launchServer\(nodePath: embedded\.nodePath, entryPath: embedded\.entryPath, replaceExisting: false\)/,
    "the replacement serve must not run ensurePortFree against a late-binding standalone CLI",
  );
  assert.match(
    restart,
    /isHealthyTokenTrackerServer\(\)/,
    "attaching to a leftover listener requires a TokenTracker local-auth response, not a generic HTTP 200",
  );
  assert.match(
    restart,
    /waitForHealthyTokenTracker/,
    "owned restart success must wait for local-auth, not a generic HTTP 200",
  );
  assert.match(
    restart,
    /listenerIsOurs/,
    "owned status is only assigned when the replacement holds the loopback socket",
  );
  assert.match(
    source,
    /launchKind == \.external, await APIClient\.shared\.isHealthyTokenTrackerServer/,
    "wake must revalidate an adopted CLI instead of evicting it",
  );
  assert.match(
    source,
    /systemCARestartGeneration/,
    "overlapping preference toggles must not let an older restart take ownership",
  );
  assert.match(
    source,
    /attachToExternalTokenTrackerIfHealthy[\s\S]*serverProcess = nil[\s\S]*process\.terminate\(\)/s,
    "a losing replacement must be detached before the adopted CLI is published",
  );
  assert.match(
    source,
    /tcp@127\.0\.0\.1:\\\(port\)/,
    "restart listener checks are limited to the loopback address TokenTracker binds",
  );
  assert.match(
    restart,
    /kill\(pid, SIGKILL\)/,
    "a surviving owned listener must be killed rather than kept with the old CA setting",
  );
  assert.match(
    source,
    /guard terminated === self\.serverProcess else \{ return \}/,
    "an outgoing child's exit must not mark the replacement server failed",
  );
  assert.match(
    source,
    /self\.serverProcess = nil\s*self\.launchKind = nil/s,
    "an unexpected embedded exit should drop stale ownership before a later toggle",
  );

  assert.match(statusBar, /Strings\.menuUseSystemCertificates/);
  assert.match(statusBar, /#selector\(toggleUseSystemCertificates\)/);
  assert.match(statusBar, /alertUseSystemCAMessage/);
  assert.match(statusBar, /restartEmbeddedServerForSystemCATrustChange\(\)/);
  assert.match(statusBar, /DashboardWindowController\.shared\.reload\(\)/);
});
