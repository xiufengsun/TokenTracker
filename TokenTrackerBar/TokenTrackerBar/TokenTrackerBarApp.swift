import SwiftUI
import CoreGraphics
import ServiceManagement
import UserNotifications

@main
struct TokenTrackerBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        // The system "Settings…" (⌘,) item opens this scene. The real settings
        // live in the dashboard WebView, so this placeholder immediately closes
        // itself and routes to the dashboard settings page instead.
        Settings { SettingsRedirectView() }
            .commands {
                // Declarative overrides survive SwiftUI's main-menu rebuilds.
                // (AppKit-level retargeting/insertion gets wiped every time
                // SwiftUI re-syncs the menu, e.g. on activation policy flips.)
                // Replace the system About item (which gets a default icon on
                // macOS 26) with a plain button, so it matches the iconless
                // custom items below; "Check for Updates…" sits right after it.
                CommandGroup(replacing: .appInfo) {
                    Button(Strings.menuAbout) {
                        NSApp.activate(ignoringOtherApps: true)
                        NSApp.orderFrontStandardAboutPanel(nil)
                    }
                    // "Check for Updates" is unavailable in Debug (Dev variant)
                    // builds — it would install the official app over the dev one.
                    #if !TOKENTRACKER_NATIVE_QA && !DEBUG
                    Button(Strings.menuCheckForUpdates) {
                        UpdateChecker.shared.check(silent: false)
                    }
                    #endif
                }
                CommandGroup(replacing: .appSettings) {
                    Button(Strings.menuSettings + "…") {
                        DashboardWindowController.shared.showSettings()
                    }
                    .keyboardShortcut(",", modifiers: .command)
                }
                // Default Help menu shows "Help isn't available" — open the website.
                #if !TOKENTRACKER_NATIVE_QA
                CommandGroup(replacing: .help) {
                    Button(Strings.menuHelp) {
                        if let url = URL(string: "https://www.tokentracker.cc") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                }
                #endif
            }
    }
}

/// Zero-size placeholder for the SwiftUI Settings scene: as soon as its window
/// appears it closes itself and opens the dashboard settings page. Acts as a
/// fallback in case the scene is ever opened programmatically.
private struct SettingsRedirectView: View {
    var body: some View {
        SettingsRedirector()
            .frame(width: 0, height: 0)
    }
}

private struct SettingsRedirector: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { RedirectingView() }
    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class RedirectingView: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let window else { return }
            DispatchQueue.main.async { [weak window] in
                window?.close()
                DashboardWindowController.shared.showSettings()
            }
        }
    }
}

/// Samples macOS GUI session and online-display sleep state using public
/// CoreGraphics APIs (`CGSessionCopyCurrentDictionary`, `CGGetOnlineDisplayList`,
/// `CGDisplayIsAsleep`) that work identically across macOS 12 through 15, 26, and 27.
private enum SystemActivityProbe {
    private static let screenIsLockedKey = "CGSSessionScreenIsLocked"

    static func currentSnapshot() -> SystemActivitySnapshot {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let isOnConsole = session?[kCGSessionOnConsoleKey as String] as? Bool
        // WindowServer omits `CGSSessionScreenIsLocked` while unlocked and sets
        // it to true (1) while locked; only treat absence as unlocked when the
        // session dictionary itself was readable.
        let isScreenLocked: Bool? = session.map { ($0[screenIsLockedKey] as? Bool) ?? false }

        // Use online (not active) displays because sleeping displays can remain
        // online while becoming non-drawable. Headless Macs report 0 displays
        // and return `nil` (fail-open).
        let areAllDisplaysAsleep = queryAllOnlineDisplaysAsleep()

        return SystemActivitySnapshot(
            isOnConsole: isOnConsole,
            isScreenLocked: isScreenLocked,
            areAllDisplaysAsleep: areAllDisplaysAsleep
        )
    }

    private static func queryAllOnlineDisplaysAsleep() -> Bool? {
        var displayCount: UInt32 = 0
        guard CGGetOnlineDisplayList(0, nil, &displayCount) == .success,
              displayCount > 0 else {
            return nil
        }
        var displays = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
        var actualCount: UInt32 = 0
        guard CGGetOnlineDisplayList(displayCount, &displays, &actualCount) == .success,
              actualCount > 0 else {
            return nil
        }
        return displays.prefix(Int(actualCount)).allSatisfy { CGDisplayIsAsleep($0) != 0 }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {

    private var statusBarController: StatusBarController?
    private var lastWakeCatchUpAttemptAt: Date?
    private var wakeCatchUpTask: Task<Void, Never>?
    private var backgroundRefreshSuspension = BackgroundRefreshSuspensionState()
    private lazy var viewModel = DashboardViewModel()
    private lazy var serverManager = ServerManager()
    private lazy var launchAtLoginManager = LaunchAtLoginManager()
    private lazy var desktopPetController = DesktopPetWindowController(viewModel: viewModel)
    private lazy var dynamicIslandController = DynamicIslandController(viewModel: viewModel)
    private static var userInitiatedQuit = false
    private static let wakeCatchUpDebounceInterval: TimeInterval = 60
    private static let screenIsLockedNotification = Notification.Name("com.apple.screenIsLocked")
    private static let screenIsUnlockedNotification = Notification.Name("com.apple.screenIsUnlocked")

    /// Real quit path: popover/Footer Quit buttons, NativeBridge "quit", UpdateChecker relaunch.
    /// Cmd+Q from the dashboard window goes through `applicationShouldTerminate` and is downgraded
    /// to a window-close so the menu bar item stays alive.
    static func requestQuit() {
        userInitiatedQuit = true
        DashboardPresentationCoordinator.shared.prepareForTermination()
        NSApp.terminate(nil)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if Self.userInitiatedQuit { return .terminateNow }
        // Only downgrade an explicit Cmd+Q keypress to a window-close. System
        // shutdown/restart/logout arrives with no current event and must be
        // allowed through, otherwise macOS reports the app as blocking shutdown.
        guard let event = NSApp.currentEvent,
              event.type == .keyDown,
              event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
              event.charactersIgnoringModifiers?.lowercased() == "q"
        else {
            DashboardPresentationCoordinator.shared.prepareForTermination()
            return .terminateNow
        }
        if DashboardPresentationCoordinator.shared.closeDashboard() {
            return .terminateCancel
        }
        DashboardPresentationCoordinator.shared.prepareForTermination()
        return .terminateNow
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // TokenTracker normally lives as an LSUIElement menu bar app, so a
        // Finder/Dock reopen must explicitly restore the dashboard window.
        // Do not rely on `flag`: the desktop pet or Dynamic Island may count as
        // visible even while the dashboard itself is closed.
        reconcileUserInteraction()
        DashboardPresentationCoordinator.shared.showDashboard()
        return false
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let profile = NativeQAProfile.current {
            Task { @MainActor in
                guard await profile.verifyServer() else { fatalError("Native QA server identity rejected") }
                DashboardWindowController.shared.allowDashboardNavigation()
                DashboardPresentationCoordinator.shared.showDashboard()
            }
            return
        }
        removeLegacyAppBundleIfNeeded()
        NativeLocalization.synchronizeSharedPreference()
        UNUserNotificationCenter.current().delegate = self

        statusBarController = StatusBarController(
            viewModel: viewModel,
            serverManager: serverManager,
            launchAtLoginManager: launchAtLoginManager,
            desktopPetController: desktopPetController,
            dynamicIslandController: dynamicIslandController
        )

        // Bring the desktop pet back if it was showing when the app last quit.
        desktopPetController.restoreIfNeeded()

        // Bring the Dynamic Island back if it was enabled when the app last quit.
        dynamicIslandController.restoreIfNeeded()

        NativeBridge.shared.configure(
            viewModel: viewModel,
            launchAtLoginManager: launchAtLoginManager,
            desktopPetController: desktopPetController,
            dynamicIslandController: dynamicIslandController
        )
        viewModel.onUserInteraction = { [weak self] in
            self?.reconcileUserInteraction()
        }
        backgroundRefreshSuspension = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivityProbe.currentSnapshot()
        )
        applyInitialSuspensionState()
        registerWakeCatchUpObservers()

        // A normal Finder/Dock launch should behave like opening an app, while
        // an SMAppService login launch should remain a quiet menu bar startup.
        // SMAppService spawns via launchd with no launch Apple Event at all, so
        // treating "currentAppleEvent == nil" as a normal open was the #989 bug.
        // With Silent Start enabled, no launch shows the dashboard (spec §4).
        let launchEvent = NSAppleEventManager.shared().currentAppleEvent
        let launchedAsLoginItem = launchEvent?
            .attributeDescriptor(forKeyword: keyAELaunchedAsLogInItem) != nil
        // SMAppService is macOS 13+; the app target still deploys to 12.0, so
        // the direct call needs an availability guard (pre-13 legacy login
        // items are still detected via the event's login-item attribute).
        let loginItemRegistered: Bool
        if #available(macOS 13, *) {
            loginItemRegistered = SMAppService.mainApp.status == .enabled
        } else {
            loginItemRegistered = false
        }
        let silentStart = UserDefaults.standard.bool(forKey: StatusBarController.launchSilentlyKey)
        let launchedWithStartupArgument = ProcessInfo.processInfo.arguments.contains("--startup")
        let launchedAfterUpdate = ProcessInfo.processInfo.arguments.contains("--updated")
        if launchedAfterUpdate || (!silentStart && LoginLaunchPresentationPolicy.shouldOpenDashboardOnLaunch(
            launchAppleEventPresent: launchEvent != nil,
            launchedAsLoginItem: launchedAsLoginItem,
            loginItemRegistered: loginItemRegistered,
            launchedWithStartupArgument: launchedWithStartupArgument,
            launchedAfterUpdate: launchedAfterUpdate
        )) {
            DashboardPresentationCoordinator.shared.showDashboard()
        }

        Task { @MainActor in
            await serverManager.ensureServerRunning()
            DashboardWindowController.shared.allowDashboardNavigation()
            if backgroundRefreshSuspension.mode != .active {
                // Launched while the screen is already locked/asleep (e.g.
                // login item after reboot): keep the local HTTP server ready
                // for hooks and run only the 5-minute sync loop while awake,
                // deferring UI/provider polling and health checks until the
                // user unlocks or wakes the display.
                viewModel.setBackgroundRefreshMode(backgroundRefreshSuspension.mode)
                serverManager.pauseHealthCheckLoop()
                viewModel.startAutoRefresh()
            } else {
                let serverHealthy = await APIClient.shared.checkServerHealth()
                let isOnline = serverManager.isServerRunning || serverHealthy
                if isOnline, backgroundRefreshSuspension.mode == .active {
                    dynamicIslandController.refreshLocalUsage()
                    await viewModel.syncThenLoad()
                }
                viewModel.startAutoRefresh()
            }

            // Unavailable in Debug (Dev variant / QA) builds. UpdateChecker's own
            // path guard only skips non-/Applications roots, so a Dev copy living
            // in /Applications or ~/Applications would still silently install the
            // official release; hard-off like the other three update entry points
            // (dev spec §4-6).
            #if !DEBUG
            UpdateChecker.shared.check(silent: true)
            #endif
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        DashboardPresentationCoordinator.shared.prepareForTermination()
        if NativeQAProfile.current != nil { return }
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        DistributedNotificationCenter.default().removeObserver(self)
        serverManager.stopServer()
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let route = response.notification.request.content.userInfo["route"] as? String else {
            return
        }
        DashboardWindowController.shared.showRoute(route)
    }

    private func registerWakeCatchUpObservers() {
        let notificationCenter = NSWorkspace.shared.notificationCenter
        notificationCenter.addObserver(
            self,
            selector: #selector(handleWillSleep(_:)),
            name: NSWorkspace.willSleepNotification,
            object: nil
        )
        notificationCenter.addObserver(
            self,
            selector: #selector(handleScreensDidSleep(_:)),
            name: NSWorkspace.screensDidSleepNotification,
            object: nil
        )
        notificationCenter.addObserver(
            self,
            selector: #selector(handleSessionDidResignActive(_:)),
            name: NSWorkspace.sessionDidResignActiveNotification,
            object: nil
        )
        notificationCenter.addObserver(
            self,
            selector: #selector(handleDidWake(_:)),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
        notificationCenter.addObserver(
            self,
            selector: #selector(handleScreensDidWake(_:)),
            name: NSWorkspace.screensDidWakeNotification,
            object: nil
        )
        notificationCenter.addObserver(
            self,
            selector: #selector(handleSessionDidBecomeActive(_:)),
            name: NSWorkspace.sessionDidBecomeActiveNotification,
            object: nil
        )

        // Request `.deliverImmediately` so App Nap on macOS 15/26/27 never
        // drops or defers lock/unlock transitions for an LSUIElement menu bar app.
        let distributedCenter = DistributedNotificationCenter.default()
        distributedCenter.addObserver(
            self,
            selector: #selector(handleScreenDidLock(_:)),
            name: Self.screenIsLockedNotification,
            object: nil,
            suspensionBehavior: .deliverImmediately
        )
        distributedCenter.addObserver(
            self,
            selector: #selector(handleScreenDidUnlock(_:)),
            name: Self.screenIsUnlockedNotification,
            object: nil,
            suspensionBehavior: .deliverImmediately
        )
    }

    /// One-time migration: PRODUCT_NAME changed `TokenTrackerBar.app` → `TokenTracker.app`.
    /// Auto-update (or a manual drag-install) puts the renamed bundle alongside the
    /// old one, so terminate any still-running legacy instance and remove the
    /// orphaned legacy copy (same bundle id) when running from a standard install path.
    private func removeLegacyAppBundleIfNeeded() {
        let appDirs = ["/Applications", "/Users/\(NSUserName())/Applications"]
        guard appDirs.contains(where: { Bundle.main.bundlePath == "\($0)/TokenTracker.app" }) else { return }
        for legacyPath in appDirs.map({ "\($0)/TokenTrackerBar.app" }) {
            guard let legacyBundle = Bundle(path: legacyPath),
                  legacyBundle.bundleIdentifier == Bundle.main.bundleIdentifier
            else { continue }
            // A legacy instance may still be sitting in the menu bar (manual
            // drag-install case) — two instances would fight over the server port.
            NSWorkspace.shared.runningApplications
                .filter { $0.bundleIdentifier == Bundle.main.bundleIdentifier && $0.bundleURL?.path == legacyPath }
                .forEach { $0.terminate() }
            try? FileManager.default.removeItem(atPath: legacyPath)
        }
    }

    @objc private func handleWillSleep(_ notification: Notification) {
        handlePauseEvent(.willSleep)
    }

    @objc private func handleScreensDidSleep(_ notification: Notification) {
        handlePauseEvent(.screensDidSleep)
    }

    @objc private func handleSessionDidResignActive(_ notification: Notification) {
        handlePauseEvent(.sessionResignedActive)
    }

    @objc private func handleScreenDidLock(_ notification: Notification) {
        handlePauseEvent(.screenLocked)
    }

    @objc private func handleDidWake(_ notification: Notification) {
        handleResumeEvent(.didWake)
    }

    @objc private func handleScreensDidWake(_ notification: Notification) {
        handleResumeEvent(.screensDidWake)
    }

    @objc private func handleSessionDidBecomeActive(_ notification: Notification) {
        handleResumeEvent(.sessionBecameActive)
    }

    @objc private func handleScreenDidUnlock(_ notification: Notification) {
        handleResumeEvent(.screenUnlocked)
    }

    private func applyInitialSuspensionState() {
        let mode = backgroundRefreshSuspension.mode
        viewModel.setBackgroundRefreshMode(mode)
        if mode != .active {
            serverManager.pauseHealthCheckLoop()
        }
    }

    private func handlePauseEvent(_ event: BackgroundRefreshSuspensionState.Event) {
        guard NativeQAProfile.current == nil else { return }
        backgroundRefreshSuspension.apply(event)
        let mode = backgroundRefreshSuspension.mode
        if mode != .active {
            wakeCatchUpTask?.cancel()
            wakeCatchUpTask = nil
            viewModel.setBackgroundRefreshMode(mode)
            serverManager.pauseHealthCheckLoop()
        }
    }

    private func handleResumeEvent(_ event: BackgroundRefreshSuspensionState.Event) {
        guard NativeQAProfile.current == nil else { return }
        backgroundRefreshSuspension.apply(event, snapshot: SystemActivityProbe.currentSnapshot())
        let mode = backgroundRefreshSuspension.mode
        viewModel.setBackgroundRefreshMode(mode)
        if mode != .active {
            // Stay out of active UI/health polling during Dark Wake (displays
            // off) or waking onto the Lock Screen — keep the health check loop
            // paused and do not consume the wake catch-up debounce window.
            serverManager.pauseHealthCheckLoop()
            return
        }
        serverManager.resumeHealthCheckLoop()
        scheduleWakeCatchUp()
    }

    private func reconcileUserInteraction() {
        guard NativeQAProfile.current == nil else { return }
        backgroundRefreshSuspension.apply(.userInteraction, snapshot: SystemActivityProbe.currentSnapshot())
        let mode = backgroundRefreshSuspension.mode
        viewModel.setBackgroundRefreshMode(mode)
        guard mode == .active else {
            serverManager.pauseHealthCheckLoop()
            return
        }
        serverManager.resumeHealthCheckLoop()
    }

    private func scheduleWakeCatchUp() {
        guard NativeQAProfile.current == nil else { return }
        guard backgroundRefreshSuspension.mode == .active else { return }
        let now = Date()
        if let lastWakeCatchUpAttemptAt,
           now.timeIntervalSince(lastWakeCatchUpAttemptAt) < Self.wakeCatchUpDebounceInterval {
            return
        }
        guard wakeCatchUpTask == nil else { return }
        wakeCatchUpTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { self.wakeCatchUpTask = nil } }
            await self.serverManager.ensureServerRunning()
            guard !Task.isCancelled, self.backgroundRefreshSuspension.mode == .active else { return }
            self.dynamicIslandController.refreshLocalUsage()
            let ranCatchUp = await self.viewModel.catchUpAfterWakeOrSessionActive(now: now)
            if ranCatchUp, !Task.isCancelled { self.lastWakeCatchUpAttemptAt = now }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        if let profile = NativeQAProfile.current {
            for url in urls {
                if profile.isOAuthRehearsal {
                    guard let code = profile.oauthCallbackCode(url) else { continue }
                    DashboardWindowController.shared.handleAuthCallback(code: code)
                    continue
                }
                guard let order = try? profile.billingReturnOrder(url) else {
                    fatalError("Native QA billing return rejected")
                }
                Task { @MainActor in
                    guard await profile.approveOwnedOrder(order) else { fatalError("Native QA order ownership rejected") }
                    DashboardWindowController.shared.handleNativeQABillingReturn(order: order)
                }
            }
            return
        }
        for url in urls {
            guard url.scheme == "tokentracker" else { continue }
            if let order = NativeBillingReturn.orderID(from: url) {
                DashboardWindowController.shared.handleBillingReturn(order: order)
            } else if url.host == "auth" && url.path.hasPrefix("/done") {
                DashboardWindowController.shared.handleAuthDone()
            } else if url.host == "auth" && url.path.hasPrefix("/callback") {
                // Browser relays OAuth code back via tokentracker://auth/callback?insforge_code=xxx
                let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
                let code = components?.queryItems?.first(where: { $0.name == "insforge_code" })?.value
                if let code {
                    DashboardWindowController.shared.handleAuthCallback(code: code)
                }
            } else if url.host == "open" || url.host == "dashboard" {
                // The web app's local-only pages (Limits / Skills on
                // tokentracker.cc) deep-link here via tokentracker://open to
                // surface the local dashboard window.
                DashboardPresentationCoordinator.shared.showDashboard()
            }
        }
    }
}
