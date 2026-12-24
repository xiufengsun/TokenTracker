import XCTest

final class BackgroundRefreshPolicyTests: XCTestCase {
    func testAccountUploadVisibilityDelayCoversCloudReadModelLag() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.defaultAccountUploadVisibilityDelay,
            35
        )
        XCTAssertGreaterThan(
            BackgroundRefreshPolicy.defaultAccountUploadVisibilityDelay,
            30
        )
    }

    func testRunsSyncWhenNoPreviousSyncExists() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastSyncAt: nil,
                syncInterval: 1_800
            ),
            true
        )
    }

    func testSkipsSyncInsideInterval() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastSyncAt: Date(timeIntervalSince1970: 100),
                syncInterval: 1_800
            ),
            false
        )
    }

    func testRunsSyncAfterInterval() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunSync(
                now: Date(timeIntervalSince1970: 2_000),
                lastSyncAt: Date(timeIntervalSince1970: 100),
                syncInterval: 1_800
            ),
            true
        )
    }

    func testRunsCatchUpSyncWhenNoPreviousSyncExists() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunCatchUpSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastSyncAt: nil,
                staleInterval: 300
            ),
            true
        )
    }

    func testSkipsCatchUpSyncWhenPreviousSyncIsFresh() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunCatchUpSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastSyncAt: Date(timeIntervalSince1970: 800),
                staleInterval: 300
            ),
            false
        )
    }

    func testRunsCatchUpSyncAtStaleBoundary() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunCatchUpSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastSyncAt: Date(timeIntervalSince1970: 700),
                staleInterval: 300
            ),
            true
        )
    }

    func testSkipsCatchUpSyncForNonPositiveInterval() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunCatchUpSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastSyncAt: nil,
                staleInterval: 0
            ),
            false
        )
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunCatchUpSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastSyncAt: nil,
                staleInterval: -1
            ),
            false
        )
    }

    func testRunsPopoverOpenSyncWhenNoPreviousAttemptOrSyncExists() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastAttemptAt: nil,
                lastSyncAt: nil,
                syncInterval: 60
            ),
            true
        )
    }

    func testSkipsPopoverOpenSyncAfterRecentAttempt() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastAttemptAt: Date(timeIntervalSince1970: 950),
                lastSyncAt: nil,
                syncInterval: 60
            ),
            false
        )
    }

    func testSkipsPopoverOpenSyncAfterRecentSuccessfulSync() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastAttemptAt: nil,
                lastSyncAt: Date(timeIntervalSince1970: 950),
                syncInterval: 60
            ),
            false
        )
    }

    func testRunsPopoverOpenSyncAfterInterval() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastAttemptAt: Date(timeIntervalSince1970: 939),
                lastSyncAt: Date(timeIntervalSince1970: 939),
                syncInterval: 60
            ),
            true
        )
    }

    func testSkipsPopoverOpenSyncForNonPositiveInterval() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenSync(
                now: Date(timeIntervalSince1970: 1_000),
                lastAttemptAt: nil,
                lastSyncAt: nil,
                syncInterval: 0
            ),
            false
        )
    }

    func testRunsPopoverOpenLoadWhenNoPreviousRefreshExists() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenLoad(
                now: Date(timeIntervalSince1970: 1_000),
                lastRefreshedAt: nil,
                loadInterval: 30
            ),
            true
        )
    }

    func testSkipsPopoverOpenLoadWhenRecentlyRefreshed() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenLoad(
                now: Date(timeIntervalSince1970: 1_000),
                lastRefreshedAt: Date(timeIntervalSince1970: 980),
                loadInterval: 30
            ),
            false
        )
    }

    func testRunsPopoverOpenLoadAfterInterval() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenLoad(
                now: Date(timeIntervalSince1970: 1_000),
                lastRefreshedAt: Date(timeIntervalSince1970: 970),
                loadInterval: 30
            ),
            true
        )
    }

    func testSkipsPopoverOpenLoadForNonPositiveInterval() {
        XCTAssertEqual(
            BackgroundRefreshPolicy.shouldRunPopoverOpenLoad(
                now: Date(timeIntervalSince1970: 1_000),
                lastRefreshedAt: nil,
                loadInterval: 0
            ),
            false
        )
    }

    // MARK: - BackgroundRefreshSuspensionState

    func testInitialSnapshotStartsActiveWhenSessionIsUnlockedAndAwake() {
        let state = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: true,
                isScreenLocked: false,
                areAllDisplaysAsleep: false
            )
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testInitialSnapshotStartsSyncOnlyWhenLaunchedLockedAsleepOrOffConsole() {
        let locked = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: true,
                isScreenLocked: true,
                areAllDisplaysAsleep: false
            )
        )
        XCTAssertEqual(locked.mode, .syncOnly)
        XCTAssertTrue(locked.isPaused)
        XCTAssertEqual(locked.reasons, [.screenLocked])

        let asleep = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: true,
                isScreenLocked: false,
                areAllDisplaysAsleep: true
            )
        )
        XCTAssertEqual(asleep.mode, .syncOnly)
        XCTAssertTrue(asleep.isPaused)
        XCTAssertEqual(asleep.reasons, [.screensAsleep])

        let offConsole = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: false,
                isScreenLocked: false,
                areAllDisplaysAsleep: false
            )
        )
        XCTAssertEqual(offConsole.mode, .syncOnly)
        XCTAssertTrue(offConsole.isPaused)
        XCTAssertEqual(offConsole.reasons, [.sessionInactive])
    }

    func testHeadlessSnapshotWithNilDisplayCountFailsOpen() {
        let headless = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: true,
                isScreenLocked: false,
                areAllDisplaysAsleep: nil
            )
        )
        XCTAssertEqual(headless.mode, .active)
        XCTAssertFalse(headless.isPaused)
        XCTAssertTrue(headless.reasons.isEmpty)

        let fullyUnknown = BackgroundRefreshSuspensionState(initialSnapshot: .unknown)
        XCTAssertEqual(fullyUnknown.mode, .active)
        XCTAssertFalse(fullyUnknown.isPaused)
    }

    func testDisplaySleepWithoutLockTransitionsBetweenActiveAndSyncOnly() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(
            state.apply(.screensDidSleep),
            .changed(from: .active, to: .syncOnly)
        )
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.screensAsleep])

        // Redundant display-sleep notification stays in syncOnly.
        XCTAssertEqual(state.apply(.screensDidSleep), .unchanged)
        XCTAssertEqual(state.mode, .syncOnly)

        let awakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.screensDidWake, snapshot: awakeSnapshot),
            .changed(from: .syncOnly, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)

        // Redundant wake notification while already active is unchanged.
        XCTAssertEqual(
            state.apply(.screensDidWake, snapshot: awakeSnapshot),
            .unchanged
        )
        XCTAssertEqual(state.mode, .active)
    }

    func testSessionInactiveTransitionsBetweenActiveAndSyncOnly() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(
            state.apply(.sessionResignedActive),
            .changed(from: .active, to: .syncOnly)
        )
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.sessionInactive])

        XCTAssertEqual(state.apply(.sessionResignedActive), .unchanged)

        let activeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.sessionBecameActive, snapshot: activeSnapshot),
            .changed(from: .syncOnly, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testWakingDisplayOntoLockScreenStaysSyncOnlyUntilUnlock() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(
            state.apply(.screenLocked),
            .changed(from: .active, to: .syncOnly)
        )
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertEqual(state.apply(.screensDidSleep), .unchanged)
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertEqual(state.reasons, [.screenLocked, .screensAsleep])

        // Mouse bump wakes the monitor, but the Lock Screen is still up.
        let lockScreenSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: true,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.screensDidWake, snapshot: lockScreenSnapshot),
            .unchanged
        )
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.screenLocked])

        // Password / Touch ID unlock finally restores active UI/limit polling.
        let unlockedSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.screenUnlocked, snapshot: unlockedSnapshot),
            .changed(from: .syncOnly, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testSystemSleepFromSyncOnlyTransitionsToFullyPausedAndReturnsToSyncOnlyOnLockedWake() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(
            state.apply(.screensDidSleep),
            .changed(from: .active, to: .syncOnly)
        )
        XCTAssertEqual(state.mode, .syncOnly)

        XCTAssertEqual(
            state.apply(.willSleep),
            .changed(from: .syncOnly, to: .fullyPaused)
        )
        XCTAssertEqual(state.mode, .fullyPaused)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.screensAsleep, .systemAsleep])

        // Redundant pause notifications while system is asleep stay fullyPaused.
        XCTAssertEqual(state.apply(.willSleep), .unchanged)
        XCTAssertEqual(state.apply(.screenLocked), .unchanged)
        XCTAssertEqual(state.mode, .fullyPaused)

        // System wakes while screen is still locked and displays are asleep:
        // resume sync-only without waking UI/limits polling.
        let lockedAsleepSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: true,
            areAllDisplaysAsleep: true
        )
        XCTAssertEqual(
            state.apply(.didWake, snapshot: lockedAsleepSnapshot),
            .changed(from: .fullyPaused, to: .syncOnly)
        )
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.screensAsleep, .screenLocked])

        // Unlocking transitions syncOnly -> active.
        let unlockedSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.screenUnlocked, snapshot: unlockedSnapshot),
            .changed(from: .syncOnly, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testDarkWakeWithDisplaysStillAsleepTransitionsFromFullyPausedToSyncOnly() {
        var state = BackgroundRefreshSuspensionState()

        // Machine sleeps without a prior screensDidSleep notification.
        XCTAssertEqual(
            state.apply(.willSleep),
            .changed(from: .active, to: .fullyPaused)
        )
        XCTAssertEqual(state.mode, .fullyPaused)
        XCTAssertEqual(state.reasons, [.systemAsleep])

        // Power Nap / Dark Wake fires didWake while displays remain off.
        let darkWakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: true,
            areAllDisplaysAsleep: true
        )
        XCTAssertEqual(
            state.apply(.didWake, snapshot: darkWakeSnapshot),
            .changed(from: .fullyPaused, to: .syncOnly)
        )
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.screensAsleep, .screenLocked])
    }

    func testFastUserSwitchReturnSelfHealsStaleScreenLockedReason() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(
            state.apply(.screenLocked),
            .changed(from: .active, to: .syncOnly)
        )
        XCTAssertEqual(state.apply(.sessionResignedActive), .unchanged)
        XCTAssertEqual(state.mode, .syncOnly)
        XCTAssertEqual(state.reasons, [.screenLocked, .sessionInactive])

        // Fast User Switching unlocks at LoginWindow before returning, so
        // screenUnlocked may never fire separately after sessionBecameActive.
        let activeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.sessionBecameActive, snapshot: activeSnapshot),
            .changed(from: .syncOnly, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testUnlockAuthoritativelyClearsLockEvenIfSnapshotLags() {
        var state = BackgroundRefreshSuspensionState()
        XCTAssertEqual(
            state.apply(.screenLocked),
            .changed(from: .active, to: .syncOnly)
        )

        // CoreGraphics session dictionary can briefly lag behind the
        // distributed screenIsUnlocked notification; unlock must still win.
        let laggingSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: true,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.screenUnlocked, snapshot: laggingSnapshot),
            .changed(from: .syncOnly, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
    }

    func testDidWakeSelfHealsMissingScreensDidWakeWhenDisplaysAreAwake() {
        var state = BackgroundRefreshSuspensionState()
        XCTAssertEqual(
            state.apply(.screensDidSleep),
            .changed(from: .active, to: .syncOnly)
        )
        XCTAssertEqual(
            state.apply(.willSleep),
            .changed(from: .syncOnly, to: .fullyPaused)
        )

        let awakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.didWake, snapshot: awakeSnapshot),
            .changed(from: .fullyPaused, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
    }

    func testUserInteractionReconcilesStalePauseState() {
        var state = BackgroundRefreshSuspensionState()
        state.apply(.screensDidSleep)
        state.apply(.willSleep)
        XCTAssertEqual(state.mode, .fullyPaused)

        let awakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(
            state.apply(.userInteraction, snapshot: awakeSnapshot),
            .changed(from: .fullyPaused, to: .active)
        )
        XCTAssertEqual(state.mode, .active)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)

        // Redundant user interaction while active is unchanged.
        XCTAssertEqual(
            state.apply(.userInteraction, snapshot: awakeSnapshot),
            .unchanged
        )
    }
}
