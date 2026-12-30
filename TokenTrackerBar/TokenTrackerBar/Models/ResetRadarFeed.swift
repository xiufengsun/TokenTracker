import Foundation

extension Notification.Name {
    /// Posted when a Reset Radar event is locally confirmed (`stage == "confirmed"`).
    /// `object` is the confirmed `ResetRadarEvent`.
    static let resetRadarConfirmed = Notification.Name("ResetRadarConfirmed")
}

struct ResetRadarResponse: Codable, Equatable {
    let schemaVersion: Int?
    let fetchedAt: String?
    let refreshIntervalSeconds: Int?
    let healthySources: Int?
    let totalSources: Int?
    let upstreamOk: Bool?
    let upstreamError: String?
    let sourceMode: String?
    let events: [ResetRadarEvent]

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case fetchedAt = "fetched_at"
        case refreshIntervalSeconds = "refresh_interval_seconds"
        case healthySources = "healthy_sources"
        case totalSources = "total_sources"
        case upstreamOk = "upstream_ok"
        case upstreamError = "upstream_error"
        case sourceMode = "source_mode"
        case events
    }

    init(
        schemaVersion: Int? = 1,
        fetchedAt: String? = nil,
        refreshIntervalSeconds: Int? = 300,
        healthySources: Int? = nil,
        totalSources: Int? = nil,
        upstreamOk: Bool? = true,
        upstreamError: String? = nil,
        sourceMode: String? = nil,
        events: [ResetRadarEvent] = []
    ) {
        self.schemaVersion = schemaVersion
        self.fetchedAt = fetchedAt
        self.refreshIntervalSeconds = refreshIntervalSeconds
        self.healthySources = healthySources
        self.totalSources = totalSources
        self.upstreamOk = upstreamOk
        self.upstreamError = upstreamError
        self.sourceMode = sourceMode
        self.events = events
    }

    /// True when the upstream feed returned a usable payload that can safely
    /// establish or advance baseline tracking (not offline / all sources failed).
    var isUsableForBaseline: Bool {
        upstreamOk != false && ((healthySources ?? 1) > 0 || !events.isEmpty)
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try c.decodeIfPresent(Int.self, forKey: .schemaVersion)
        fetchedAt = try c.decodeIfPresent(String.self, forKey: .fetchedAt)
        refreshIntervalSeconds = try c.decodeIfPresent(Int.self, forKey: .refreshIntervalSeconds)
        healthySources = try c.decodeIfPresent(Int.self, forKey: .healthySources)
        totalSources = try c.decodeIfPresent(Int.self, forKey: .totalSources)
        upstreamOk = try c.decodeIfPresent(Bool.self, forKey: .upstreamOk)
        upstreamError = try c.decodeIfPresent(String.self, forKey: .upstreamError)
        sourceMode = try c.decodeIfPresent(String.self, forKey: .sourceMode)
        if c.contains(.events), (try? c.decodeNil(forKey: .events)) == false,
           var eventsContainer = try? c.nestedUnkeyedContainer(forKey: .events) {
            var decodedEvents: [ResetRadarEvent] = []
            while !eventsContainer.isAtEnd {
                if let event = try? eventsContainer.decode(ResetRadarEvent.self) {
                    decodedEvents.append(event)
                } else if (try? eventsContainer.decode(LossySkipValue.self)) == nil {
                    break
                }
            }
            events = decodedEvents
        } else {
            events = []
        }
    }
}

private struct LossySkipValue: Decodable {
    init(from decoder: Decoder) throws {}
}

struct ResetRadarEvent: Codable, Equatable, Identifiable {
    let id: String
    let provider: String
    let kind: String
    let scope: String
    let title: String
    let summary: String
    let sourceHandle: String?
    let sourceUrl: String?
    let announcedAt: String?
    let effectiveAt: String?
    let expiresAt: String?
    let stage: String
    let verifiedAt: String?
    let newlyConfirmed: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case provider
        case kind
        case scope
        case title
        case summary
        case sourceHandle = "source_handle"
        case sourceUrl = "source_url"
        case announcedAt = "announced_at"
        case effectiveAt = "effective_at"
        case expiresAt = "expires_at"
        case stage
        case verifiedAt = "verified_at"
        case newlyConfirmed = "newly_confirmed"
    }

    init(
        id: String,
        provider: String,
        kind: String = "global_reset",
        scope: String = "all",
        title: String = "",
        summary: String = "",
        sourceHandle: String? = nil,
        sourceUrl: String? = nil,
        announcedAt: String? = nil,
        effectiveAt: String? = nil,
        expiresAt: String? = nil,
        stage: String = "announced",
        verifiedAt: String? = nil,
        newlyConfirmed: Bool = false
    ) {
        self.id = id
        self.provider = provider
        self.kind = kind
        self.scope = scope
        self.title = title
        self.summary = summary
        self.sourceHandle = sourceHandle
        self.sourceUrl = sourceUrl
        self.announcedAt = announcedAt
        self.effectiveAt = effectiveAt
        self.expiresAt = expiresAt
        self.stage = stage
        self.verifiedAt = verifiedAt
        self.newlyConfirmed = newlyConfirmed
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        provider = (try c.decodeIfPresent(String.self, forKey: .provider))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "global_reset"
        scope = try c.decodeIfPresent(String.self, forKey: .scope) ?? "all"
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        sourceHandle = try c.decodeIfPresent(String.self, forKey: .sourceHandle)
        sourceUrl = try c.decodeIfPresent(String.self, forKey: .sourceUrl)
        announcedAt = try c.decodeIfPresent(String.self, forKey: .announcedAt)
        effectiveAt = try c.decodeIfPresent(String.self, forKey: .effectiveAt)
        expiresAt = try c.decodeIfPresent(String.self, forKey: .expiresAt)
        stage = try c.decodeIfPresent(String.self, forKey: .stage) ?? "announced"
        verifiedAt = try c.decodeIfPresent(String.self, forKey: .verifiedAt)
        newlyConfirmed = try c.decodeIfPresent(Bool.self, forKey: .newlyConfirmed) ?? false
    }
}

/// Pure, testable tracker that turns Reset Radar feed polls into:
/// - the highest-priority non-dismissed event for the companion speech bubble,
/// - deduplicated native notifications on new events or stage upgrades (after baseline),
/// - one-shot celebration events when a tracked reset reaches `confirmed`.
struct ResetRadarAlertTracker {
    static let alertsEnabledKey = "ResetRadarAlertsEnabled"
    static let snapshotKey = "ResetRadarAlertTrackerSnapshot"
    static let maxTrackedIDs = 50

    struct Snapshot: Codable, Equatable {
        var notifiedStageByEventId: [String: String] = [:]
        var celebratedEventIds: Set<String> = []
        var dismissedBubbleIds: Set<String> = []
        var lastSeenAtByEventId: [String: Double] = [:]
        var hasBaseline: Bool = false

        init(
            notifiedStageByEventId: [String: String] = [:],
            celebratedEventIds: Set<String> = [],
            dismissedBubbleIds: Set<String> = [],
            lastSeenAtByEventId: [String: Double] = [:],
            hasBaseline: Bool = false
        ) {
            self.notifiedStageByEventId = notifiedStageByEventId
            self.celebratedEventIds = celebratedEventIds
            self.dismissedBubbleIds = dismissedBubbleIds
            self.lastSeenAtByEventId = lastSeenAtByEventId
            self.hasBaseline = hasBaseline
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            notifiedStageByEventId = try c.decodeIfPresent([String: String].self, forKey: .notifiedStageByEventId) ?? [:]
            celebratedEventIds = try c.decodeIfPresent(Set<String>.self, forKey: .celebratedEventIds) ?? []
            dismissedBubbleIds = try c.decodeIfPresent(Set<String>.self, forKey: .dismissedBubbleIds) ?? []
            lastSeenAtByEventId = try c.decodeIfPresent([String: Double].self, forKey: .lastSeenAtByEventId) ?? [:]
            hasBaseline = try c.decodeIfPresent(Bool.self, forKey: .hasBaseline) ?? false
        }
    }

    private static let iso8601FractionalFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let iso8601PlainFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    init() {}

    static func alertsEnabled(defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: alertsEnabledKey) as? Bool ?? true
    }

    static func loadSnapshot(defaults: UserDefaults = .standard) -> Snapshot {
        guard let data = defaults.data(forKey: snapshotKey),
              let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data) else {
            return Snapshot()
        }
        return snapshot
    }

    static func saveSnapshot(_ snapshot: Snapshot, defaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        defaults.set(data, forKey: snapshotKey)
    }

    func evaluate(
        events: [ResetRadarEvent],
        snapshot: Snapshot,
        canDeliverNotifications: Bool = true,
        now: Double = Date().timeIntervalSince1970
    ) -> (
        activeBubbleEvent: ResetRadarEvent?,
        eventsToNotify: [ResetRadarEvent],
        eventsToCelebrate: [ResetRadarEvent],
        snapshot: Snapshot
    ) {
        let validEvents = events.filter { !$0.id.isEmpty }
        var updated = snapshot
        var eventsToNotify: [ResetRadarEvent] = []
        var eventsToCelebrate: [ResetRadarEvent] = []

        let activeBubbleEvent = Self.selectActiveBubbleEvent(
            from: validEvents,
            dismissedBubbleIds: updated.dismissedBubbleIds
        )

        for event in validEvents {
            updated.lastSeenAtByEventId[event.id] = now

            let previousStage = updated.notifiedStageByEventId[event.id]
            let currentRank = Self.stageRank(event.stage)
            let previousRank = previousStage.map(Self.stageRank) ?? -1

            if !snapshot.hasBaseline {
                if previousStage == nil || currentRank > previousRank {
                    updated.notifiedStageByEventId[event.id] = event.stage
                }
            } else if canDeliverNotifications, previousStage == nil || currentRank > previousRank {
                eventsToNotify.append(event)
                updated.notifiedStageByEventId[event.id] = event.stage
            }

            let wasPreviouslyNonConfirmed = previousStage.map { $0 != "confirmed" } ?? false
            if event.stage == "confirmed",
               !updated.celebratedEventIds.contains(event.id),
               (event.newlyConfirmed || wasPreviouslyNonConfirmed) {
                eventsToCelebrate.append(event)
                updated.celebratedEventIds.insert(event.id)
            }
        }

        updated.hasBaseline = true
        let activeIDs = validEvents.map(\.id)
        let lastSeen = updated.lastSeenAtByEventId
        updated.notifiedStageByEventId = Self.pruneDictionary(
            updated.notifiedStageByEventId,
            keeping: activeIDs,
            lastSeenAtByEventId: lastSeen
        )
        updated.celebratedEventIds = Self.pruneSet(
            updated.celebratedEventIds,
            keeping: activeIDs,
            lastSeenAtByEventId: lastSeen
        )
        updated.dismissedBubbleIds = Self.pruneSet(
            updated.dismissedBubbleIds,
            keeping: activeIDs,
            lastSeenAtByEventId: lastSeen
        )
        let retainedIDs = Set(activeIDs)
            .union(updated.notifiedStageByEventId.keys)
            .union(updated.celebratedEventIds)
            .union(updated.dismissedBubbleIds)
        updated.lastSeenAtByEventId = Self.pruneTimestamps(
            updated.lastSeenAtByEventId,
            keeping: activeIDs,
            retainedIDs: retainedIDs
        )

        return (
            activeBubbleEvent: activeBubbleEvent,
            eventsToNotify: eventsToNotify,
            eventsToCelebrate: eventsToCelebrate,
            snapshot: updated
        )
    }

    func dismissBubble(
        id: String,
        snapshot: Snapshot,
        activeEvents: [ResetRadarEvent] = [],
        now: Double = Date().timeIntervalSince1970
    ) -> (activeBubbleEvent: ResetRadarEvent?, snapshot: Snapshot) {
        var updated = snapshot
        if !id.isEmpty {
            updated.dismissedBubbleIds.insert(id)
            updated.lastSeenAtByEventId[id] = now
        }
        let priorityIDs = ([id] + activeEvents.map(\.id)).filter { !$0.isEmpty }
        updated.dismissedBubbleIds = Self.pruneSet(
            updated.dismissedBubbleIds,
            keeping: priorityIDs,
            lastSeenAtByEventId: updated.lastSeenAtByEventId
        )
        let retainedIDs = Set(priorityIDs)
            .union(updated.notifiedStageByEventId.keys)
            .union(updated.celebratedEventIds)
            .union(updated.dismissedBubbleIds)
        updated.lastSeenAtByEventId = Self.pruneTimestamps(
            updated.lastSeenAtByEventId,
            keeping: priorityIDs,
            retainedIDs: retainedIDs
        )
        let nextBubble = Self.selectActiveBubbleEvent(
            from: activeEvents.filter { !$0.id.isEmpty },
            dismissedBubbleIds: updated.dismissedBubbleIds
        )
        return (activeBubbleEvent: nextBubble, snapshot: updated)
    }

    private static func selectActiveBubbleEvent(
        from events: [ResetRadarEvent],
        dismissedBubbleIds: Set<String>
    ) -> ResetRadarEvent? {
        var best: ResetRadarEvent?
        var bestRank = -1
        var bestTimestamp = -Double.greatestFiniteMagnitude
        for event in events where !dismissedBubbleIds.contains(event.id) {
            let rank = stageRank(event.stage)
            let timestamp = eventSortTimestamp(event)
            if rank > bestRank || (rank == bestRank && timestamp > bestTimestamp) {
                best = event
                bestRank = rank
                bestTimestamp = timestamp
            }
        }
        return best
    }

    private static func eventSortTimestamp(_ event: ResetRadarEvent) -> Double {
        if let verified = parseISO8601Timestamp(event.verifiedAt) {
            return verified
        }
        if let announced = parseISO8601Timestamp(event.announcedAt) {
            return announced
        }
        return -Double.greatestFiniteMagnitude
    }

    private static func parseISO8601Timestamp(_ value: String?) -> Double? {
        guard let raw = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        if let date = iso8601FractionalFormatter.date(from: raw)
            ?? iso8601PlainFormatter.date(from: raw) {
            return date.timeIntervalSince1970
        }
        return nil
    }

    private static func stageRank(_ stage: String) -> Int {
        switch stage {
        case "confirmed": return 3
        case "rolling_out": return 2
        case "announced": return 1
        default: return 0
        }
    }

    private static func sortByRecency(
        _ lhs: String,
        _ rhs: String,
        lastSeenAtByEventId: [String: Double]
    ) -> Bool {
        let lhsSeen = lastSeenAtByEventId[lhs] ?? -Double.greatestFiniteMagnitude
        let rhsSeen = lastSeenAtByEventId[rhs] ?? -Double.greatestFiniteMagnitude
        if lhsSeen != rhsSeen {
            return lhsSeen > rhsSeen
        }
        return lhs < rhs
    }

    private static func pruneDictionary(
        _ dict: [String: String],
        keeping priorityIDs: [String],
        lastSeenAtByEventId: [String: Double],
        limit: Int = maxTrackedIDs
    ) -> [String: String] {
        guard dict.count > limit else { return dict }
        var kept: [String: String] = [:]
        kept.reserveCapacity(limit)
        for id in priorityIDs {
            guard kept.count < limit else { break }
            if let value = dict[id] {
                kept[id] = value
            }
        }
        if kept.count < limit {
            let remainingKeys = dict.keys
                .filter { kept[$0] == nil }
                .sorted { sortByRecency($0, $1, lastSeenAtByEventId: lastSeenAtByEventId) }
            for key in remainingKeys {
                guard kept.count < limit else { break }
                kept[key] = dict[key]
            }
        }
        return kept
    }

    private static func pruneSet(
        _ set: Set<String>,
        keeping priorityIDs: [String],
        lastSeenAtByEventId: [String: Double],
        limit: Int = maxTrackedIDs
    ) -> Set<String> {
        guard set.count > limit else { return set }
        var kept = Set<String>()
        kept.reserveCapacity(limit)
        for id in priorityIDs {
            guard kept.count < limit else { break }
            if set.contains(id) {
                kept.insert(id)
            }
        }
        if kept.count < limit {
            let remaining = set
                .filter { !kept.contains($0) }
                .sorted { sortByRecency($0, $1, lastSeenAtByEventId: lastSeenAtByEventId) }
            for id in remaining {
                guard kept.count < limit else { break }
                kept.insert(id)
            }
        }
        return kept
    }

    private static func pruneTimestamps(
        _ timestamps: [String: Double],
        keeping priorityIDs: [String],
        retainedIDs: Set<String>,
        limit: Int = maxTrackedIDs
    ) -> [String: Double] {
        let filtered = timestamps.filter { retainedIDs.contains($0.key) }
        guard filtered.count > limit else { return filtered }
        var kept: [String: Double] = [:]
        kept.reserveCapacity(limit)
        for id in priorityIDs {
            guard kept.count < limit else { break }
            if let ts = filtered[id] {
                kept[id] = ts
            }
        }
        if kept.count < limit {
            let remaining = filtered.keys
                .filter { kept[$0] == nil }
                .sorted { sortByRecency($0, $1, lastSeenAtByEventId: filtered) }
            for id in remaining {
                guard kept.count < limit else { break }
                kept[id] = filtered[id]
            }
        }
        return kept
    }
}
