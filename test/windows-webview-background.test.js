const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = file => fs.readFileSync(path.join(__dirname, "../TokenTrackerWin", file), "utf8");

test("Windows exposes the OAuth bridge before DOM or storage initialization", () => {
  const source = read("DashboardWindow.cs");
  const script = source.match(/private const string NativeOAuthScript = """([\s\S]*?)""";/)?.[1];
  assert.ok(script);
  assert.match(source, /await core\.AddScriptToExecuteOnDocumentCreatedAsync\(NativeOAuthScript\);[\s\S]*?_coreReady = true;[\s\S]*?NavigateWhenServerReady\(_pendingPathAndQuery\)/);

  const messages = [];
  const window = { chrome: { webview: { postMessage: raw => messages.push(JSON.parse(raw)) } } };
  // At document creation the DOM may not exist and storage access may throw.
  const context = vm.createContext({ window, document: { documentElement: null } });
  vm.runInContext(script, context);
  const bridge = window.webkit.messageHandlers.nativeOAuth;
  vm.runInContext(script, context);
  assert.equal(window.webkit.messageHandlers.nativeOAuth, bridge);
  const url = "https://example.test/authorize";
  bridge.postMessage(url);
  assert.deepEqual(messages, [{ type: "oauth", url }]);
});

test("Windows lets the callback finish without a timed navigation or code replay", () => {
  const source = read("DashboardWindow.cs");
  const callback = source.match(/public void HandleAuthCallback\(string code\)[\s\S]*?\n    \}/)?.[0];
  assert.ok(callback);
  assert.match(callback, /NavigateWhenServerReady\(\$"\/auth\/callback\?insforge_code=\{encoded\}&app=1"\)/);
  assert.equal(callback.match(/NavigateWhenServerReady\(/g)?.length, 1);
  assert.doesNotMatch(callback, /Task\.Delay|Dispatcher\.BeginInvoke|\.Reload\(/);
  assert.match(source, /pathAndQuery\.StartsWith\("\/auth\/callback\?"[^\n]*\s+_pendingPathAndQuery = "\/\?app=1";/);
  assert.match(source, /t\.GetString\(\) == "authCompleted"[^}]*CompleteNativeOAuth\(\)/);
});

test("tray summary updates never wake the dashboard renderer to read currency", () => {
  const source = read("TrayApplicationContext.cs");
  const summary = source.slice(source.indexOf("private Task RefreshSummaryOnceAsync()"), source.indexOf("private void PersistCurrencyFromDashboard()"));
  assert.match(summary, /var \(symbol, rate\) = _summaryCurrency;/);
  assert.doesNotMatch(summary, /ReadCurrencyAsync|ExecuteScriptAsync|ReadPersisted/);
  const persist = source.slice(source.indexOf("private async Task PersistCurrencyFromDashboardAsync()"), source.indexOf("private void PostToUi("));
  assert.match(persist, /revision != _currencyReadRevision/);
  assert.match(persist, /currency is null\) return;/);
  assert.match(persist, /_summaryCurrency = \(symbol, rate\);[\s\S]*RefreshSummary\(\);/);
});

test("failed currency reads preserve the last known currency instead of persisting USD", () => {
  const source = read("DashboardWindow.cs");
  const currency = source.slice(source.indexOf("public async Task<(string Symbol, decimal Rate)?> ReadCurrencyAsync()"), source.indexOf("public async Task<string> ReadLocalePreferenceAsync()"));
  assert.match(currency, /if \(!_coreReady\) return null;/);
  assert.match(currency, /catch \{ return null; \}/);
});

test("hidden and minimized dashboards suspend with OAuth and restore race protection", () => {
  const source = read("DashboardWindow.cs");
  assert.match(source, /IsVisibleChanged[^\n]*UpdateWebViewActivity/);
  assert.match(source, /_activity\?\.Update\(IsVisible && WindowState != WindowState.Minimized, _oauthInFlight\)/);
  assert.match(source, /visible => view.Visibility = visible \? Visibility.Visible : Visibility.Collapsed/);
  assert.match(source, /core.Resume, core.TrySuspendAsync, Log/);
  // Behavioral coverage for pending suspension, recovery and OAuth is in
  // WebViewActivityTests; keep this check on the native host's wiring only.
  assert.match(source, /_activity\?\.Dispose\(\);[\s\S]*_activity = null;/);
  assert.doesNotMatch(source, /--disable-background-timer-throttling|--disable-renderer-backgrounding|--disable-backgrounding-occluded-windows/);
  const oauth = source.slice(source.indexOf("private void BeginNativeOAuth()"), source.indexOf("private async Task WaitForNativeOAuthTimeoutAsync("));
  assert.match(oauth, /_oauthInFlight = true;[\s\S]*UpdateWebViewActivity/);
  assert.match(oauth, /var attempt = \+\+_oauthAttempt;/);
  assert.match(source, /WaitForNativeOAuthTimeoutAsync\(_oauthTimeout\.Token, attempt\)/);
  assert.match(source, /ExpireNativeOAuth\(long attempt\)/);
  assert.match(source, /if \(attempt != _oauthAttempt \|\| !_oauthInFlight\) return;/);
});
