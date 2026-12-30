import Foundation

// A shared, Foundation-only reader so native logic can be tested without UI.
enum PetMigrationLedger {
    // The server records ordinary and private migrations in separate stores.
    // A missing ledger is a first-run state; an unreadable or malformed ledger
    // is not permission to bring back legacy pets.
    static func read(root: URL, privateAvatar: Bool) -> Set<String>? {
        let url = root.appendingPathComponent(".migrated-v1-ids.json")
        do {
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            guard attrs[.type] as? FileAttributeType == .typeRegular,
                  let size = attrs[.size] as? NSNumber, size.int64Value <= 1024 * 1024,
                  let ids = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String],
                  ids.allSatisfy({ id in
                      id.range(of: #"\A[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\z"#, options: .regularExpression) != nil
                          && id.hasPrefix("avatar-") == privateAvatar
                  }) else { return nil }
            return Set(ids)
        } catch {
            let ns = error as NSError
            if ns.domain == NSCocoaErrorDomain && (ns.code == NSFileReadNoSuchFileError || ns.code == NSFileNoSuchFileError) { return [] }
            return nil
        }
    }
}
