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
        XCTAssertEqual(summary, AgentActivity.Summary(activeSessions: 2, latestTool: "Bash", waitingSessions: 1))
    }

    func testThinkingSessionHasNoToolAndStaleSessionsExpire() {
        let summary = AgentActivity.summary(data: data(#"""
            "a":{"active":true,"at":"2026-11-29T20:59:00.000Z"},
            "old":{"active":true,"tool":"Bash","at":"2026-11-29T20:00:00.000Z"}
            """#), now: now)
        XCTAssertEqual(summary, AgentActivity.Summary(activeSessions: 1, latestTool: nil))
    }

    func testMalformedFileMeansIdle() {
        XCTAssertEqual(AgentActivity.summary(data: Data("nope".utf8), now: now), AgentActivity.Summary())
    }
}
