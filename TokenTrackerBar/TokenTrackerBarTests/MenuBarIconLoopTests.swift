import AppKit
import XCTest

final class MenuBarIconLoopTests: XCTestCase {
    private let a = NSImage(size: NSSize(width: 22, height: 22))
    private let b = NSImage(size: NSSize(width: 22, height: 22))

    func testSingleFrameOrBadDurationsDoNotAnimate() {
        XCTAssertNil(MenuBarIconLoop(frames: [a], interval: 0.5))
        XCTAssertNil(MenuBarIconLoop(frames: [], interval: 0.5))
        XCTAssertNil(MenuBarIconLoop(frames: [a, b], durations: [0.5]))
        XCTAssertNil(MenuBarIconLoop(frames: [a, b], interval: 0))
    }

    func testUniformLoopKeyTimesBracketEveryFrame() throws {
        let loop = try XCTUnwrap(MenuBarIconLoop(frames: [a, b, a, b], interval: 0.5))
        XCTAssertEqual(loop.duration, 2)
        XCTAssertEqual(loop.keyTimes, [0, 0.25, 0.5, 0.75, 1])
    }

    func testBlinkKeepsEyesClosedOnlyBriefly() throws {
        let loop = try XCTUnwrap(MenuBarIconLoop.blink(open: a, closed: b, gaps: [3, 5]))
        XCTAssertEqual(loop.durations, [3, 0.15, 5, 0.15])
        XCTAssertTrue(loop.frames[0] === a)
        XCTAssertTrue(loop.frames[1] === b)
        XCTAssertEqual(loop.keyTimes.count, loop.frames.count + 1)
        XCTAssertEqual(loop.keyTimes[1], 3 / 8.3, accuracy: 1e-9)
    }

    func testEquivalenceTracksArtworkAndPace() throws {
        let loop = try XCTUnwrap(MenuBarIconLoop(frames: [a, b], interval: 0.5))
        XCTAssertTrue(loop.isEquivalent(to: try XCTUnwrap(MenuBarIconLoop(frames: [a, b], interval: 0.5))))
        XCTAssertFalse(loop.isEquivalent(to: try XCTUnwrap(MenuBarIconLoop(frames: [a, b], interval: 0.08))))
        XCTAssertFalse(loop.isEquivalent(to: try XCTUnwrap(MenuBarIconLoop(frames: [b, a], interval: 0.5))))
        XCTAssertFalse(loop.isEquivalent(to: try XCTUnwrap(MenuBarIconLoop(frames: [a, b, a], interval: 0.5))))
    }
}
