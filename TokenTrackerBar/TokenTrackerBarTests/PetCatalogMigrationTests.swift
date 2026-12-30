import Foundation
import XCTest

final class PetCatalogMigrationTests: XCTestCase {
    func testPerIDMigrationLedgerDistinguishesMissingAndMalformed() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent(".migrated-v1-ids.json")
        XCTAssertEqual(PetMigrationLedger.read(root: root, privateAvatar: false), Set<String>())
        try Data("[\"removed-legacy\"]".utf8).write(to: file)
        let ids = try XCTUnwrap(PetMigrationLedger.read(root: root, privateAvatar: false))
        XCTAssertTrue(ids.contains("removed-legacy"))
        XCTAssertFalse(ids.contains("new-legacy"))
        try Data("[\"avatar-private\"]".utf8).write(to: file)
        XCTAssertNil(PetMigrationLedger.read(root: root, privateAvatar: false))
        XCTAssertEqual(PetMigrationLedger.read(root: root, privateAvatar: true), Set(["avatar-private"]))
        try Data("{bad".utf8).write(to: file)
        XCTAssertNil(PetMigrationLedger.read(root: root, privateAvatar: true))
    }
}
