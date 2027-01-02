import XCTest

@MainActor
final class QueueActivityMonitorTests: XCTestCase {

    func testAppendPublishesOneSettledActivityAfterBurst() throws {
        let fixture = try makeFixture()
        let monitor = QueueActivityMonitor(queueURL: fixture.queueURL, settleDelay: 0.05)
        let settled = expectation(description: "queue append settled")
        var settledCount = 0
        monitor.onSettledActivity = {
            settledCount += 1
            settled.fulfill()
        }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: fixture.directoryURL)
        }
        monitor.start()

        let handle = try FileHandle(forWritingTo: fixture.queueURL)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data("one\n".utf8))
        try handle.write(contentsOf: Data("two\n".utf8))
        try handle.close()

        wait(for: [settled], timeout: 3)
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        XCTAssertEqual(settledCount, 1)
    }

    func testAtomicReplacementPublishesSettledActivityAndRearmsWatcher() throws {
        let fixture = try makeFixture()
        let monitor = QueueActivityMonitor(queueURL: fixture.queueURL, settleDelay: 0.05)
        let replacements = expectation(description: "queue replacements settled")
        replacements.expectedFulfillmentCount = 2
        monitor.onSettledActivity = { replacements.fulfill() }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: fixture.directoryURL)
        }
        monitor.start()

        try replaceQueue(in: fixture, contents: "replacement-one\n")
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        try replaceQueue(in: fixture, contents: "replacement-two\n")

        wait(for: [replacements], timeout: 3)
    }

    func testFileCreatedAfterStartPublishesWhenWatcherArms() throws {
        let directoryURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("QueueActivityMonitorTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
        let queueURL = directoryURL.appendingPathComponent("queue.state.json")
        let monitor = QueueActivityMonitor(
            queueURL: queueURL,
            settleDelay: 0.02,
            retryDelay: 60
        )
        let settled = expectation(description: "new state file published")
        monitor.onSettledActivity = { settled.fulfill() }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: directoryURL)
        }

        monitor.start()
        try Data("{}\n".utf8).write(to: queueURL)

        wait(for: [settled], timeout: 2)
    }

    func testExistingFilePublishesWhenInitialStateIsRequested() throws {
        let fixture = try makeFixture()
        let monitor = QueueActivityMonitor(
            queueURL: fixture.queueURL,
            settleDelay: 0.02,
            publishInitialState: true
        )
        let settled = expectation(description: "existing state published")
        monitor.onSettledActivity = { settled.fulfill() }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: fixture.directoryURL)
        }

        monitor.start()

        wait(for: [settled], timeout: 2)
    }

    func testAgentActivityMonitorPublishesWhenBucketEventIsCreated() throws {
        let directoryURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("AgentActivityMonitorTests-\(UUID().uuidString)")
        let root = directoryURL.appendingPathComponent("tracker/agent-activity.d")
        let bucket = root.appendingPathComponent("2026112920")
        try FileManager.default.createDirectory(at: bucket, withIntermediateDirectories: true)
        let monitor = AgentActivityMonitor(directoryURL: root, settleDelay: 0.05, retryDelay: 60,
                                           now: { Date(timeIntervalSince1970: 1795986000) })
        let settled = expectation(description: "bucket event settled")
        monitor.onSettledActivity = { settled.fulfill() }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: directoryURL)
        }

        monitor.start()
        try Data("{}".utf8).write(to: bucket.appendingPathComponent("0001795985940000-1-abcdef.json"))

        wait(for: [settled], timeout: 2)
    }

    func testAgentActivityMonitorIgnoresLinkedRootAndRecovers() throws {
        let directoryURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("AgentActivityMonitorTests-\(UUID().uuidString)")
        let tracker = directoryURL.appendingPathComponent("tracker")
        let root = tracker.appendingPathComponent("agent-activity.d")
        let outside = directoryURL.appendingPathComponent("outside")
        let outsideBucket = outside.appendingPathComponent("2026112920")
        try FileManager.default.createDirectory(at: tracker, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outsideBucket, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: root, withDestinationURL: outside)
        let monitor = AgentActivityMonitor(directoryURL: root, settleDelay: 0.05, retryDelay: 0.2,
                                           now: { Date(timeIntervalSince1970: 1795986000) })
        var settledCount = 0
        monitor.onSettledActivity = { settledCount += 1 }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: directoryURL)
        }

        monitor.start()
        try Data("{}".utf8).write(to: outsideBucket.appendingPathComponent("0001795985940000-1-abcdef.json"))
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertEqual(settledCount, 0, "a linked root must not be watched")

        let recovered = expectation(description: "real root re-armed")
        monitor.onSettledActivity = { recovered.fulfill() }
        try FileManager.default.removeItem(at: root)
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent("2026112920"),
            withIntermediateDirectories: true
        )
        wait(for: [recovered], timeout: 3)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        let replacementEvent = expectation(description: "replacement bucket continues to publish")
        monitor.onSettledActivity = { replacementEvent.fulfill() }
        try Data("{}".utf8).write(to: root.appendingPathComponent("2026112920/subsequent.json"))
        wait(for: [replacementEvent], timeout: 2)
    }

    func testAgentActivityMonitorIgnoresLinkedBucket() throws {
        let directoryURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("AgentActivityMonitorTests-\(UUID().uuidString)")
        let root = directoryURL.appendingPathComponent("tracker/agent-activity.d")
        let outside = directoryURL.appendingPathComponent("outside")
        let outsideBucket = outside.appendingPathComponent("2026112920")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outsideBucket, withIntermediateDirectories: true)
        let linkedBucket = root.appendingPathComponent("2026112920")
        try FileManager.default.createSymbolicLink(at: linkedBucket, withDestinationURL: outsideBucket)
        let monitor = AgentActivityMonitor(directoryURL: root, settleDelay: 0.05, retryDelay: 60,
                                           now: { Date(timeIntervalSince1970: 1795986000) })
        var settledCount = 0
        monitor.onSettledActivity = { settledCount += 1 }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: directoryURL)
        }

        monitor.start()
        try Data("{}".utf8).write(to: outsideBucket.appendingPathComponent("0001795985940000-1-abcdef.json"))
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertEqual(settledCount, 0, "a linked bucket must not be watched")

        let recovered = expectation(description: "real bucket re-armed")
        monitor.onSettledActivity = { recovered.fulfill() }
        try FileManager.default.removeItem(at: linkedBucket)
        let realBucket = root.appendingPathComponent("2026112920")
        try FileManager.default.createDirectory(at: realBucket, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: realBucket.appendingPathComponent("0001795985940000-1-abcdef.json"))
        wait(for: [recovered], timeout: 3)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        let replacementEvent = expectation(description: "replacement bucket continues to publish")
        monitor.onSettledActivity = { replacementEvent.fulfill() }
        try Data("{}".utf8).write(to: root.appendingPathComponent("2026112920/subsequent.json"))
        wait(for: [replacementEvent], timeout: 2)
    }

    func testActivityRetentionBucketNamesCrossUTCYearBoundary() throws {
        let instant = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-01-01T00:00:00Z"))
        XCTAssertEqual(AgentActivity.retentionBucketNames(now: instant), Set(["2025123123", "2026010100"]))
    }
    func testAgentActivityMonitorDoesNotWatchExpiredOrFutureDirectories() throws {
        let directoryURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("AgentActivityMonitorTests-\(UUID().uuidString)")
        let root = directoryURL.appendingPathComponent("tracker/agent-activity.d")
        let expired = root.appendingPathComponent("2026112919")
        let previous = root.appendingPathComponent("2026112920")
        let current = root.appendingPathComponent("2026112921")
        let future = root.appendingPathComponent("2026112922")
        for bucket in [expired, previous, current, future] {
            try FileManager.default.createDirectory(at: bucket, withIntermediateDirectories: true)
        }
        let instant = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-29T21:15:00Z"))
        let monitor = AgentActivityMonitor(directoryURL: root, settleDelay: 0.05,
                                           retryDelay: 60, now: { instant })
        var ignoredCount = 0
        monitor.onSettledActivity = { ignoredCount += 1 }
        defer {
            monitor.stop()
            try? FileManager.default.removeItem(at: directoryURL)
        }
        monitor.start()
        try Data("{}".utf8).write(to: expired.appendingPathComponent("old.json"))
        try Data("{}".utf8).write(to: future.appendingPathComponent("future.json"))
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        XCTAssertEqual(ignoredCount, 0)
        let previousEvent = expectation(description: "previous live bucket event")
        monitor.onSettledActivity = { previousEvent.fulfill() }
        try Data("{}".utf8).write(to: previous.appendingPathComponent("new.json"))
        wait(for: [previousEvent], timeout: 2)
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        let currentEvent = expectation(description: "current live bucket event")
        monitor.onSettledActivity = { currentEvent.fulfill() }
        try Data("{}".utf8).write(to: current.appendingPathComponent("new.json"))
        wait(for: [currentEvent], timeout: 2)
    }

    private func makeFixture() throws -> (directoryURL: URL, queueURL: URL) {
        let directoryURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("QueueActivityMonitorTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
        let queueURL = directoryURL.appendingPathComponent("queue.jsonl")
        try Data("initial\n".utf8).write(to: queueURL)
        return (directoryURL, queueURL)
    }

    private func replaceQueue(
        in fixture: (directoryURL: URL, queueURL: URL),
        contents: String
    ) throws {
        let replacementURL = fixture.directoryURL.appendingPathComponent(UUID().uuidString)
        try Data(contents.utf8).write(to: replacementURL)
        _ = try FileManager.default.replaceItemAt(fixture.queueURL, withItemAt: replacementURL)
    }
}
