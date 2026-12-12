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
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testInitialSnapshotStartsPausedWhenLaunchedLockedAsleepOrOffConsole() {
        let locked = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: true,
                isScreenLocked: true,
                areAllDisplaysAsleep: false
            )
        )
        XCTAssertTrue(locked.isPaused)
        XCTAssertEqual(locked.reasons, [.screenLocked])

        let asleep = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: true,
                isScreenLocked: false,
                areAllDisplaysAsleep: true
            )
        )
        XCTAssertTrue(asleep.isPaused)
        XCTAssertEqual(asleep.reasons, [.screensAsleep])

        let offConsole = BackgroundRefreshSuspensionState(
            initialSnapshot: SystemActivitySnapshot(
                isOnConsole: false,
                isScreenLocked: false,
                areAllDisplaysAsleep: false
            )
        )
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
        XCTAssertFalse(headless.isPaused)
        XCTAssertTrue(headless.reasons.isEmpty)

        let fullyUnknown = BackgroundRefreshSuspensionState(initialSnapshot: .unknown)
        XCTAssertFalse(fullyUnknown.isPaused)
    }

    func testDisplaySleepWithoutLockPausesAndResumesCleanly() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(state.apply(.screensDidSleep), .paused)
        XCTAssertEqual(state.reasons, [.screensAsleep])

        let awakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(state.apply(.screensDidWake, snapshot: awakeSnapshot), .resumed)
        XCTAssertFalse(state.isPaused)
    }

    func testWakingDisplayOntoLockScreenStaysPausedUntilUnlock() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(state.apply(.screenLocked), .paused)
        XCTAssertEqual(state.apply(.screensDidSleep), .unchanged)
        XCTAssertEqual(state.reasons, [.screenLocked, .screensAsleep])

        // Mouse bump wakes the monitor, but the Lock Screen is still up.
        let lockScreenSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: true,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(state.apply(.screensDidWake, snapshot: lockScreenSnapshot), .unchanged)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.screenLocked])

        // Password / Touch ID unlock finally resumes polling.
        let unlockedSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(state.apply(.screenUnlocked, snapshot: unlockedSnapshot), .resumed)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testDarkWakeWithDisplaysStillAsleepStaysPaused() {
        var state = BackgroundRefreshSuspensionState()

        // Machine sleeps without a prior screensDidSleep notification.
        XCTAssertEqual(state.apply(.willSleep), .paused)
        XCTAssertEqual(state.reasons, [.systemAsleep])

        // Power Nap / Dark Wake fires didWake while displays remain off.
        let darkWakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: true,
            areAllDisplaysAsleep: true
        )
        XCTAssertEqual(state.apply(.didWake, snapshot: darkWakeSnapshot), .unchanged)
        XCTAssertTrue(state.isPaused)
        XCTAssertEqual(state.reasons, [.screensAsleep, .screenLocked])
    }

    func testFastUserSwitchReturnSelfHealsStaleScreenLockedReason() {
        var state = BackgroundRefreshSuspensionState()

        XCTAssertEqual(state.apply(.screenLocked), .paused)
        XCTAssertEqual(state.apply(.sessionResignedActive), .unchanged)
        XCTAssertEqual(state.reasons, [.screenLocked, .sessionInactive])

        // Fast User Switching unlocks at LoginWindow before returning, so
        // screenUnlocked may never fire separately after sessionBecameActive.
        let activeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(state.apply(.sessionBecameActive, snapshot: activeSnapshot), .resumed)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }

    func testUnlockAuthoritativelyClearsLockEvenIfSnapshotLags() {
        var state = BackgroundRefreshSuspensionState()
        state.apply(.screenLocked)

        // CoreGraphics session dictionary can briefly lag behind the
        // distributed screenIsUnlocked notification; unlock must still win.
        let laggingSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: true,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(state.apply(.screenUnlocked, snapshot: laggingSnapshot), .resumed)
        XCTAssertFalse(state.isPaused)
    }

    func testDidWakeSelfHealsMissingScreensDidWakeWhenDisplaysAreAwake() {
        var state = BackgroundRefreshSuspensionState()
        state.apply(.screensDidSleep)
        state.apply(.willSleep)

        let awakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(state.apply(.didWake, snapshot: awakeSnapshot), .resumed)
        XCTAssertFalse(state.isPaused)
    }

    func testUserInteractionReconcilesStalePauseState() {
        var state = BackgroundRefreshSuspensionState()
        state.apply(.screensDidSleep)
        state.apply(.willSleep)

        let awakeSnapshot = SystemActivitySnapshot(
            isOnConsole: true,
            isScreenLocked: false,
            areAllDisplaysAsleep: false
        )
        XCTAssertEqual(state.apply(.userInteraction, snapshot: awakeSnapshot), .resumed)
        XCTAssertFalse(state.isPaused)
        XCTAssertTrue(state.reasons.isEmpty)
    }
}
