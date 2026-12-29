import Foundation

extension Notification.Name {
    /// Posted when a Reset Radar event is locally verified as arrived on the
    /// user's own account (Stage 2b confirmation).
    static let resetRadarConfirmed = Notification.Name("ResetRadarConfirmed")
    /// Posted when a brand-new public Reset Radar announcement is detected
    /// (Stage 1 alert).
    static let resetRadarAnnounced = Notification.Name("ResetRadarAnnounced")
}

enum ResetRadarStage: String, Codable, Equatable {
    case announced
    case rollingOut = "rolling_out"
    case confirmed
}

struct ResetRadarSourceHealth: Codable, Equatable, Identifiable {
    let id: String
    let provider: String
    let label: String
    let handle: String
    let url: String
    let ok: Bool
    let checkedAt: String?
    let error: String?

    enum CodingKeys: String, CodingKey {
        case id, provider, label, handle, url, ok, error
        case checkedAt = "checked_at"
    }
}

struct ResetRadarEvent: Codable, Equatable, Identifiable {
    let id: String
    let provider: String
    let kind: String
    let scope: String
    let title: String
    let summary: String
    let sourceId: String
    let sourceHandle: String
    let sourceUrl: String
    let announcedAt: String
    let effectiveAt: String
    let expiresAt: String
    let stage: ResetRadarStage
    let verifiedAt: String?
    let verificationReason: String?
    let localAccountDetected: Bool?
    let newlyConfirmed: Bool?

    enum CodingKeys: String, CodingKey {
        case id, provider, kind, scope, title, summary, stage
        case sourceId = "source_id"
        case sourceHandle = "source_handle"
        case sourceUrl = "source_url"
        case announcedAt = "announced_at"
        case effectiveAt = "effective_at"
        case expiresAt = "expires_at"
        case verifiedAt = "verified_at"
        case verificationReason = "verification_reason"
        case localAccountDetected = "local_account_detected"
        case newlyConfirmed = "newly_confirmed"
    }
}

struct ResetRadarResponse: Codable, Equatable {
    let schemaVersion: Int?
    let fetchedAt: String
    let refreshIntervalSeconds: Int?
    let healthySources: Int
    let totalSources: Int
    let sources: [ResetRadarSourceHealth]
    let events: [ResetRadarEvent]
    let upstreamOk: Bool?
    let localVerificationEnabled: Bool?
    let readOnlyCreditGuard: Bool?

    enum CodingKeys: String, CodingKey {
        case sources, events
        case schemaVersion = "schema_version"
        case fetchedAt = "fetched_at"
        case refreshIntervalSeconds = "refresh_interval_seconds"
        case healthySources = "healthy_sources"
        case totalSources = "total_sources"
        case upstreamOk = "upstream_ok"
        case localVerificationEnabled = "local_verification_enabled"
        case readOnlyCreditGuard = "read_only_credit_guard"
    }
}

/// Pure client-side transition tracker ensuring each Reset Radar announcement
/// fires its Stage-1 alert at most once and its Stage-2 confirmation celebration
/// at most once across polls.
struct ResetRadarTransitionTracker: Equatable {
    private(set) var announcedIDs: Set<String> = []
    private(set) var confirmedIDs: Set<String> = []

    struct Diff: Equatable {
        let newlyAnnounced: [ResetRadarEvent]
        let newlyConfirmed: [ResetRadarEvent]
    }

    mutating func observe(_ events: [ResetRadarEvent]) -> Diff {
        var newAnnounced: [ResetRadarEvent] = []
        var newConfirmed: [ResetRadarEvent] = []

        for event in events {
            if !announcedIDs.contains(event.id) {
                announcedIDs.insert(event.id)
                if event.stage != .confirmed {
                    newAnnounced.append(event)
                }
            }
            if event.stage == .confirmed && !confirmedIDs.contains(event.id) {
                confirmedIDs.insert(event.id)
                newConfirmed.append(event)
            }
        }
        return Diff(newlyAnnounced: newAnnounced, newlyConfirmed: newConfirmed)
    }
}
