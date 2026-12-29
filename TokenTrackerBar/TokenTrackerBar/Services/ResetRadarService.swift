import Combine
import Foundation

/// Background service polling the local `/functions/tokentracker-reset-radar`
/// endpoint every 5 minutes (and on demand after limits refresh) so the Dynamic
/// Island and celebration controller stay synchronized with two-stage Reset Radar
/// announcements and local arrival confirmations.
@MainActor
final class ResetRadarService: ObservableObject {
    static let shared = ResetRadarService()

    @Published private(set) var events: [ResetRadarEvent] = []
    @Published private(set) var healthySources: Int = 0
    @Published private(set) var totalSources: Int = 5
    @Published private(set) var lastFetchedAt: Date?
    @Published var dismissedEventIDs: Set<String> = []

    private var pollTask: Task<Void, Never>?
    private var tracker = ResetRadarTransitionTracker()
    private static let pollIntervalSeconds: UInt64 = 300

    private init() {}

    var visibleEvents: [ResetRadarEvent] {
        events.filter { !dismissedEventIDs.contains($0.id) }
    }

    var primaryActiveEvent: ResetRadarEvent? {
        visibleEvents.first(where: { $0.stage == .confirmed })
            ?? visibleEvents.first(where: { $0.stage == .rollingOut })
            ?? visibleEvents.first
    }

    func start() {
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh(force: false)
                try? await Task.sleep(nanoseconds: Self.pollIntervalSeconds * 1_000_000_000)
            }
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
    }

    func dismiss(eventID: String) {
        dismissedEventIDs.insert(eventID)
    }

    func refresh(force: Bool = false) async {
        guard DynamicIslandPreferences.resetRadarEnabled() else {
            events = []
            return
        }
        do {
            let response = try await APIClient.shared.fetchResetRadar(forceRefresh: force)
            healthySources = response.healthySources
            totalSources = response.totalSources
            lastFetchedAt = Date()
            events = response.events

            let diff = tracker.observe(response.events)
            if let announced = diff.newlyAnnounced.first {
                AlertSoundManager.shared.playRadarAnnouncement()
                NotificationCenter.default.post(name: .resetRadarAnnounced, object: announced)
            }
            if let confirmed = diff.newlyConfirmed.first {
                AlertSoundManager.shared.playRadarConfirmed()
                NotificationCenter.default.post(name: .resetRadarConfirmed, object: confirmed)
            }
        } catch {
            // Best-effort polling; retain last known state quietly.
        }
    }
}
