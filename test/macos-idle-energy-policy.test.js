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

test("macOS app pauses background refresh while display is asleep, locked, or session-inactive", () => {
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

  // Partial wakes (Dark Wake / Lock Screen) must stay paused and not consume
  // the wake catch-up debounce window.
  assert.match(
    appDelegate,
    /private func handleResumeEvent[\s\S]*if backgroundRefreshSuspension\.isPaused[\s\S]*return[\s\S]*viewModel\.resumeBackgroundRefresh\(\)[\s\S]*serverManager\.resumeHealthCheckLoop\(\)[\s\S]*scheduleWakeCatchUp\(\)/,
  );

  // ViewModel suspends periodic loop, reset-boundary timers, recovery retries,
  // and hidden queue refreshes while paused, and restarts them on resume.
  assert.match(policy, /struct BackgroundRefreshSuspensionState/);
  assert.match(viewModel, /func pauseBackgroundRefresh\(\)[\s\S]*cancelAutoRefreshTask\(\)[\s\S]*resetBoundaryRefreshTask\?\.cancel\(\)/);
  assert.match(viewModel, /func resumeBackgroundRefresh\(\)[\s\S]*startAutoRefresh\([\s\S]*scheduleResetBoundaryRefresh\(for: usageLimits\)/);
  assert.match(viewModel, /private func scheduleResetBoundaryRefresh[\s\S]*guard !isBackgroundRefreshPaused else \{ return \}/);
  assert.match(serverManager, /func pauseHealthCheckLoop\(\)/);
  assert.match(serverManager, /func resumeHealthCheckLoop\(\)/);

  // A lock can arrive while a health request is suspended. Re-check after
  // awaiting it, and only debounce catch-up requests that ran to completion.
  assert.match(appDelegate, /let serverHealthy = await APIClient\.shared\.checkServerHealth\(\)[\s\S]*if isOnline, !backgroundRefreshSuspension\.isPaused/);
  assert.match(appDelegate, /guard wakeCatchUpTask == nil[\s\S]*await self\.viewModel\.catchUpAfterWakeOrSessionActive[\s\S]*if !Task\.isCancelled \{ self\.lastWakeCatchUpAttemptAt = now/);
  assert.match(viewModel, /private func loadMenuBarSummaries[\s\S]*checkServerHealth\(\)\s+guard serverOnline, !isBackgroundRefreshPaused/);
  assert.match(serverManager, /let healthy = await APIClient\.shared\.checkServerHealth\(\)\s+guard !Task\.isCancelled, !self\.isHealthCheckPaused/);
  assert.doesNotMatch(serverManager, /func resumeHealthCheckLoop\(\)\s*\{[^}]*\}[^}]*guard status == \.running/);
});
