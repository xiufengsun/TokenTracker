import Foundation

struct SyncResponse: Codable, Equatable {
    var ok: Bool
    var code: Int?
    var error: String?
    var stdout: String?
    var stderr: String?
    var skipped = false
    var warnings: [String] = []

    init(ok: Bool = false, code: Int? = nil, error: String? = nil, stdout: String? = nil, stderr: String? = nil) {
        self.ok = ok
        self.code = code
        self.error = error
        self.stdout = stdout
        self.stderr = stderr
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        ok = try container.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        code = try container.decodeIfPresent(Int.self, forKey: .code)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        stdout = try container.decodeIfPresent(String.self, forKey: .stdout)
        stderr = try container.decodeIfPresent(String.self, forKey: .stderr)
        skipped = try container.decodeIfPresent(Bool.self, forKey: .skipped) ?? false
        warnings = try container.decodeIfPresent([String].self, forKey: .warnings) ?? []
    }

    private enum CodingKeys: String, CodingKey {
        case ok, code, error, stdout, stderr
        case skipped = "sync_skipped"
        case warnings = "sync_warnings"
    }
}

/// The local API carries a string code on HTTP errors, but a numeric process
/// exit code on success. Never treat a rate-limited upload as a successful sync.
struct CloudUploadPause: Error, Equatable {
    let until: Date

    private struct Payload: Decodable {
        let code: String
        let next_allowed_at: String?
        let retry_after_seconds: Int?
    }

    static func decode(status: Int, body: Data, now: Date = Date()) -> CloudUploadPause? {
        guard status == 429,
              let payload = try? JSONDecoder().decode(Payload.self, from: body),
              ["cloud_sync_throttled", "SYNC_UPLOAD_BACKOFF"].contains(payload.code)
        else { return nil }
        if let raw = payload.next_allowed_at {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = formatter.date(from: raw) ?? ISO8601DateFormatter().date(from: raw),
               date > now {
                return CloudUploadPause(until: date)
            }
        }
        guard let wait = payload.retry_after_seconds, wait > 0 else { return nil }
        return CloudUploadPause(until: now.addingTimeInterval(TimeInterval(wait)))
    }
}
