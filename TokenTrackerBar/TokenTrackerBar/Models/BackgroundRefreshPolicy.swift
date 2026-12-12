import Foundation

enum BackgroundRefreshPolicy {
    static let defaultRefreshInterval: TimeInterval = 300
    static let defaultSyncInterval: TimeInterval = 300
    static let defaultCatchUpStaleInterval: TimeInterval = 300
    static let defaultPopoverOpenSyncInterval: TimeInterval = 300
    static let defaultPopoverOpenLoadInterval: TimeInterval = 30
    // Account edge functions cache grouped rows for 30 seconds. A successful
    // ingest can also precede read-model visibility, so publish after the cache
    // window plus a small guard instead of preserving a stale total for five
    // more minutes.
    static let defaultAccountUploadVisibilityDelay: TimeInterval = 35

    static func shouldRunSync(
        now: Date,
        lastSyncAt: Date?,
        syncInterval: TimeInterval = defaultSyncInterval
    ) -> Bool {
        guard syncInterval > 0 else { return false }
        guard let lastSyncAt else { return true }
        return now.timeIntervalSince(lastSyncAt) >= syncInterval
    }

    static func shouldRunCatchUpSync(
        now: Date,
        lastSyncAt: Date?,
        staleInterval: TimeInterval = defaultCatchUpStaleInterval
    ) -> Bool {
        guard staleInterval > 0 else { return false }
        guard let lastSyncAt else { return true }
        return now.timeIntervalSince(lastSyncAt) >= staleInterval
    }

    static func shouldRunPopoverOpenSync(
        now: Date,
        lastAttemptAt: Date?,
        lastSyncAt: Date?,
        syncInterval: TimeInterval = defaultPopoverOpenSyncInterval
    ) -> Bool {
        guard syncInterval > 0 else { return false }
        if let lastAttemptAt, now.timeIntervalSince(lastAttemptAt) < syncInterval {
            return false
        }
        if let lastSyncAt, now.timeIntervalSince(lastSyncAt) < syncInterval {
            return false
        }
        return true
    }

    static func shouldRunPopoverOpenLoad(
        now: Date,
        lastRefreshedAt: Date?,
        loadInterval: TimeInterval = defaultPopoverOpenLoadInterval
    ) -> Bool {
        guard loadInterval > 0 else { return false }
        guard let lastRefreshedAt else { return true }
        return now.timeIntervalSince(lastRefreshedAt) >= loadInterval
    }
}

/// Orthogonal reasons why no user can currently observe TokenTracker's UI on
/// this Mac. Tracking reasons independently prevents a partial wake (such as
/// bumping the mouse onto the Lock Screen or a Dark Wake with displays off)
/// from prematurely resuming background polling while another blocker holds.
struct BackgroundRefreshPauseReason: OptionSet, Equatable, Sendable {
    let rawValue: UInt8

    static let systemAsleep = BackgroundRefreshPauseReason(rawValue: 1 << 0)
    static let screensAsleep = BackgroundRefreshPauseReason(rawValue: 1 << 1)
    static let screenLocked = BackgroundRefreshPauseReason(rawValue: 1 << 2)
    static let sessionInactive = BackgroundRefreshPauseReason(rawValue: 1 << 3)
}

/// Point-in-time read of macOS GUI session and display power state used to
/// initialize at launch and reconcile missed or unpaired notifications (such
/// as Fast User Switching unlocks or external monitor hotplug quirks).
/// Every field is optional and fails open (`nil` means unknown, never pauses).
struct SystemActivitySnapshot: Equatable, Sendable {
    let isOnConsole: Bool?
    let isScreenLocked: Bool?
    let areAllDisplaysAsleep: Bool?

    static let unknown = SystemActivitySnapshot(
        isOnConsole: nil,
        isScreenLocked: nil,
        areAllDisplaysAsleep: nil
    )

    var derivedPauseReasons: BackgroundRefreshPauseReason {
        var reasons: BackgroundRefreshPauseReason = []
        if isOnConsole == false {
            reasons.insert(.sessionInactive)
        }
        if isScreenLocked == true {
            reasons.insert(.screenLocked)
        }
        if areAllDisplaysAsleep == true {
            reasons.insert(.screensAsleep)
        }
        return reasons
    }
}

/// Pure, deterministic state machine governing when macOS background refreshes
/// (periodic sync/limits loop, reset-boundary timers, recovery retries, and
/// server health polling) should stay paused vs. active.
struct BackgroundRefreshSuspensionState: Equatable, Sendable {
    enum Event: Equatable, Sendable {
        case willSleep
        case didWake
        case screensDidSleep
        case screensDidWake
        case screenLocked
        case screenUnlocked
        case sessionResignedActive
        case sessionBecameActive
        case userInteraction
    }

    enum Transition: Equatable, Sendable {
        case unchanged
        case paused
        case resumed
    }

    private(set) var reasons: BackgroundRefreshPauseReason

    var isPaused: Bool { !reasons.isEmpty }

    init(initialSnapshot: SystemActivitySnapshot = .unknown) {
        reasons = initialSnapshot.derivedPauseReasons
    }

    /// Apply a lifecycle event and return whether the aggregate pause state
    /// flipped. Resume events authoritatively clear their own reason (so a
    /// lagging CoreGraphics dictionary read never cancels a real unlock/wake)
    /// while reconciling orthogonal reasons from `snapshot` to self-heal
    /// missed notifications and stay paused during Dark Wake / Lock Screen.
    @discardableResult
    mutating func apply(
        _ event: Event,
        snapshot: SystemActivitySnapshot = .unknown
    ) -> Transition {
        let wasPaused = isPaused

        switch event {
        case .willSleep:
            reasons.insert(.systemAsleep)

        case .screensDidSleep:
            reasons.insert(.screensAsleep)

        case .screenLocked:
            reasons.insert(.screenLocked)

        case .sessionResignedActive:
            reasons.insert(.sessionInactive)

        case .didWake:
            reasons.remove(.systemAsleep)
            reconcileDisplayState(from: snapshot)
            reconcileLockState(from: snapshot)
            reconcileConsoleState(from: snapshot)

        case .screensDidWake:
            reasons.remove([.screensAsleep, .systemAsleep])
            reconcileLockState(from: snapshot)
            reconcileConsoleState(from: snapshot)

        case .screenUnlocked:
            reasons.remove([.screenLocked, .systemAsleep])
            reconcileDisplayState(from: snapshot, clearWhenUnknown: true)
            reconcileConsoleState(from: snapshot)

        case .sessionBecameActive:
            reasons.remove([.sessionInactive, .systemAsleep])
            reconcileLockState(from: snapshot)
            reconcileDisplayState(from: snapshot)

        case .userInteraction:
            reasons = snapshot.derivedPauseReasons
        }

        if !wasPaused && isPaused {
            return .paused
        }
        if wasPaused && !isPaused {
            return .resumed
        }
        return .unchanged
    }

    private mutating func reconcileDisplayState(
        from snapshot: SystemActivitySnapshot,
        clearWhenUnknown: Bool = false
    ) {
        switch snapshot.areAllDisplaysAsleep {
        case .some(true):
            reasons.insert(.screensAsleep)
        case .some(false):
            reasons.remove(.screensAsleep)
        case .none:
            if clearWhenUnknown {
                reasons.remove(.screensAsleep)
            }
        }
    }

    private mutating func reconcileLockState(from snapshot: SystemActivitySnapshot) {
        switch snapshot.isScreenLocked {
        case .some(true):
            reasons.insert(.screenLocked)
        case .some(false):
            reasons.remove(.screenLocked)
        case .none:
            break
        }
    }

    private mutating func reconcileConsoleState(from snapshot: SystemActivitySnapshot) {
        switch snapshot.isOnConsole {
        case .some(false):
            reasons.insert(.sessionInactive)
        case .some(true):
            reasons.remove(.sessionInactive)
        case .none:
            break
        }
    }
}
