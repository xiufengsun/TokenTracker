import XCTest

final class SyncResponseTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1704067200)

    func testNewAndOlderSyncResponses() throws {
        let payload = Data(#"{"ok":true,"code":0,"sync_warnings":["qoder_unreadable","cursor_export_failed"]}"#.utf8)
        let result = try JSONDecoder().decode(SyncResponse.self, from: payload)
        XCTAssertEqual(result.warnings, ["qoder_unreadable", "cursor_export_failed"])
        let legacy = try JSONDecoder().decode(SyncResponse.self, from: Data(#"{"ok":true}"#.utf8))
        XCTAssertTrue(legacy.warnings.isEmpty)
        XCTAssertFalse(legacy.skipped)
        let skipped = try JSONDecoder().decode(SyncResponse.self, from: Data(#"{"ok":true,"sync_skipped":true}"#.utf8))
        XCTAssertTrue(skipped.skipped)
    }

    func testCloudRetryTimeUsesExplicitDeadlineAndRelativeFallback() {
        let absolute = Data(#"{"code":"cloud_sync_throttled","next_allowed_at":"2024-01-01T00:15:00.000Z","retry_after_seconds":10}"#.utf8)
        XCTAssertEqual(CloudUploadPause.decode(status: 429, body: absolute, now: now)?.until, now.addingTimeInterval(900))
        let relative = Data(#"{"code":"SYNC_UPLOAD_BACKOFF","retry_after_seconds":45}"#.utf8)
        XCTAssertEqual(CloudUploadPause.decode(status: 429, body: relative, now: now)?.until, now.addingTimeInterval(45))
    }

    func testOtherFailuresAndExpiredDeadlinesRemainErrors() {
        let expired = Data(#"{"code":"SYNC_UPLOAD_BACKOFF","next_allowed_at":"2023-12-31T00:00:00Z"}"#.utf8)
        XCTAssertNil(CloudUploadPause.decode(status: 429, body: expired, now: now))
        let unrelated = Data(#"{"code":"other","retry_after_seconds":45}"#.utf8)
        XCTAssertNil(CloudUploadPause.decode(status: 429, body: unrelated, now: now))
        let missing = Data(#"{"code":"cloud_sync_throttled"}"#.utf8)
        XCTAssertNil(CloudUploadPause.decode(status: 429, body: missing, now: now))
        let relative = Data(#"{"code":"SYNC_UPLOAD_BACKOFF","retry_after_seconds":45}"#.utf8)
        XCTAssertNil(CloudUploadPause.decode(status: 500, body: relative, now: now))
    }
}
