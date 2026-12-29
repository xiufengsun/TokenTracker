import XCTest
import CoreGraphics

final class DynamicIslandUpgradeTests: XCTestCase {

    // MARK: - Liquid Glass quintic smoothstep curve

    func testGlassDegreeClampsOutOfRangeAndNonFiniteValues() {
        XCTAssertEqual(DynamicIslandGlassCurve.clampedGlassDegree(0.0), 0.20, accuracy: 0.0001)
        XCTAssertEqual(DynamicIslandGlassCurve.clampedGlassDegree(1.0), 0.80, accuracy: 0.0001)
        XCTAssertEqual(DynamicIslandGlassCurve.clampedGlassDegree(.nan), DynamicIslandGlassCurve.defaultGlassDegree, accuracy: 0.0001)
        XCTAssertEqual(DynamicIslandGlassCurve.clampedGlassDegree(.infinity), DynamicIslandGlassCurve.defaultGlassDegree, accuracy: 0.0001)
        XCTAssertEqual(DynamicIslandGlassCurve.clampedGlassDegree(0.45), 0.45, accuracy: 0.0001)
    }

    func testBlackGradientStopsAreMonotonicAndTransparentAtBottom() {
        let stops = DynamicIslandGlassCurve.blackGradientStops(glassDegree: 0.45)
        XCTAssertEqual(stops.first?.location ?? -1, 0.0, accuracy: 0.0001)
        XCTAssertEqual(stops.first?.alpha ?? -1, 1.0, accuracy: 0.0001)
        XCTAssertEqual(stops.last?.location ?? -1, 1.0, accuracy: 0.0001)
        XCTAssertEqual(stops.last?.alpha ?? -1, 0.0, accuracy: 0.0001)

        // Top 55% apron stays solid black.
        XCTAssertEqual(stops[1].location, 0.55, accuracy: 0.0001)
        XCTAssertEqual(stops[1].alpha, 1.0, accuracy: 0.0001)

        // Stops must be monotonically non-decreasing in location and non-increasing in alpha.
        for i in 1..<stops.count {
            XCTAssertGreaterThanOrEqual(stops[i].location, stops[i - 1].location)
            XCTAssertLessThanOrEqual(stops[i].alpha, stops[i - 1].alpha)
        }
    }

    // MARK: - Multi-display 150ms pointer dwell tracker

    func testScreenDwellRequiresContinuous150msAndResetsOnReturnOrBlock() {
        var tracker = DynamicIslandScreenDwellTracker(dwellSeconds: 0.15, initialScreenID: 1)

        // Pointer enters display 2 at t=1.00 -> starts candidate timer, does not switch yet.
        XCTAssertNil(tracker.sample(pointerScreenID: 2, now: 1.00, interactionBlocked: false))
        XCTAssertNil(tracker.sample(pointerScreenID: 2, now: 1.10, interactionBlocked: false))

        // Interaction blocked (e.g. dragging) resets candidate.
        XCTAssertNil(tracker.sample(pointerScreenID: 2, now: 1.20, interactionBlocked: true))
        XCTAssertEqual(tracker.activeScreenID, 1)

        // After unblock, must dwell a full fresh 150ms before committing display 2.
        XCTAssertNil(tracker.sample(pointerScreenID: 2, now: 1.25, interactionBlocked: false))
        XCTAssertNil(tracker.sample(pointerScreenID: 2, now: 1.35, interactionBlocked: false))
        XCTAssertEqual(tracker.sample(pointerScreenID: 2, now: 1.40, interactionBlocked: false), 2)
        XCTAssertEqual(tracker.activeScreenID, 2)

        // Returning briefly to display 1 then back to display 2 resets without switching.
        XCTAssertNil(tracker.sample(pointerScreenID: 1, now: 2.00, interactionBlocked: false))
        XCTAssertNil(tracker.sample(pointerScreenID: 2, now: 2.05, interactionBlocked: false))
        XCTAssertEqual(tracker.activeScreenID, 2)
    }

    // MARK: - Reset Radar transition tracker

    func testResetRadarTransitionTrackerFiresStage1AndStage2AtMostOnce() {
        var tracker = ResetRadarTransitionTracker()
        let announced = ResetRadarEvent(
            id: "codex-tibo:1",
            provider: "codex",
            kind: "banked_reset_credit",
            scope: "banked_credit",
            title: "Codex Banked Reset Credit",
            summary: "Free reset credit rolling out",
            sourceId: "codex-tibo",
            sourceHandle: "@thsottiaux",
            sourceUrl: "https://x.com/thsottiaux/status/1",
            announcedAt: "2026-12-28T17:00:00Z",
            effectiveAt: "2026-12-28T18:00:00Z",
            expiresAt: "2026-12-30T18:00:00Z",
            stage: .announced,
            verifiedAt: nil,
            verificationReason: "before_effective_time",
            localAccountDetected: true,
            newlyConfirmed: false
        )

        let d1 = tracker.observe([announced])
        XCTAssertEqual(d1.newlyAnnounced.count, 1)
        XCTAssertEqual(d1.newlyConfirmed.count, 0)

        // Second poll while still rolling_out must not re-alert Stage 1.
        let rolling = ResetRadarEvent(
            id: announced.id,
            provider: announced.provider,
            kind: announced.kind,
            scope: announced.scope,
            title: announced.title,
            summary: announced.summary,
            sourceId: announced.sourceId,
            sourceHandle: announced.sourceHandle,
            sourceUrl: announced.sourceUrl,
            announcedAt: announced.announcedAt,
            effectiveAt: announced.effectiveAt,
            expiresAt: announced.expiresAt,
            stage: .rollingOut,
            verifiedAt: nil,
            verificationReason: "awaiting_local_change",
            localAccountDetected: true,
            newlyConfirmed: false
        )
        let d2 = tracker.observe([rolling])
        XCTAssertEqual(d2.newlyAnnounced.count, 0)
        XCTAssertEqual(d2.newlyConfirmed.count, 0)

        // Transition into confirmed triggers Stage 2 once.
        let confirmed = ResetRadarEvent(
            id: announced.id,
            provider: announced.provider,
            kind: announced.kind,
            scope: announced.scope,
            title: announced.title,
            summary: announced.summary,
            sourceId: announced.sourceId,
            sourceHandle: announced.sourceHandle,
            sourceUrl: announced.sourceUrl,
            announcedAt: announced.announcedAt,
            effectiveAt: announced.effectiveAt,
            expiresAt: announced.expiresAt,
            stage: .confirmed,
            verifiedAt: "2026-12-28T18:05:00Z",
            verificationReason: "credit_added",
            localAccountDetected: true,
            newlyConfirmed: true
        )
        let d3 = tracker.observe([confirmed])
        XCTAssertEqual(d3.newlyAnnounced.count, 0)
        XCTAssertEqual(d3.newlyConfirmed.count, 1)

        // Repeated confirmed poll stays idempotent.
        let d4 = tracker.observe([confirmed])
        XCTAssertEqual(d4.newlyAnnounced.count, 0)
        XCTAssertEqual(d4.newlyConfirmed.count, 0)
    }
}
