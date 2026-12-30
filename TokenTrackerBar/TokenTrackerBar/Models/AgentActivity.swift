import Foundation

/// Content-free local hook state shared with Windows/Linux desktop pets.
enum AgentActivity {
    static var trackerDirectoryURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".tokentracker/tracker")
    }

    /// v3 immutable event directory: one JSON file per hook event.
    static var directoryURL: URL {
        trackerDirectoryURL.appendingPathComponent("agent-activity.d")
    }

    /// Legacy v2 snapshot. Read only while the event directory does not exist.
    static var fileURL: URL {
        trackerDirectoryURL.appendingPathComponent("agent-activity.json")
    }

    static let staleAfter: TimeInterval = 15 * 60
    static let completedAfter: TimeInterval = 30
    static let retention: TimeInterval = 60 * 60
    static let queueBurstDuration: TimeInterval = 12
    static let sources: Set<String> = ["claude", "codex", "gemini", "codebuddy", "workbuddy", "workbuddy-ai", "opencode", "acode", "every-code"]
    static let tools: Set<String> = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Task", "Agent", "mcp", "tool"]
    static let kinds: Set<String> = [
        "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Notification",
        "Stop", "SessionStart", "SessionEnd", "Interrupt",
        "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent", "busy", "idle",
    ]
    static let states: Set<String> = ["working", "waiting", "completed", "idle"]

    struct Summary: Equatable {
        var activeSessions = 0
        var latestTool: String?
        var waitingSessions = 0
        var latestSource: String?
        var waitingSource: String?
        var completedSource: String?
    }

    struct Event: Equatable {
        let name: String
        let key: String
        let source: String
        let kind: String
        let state: String
        let at: Date
        let tool: String?
    }

    private struct Session {
        let source: String
        let active: Bool
        let waiting: Bool
        let completed: Bool
        let tool: String?
        let at: Date
    }

    private enum DirectoryState {
        case directory
        case absent
        case blocked
    }

    private static let eventNamePattern = try! NSRegularExpression(pattern: #"^\d{15}-\d+-[0-9a-f]+\.json$"#)
    private static let isoFractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let utcCalendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }()

    /// Same-millisecond ties: new activity > Stop/AfterAgent > SessionStart >
    /// SessionEnd > Interrupt, then immutable filename.
    static func rank(_ kind: String) -> Int {
        switch kind {
        case "Stop", "AfterAgent": return 4
        case "SessionStart": return 3
        case "SessionEnd": return 2
        case "Interrupt": return 1
        default: return 5
        }
    }

    /// Loads the current summary from the v3 event directory, falling back to
    /// the legacy v2 snapshot only when the event directory is explicitly
    /// absent (ENOENT / Cocoa fileReadNoSuchFile). Permission or IO errors,
    /// non-directories, symlinks and dangling links return an empty summary
    /// without reading the old snapshot.
    static func loadSummary(at trackerDirectory: URL = AgentActivity.trackerDirectoryURL, now: Date = Date()) -> Summary {
        let directory = trackerDirectory.appendingPathComponent("agent-activity.d")
        switch directoryState(directory) {
        case .directory:
            return summary(events: events(in: directory, now: now), now: now)
        case .blocked:
            return Summary()
        case .absent:
            let legacy = trackerDirectory.appendingPathComponent("agent-activity.json")
            guard let data = try? Data(contentsOf: legacy) else { return Summary() }
            return summary(data: data, now: now)
        }
    }

    /// Folds immutable v3 event files into the same summary shape as v2.
    static func summary(events: [Event], now: Date = Date()) -> Summary {
        var grouped: [String: [Event]] = [:]
        for event in events {
            let age = now.timeIntervalSince(event.at)
            guard age >= 0, age < retention else { continue }
            grouped[event.key, default: []].append(event)
        }
        var sessions: [Session] = []
        for list in grouped.values {
            let sorted = list.sorted { a, b in
                if a.at != b.at { return a.at < b.at }
                let left = rank(a.kind), right = rank(b.kind)
                if left != right { return left < right }
                return a.name < b.name
            }
            guard var latest = sorted.last else { continue }
            // SessionEnd keeps completed only from the immediately preceding
            // completed turn (consecutive SessionEnds allowed) within 30 s.
            if latest.kind == "SessionEnd" {
                var index = sorted.count - 2
                while index >= 0 && sorted[index].kind == "SessionEnd" { index -= 1 }
                if index >= 0 {
                    let previous = sorted[index]
                    if previous.state == "completed",
                       previous.kind == "Stop" || previous.kind == "AfterAgent",
                       latest.at.timeIntervalSince(previous.at) <= completedAfter {
                        latest = previous
                    }
                }
            }
            // Waiting inherits a tool only from the immediately previous active
            // event, never across an idle/completed turn boundary.
            var tool = latest.tool
            if latest.state == "waiting", tool == nil, sorted.count >= 2 {
                let previous = sorted[sorted.count - 2]
                if previous.state == "working" || previous.state == "waiting" {
                    tool = previous.tool
                }
            }
            sessions.append(Session(
                source: latest.source,
                active: latest.state == "working" || latest.state == "waiting",
                waiting: latest.state == "waiting",
                completed: latest.state == "completed",
                tool: tool,
                at: latest.at
            ))
        }
        return summarize(sessions: sessions, now: now)
    }

    /// Reads canonical event files from hourly buckets inside the retention
    /// window. Malformed, non-canonical and future records are ignored, and
    /// symlink/junction buckets or entries are never followed.
    static func events(in directory: URL, now: Date) -> [Event] {
        let cutoff = bucket(for: now.addingTimeInterval(-retention))
        guard isRealDirectory(directory),
              let buckets = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return [] }
        var result: [Event] = []
        for bucketName in buckets {
            guard bucketName.count == 10,
                  bucketName.allSatisfy({ $0.isASCII && $0.isNumber }),
                  bucketName >= cutoff else { continue }
            let bucketURL = directory.appendingPathComponent(bucketName)
            guard isRealDirectory(bucketURL),
                  let names = try? FileManager.default.contentsOfDirectory(atPath: bucketURL.path) else { continue }
            for name in names {
                guard isCanonicalEventName(name) else { continue }
                let fileURL = bucketURL.appendingPathComponent(name)
                guard isRegularFile(fileURL),
                      let data = try? Data(contentsOf: fileURL),
                      let event = parseEvent(data: data, name: name),
                      event.at <= now else { continue }
                result.append(event)
            }
        }
        return result
    }

    private static func parseEvent(data: Data, name: String) -> Event? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        guard let version = object["v"] as? Int, version == 3 else { return nil }
        guard let source = object["src"] as? String, sources.contains(source) else { return nil }
        guard let key = object["k"] as? String, key.hasPrefix(source + ":") else { return nil }
        guard isLowercaseHex64(String(key.dropFirst(source.count + 1))) else { return nil }
        guard let kind = object["kind"] as? String, kinds.contains(kind) else { return nil }
        guard let state = object["s"] as? String, states.contains(state) else { return nil }
        guard let timeString = object["t"] as? String, let at = parseDate(timeString) else { return nil }
        var tool: String?
        if let rawTool = object["tool"] as? String, tools.contains(rawTool) {
            tool = rawTool
        }
        return Event(name: name, key: key, source: source, kind: kind, state: state, at: at, tool: tool)
    }

    private static func isCanonicalEventName(_ name: String) -> Bool {
        let range = NSRange(name.startIndex..<name.endIndex, in: name)
        return eventNamePattern.firstMatch(in: name, options: [], range: range) != nil
    }

    /// Avoid following symlink/junction entries when reading activity files.
    private static func itemType(_ url: URL) -> FileAttributeType? {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path) else { return nil }
        return attributes[.type] as? FileAttributeType
    }

    private static func isRealDirectory(_ url: URL) -> Bool {
        itemType(url) == .typeDirectory
    }

    private static func isRegularFile(_ url: URL) -> Bool {
        itemType(url) == .typeRegular
    }

    private static func directoryState(_ url: URL) -> DirectoryState {
        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            guard let type = attributes[.type] as? FileAttributeType, type == .typeDirectory else { return .blocked }
            return isRealDirectory(url) ? .directory : .blocked
        } catch {
            let nsError = error as NSError
            if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileReadNoSuchFileError { return .absent }
            if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(POSIXErrorCode.ENOENT.rawValue) { return .absent }
            return .blocked
        }
    }

    private static func isLowercaseHex64(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        guard bytes.count == 64 else { return false }
        return bytes.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }

    private static func parseDate(_ value: String) -> Date? {
        guard value.range(of: #"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"#, options: .regularExpression) != nil,
              let date = isoFractional.date(from: value),
              isoFractional.string(from: date) == value else { return nil }
        return date
    }

    // Writers use canonical UTC hourly directories. Only these buckets can
    // receive an event that is inside the reader's one-hour retention window.
    static func retentionBucketNames(now: Date) -> Set<String> {
        [bucket(for: now), bucket(for: now.addingTimeInterval(-retention))]
    }

    private static func bucket(for date: Date) -> String {
        let parts = utcCalendar.dateComponents([.year, .month, .day, .hour], from: date)
        return String(format: "%04d%02d%02d%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0, parts.hour ?? 0)
    }

    private static func summarize(sessions: [Session], now: Date) -> Summary {
        var result = Summary()
        var latestAt = Date.distantPast
        var waitingAt = Date.distantPast
        var completedAt = Date.distantPast
        for session in sessions {
            let age = now.timeIntervalSince(session.at)
            guard age >= 0, age < staleAfter else { continue }
            if session.active {
                result.activeSessions += 1
                if session.waiting {
                    result.waitingSessions += 1
                    if session.at > waitingAt {
                        waitingAt = session.at
                        result.waitingSource = session.source
                    }
                }
                if session.at > latestAt {
                    latestAt = session.at
                    result.latestSource = session.source
                    if let tool = session.tool {
                        result.latestTool = tools.contains(tool) ? tool : "tool"
                    } else {
                        result.latestTool = nil
                    }
                }
            } else if session.completed, age < completedAfter, session.at > completedAt {
                completedAt = session.at
                result.completedSource = session.source
            }
        }
        return result
    }

    /// Legacy v2 snapshot parser kept for downgrade/fallback compatibility.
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
