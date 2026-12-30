import SwiftUI
import Combine
import os
import UserNotifications

// MARK: - Supporting Types

struct FleetEntry: Identifiable {
    let id = UUID()
    let label: String
    let totalPercent: String
    let usd: Double
    let usage: Int
    let models: [FleetModel]
}

struct FleetModel: Identifiable {
    let id: String
    let name: String
    let share: Double
    let usage: Int
}

struct TopModel: Identifiable {
    let id: String
    let name: String
    let source: String
    let tokens: Int
    let percent: String
}

// MARK: - DashboardViewModel

@MainActor
class DashboardViewModel: ObservableObject {
    private static let logger = Logger(
        subsystem: "com.tokentracker.bar",
        category: "DashboardViewModel"
    )

    // MARK: - Published State

    @Published var period: DateHelpers.Period = .month
    @Published var todaySummary: UsageSummaryResponse?
    @Published var summary: UsageSummaryResponse?
    @Published var rollingSummary: UsageSummaryResponse?
    @Published var totalSummary: UsageSummaryResponse?
    @Published var daily: [DailyEntry] = []
    @Published var monthly: [MonthlyEntry] = []
    @Published var hourly: [HourlyEntry] = []
    @Published var heatmap: HeatmapResponse?
    @Published var modelBreakdown: ModelBreakdownResponse?
    @Published var projectUsage: ProjectUsageResponse?
    @Published var usageLimits: UsageLimitsResponse?
    @Published var subscriptions: [SubscriptionRecord] = []
    enum ResetRadarBubbleChangeReason: Equatable {
        case feedUpdate
        case userDismiss
    }

    @Published private(set) var activeResetRadarEvent: ResetRadarEvent?
    @Published private(set) var activeResetRadarChangeReason: ResetRadarBubbleChangeReason = .feedUpdate

    @Published var isLoading = false
    @Published var isSyncing = false
    @Published private(set) var syncWarnings: Set<String> = []
    @Published private(set) var cloudUploadPausedUntil: Date?
    /// Local agent sessions mid-turn (agent-activity.d events, legacy snapshot
    /// fallback), drives the pet's working state.
    @Published private(set) var activeAgentSessions = 0
    /// Tool the most recent active agent session is using (nil while it thinks).
    @Published private(set) var agentTool: String?
    /// Sessions blocked on the user (permission prompt, question, plan approval).
    @Published private(set) var agentWaitingSessions = 0
    @Published private(set) var agentLatestSource: String?
    @Published private(set) var agentWaitingSource: String?
    @Published private(set) var agentCompletedSource: String?
    /// Short working burst after any queue write, for agents without start hooks.
    @Published private(set) var isAgentBursting = false
    private var agentBurstTask: Task<Void, Never>?
    @Published var error: String?
    @Published var serverOnline = false
    @Published var lastRefreshed: Date?
    @Published private(set) var isPopoverVisible = false
    /// True while the Activity heatmap is showing this-machine data purely
    /// because the cross-device read failed and there was no account snapshot
    /// to keep. Drives the "This Mac only" hint in the section header.
    @Published private(set) var activityShowsTransientLocalData = false

    // Derived (cached) data
    @Published private(set) var fleetData: [FleetEntry] = []
    @Published private(set) var topModels: [TopModel] = []

    private var refreshTask: Task<Void, Never>?
    private var resetBoundaryRefreshTask: Task<Void, Never>?
    private var autoRefreshConfiguration: (interval: TimeInterval, syncInterval: TimeInterval)?
    /// Current background refresh tier driven by `AppDelegate`:
    /// - `.active`: full periodic sync + UI/limits/subscriptions + timers.
    /// - `.syncOnly`: Mac awake with display asleep, screen locked, or another
    ///   Fast User Switching session active; only the 5-minute sync + upload
    ///   loop stays alive.
    /// - `.fullyPaused`: system asleep (`willSleep`); everything is paused.
    private(set) var backgroundRefreshMode: BackgroundRefreshMode = .active
    var isUiRefreshPaused: Bool { backgroundRefreshMode != .active }
    var isSyncPaused: Bool { backgroundRefreshMode == .fullyPaused }
    /// Hook for AppDelegate to reconcile suspension state if the user interacts
    /// directly with the app after a missed system unlock/wake notification.
    var onUserInteraction: (() -> Void)?
    /// Reentrancy guard shared by every sync path. Unlike the published
    /// `isSyncing` (which only drives the sync animation), this is also set
    /// during silent syncs so concurrent sync requests are still coalesced.
    private var syncInFlight = false
    private var syncOnlyInFlight = false
    private var pendingManualSync = false
    private var pendingActiveCatchUpAfterSyncOnly = false
    private var lastBackgroundSyncAt: Date?
    private var lastPopoverOpenSyncAttemptAt: Date?
    private var shouldReloadAfterCurrentLoad = false
    private var isMenuBarSummaryLoading = false
    private var hiddenRefreshInFlight = false
    private var pendingFullRefreshAfterHiddenRefresh = false
    private var pendingUsagePublications = PendingUsagePublicationQueue()
    private var needsFullRefreshOnPopoverOpen = false
    private var summaryPublicationState = SummaryPublicationState()
    /// Tracks, per dataset, whether what we show came from the cross-device
    /// account aggregate — so a transient cloud failure can't silently replace
    /// it with this-machine data.
    private var accountViewState = AccountViewStateStore()
    private var accountRecoveryTask: Task<Void, Never>?
    private var accountRecoveryAttempt = 0
    /// Backoff for re-reading the account view after a transient cloud failure.
    /// Short first hop because the common trigger is a wake-from-sleep where
    /// Wi-Fi/VPN comes back a second or two after the app starts refreshing.
    private static let accountRecoveryDelays: [TimeInterval] = [1, 3, 10]
    private let resetDetector = WeeklyLimitResetDetector()
    private let resetRadarTracker = ResetRadarAlertTracker()
    private var resetRadarEvents: [ResetRadarEvent] = []
    private var lastResetRadarFetchAt: Date?
    private var resetRadarFetchInFlight = false
    private static let resetRadarThrottleInterval: TimeInterval = 5 * 60
    /// Publication authority for usage-limits refreshes: only the newest
    /// request may update the published record, disk cache, reset detection
    /// and boundary scheduling; a Devin selection transition supersedes every
    /// outstanding request.
    private var limitsPublicationAuthority = UsageLimitsPublicationAuthority()
    private var cancellables = Set<AnyCancellable>()
    /// Last seen Devin provider-switch state — lets the settings observer react
    /// only to Devin transitions even though `.nativeSettingsChanged` fires for
    /// every preference change.
    private var lastDevinSelection: Bool
    /// Last seen visibility-gate key (#956) — the sorted ids the fetch gate is
    /// currently scoped to, so the observer also reacts to any visibility
    /// toggle that changes which providers the server may fetch.
    private var lastHiddenProvidersKey: String

    init() {
        guard !NativeQAProfile.isQABuild else { fatalError("Native QA cannot construct the personal-data model") }
        let selected = LimitsSettingsStore.shared.isVisible("devin")
        lastDevinSelection = selected
        lastHiddenProvidersKey = Self.fetchGateKey()
        // Reconcile any legacy or out-of-sync widget snapshots on disk right
        // at startup so users who already selected Remaining see it immediately
        // even if the first loadAll() returns early (e.g. server down).
        WidgetSnapshotWriter.syncDisplayMode(LimitsSettingsStore.shared.displayMode.widgetDisplayMode)
        // A cache written while Devin was enabled must not reappear once the
        // user switched it off — strip retained rows before first publish.
        usageLimits = UsageLimitsCache.load()?.applyingDevinSelection(selected)
        if let usageLimits, !selected {
            UsageLimitsCache.save(usageLimits, devinSelected: false)
        }
        NotificationCenter.default.publisher(for: .nativeSettingsChanged)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.handleDevinSelectionChanged()
                self?.handleLimitsDisplayModeChanged()
            }
            .store(in: &cancellables)
    }

    // MARK: - Computed Properties

    // Today card (always today)
    var todayTokens: Int { todaySummary?.totals.totalTokens ?? 0 }
    var todayCost: String { TokenFormatter.formatCostFromString(todaySummary?.totals.totalCostUsd) }

    // Rolling stats (always 30-day window)
    var last7dTokens: Int { rollingSummary?.rolling.last7d.totals.billableTotalTokens ?? 0 }
    var last7dActiveDays: Int { rollingSummary?.rolling.last7d.activeDays ?? 0 }
    var last30dTokens: Int { rollingSummary?.rolling.last30d.totals.billableTotalTokens ?? 0 }
    var last30dAvgPerDay: Int { rollingSummary?.rolling.last30d.avgPerActiveDay ?? 0 }

    // All-time total (matches dashboard "Total" period)
    var totalTokens: Int { totalSummary?.totals.totalTokens ?? 0 }
    var totalCost: String { TokenFormatter.formatCostFromString(totalSummary?.totals.totalCostUsd) }

    // MARK: - Period Switching

    func setPopoverVisible(_ isVisible: Bool) {
        guard isPopoverVisible != isVisible else { return }
        isPopoverVisible = isVisible
        if isVisible && hiddenRefreshInFlight {
            pendingFullRefreshAfterHiddenRefresh = true
        }
    }

    func switchPeriod(_ newPeriod: DateHelpers.Period) {
        guard newPeriod != period else { return }
        period = newPeriod
        Task {
            await loadAll()
        }
    }

    // MARK: - Data Loading

    func loadAll() async {
        guard !isLoading else {
            shouldReloadAfterCurrentLoad = true
            return
        }
        isLoading = true
        pendingFullRefreshAfterHiddenRefresh = false
        needsFullRefreshOnPopoverOpen = false
        error = nil

        // Events already queued are covered by this full load. Remove only
        // that starting snapshot so events arriving while the health check or
        // fetches are in flight remain queued for the next pass.
        let pendingAtLoadStart = pendingUsagePublications
        pendingUsagePublications.removeAll()

        serverOnline = await APIClient.shared.checkServerHealth()
        guard serverOnline, !isUiRefreshPaused else {
            pendingUsagePublications.enqueue(
                pendingAtLoadStart.sources,
                summaries: pendingAtLoadStart.summaries
            )
            if isUiRefreshPaused {
                needsFullRefreshOnPopoverOpen = true
            }
            isLoading = false
            if !isUiRefreshPaused {
                await finishDataLoad()
            }
            return
        }

        // Keep every date-scoped query and the resulting widget snapshot on one
        // calendar-day reference even when the refresh crosses local midnight.
        let capturedAt = Date()
        let range = DateHelpers.rangeForPeriod(period, referenceDate: capturedAt)
        let rollingRange = DateHelpers.dayRange(daysBack: 30, endingAt: capturedAt)
        let rollingFrom = rollingRange.from
        let rollingTo = rollingRange.to
        let totalRange = DateHelpers.rangeForPeriod(.total, referenceDate: capturedAt)

        var errorCount = 0
        var firstError: String?
        let totalFetches = 9
        var summaryRequests: [String: Task<UsageSummaryFetchResult, Error>] = [:]
        @MainActor func fetchSummary(from: String, to: String) async throws -> UsageSummaryFetchResult {
            let key = "\(from)|\(to)"
            if let existing = summaryRequests[key] { return try await existing.value }
            let request = Task { try await APIClient.shared.fetchSummaryWithSource(from: from, to: to) }
            summaryRequests[key] = request
            return try await request.value
        }

        // The selected day and the rolling cards can reuse the trend's account snapshot.
        let dailyRequest = Task { try await APIClient.shared.fetchDaily(from: rollingFrom, to: rollingTo) }
        summaryRequests["\(rollingTo)|\(rollingTo)"] = Task {
            try await APIClient.shared.fetchTodayWithTrend(day: rollingTo, daily: dailyRequest)
        }

        await withTaskGroup(of: Void.self) { group in
            // Today summary (always today for summary cards)
            group.addTask { @MainActor in
                do {
                    let result = try await fetchSummary(
                        from: rollingTo,
                        to: rollingTo
                    )
                    var adoptedSummaries = MenuBarSummarySelection()
                    if self.shouldPublish(
                        result.accountSource,
                        for: .todaySummary,
                        scope: AccountViewStateStore.Scope.day(rollingTo),
                        hasExistingValue: self.todaySummary != nil
                    ) {
                        self.todaySummary = result.summary
                        adoptedSummaries.formUnion(.today)
                    }
                    if self.shouldPublish(
                        result.accountSource,
                        for: .rollingSummary,
                        scope: AccountViewStateStore.Scope.rolling30,
                        hasExistingValue: self.rollingSummary != nil
                    ) {
                        self.rollingSummary = result.summary
                        adoptedSummaries.formUnion(.rolling)
                    }
                    self.summaryPublicationState.record(
                        source: result.source,
                        completedAt: result.completedAt,
                        for: adoptedSummaries
                    )
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            // Period summary (for the selected period — drives chart/models)
            group.addTask { @MainActor in
                do {
                    let result = try await fetchSummary(
                        from: range.from,
                        to: range.to
                    )
                    if self.shouldPublish(
                        result.accountSource,
                        for: .periodSummary,
                        scope: AccountViewStateStore.Scope.range(range.from, range.to),
                        hasExistingValue: self.summary != nil
                    ) {
                        self.summary = result.summary
                    }
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            // All-time total summary (matches dashboard "Total" range)
            group.addTask { @MainActor in
                do {
                    let result = try await fetchSummary(
                        from: totalRange.from,
                        to: totalRange.to
                    )
                    guard self.shouldPublish(
                        result.accountSource,
                        for: .totalSummary,
                        scope: AccountViewStateStore.Scope.total,
                        hasExistingValue: self.totalSummary != nil
                    ) else { return }
                    self.totalSummary = result.summary
                    self.summaryPublicationState.record(
                        source: result.source,
                        completedAt: result.completedAt,
                        for: .total
                    )
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            // Trend data: daily always 30-day, plus hourly/monthly for specific periods
            group.addTask { @MainActor in
                do {
                    // Always fetch 30-day daily for week/month chart
                    let result = try await dailyRequest.value
                    if self.shouldPublish(
                        result.source,
                        for: .daily,
                        scope: AccountViewStateStore.Scope.daily30,
                        hasExistingValue: !self.daily.isEmpty
                    ) {
                        self.daily = result.value.data
                    }
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            group.addTask { @MainActor in
                do {
                    if self.period == .day {
                        let result = try await APIClient.shared.fetchHourly(day: rollingTo)
                        if self.shouldPublish(
                            result.source,
                            for: .hourly,
                            scope: AccountViewStateStore.Scope.day(rollingTo),
                            hasExistingValue: !self.hourly.isEmpty
                        ) {
                            self.hourly = result.value.data
                        }
                        self.monthly = []
                        self.accountViewState.clear(.monthly)
                    } else if self.period == .total {
                        let result = try await APIClient.shared.fetchMonthly(from: range.from, to: range.to)
                        if self.shouldPublish(
                            result.source,
                            for: .monthly,
                            scope: AccountViewStateStore.Scope.range(range.from, range.to),
                            hasExistingValue: !self.monthly.isEmpty
                        ) {
                            self.monthly = result.value.data
                        }
                        self.hourly = []
                        self.accountViewState.clear(.hourly)
                    } else {
                        self.hourly = []
                        self.monthly = []
                        self.accountViewState.clear(.hourly)
                        self.accountViewState.clear(.monthly)
                    }
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            // Heatmap (always full year)
            group.addTask { @MainActor in
                do {
                    let result = try await APIClient.shared.fetchHeatmap()
                    if self.shouldPublish(
                        result.source,
                        for: .heatmap,
                        scope: AccountViewStateStore.Scope.heatmap,
                        hasExistingValue: self.heatmap != nil
                    ) {
                        self.heatmap = result.value
                    }
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            // Model breakdown (for selected period)
            group.addTask { @MainActor in
                do {
                    let result = try await APIClient.shared.fetchModelBreakdown(from: range.from, to: range.to)
                    if self.shouldPublish(
                        result.source,
                        for: .modelBreakdown,
                        scope: AccountViewStateStore.Scope.range(range.from, range.to),
                        hasExistingValue: self.modelBreakdown != nil
                    ) {
                        self.modelBreakdown = result.value
                    }
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            // Project usage (for selected period)
            group.addTask { @MainActor in
                do {
                    self.projectUsage = try await APIClient.shared.fetchProjectUsage(from: range.from, to: range.to)
                } catch {
                    errorCount += 1
                    if firstError == nil { firstError = error.localizedDescription }
                }
            }
            // Usage limits (best-effort, non-fatal)
            // On hard failure (throw) we retain the previous `usageLimits` record (if any)
            // so the popover/widget/menu stats continue to show the last known progress bars.
            // On success we only overwrite the display record when the response actually
            // contains usable data (prevents losing the last good snapshot on an all-error
            // response from the server). Per-provider errors inside an otherwise-usable
            // response are still respected by the view (those providers are hidden).
            group.addTask { @MainActor in
                await self.refreshUsageLimits()
            }
            group.addTask { @MainActor in
                await self.refreshSubscriptions()
            }
            group.addTask { @MainActor in
                await self.refreshResetRadar()
            }
        }

        // A partial API failure means the starting snapshot was not fully
        // covered. Restore it alongside any events that arrived during the
        // load so the next pass can retry without dropping the publication.
        if errorCount > 0 {
            pendingUsagePublications.enqueue(
                pendingAtLoadStart.sources,
                summaries: pendingAtLoadStart.summaries
            )
        }

        if errorCount >= totalFetches {
            self.error = firstError
        }
        if errorCount < totalFetches {
            self.lastRefreshed = Date()
        }

        // A transient cloud fallback is not a refresh failure — the panel still
        // holds the account snapshot — but it does mean the data is stale, so
        // retry the account read on a short backoff instead of waiting for the
        // next five-minute tick or a manual sync.
        activityShowsTransientLocalData = accountViewState.showsTransientLocalData(.heatmap)
        if accountViewState.isDegraded {
            scheduleAccountRecoveryRetry()
        } else {
            cancelAccountRecovery()
        }

        updateDerivedData()
        isLoading = false

        // Push the latest data to the widget snapshot file so the desktop
        // widgets pick it up on their next timeline reload.
        await WidgetSnapshotWriter.update(from: self, capturedAt: capturedAt)
        await finishDataLoad(allowPendingRefresh: errorCount == 0)
    }

    // MARK: - Account View Authority

    /// Decide whether a freshly fetched payload may replace what is on screen.
    ///
    /// The local server answers `?account=1` with this-machine data both when
    /// that is the user's real scope and when a cloud read just failed. Only
    /// the first is allowed to replace an account (cross-device) snapshot;
    /// otherwise one timed-out request would shrink the popover to a single
    /// device until the next manual sync.
    private func shouldPublish(
        _ source: AccountViewSource,
        for dataset: AccountViewStateStore.Dataset,
        scope: String,
        hasExistingValue: Bool
    ) -> Bool {
        let adopt = accountViewState.shouldAdopt(
            source,
            for: dataset,
            scope: scope,
            hasExistingValue: hasExistingValue
        )
        if source.isTransientFallback {
            // Reason only — never tokens, cookies, or usage figures.
            Self.logger.notice(
                "Account view fallback: dataset=\(String(describing: dataset), privacy: .public) reason=\(source.reason, privacy: .public) retainedAccountSnapshot=\(!adopt, privacy: .public)"
            )
        }
        return adopt
    }

    private func scheduleAccountRecoveryRetry() {
        guard !isUiRefreshPaused else { return }
        guard accountRecoveryTask == nil else { return }
        guard accountRecoveryAttempt < Self.accountRecoveryDelays.count else { return }
        let delay = Self.accountRecoveryDelays[accountRecoveryAttempt]
        accountRecoveryAttempt += 1
        accountRecoveryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard let self, !Task.isCancelled, !self.isUiRefreshPaused else { return }
            self.accountRecoveryTask = nil
            await self.loadAll()
        }
    }

    private func cancelAccountRecovery() {
        accountRecoveryTask?.cancel()
        accountRecoveryTask = nil
        accountRecoveryAttempt = 0
    }

    private func finishDataLoad(allowPendingRefresh: Bool = true) async {
        // Preserve pending publications while the local API is offline, or
        // when a partial load failed, but do not immediately feed them back
        // into another retry loop. The next scheduled/manual load retries.
        guard serverOnline, allowPendingRefresh else { return }
        if shouldReloadAfterCurrentLoad {
            shouldReloadAfterCurrentLoad = false
            await loadAll()
            return
        }
        await runPendingQueueRefreshIfNeeded()
    }

    private func runPendingQueueRefreshIfNeeded() async {
        guard !isUiRefreshPaused else { return }
        // Keep the publication queued until every owning operation has fully
        // released its state. Otherwise finishDataLoad() can dequeue it while
        // syncInFlight is still true and leave it stranded indefinitely.
        guard let pending = pendingUsagePublications.takeIfReady(
            isLoading: isLoading,
            syncInFlight: syncInFlight,
            hiddenRefreshInFlight: hiddenRefreshInFlight
        ) else { return }
        await refreshAfterUsagePublication(
            pending.sources,
            menuBarSummaries: pending.summaries
        )
    }

    /// Queue writes are already-synced data. Refresh only what is visible in
    /// the menu bar while the popover is closed; a visible popover gets the
    /// normal complete load. Concurrent loads are serialized so an older
    /// response cannot overwrite data fetched after the queue event.
    var isAgentWorking: Bool { activeAgentSessions > 0 || isAgentBursting }

    func updateAgentActivity(_ summary: AgentActivity.Summary) {
        if activeAgentSessions != summary.activeSessions { activeAgentSessions = summary.activeSessions }
        if agentTool != summary.latestTool { agentTool = summary.latestTool }
        if agentWaitingSessions != summary.waitingSessions { agentWaitingSessions = summary.waitingSessions }
        if agentLatestSource != summary.latestSource { agentLatestSource = summary.latestSource }
        if agentWaitingSource != summary.waitingSource { agentWaitingSource = summary.waitingSource }
        if agentCompletedSource != summary.completedSource { agentCompletedSource = summary.completedSource }
    }

    func noteAgentBurst() {
        guard !isUiRefreshPaused else { return }
        if !isAgentBursting { isAgentBursting = true }
        agentBurstTask?.cancel()
        agentBurstTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(AgentActivity.queueBurstDuration * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.isAgentBursting = false
        }
    }

    func refreshAfterQueueChange(menuBarSummaries summaries: MenuBarSummarySelection) async {
        if isUiRefreshPaused {
            needsFullRefreshOnPopoverOpen = true
            return
        }
        await refreshAfterUsagePublication(.localQueue, menuBarSummaries: summaries)
    }

    /// Account summaries become authoritative only after this machine's queue
    /// offset advances. This avoids re-reading an old cloud aggregate merely
    /// because the local parser wrote its queue first.
    func refreshAfterAccountUpload(menuBarSummaries summaries: MenuBarSummarySelection) async {
        if isUiRefreshPaused {
            needsFullRefreshOnPopoverOpen = true
            return
        }
        let relevantSummaries = isPopoverVisible ? .all : summaries
        await waitForAccountCacheVisibility(for: relevantSummaries)
        guard !isUiRefreshPaused else {
            needsFullRefreshOnPopoverOpen = true
            return
        }
        await refreshAfterUsagePublication(.accountUpload, menuBarSummaries: summaries)
    }

    private func waitForAccountCacheVisibility(
        for summaries: MenuBarSummarySelection
    ) async {
        while !Task.isCancelled {
            let slotDelay: TimeInterval = summaries.isEmpty
                ? 0
                : UsagePublicationPolicy.remainingAccountCacheDelay(
                    state: summaryPublicationState,
                    summaries: summaries,
                    now: Date()
                )
            let latestAccountRead = await APIClient.shared.latestAccountSummaryReadCompletedAt
            let globalDelay = UsagePublicationPolicy.remainingAccountCacheDelay(
                latestReadCompletedAt: latestAccountRead,
                now: Date()
            )
            let delay = max(slotDelay, globalDelay)
            guard delay > 0 else { return }
            do {
                try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            } catch {
                return
            }
            // Re-evaluate after sleeping because another account read may have
            // populated the edge cache while this publication was waiting.
        }
    }

    private func refreshAfterUsagePublication(
        _ source: UsagePublicationSource,
        menuBarSummaries summaries: MenuBarSummarySelection
    ) async {
        guard !UsagePublicationPolicy.shouldQueueRefresh(
            isLoading: isLoading,
            syncInFlight: syncInFlight,
            hiddenRefreshInFlight: hiddenRefreshInFlight
        ) else {
            pendingUsagePublications.enqueue(source, summaries: summaries)
            return
        }

        let affectedSummaries = UsagePublicationPolicy.summariesToRefresh(
            state: summaryPublicationState,
            sources: source,
            requested: .all
        )
        guard !affectedSummaries.isEmpty else { return }

        if isPopoverVisible {
            await loadAll()
        } else {
            needsFullRefreshOnPopoverOpen = true
            let visibleSummaries = affectedSummaries.intersection(summaries)
            guard !visibleSummaries.isEmpty else { return }
            await loadMenuBarSummaries(visibleSummaries)
        }
    }

    private func loadMenuBarSummaries(
        _ summaries: MenuBarSummarySelection,
        checkHealth: Bool = true
    ) async {
        guard !summaries.isEmpty else { return }
        guard !isLoading else { return }

        isLoading = true
        isMenuBarSummaryLoading = true
        if checkHealth {
            serverOnline = await APIClient.shared.checkServerHealth()
            guard serverOnline, !isUiRefreshPaused else {
                isMenuBarSummaryLoading = false
                isLoading = false
                await finishDataLoad()
                return
            }
        }
        var successfulFetches = 0
        var firstError: Error?

        await withTaskGroup(of: Void.self) { group in
            if summaries.contains(.today) || summaries.contains(.rolling) {
                group.addTask { @MainActor in
                    do {
                        let today = DateHelpers.todayString()
                        let result = try await APIClient.shared.fetchSummaryWithSource(
                            from: today,
                            to: today
                        )
                        // Same rule as the full load: a transient cloud
                        // fallback must not replace account totals in the menu
                        // bar. The response still counts as a success — the
                        // server answered — so `serverOnline` stays accurate.
                        var adoptedSummaries = MenuBarSummarySelection()
                        if summaries.contains(.today), self.shouldPublish(
                            result.accountSource,
                            for: .todaySummary,
                            scope: AccountViewStateStore.Scope.day(today),
                            hasExistingValue: self.todaySummary != nil
                        ) {
                            self.todaySummary = result.summary
                            adoptedSummaries.formUnion(.today)
                        }
                        // Rolling windows are identical on every summary
                        // response, so today + 7d needs only one request.
                        if summaries.contains(.rolling), self.shouldPublish(
                            result.accountSource,
                            for: .rollingSummary,
                            scope: AccountViewStateStore.Scope.rolling30,
                            hasExistingValue: self.rollingSummary != nil
                        ) {
                            self.rollingSummary = result.summary
                            adoptedSummaries.formUnion(.rolling)
                        }
                        self.summaryPublicationState.record(
                            source: result.source,
                            completedAt: result.completedAt,
                            for: adoptedSummaries
                        )
                        successfulFetches += 1
                    } catch {
                        if firstError == nil { firstError = error }
                    }
                }
            }

            if summaries.contains(.total) {
                group.addTask { @MainActor in
                    do {
                        let range = DateHelpers.rangeForPeriod(.total)
                        let result = try await APIClient.shared.fetchSummaryWithSource(
                            from: range.from,
                            to: range.to
                        )
                        if self.shouldPublish(
                            result.accountSource,
                            for: .totalSummary,
                            scope: AccountViewStateStore.Scope.total,
                            hasExistingValue: self.totalSummary != nil
                        ) {
                            self.totalSummary = result.summary
                            self.summaryPublicationState.record(
                                source: result.source,
                                completedAt: result.completedAt,
                                for: .total
                            )
                        }
                        successfulFetches += 1
                    } catch {
                        if firstError == nil { firstError = error }
                    }
                }
            }
        }

        if successfulFetches > 0 {
            serverOnline = true
        } else if let firstError {
            Self.logger.warning(
                "Queue summary refresh failed: \(firstError.localizedDescription, privacy: .public)"
            )
        }

        isMenuBarSummaryLoading = false
        isLoading = false
        await finishDataLoad(allowPendingRefresh: firstError == nil)
    }

    // MARK: - Sync

    /// Initial launch: sync data first, then load dashboard.
    /// `silent` keeps the published `isSyncing` flag untouched so opportunistic
    /// syncs (popover open) refresh data without playing the sync animation
    /// over already-cached content.
    func syncThenLoad(silent: Bool = false) async {
        guard !syncInFlight else { return }
        syncInFlight = true
        if !silent { isSyncing = true }
        var didSync = false
        do {
            acceptSync(try await APIClient.shared.triggerSync(auto: true))
            didSync = true
        } catch let pause as CloudUploadPause {
            cloudUploadPausedUntil = pause.until
        } catch {
            // Sync failure is non-fatal — proceed with whatever data exists
        }
        if didSync {
            lastBackgroundSyncAt = Date()
        }
        await loadAll()
        syncInFlight = false
        if pendingManualSync {
            pendingManualSync = false
            await performManualSync()
            return
        }
        if !silent { isSyncing = false }
        await runPendingQueueRefreshIfNeeded()
    }

    /// The hidden app only needs menu-bar summaries and limits after its
    /// five-minute sync. Full charts are marked dirty and loaded when the user
    /// opens the popover, avoiding nine endpoint requests while idle.
    private func syncThenRefreshHidden(
        menuBarSummaries summaries: MenuBarSummarySelection
    ) async {
        guard !syncInFlight, !hiddenRefreshInFlight else { return }
        syncInFlight = true
        hiddenRefreshInFlight = true
        isSyncing = true
        var didSync = false
        do {
            acceptSync(try await APIClient.shared.triggerSync(auto: true))
            didSync = true
        } catch let pause as CloudUploadPause {
            cloudUploadPausedUntil = pause.until
        } catch {
            // Sync failure is non-fatal; visible cached data can still refresh.
        }
        if didSync {
            lastBackgroundSyncAt = Date()
        }
        if isPopoverVisible {
            pendingFullRefreshAfterHiddenRefresh = true
        } else if isUiRefreshPaused {
            needsFullRefreshOnPopoverOpen = true
        } else {
            await refreshHiddenDataContents(menuBarSummaries: summaries)
        }
        syncInFlight = false
        isSyncing = false
        await finishHiddenRefresh()
        await runPendingQueueRefreshIfNeeded()
    }

    /// Lightweight background sync used while the Mac is awake but the display
    /// is off, the screen is locked, or another Fast User Switching session
    /// owns the console. Runs only `triggerSync(auto: true)` and its sync
    /// bookkeeping without touching `isSyncing`, health checks, widgets,
    /// summaries, usage limits, or subscriptions.
    private func syncOnlyInBackground() async {
        guard !syncInFlight else { return }
        syncInFlight = true
        syncOnlyInFlight = true
        needsFullRefreshOnPopoverOpen = true
        var didSync = false
        do {
            acceptSync(try await APIClient.shared.triggerSync(auto: true))
            didSync = true
        } catch let pause as CloudUploadPause {
            cloudUploadPausedUntil = pause.until
        } catch {
            // Sync failure is non-fatal; retry on the next 5-minute tick.
        }
        if didSync {
            lastBackgroundSyncAt = Date()
        }
        syncOnlyInFlight = false
        syncInFlight = false
        if pendingManualSync {
            pendingManualSync = false
            pendingActiveCatchUpAfterSyncOnly = false
            await performManualSync()
            return
        }
        if pendingActiveCatchUpAfterSyncOnly {
            pendingActiveCatchUpAfterSyncOnly = false
            if !isUiRefreshPaused {
                await catchUpAfterWakeOrSessionActive()
                return
            }
        }
        await runPendingQueueRefreshIfNeeded()
    }

    private func refreshHiddenData(
        menuBarSummaries summaries: MenuBarSummarySelection
    ) async {
        guard !hiddenRefreshInFlight else { return }
        hiddenRefreshInFlight = true
        await refreshHiddenDataContents(menuBarSummaries: summaries)
        await finishHiddenRefresh()
        await runPendingQueueRefreshIfNeeded()
    }

    private func refreshHiddenDataContents(
        menuBarSummaries summaries: MenuBarSummarySelection
    ) async {
        needsFullRefreshOnPopoverOpen = true
        serverOnline = await APIClient.shared.checkServerHealth()
        guard serverOnline, !isUiRefreshPaused,
              !pendingFullRefreshAfterHiddenRefresh,
              !isPopoverVisible else { return }
        let hasWidgets = await WidgetSnapshotWriter.hasConfiguredWidgets()
        guard !isUiRefreshPaused else { return }
        if hasWidgets {
            // Active desktop widgets are visible even while the popover is
            // closed. Preserve their complete snapshot refresh; the cheaper
            // summary-only path is for installations without configured
            // widgets.
            await loadAll()
            return
        }
        // Publications observed while sync/health work was in flight are
        // covered by the summary request that starts after this point. Events
        // arriving once the request is active are queued by `isLoading` and
        // replayed after it finishes.
        pendingUsagePublications.removeAll()
        await loadMenuBarSummaries(summaries, checkHealth: false)
        guard !isUiRefreshPaused, !pendingFullRefreshAfterHiddenRefresh,
              !isPopoverVisible else { return }
        await refreshUsageLimits()
        guard !isUiRefreshPaused else { return }
        await refreshSubscriptions()
        guard !isUiRefreshPaused else { return }
        await refreshResetRadar()
    }

    private func finishHiddenRefresh() async {
        hiddenRefreshInFlight = false
        guard pendingFullRefreshAfterHiddenRefresh else { return }
        pendingFullRefreshAfterHiddenRefresh = false
        guard isPopoverVisible, !isUiRefreshPaused else {
            if isUiRefreshPaused { needsFullRefreshOnPopoverOpen = true }
            return
        }
        await loadAll()
    }

    @discardableResult
    func catchUpAfterWakeOrSessionActive(now: Date = Date()) async -> Bool {
        if syncOnlyInFlight {
            pendingActiveCatchUpAfterSyncOnly = true
            return false
        }
        let shouldSync = BackgroundRefreshPolicy.shouldRunCatchUpSync(
            now: now,
            lastSyncAt: lastBackgroundSyncAt
        )
        let summaries = MenuBarDisplayPreferences.summarySelection(
            for: MenuBarDisplayPreferences.read()
        )
        if shouldSync {
            if isPopoverVisible {
                await syncThenLoad()
            } else {
                await syncThenRefreshHidden(menuBarSummaries: summaries)
            }
        } else if isPopoverVisible {
            await loadAll()
        } else {
            await refreshHiddenData(menuBarSummaries: summaries)
        }
        return true
    }

    func refreshForPopoverOpen(
        now: Date = Date(),
        syncInterval: TimeInterval = BackgroundRefreshPolicy.defaultPopoverOpenSyncInterval,
        loadInterval: TimeInterval = BackgroundRefreshPolicy.defaultPopoverOpenLoadInterval
    ) async {
        if isUiRefreshPaused {
            onUserInteraction?()
        }
        if hiddenRefreshInFlight {
            pendingFullRefreshAfterHiddenRefresh = true
            return
        }
        if isLoading {
            // A menu-only publication load does not cover the dashboard the
            // user just opened. Queue one complete load behind it.
            if isMenuBarSummaryLoading {
                shouldReloadAfterCurrentLoad = true
            }
            return
        }
        if syncOnlyInFlight {
            pendingActiveCatchUpAfterSyncOnly = true
            return
        }
        guard !syncInFlight else { return }
        let shouldSync = BackgroundRefreshPolicy.shouldRunPopoverOpenSync(
            now: now,
            lastAttemptAt: lastPopoverOpenSyncAttemptAt,
            lastSyncAt: lastBackgroundSyncAt,
            syncInterval: syncInterval
        )
        if shouldSync {
            lastPopoverOpenSyncAttemptAt = now
            await syncThenLoad(silent: true)
        } else if needsFullRefreshOnPopoverOpen || BackgroundRefreshPolicy.shouldRunPopoverOpenLoad(
            now: now,
            lastRefreshedAt: lastRefreshed,
            loadInterval: loadInterval
        ) {
            await loadAll()
        }
    }

    func triggerSync() async {
        if isUiRefreshPaused {
            onUserInteraction?()
        }
        switch SyncRequestPolicy.manualRequestDisposition(
            syncInFlight: syncInFlight,
            isSyncing: isSyncing
        ) {
        case .start:
            await performManualSync()
        case .queueAfterSilentSync:
            pendingManualSync = true
            isSyncing = true
        case .coalesceWithVisibleSync:
            return
        }
    }

    private func acceptSync(_ result: SyncResponse) {
        guard !result.skipped else { return }
        syncWarnings = Set(result.warnings)
        cloudUploadPausedUntil = nil
    }

    private func performManualSync() async {
        syncInFlight = true
        isSyncing = true
        do {
            acceptSync(try await APIClient.shared.triggerSync(drain: true))
            lastBackgroundSyncAt = Date()
            await loadAll()
        } catch let pause as CloudUploadPause {
            cloudUploadPausedUntil = pause.until
            await loadAll()
        } catch {
            self.error = error.localizedDescription
        }
        isSyncing = false
        syncInFlight = false
        await runPendingQueueRefreshIfNeeded()
    }

    // MARK: - Auto Refresh

    func startAutoRefresh(
        interval: TimeInterval = BackgroundRefreshPolicy.defaultRefreshInterval,
        syncInterval: TimeInterval = BackgroundRefreshPolicy.defaultSyncInterval
    ) {
        autoRefreshConfiguration = (interval: interval, syncInterval: syncInterval)
        cancelAutoRefreshTask()
        guard !isSyncPaused else { return }
        refreshTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(interval) * 1_000_000_000)
                guard !Task.isCancelled, let self, !self.isSyncPaused else { break }
                let shouldSync = BackgroundRefreshPolicy.shouldRunSync(
                    now: Date(),
                    lastSyncAt: self.lastBackgroundSyncAt,
                    syncInterval: syncInterval
                )
                if self.backgroundRefreshMode == .syncOnly {
                    if shouldSync {
                        await self.syncOnlyInBackground()
                    }
                    continue
                }
                let summaries = MenuBarDisplayPreferences.summarySelection(
                    for: MenuBarDisplayPreferences.read()
                )
                if shouldSync {
                    await self.syncThenRefreshHidden(menuBarSummaries: summaries)
                } else if self.isPopoverVisible {
                    await self.loadAll()
                } else {
                    await self.refreshHiddenData(menuBarSummaries: summaries)
                }
            }
        }
    }

    func stopAutoRefresh() {
        autoRefreshConfiguration = nil
        cancelAutoRefreshTask()
    }

    /// Transition background work between `.active` (full periodic sync + UI /
    /// limits / reset-boundary timers), `.syncOnly` (5-minute local sync + cloud
    /// upload only while the Mac is awake with the display off, screen locked, or
    /// Fast User Switching inactive), and `.fullyPaused` (system asleep).
    /// Preserves `autoRefreshConfiguration` across sleep and keeps `refreshTask`
    /// running across `.active` <-> `.syncOnly` transitions so the 5-minute sync
    /// cadence is not reset unnecessarily.
    func setBackgroundRefreshMode(_ mode: BackgroundRefreshMode) {
        let previousMode = backgroundRefreshMode
        guard mode != previousMode else { return }
        backgroundRefreshMode = mode

        switch mode {
        case .fullyPaused:
            cancelAutoRefreshTask()
            cancelUiBackgroundTasks()

        case .syncOnly:
            cancelUiBackgroundTasks()
            if refreshTask == nil, let config = autoRefreshConfiguration {
                startAutoRefresh(interval: config.interval, syncInterval: config.syncInterval)
            }

        case .active:
            if refreshTask == nil, let config = autoRefreshConfiguration {
                startAutoRefresh(interval: config.interval, syncInterval: config.syncInterval)
            }
            scheduleResetBoundaryRefresh(for: usageLimits)
        }
    }

    private func cancelUiBackgroundTasks() {
        resetBoundaryRefreshTask?.cancel()
        resetBoundaryRefreshTask = nil
        cancelAccountRecovery()
        agentBurstTask?.cancel()
        agentBurstTask = nil
        if isAgentBursting { isAgentBursting = false }
        pendingActiveCatchUpAfterSyncOnly = false
    }

    private func cancelAutoRefreshTask() {
        refreshTask?.cancel()
        refreshTask = nil
    }

    // MARK: - Limit-reset celebration

    /// Grace after a window's reset boundary before re-fetching, so the provider
    /// has stamped the new window by the time we ask.
    private static let resetBoundaryGrace: TimeInterval = 10

    /// The ids the fetch gate (#956) is scoped to: every provider hidden in
    /// Settings, minus Devin (which stays keyed off its own opt-in flag, as
    /// on the dashboard). Sorted so the key is stable across recomputes.
    private static func fetchGateHiddenProviders() -> [String] {
        LimitsSettingsStore.allProviders
            .filter { $0 != "devin" && !LimitsSettingsStore.shared.isVisible($0) }
    }

    private static func fetchGateKey() -> String {
        fetchGateHiddenProviders().joined(separator: ",")
    }

    /// React to a provider-visibility change (same switches the dashboard
    /// toggles, mirrored through `limitsPreferences`). Turning Devin off must
    /// immediately remove retained rows from the published record and the
    /// on-disk cache; any visibility change that alters the fetch gate
    /// (#956) re-reads the server under the new selection.
    private func handleDevinSelectionChanged() {
        let selected = LimitsSettingsStore.shared.isVisible("devin")
        let hiddenKey = Self.fetchGateKey()
        guard selected != lastDevinSelection || hiddenKey != lastHiddenProvidersKey else { return }
        lastDevinSelection = selected
        lastHiddenProvidersKey = hiddenKey
        limitsPublicationAuthority.invalidateForSelectionChange()
        if let current = usageLimits {
            let adjusted = current.applyingDevinSelection(selected)
            if adjusted != current {
                usageLimits = adjusted
                UsageLimitsCache.save(adjusted, devinSelected: selected)
            }
        }
        if !isUiRefreshPaused {
            Task { await refreshUsageLimits() }
        }
    }

    private func handleLimitsDisplayModeChanged() {
        // Always enqueue against the persisted snapshots: `updateLimitsDisplayMode`
        // skips writes when every destination already matches, while avoiding a
        // stale local cache if rapid preference toggles race a full snapshot write.
        WidgetSnapshotWriter.syncDisplayMode(LimitsSettingsStore.shared.displayMode.widgetDisplayMode)
    }

    /// Fetch usage limits, update the display record, and run reset detection.
    /// On failure retain the previous record (non-fatal, best-effort) so the
    /// popover/widget/menu stats keep showing the last known progress bars.
    /// On success only overwrite the display record when the response actually
    /// contains usable data (prevents losing the last good snapshot on an
    /// all-error response); per-provider errors inside an otherwise-usable
    /// response are still respected by the view (those providers are hidden).
    private func refreshUsageLimits() async {
        let issued = limitsPublicationAuthority.beginRequest()
        do {
            let selected = LimitsSettingsStore.shared.isVisible("devin")
            // Visibility gate (#956): hidden providers are not fetched at all
            // — the server skips their upstream calls and credential reads.
            let fetched = try await APIClient.shared.fetchUsageLimits(
                devinEnabled: selected,
                hiddenProviders: Self.fetchGateHiddenProviders()
            )
            // Only the newest request may publish. A response fetched under a
            // superseded Devin selection is dropped here — before it can reach
            // the display record, the disk cache or reset detection — and its
            // Devin rows are still rewritten when the selection is now off.
            guard let published = limitsPublicationAuthority.publish(
                ticket: issued,
                incoming: fetched,
                devinSelected: LimitsSettingsStore.shared.isVisible("devin"),
                current: self.usageLimits
            ) else { return }
            self.usageLimits = published
            UsageLimitsCache.save(published, devinSelected: LimitsSettingsStore.shared.isVisible("devin"))
            self.detectLimitResets(in: self.usageLimits)
        } catch {
            // Non-fatal: usage limits are best-effort, don't replace the last good record.
            Self.logger.error("Usage limits refresh failed: \(error.localizedDescription, privacy: .public)")
        }
        // Reschedule only from the authoritative completion — a superseded
        // request leaves boundary scheduling to its replacement.
        if limitsPublicationAuthority.isCurrent(issued) {
            scheduleResetBoundaryRefresh(for: usageLimits)
        }
    }

    private func refreshSubscriptions() async {
        do {
            let subs = try await APIClient.shared.fetchSubscriptions()
            self.subscriptions = subs
        } catch {
            Self.logger.error("Subscriptions refresh failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func refreshResetRadar() async {
        guard !resetRadarFetchInFlight else { return }
        let now = Date()
        if let lastResetRadarFetchAt,
           now.timeIntervalSince(lastResetRadarFetchAt) < Self.resetRadarThrottleInterval {
            return
        }
        resetRadarFetchInFlight = true
        defer { resetRadarFetchInFlight = false }

        do {
            let response = try await APIClient.shared.fetchResetRadar()
            guard response.isUsableForBaseline else {
                Self.logger.debug("Reset radar response unusable; keeping existing baseline and bubble")
                return
            }
            lastResetRadarFetchAt = Date()
            resetRadarEvents = response.events

            let canDeliverNotifications = await canDeliverResetRadarNotifications()
            let snapshot = ResetRadarAlertTracker.loadSnapshot()
            let evaluation = resetRadarTracker.evaluate(
                events: response.events,
                snapshot: snapshot,
                canDeliverNotifications: canDeliverNotifications
            )
            ResetRadarAlertTracker.saveSnapshot(evaluation.snapshot)
            activeResetRadarChangeReason = .feedUpdate
            activeResetRadarEvent = evaluation.activeBubbleEvent

            if !evaluation.eventsToNotify.isEmpty {
                await deliverResetRadarNotifications(evaluation.eventsToNotify)
            }
            if let celebrated = evaluation.eventsToCelebrate.first {
                NotificationCenter.default.post(name: .resetRadarConfirmed, object: celebrated)
            }
        } catch {
            Self.logger.debug("Reset radar refresh skipped: \(error.localizedDescription, privacy: .public)")
        }
    }

    func dismissResetRadarBubble(id: String) {
        let snapshot = ResetRadarAlertTracker.loadSnapshot()
        let result = resetRadarTracker.dismissBubble(
            id: id,
            snapshot: snapshot,
            activeEvents: resetRadarEvents
        )
        ResetRadarAlertTracker.saveSnapshot(result.snapshot)
        activeResetRadarChangeReason = .userDismiss
        activeResetRadarEvent = result.activeBubbleEvent
    }

    private func canDeliverResetRadarNotifications() async -> Bool {
        guard ResetRadarAlertTracker.alertsEnabled() else { return false }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
    }

    private func deliverResetRadarNotifications(_ events: [ResetRadarEvent]) async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else {
            return
        }
        for event in events {
            let content = UNMutableNotificationContent()
            content.title = Strings.resetRadarNotificationTitle(provider: event.provider)
            content.body = Strings.resetRadarNotificationBody(
                provider: event.provider,
                stage: event.stage,
                kind: event.kind
            )
            content.sound = .default
            content.userInfo = ["route": "/reset-radar"]
            let request = UNNotificationRequest(
                identifier: "reset-radar:\(event.id):\(event.stage)",
                content: content,
                trigger: nil
            )
            try? await center.add(request)
        }
    }

    /// Wake up just after the soonest upcoming boundary and re-fetch limits, instead
    /// of waiting out the regular poll interval. Boundaries are (a) a window rollover —
    /// so a reset and its confetti are detected within seconds — and (b) the expiry of
    /// an active 429 cool-down — so a rate-limited panel refreshes the instant the
    /// cool-down lifts rather than up to a poll later. Every limits refresh reschedules,
    /// so at most one boundary task is pending at a time.
    private func scheduleResetBoundaryRefresh(for limits: UsageLimitsResponse?) {
        resetBoundaryRefreshTask?.cancel()
        resetBoundaryRefreshTask = nil
        guard !isUiRefreshPaused else { return }
        guard let limits else { return }
        let now = Date().timeIntervalSince1970
        let boundaries = limits.limitWindowReadings().compactMap { $0.resetAt }
            + [limits.soonestCooldownExpiry()].compactMap { $0 }
        guard let upcoming = boundaries.filter({ $0 > now }).min() else { return }
        let delay = upcoming - now + Self.resetBoundaryGrace
        resetBoundaryRefreshTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled, let self, !self.isUiRefreshPaused else { return }
            await self.refreshUsageLimits()
        }
    }

    /// Feed the latest limits into the reset detector. When a window rolls over
    /// after the user had been meaningfully constrained, post `.weeklyLimitReset`
    /// so the status bar can fire confetti (gated behind the user's toggle there).
    private func detectLimitResets(in limits: UsageLimitsResponse?) {
        guard let limits else { return }
        let snapshot = WeeklyLimitResetDetector.loadSnapshot()
        let (events, updated) = resetDetector.evaluate(
            readings: limits.limitWindowReadings(),
            snapshot: snapshot,
            now: Date().timeIntervalSince1970,
            codexAccountKey: limits.codex.accountKey
        )
        WeeklyLimitResetDetector.saveSnapshot(updated)
        guard let first = events.first else { return }
        NotificationCenter.default.post(name: .weeklyLimitReset, object: first)
    }

    // MARK: - Derived Data

    private func updateDerivedData() {
        fleetData = buildFleetData()
        topModels = buildTopModels()
    }

    private func buildFleetData() -> [FleetEntry] {
        guard let sources = modelBreakdown?.sources else { return [] }

        let normalized: [(source: String, totalTokens: Int, totalCost: Double, models: [ModelEntry])] = sources.compactMap { entry in
            let tokens = entry.totals.billableTotalTokens > 0
                ? entry.totals.billableTotalTokens
                : entry.totals.totalTokens
            guard tokens > 0 else { return nil }
            let cost = Double(entry.totals.totalCostUsd ?? "0") ?? 0
            return (source: entry.source, totalTokens: tokens, totalCost: cost, models: entry.models)
        }

        guard !normalized.isEmpty else { return [] }

        let grandTotal = normalized.reduce(0) { $0 + $1.totalTokens }

        return normalized
            .sorted { $0.totalTokens > $1.totalTokens }
            .filter { entry in
                let pct = grandTotal > 0 ? Double(entry.totalTokens) / Double(grandTotal) * 100 : 0
                return pct >= 0.1
            }
            .map { entry in
                let label = entry.source.isEmpty ? "—" : entry.source.uppercased()
                let percentRaw = grandTotal > 0 ? Double(entry.totalTokens) / Double(grandTotal) * 100 : 0
                let totalPercent = String(format: "%.1f", percentRaw)

                let models: [FleetModel] = entry.models.compactMap { model in
                    let modelTokens = model.totals.billableTotalTokens > 0
                        ? model.totals.billableTotalTokens
                        : model.totals.totalTokens
                    guard modelTokens > 0 else { return nil }
                    let share = entry.totalTokens > 0
                        ? (Double(modelTokens) / Double(entry.totalTokens) * 1000).rounded() / 10
                        : 0
                    let name = model.model.isEmpty ? "—" : model.model
                    let id = model.modelId.isEmpty ? name.lowercased() : model.modelId
                    return FleetModel(id: id, name: name, share: share, usage: modelTokens)
                }

                return FleetEntry(
                    label: label,
                    totalPercent: totalPercent,
                    usd: entry.totalCost,
                    usage: entry.totalTokens,
                    models: models
                )
            }
    }

    private func buildTopModels() -> [TopModel] {
        guard let sources = modelBreakdown?.sources, !sources.isEmpty else { return [] }

        var totalsByKey: [String: Int] = [:]
        var nameByKey: [String: String] = [:]
        var sourceByKey: [String: String] = [:]
        var nameWeight: [String: Int] = [:]
        var totalTokensAll = 0

        for source in sources {
            for model in source.models {
                let tokens = model.totals.billableTotalTokens
                guard tokens > 0 else { continue }
                totalTokensAll += tokens

                let name = model.model.isEmpty ? "—" : model.model
                let key = name.lowercased().trimmingCharacters(in: .whitespaces)
                guard !key.isEmpty else { continue }

                totalsByKey[key, default: 0] += tokens
                let currentWeight = nameWeight[key] ?? 0
                if tokens >= currentWeight {
                    nameWeight[key] = tokens
                    nameByKey[key] = name
                    sourceByKey[key] = source.source
                }
            }
        }

        guard !totalsByKey.isEmpty else { return [] }

        let knownTotal = totalsByKey.values.reduce(0, +)
        let totalTokens = totalTokensAll > 0 ? totalTokensAll : knownTotal

        return totalsByKey
            .map { key, tokens -> TopModel in
                let percent = totalTokens > 0
                    ? String(format: "%.1f", Double(tokens) / Double(totalTokens) * 100)
                    : "0.0"
                return TopModel(
                    id: key,
                    name: nameByKey[key] ?? "—",
                    source: sourceByKey[key] ?? "",
                    tokens: tokens,
                    percent: percent
                )
            }
            .filter { $0.tokens > 0 }
            .sorted { lhs, rhs in
                if lhs.tokens != rhs.tokens { return lhs.tokens > rhs.tokens }
                return lhs.name.localizedCompare(rhs.name) == .orderedAscending
            }
            .prefix(5)
            .map { $0 }
    }
}
