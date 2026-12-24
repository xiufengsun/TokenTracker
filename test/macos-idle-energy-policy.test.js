const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const root = path.join(__dirname, "..");

test("hidden companion cancels discrete animation tasks", () => {
  const source = fs.readFileSync(
    path.join(root, "TokenTrackerBar", "TokenTrackerBar", "Views", "ClawdCompanionView.swift"),
    "utf8",
  );

  assert.match(source, /\.onChange\(of: isCharacterTimelineVisible\)/);
  assert.match(source, /private func stopDiscreteAnimationLoops\(\)/);
  assert.match(source, /blinkTask\?\.cancel\(\)/);
  assert.match(source, /idleVariantTask\?\.cancel\(\)/);
  assert.doesNotMatch(
    source,
    /private func startBlinkLoop\(\)[\s\S]*?DispatchQueue\.main\.asyncAfter[\s\S]*?private func updateDiscreteAnimationLoops/,
  );
});

test("owned embedded server uses the low-frequency health-check policy", () => {
  const manager = fs.readFileSync(
    path.join(root, "TokenTrackerBar", "TokenTrackerBar", "Services", "ServerManager.swift"),
    "utf8",
  );
  const policy = fs.readFileSync(
    path.join(root, "TokenTrackerBar", "TokenTrackerBar", "Models", "ServerHealthCheckPolicy.swift"),
    "utf8",
  );

  assert.match(manager, /startHealthCheckLoop\(ownership: \.ownedProcess\)/);
  assert.match(manager, /ServerHealthCheckPolicy\.interval\(for: ownership\)/);
  assert.match(policy, /ownedProcessInterval: TimeInterval = 5 \* 60/);
  assert.match(policy, /externalProcessInterval: TimeInterval = 30/);
});

test("macOS app uses sync-only mode while display is off or locked and pauses fully on sleep", () => {
  const appDelegate = fs.readFileSync(
    path.join(root, "TokenTrackerBar", "TokenTrackerBar", "TokenTrackerBarApp.swift"),
    "utf8",
  );
  const viewModel = fs.readFileSync(
    path.join(root, "TokenTrackerBar", "TokenTrackerBar", "ViewModels", "DashboardViewModel.swift"),
    "utf8",
  );
  const serverManager = fs.readFileSync(
    path.join(root, "TokenTrackerBar", "TokenTrackerBar", "Services", "ServerManager.swift"),
    "utf8",
  );
  const policy = fs.readFileSync(
    path.join(root, "TokenTrackerBar", "TokenTrackerBar", "Models", "BackgroundRefreshPolicy.swift"),
    "utf8",
  );

  // Public macOS 12..27 lifecycle observers covering sleep, display sleep,
  // Fast User Switching, and distributed lock/unlock with immediate delivery.
  assert.match(appDelegate, /NSWorkspace\.willSleepNotification/);
  assert.match(appDelegate, /NSWorkspace\.screensDidSleepNotification/);
  assert.match(appDelegate, /NSWorkspace\.sessionDidResignActiveNotification/);
  assert.match(appDelegate, /com\.apple\.screenIsLocked/);
  assert.match(appDelegate, /com\.apple\.screenIsUnlocked/);
  assert.match(appDelegate, /suspensionBehavior:\s*\.deliverImmediately/);
  assert.match(appDelegate, /DistributedNotificationCenter\.default\(\)\.removeObserver\(self\)/);

  // Self-healing CoreGraphics snapshot probes online displays (not active-only)
  // and session lock/console state at launch and resume.
  assert.match(appDelegate, /CGSessionCopyCurrentDictionary\(\)/);
  assert.match(appDelegate, /CGGetOnlineDisplayList/);
  assert.match(appDelegate, /CGDisplayIsAsleep/);

  // 3-mode suspension policy: active, syncOnly (awake with display off/locked/FUS),
  // and fullyPaused (system sleep).
  assert.match(policy, /enum BackgroundRefreshMode[\s\S]*case active[\s\S]*case syncOnly[\s\S]*case fullyPaused/);
  assert.match(policy, /struct BackgroundRefreshSuspensionState[\s\S]*var mode: BackgroundRefreshMode/);

  // Partial wakes (Dark Wake / Lock Screen) update ViewModel mode (e.g.
  // fullyPaused -> syncOnly), keep health checks paused, and must not consume
  // the wake catch-up debounce window.
  assert.match(
    appDelegate,
    /private func handleResumeEvent[\s\S]*viewModel\.setBackgroundRefreshMode\(mode\)[\s\S]*if mode != \.active[\s\S]*serverManager\.pauseHealthCheckLoop\(\)[\s\S]*return[\s\S]*serverManager\.resumeHealthCheckLoop\(\)[\s\S]*scheduleWakeCatchUp\(\)/,
  );

  // ViewModel suspends UI/limit timers in syncOnly while keeping the 5-minute
  // sync loop alive, cancels refreshTask only in fullyPaused, and re-arms UI
  // scheduling on active.
  assert.match(
    viewModel,
    /func setBackgroundRefreshMode\(_ mode: BackgroundRefreshMode\)[\s\S]*case \.fullyPaused:[\s\S]*cancelAutoRefreshTask\(\)[\s\S]*cancelUiBackgroundTasks\(\)[\s\S]*case \.syncOnly:[\s\S]*cancelUiBackgroundTasks\(\)[\s\S]*case \.active:[\s\S]*scheduleResetBoundaryRefresh\(for: usageLimits\)/,
  );
  assert.match(
    viewModel,
    /func startAutoRefresh[\s\S]*guard !isSyncPaused else \{ return \}[\s\S]*if self\.backgroundRefreshMode == \.syncOnly \{[\s\S]*await self\.syncOnlyInBackground\(\)[\s\S]*continue/,
  );

  // syncOnlyInBackground must only run triggerSync(auto: true) and bookkeeping
  // without touching UI/limit/widget/health paths.
  const syncOnlyMatch = viewModel.match(
    /private func syncOnlyInBackground\(\) async \{[\s\S]*?\n    \}/,
  );
  assert.ok(syncOnlyMatch, "syncOnlyInBackground() must be defined in DashboardViewModel.swift");
  const syncOnlyBody = syncOnlyMatch[0];
  assert.match(syncOnlyBody, /APIClient\.shared\.triggerSync\(auto: true\)/);
  assert.match(syncOnlyBody, /needsFullRefreshOnPopoverOpen = true/);
  assert.match(syncOnlyBody, /lastBackgroundSyncAt = Date\(\)/);
  assert.doesNotMatch(syncOnlyBody, /\bisSyncing\b/);
  assert.doesNotMatch(syncOnlyBody, /\bcheckServerHealth\b/);
  assert.doesNotMatch(syncOnlyBody, /\bWidgetSnapshotWriter\b/);
  assert.doesNotMatch(syncOnlyBody, /\bloadMenuBarSummaries\b/);
  assert.doesNotMatch(syncOnlyBody, /\brefreshUsageLimits\b/);
  assert.doesNotMatch(syncOnlyBody, /\brefreshSubscriptions\b/);

  // UI/limit/observer paths stay gated on isUiRefreshPaused.
  assert.match(viewModel, /private func scheduleResetBoundaryRefresh[\s\S]*guard !isUiRefreshPaused else \{ return \}/);
  assert.match(viewModel, /private func loadMenuBarSummaries[\s\S]*checkServerHealth\(\)\s+guard serverOnline, !isUiRefreshPaused/);
  assert.match(serverManager, /func pauseHealthCheckLoop\(\)/);
  assert.match(serverManager, /func resumeHealthCheckLoop\(\)/);

  // Do not prevent macOS system sleep via IOPMAssertion.
  assert.doesNotMatch(appDelegate, /IOPMAssertion/);
  assert.doesNotMatch(viewModel, /IOPMAssertion/);

  // A lock can arrive while a health request is suspended. Re-check after
  // awaiting it, and only debounce catch-up requests that ran to completion.
  assert.match(appDelegate, /let serverHealthy = await APIClient\.shared\.checkServerHealth\(\)[\s\S]*if isOnline, backgroundRefreshSuspension\.mode == \.active/);
  assert.match(appDelegate, /guard wakeCatchUpTask == nil[\s\S]*let ranCatchUp = await self\.viewModel\.catchUpAfterWakeOrSessionActive[\s\S]*if ranCatchUp, !Task\.isCancelled \{ self\.lastWakeCatchUpAttemptAt = now/);
  assert.match(serverManager, /let healthy = await APIClient\.shared\.checkServerHealth\(\)\s+guard !Task\.isCancelled, !self\.isHealthCheckPaused/);
  assert.doesNotMatch(serverManager, /func resumeHealthCheckLoop\(\)\s*\{[^}]*\}[^}]*guard status == \.running/);
});
