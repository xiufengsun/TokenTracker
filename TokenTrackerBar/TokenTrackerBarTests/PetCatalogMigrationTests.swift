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

    func testFailedPrivateRootRetainsPriorityWithoutMatchingOrdinarySibling() {
        let ordinary = URL(fileURLWithPath: "/fixture/pets")
        let privateRoot = URL(fileURLWithPath: "/fixture/pets-avatars")
        let legacy = URL(fileURLWithPath: "/fixture/legacy")
        let metadata = [
            "avatar-demo": privateRoot.appendingPathComponent("avatar-demo/spritesheet.webp"),
            "ordinary-demo": ordinary.appendingPathComponent("ordinary-demo/spritesheet.webp"),
            "removed-legacy": legacy.appendingPathComponent("removed-legacy/spritesheet.webp")
        ]
        let privateIDs = PetCatalogRootCache.eligibleIDs(
            metadata: metadata, root: privateRoot, seen: [], atlasURL: { $0 },
            permits: { $0.hasPrefix("avatar-") })
        XCTAssertEqual(privateIDs, ["avatar-demo"])
        let seen = Set(privateIDs)
        XCTAssertEqual(PetCatalogRootCache.eligibleIDs(
            metadata: metadata, root: ordinary, seen: seen, atlasURL: { $0 },
            permits: { _ in true }), ["ordinary-demo"])
        XCTAssertEqual(PetCatalogRootCache.eligibleIDs(
            metadata: metadata, root: legacy, seen: seen, atlasURL: { $0 },
            permits: { $0 != "removed-legacy" }), [])
        XCTAssertEqual(PetCatalogRootCache.eligibleIDs(
            metadata: metadata, root: privateRoot, seen: seen, atlasURL: { $0 },
            permits: { _ in true }), [])
    }
}
