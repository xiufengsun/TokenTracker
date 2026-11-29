import Foundation

/// Live "an AI agent is working" state written by notify.cjs from Claude Code
/// hooks: UserPromptSubmit marks a session active, Stop/SessionEnd idle.
enum AgentActivity {
    static var fileURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".tokentracker/tracker/agent-activity.json")
    }

    /// A session whose Stop hook never arrives (interrupt, crash) stops counting after this.
    static let staleAfter: TimeInterval = 15 * 60

    /// How long a queue.jsonl write (any provider's sync) keeps the pet working.
    static let queueBurstDuration: TimeInterval = 12

    struct Summary: Equatable {
        var activeSessions = 0
        /// Tool name of the most recently updated active session; nil while it is thinking.
        var latestTool: String?
    }

    static func summary(data: Data, now: Date = Date()) -> Summary {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sessions = root["sessions"] as? [String: Any] else { return Summary() }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var result = Summary()
        var latestAt = Date.distantPast
        for value in sessions.values {
            guard let session = value as? [String: Any],
                  session["active"] as? Bool == true,
                  let at = (session["at"] as? String).flatMap(formatter.date(from:)),
                  now.timeIntervalSince(at) < staleAfter else { continue }
            result.activeSessions += 1
            if at > latestAt {
                latestAt = at
                result.latestTool = session["tool"] as? String
            }
        }
        return result
    }
}
