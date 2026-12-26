import Foundation

/// Content-free local hook state shared with Windows/Linux desktop pets.
enum AgentActivity {
    static var fileURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".tokentracker/tracker/agent-activity.json")
    }

    static let staleAfter: TimeInterval = 15 * 60
    static let completedAfter: TimeInterval = 30
    static let queueBurstDuration: TimeInterval = 12
    static let sources: Set<String> = ["claude", "codex", "gemini", "codebuddy", "workbuddy", "workbuddy-ai", "opencode", "acode", "every-code"]
    static let tools: Set<String> = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Task", "Agent", "mcp", "tool"]

    struct Summary: Equatable {
        var activeSessions = 0
        var latestTool: String?
        var waitingSessions = 0
        var latestSource: String?
        var waitingSource: String?
        var completedSource: String?
    }

    static func summary(data: Data, now: Date = Date()) -> Summary {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sessions = root["sessions"] as? [String: Any] else { return Summary() }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var result = Summary()
        var latestAt = Date.distantPast
        var waitingAt = Date.distantPast
        var completedAt = Date.distantPast
        for value in sessions.values {
            guard let session = value as? [String: Any],
                  let at = (session["at"] as? String).flatMap(formatter.date(from:)),
                  now.timeIntervalSince(at) >= 0,
                  now.timeIntervalSince(at) < staleAfter else { continue }
            let source = session["source"] == nil || session["source"] is NSNull ? "claude" : session["source"] as? String ?? ""
            guard sources.contains(source) else { continue }
            if session["active"] as? Bool == true {
                result.activeSessions += 1
                if session["waiting"] as? Bool == true {
                    result.waitingSessions += 1
                    if at > waitingAt {
                        waitingAt = at
                        result.waitingSource = source
                    }
                }
                if at > latestAt {
                    latestAt = at
                    result.latestSource = source
                    if let tool = session["tool"] as? String {
                        result.latestTool = tools.contains(tool) ? tool : "tool"
                    } else {
                        result.latestTool = nil
                    }
                }
            } else if session["completed"] as? Bool == true,
                      now.timeIntervalSince(at) < completedAfter, at > completedAt {
                completedAt = at
                result.completedSource = source
            }
        }
        return result
    }
}
