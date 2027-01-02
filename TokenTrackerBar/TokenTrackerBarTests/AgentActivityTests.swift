import XCTest

final class AgentActivityTests: XCTestCase {
    private let now = ISO8601DateFormatter().date(from: "2026-11-29T21:00:00Z")!

    private func data(_ sessions: String) -> Data { Data(#"{"version":1,"sessions":{\#(sessions)}}"#.utf8) }

    func testLatestActiveSessionNamesTheTool() {
        let summary = AgentActivity.summary(data: data(#"""
            "a":{"active":true,"tool":"Read","at":"2026-11-29T20:59:00.000Z"},
            "b":{"active":true,"tool":"Bash","waiting":true,"at":"2026-11-29T20:59:30.000Z"},
            "c":{"active":false,"tool":"Edit","at":"2026-11-29T20:59:50.000Z"}
            """#), now: now)
        XCTAssertEqual(summary, AgentActivity.Summary(activeSessions: 2, latestTool: "Bash", waitingSessions: 1, latestSource: "claude", waitingSource: "claude"))
    }

    func testThinkingSessionHasNoToolAndStaleSessionsExpire() {
        let summary = AgentActivity.summary(data: data(#"""
            "a":{"active":true,"at":"2026-11-29T20:59:00.000Z"},
            "old":{"active":true,"tool":"Bash","at":"2026-11-29T20:00:00.000Z"}
            """#), now: now)
        XCTAssertEqual(summary, AgentActivity.Summary(activeSessions: 1, latestTool: nil, latestSource: "claude"))
    }

    func testSourcePriorityAndCompletion() {
        let summary = AgentActivity.summary(data: data(#"""
            "a":{"source":"workbuddy","active":true,"waiting":true,"at":"2026-11-29T20:59:30.000Z"},
            "b":{"source":"gemini","active":true,"tool":"Read","at":"2026-11-29T20:59:50.000Z"},
            "c":{"source":"codex","active":false,"completed":true,"at":"2026-11-29T20:59:55.000Z"},
            "d":{"source":"private","active":true,"at":"2026-11-29T20:59:59.000Z"}
            """#), now: now)
        XCTAssertEqual(summary, AgentActivity.Summary(activeSessions: 2, latestTool: "Read", waitingSessions: 1,
            latestSource: "gemini", waitingSource: "workbuddy", completedSource: "codex"))
    }

    func testMalformedFileMeansIdle() {
        XCTAssertEqual(AgentActivity.summary(data: Data("nope".utf8), now: now), AgentActivity.Summary())
    }

    private var fixturesRoot: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("test/fixtures/agent-activity")
    }

    func testSharedFixturesMatchEventContract() throws {
        let names = try FileManager.default.contentsOfDirectory(atPath: fixturesRoot.path).sorted()
        XCTAssertGreaterThanOrEqual(names.count, 5)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        for name in names {
            let caseURL = fixturesRoot.appendingPathComponent(name)
            let expectedData = try Data(contentsOf: caseURL.appendingPathComponent("expected.json"))
            let expected = try XCTUnwrap(JSONSerialization.jsonObject(with: expectedData) as? [String: Any])
            let nowString = try XCTUnwrap(expected["now"] as? String)
            let fixtureNow = try XCTUnwrap(formatter.date(from: nowString))
            let summaryObject = try XCTUnwrap(expected["summary"] as? [String: Any])
            let expectedSummary = AgentActivity.Summary(
                activeSessions: summaryObject["activeSessions"] as? Int ?? 0,
                latestTool: summaryObject["latestTool"] as? String,
                waitingSessions: summaryObject["waitingSessions"] as? Int ?? 0,
                latestSource: summaryObject["latestSource"] as? String,
                waitingSource: summaryObject["waitingSource"] as? String,
                completedSource: summaryObject["completedSource"] as? String
            )
            let tracker = caseURL.appendingPathComponent("tracker")
            let actual = AgentActivity.loadSummary(at: tracker, now: fixtureNow)
            XCTAssertEqual(actual, expectedSummary, "fixture mismatch: \(name)")
        }
    }

    func testEventDirectoryWinsOverLegacySnapshot() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("AgentActivityTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let legacy = #"{"version":1,"sessions":{"a":{"active":true,"at":"2026-11-29T20:59:00.000Z"}}}"#
        try Data(legacy.utf8).write(to: directory.appendingPathComponent("agent-activity.json"))
        XCTAssertEqual(AgentActivity.loadSummary(at: directory, now: now).activeSessions, 1)
        try FileManager.default.createDirectory(
            at: directory.appendingPathComponent("agent-activity.d"),
            withIntermediateDirectories: true
        )
        XCTAssertEqual(AgentActivity.loadSummary(at: directory, now: now).activeSessions, 0)
    }

    func testBlockedEventDirectoryNeverFallsBackToLegacySnapshot() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("AgentActivityTests-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let legacy = #"{"version":1,"sessions":{"a":{"active":true,"at":"2026-11-29T20:59:00.000Z"}}}"#
        try Data(legacy.utf8).write(to: directory.appendingPathComponent("agent-activity.json"))
        let eventDirectory = directory.appendingPathComponent("agent-activity.d")

        // Dangling symlink: must be treated as blocked, not absent.
        try FileManager.default.createSymbolicLink(
            at: eventDirectory,
            withDestinationURL: directory.appendingPathComponent("missing-target")
        )
        XCTAssertEqual(AgentActivity.loadSummary(at: directory, now: now).activeSessions, 0)
        try FileManager.default.removeItem(at: eventDirectory)

        // Symlink to a real directory with an active event is not followed.
        let outside = directory.appendingPathComponent("outside")
        let bucket = outside.appendingPathComponent("2026112920")
        try FileManager.default.createDirectory(at: bucket, withIntermediateDirectories: true)
        let event = #"{"v":3,"k":"claude:0000000000000000000000000000000000000000000000000000000000000000","src":"claude","kind":"UserPromptSubmit","s":"working","t":"2026-11-29T20:59:00.000Z"}"#
        try Data(event.utf8).write(to: bucket.appendingPathComponent("0001795985940000-1-abcdef.json"))
        try FileManager.default.createSymbolicLink(at: eventDirectory, withDestinationURL: outside)
        XCTAssertEqual(AgentActivity.loadSummary(at: directory, now: now).activeSessions, 0)
        try FileManager.default.removeItem(at: eventDirectory)

        // A regular file at the event-directory path is blocked as well.
        try Data("not a directory".utf8).write(to: eventDirectory)
        XCTAssertEqual(AgentActivity.loadSummary(at: directory, now: now).activeSessions, 0)
    }
}
