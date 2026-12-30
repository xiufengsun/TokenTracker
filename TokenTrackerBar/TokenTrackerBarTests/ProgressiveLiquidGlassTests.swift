import XCTest
import CoreGraphics

final class ProgressiveLiquidGlassTests: XCTestCase {

    func testGlassDegreeClampsOutOfRangeAndNonFiniteValues() {
        XCTAssertEqual(ProgressiveLiquidGlassCurve.clampedGlassDegree(0.0), 0.20, accuracy: 0.0001)
        XCTAssertEqual(ProgressiveLiquidGlassCurve.clampedGlassDegree(1.0), 0.85, accuracy: 0.0001)
        XCTAssertEqual(
            ProgressiveLiquidGlassCurve.clampedGlassDegree(.nan),
            ProgressiveLiquidGlassCurve.defaultIslandGlassDegree,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            ProgressiveLiquidGlassCurve.clampedGlassDegree(.infinity),
            ProgressiveLiquidGlassCurve.defaultIslandGlassDegree,
            accuracy: 0.0001
        )
        XCTAssertEqual(ProgressiveLiquidGlassCurve.clampedGlassDegree(0.48), 0.48, accuracy: 0.0001)
    }

    func testIslandCurveKeepsTopBlackApronAndFadesMonotonicallyToClear() {
        let stops = ProgressiveLiquidGlassCurve.stops(
            glassDegree: ProgressiveLiquidGlassCurve.defaultIslandGlassDegree,
            topAlpha: 1.0,
            bottomAlpha: 0.0,
            fadeFraction: 0.70
        )

        XCTAssertEqual(stops.first?.location ?? -1, 0.0, accuracy: 0.0001)
        XCTAssertEqual(stops.first?.alpha ?? -1, 1.0, accuracy: 0.0001)
        XCTAssertEqual(stops[1].location, 0.52, accuracy: 0.0001)
        XCTAssertEqual(stops[1].alpha, 1.0, accuracy: 0.0001)
        XCTAssertEqual(stops.last?.location ?? -1, 1.0, accuracy: 0.0001)
        XCTAssertEqual(stops.last?.alpha ?? -1, 0.0, accuracy: 0.0001)

        for i in 1..<stops.count {
            XCTAssertGreaterThanOrEqual(stops[i].location, stops[i - 1].location)
            XCTAssertLessThanOrEqual(stops[i].alpha, stops[i - 1].alpha)
        }
    }

    func testPopoverCurveEasesSmoothlyFromAdaptiveTopVeilToClearBottom() {
        let stops = ProgressiveLiquidGlassCurve.stops(
            glassDegree: ProgressiveLiquidGlassCurve.defaultPopoverGlassDegree,
            topAlpha: 0.56,
            bottomAlpha: 0.04,
            fadeFraction: 0.72
        )

        XCTAssertEqual(stops.first?.location ?? -1, 0.0, accuracy: 0.0001)
        XCTAssertEqual(stops.first?.alpha ?? -1, 0.56, accuracy: 0.0001)
        XCTAssertEqual(stops[1].location, 0.22, accuracy: 0.0001)
        XCTAssertEqual(stops.last?.location ?? -1, 1.0, accuracy: 0.0001)
        XCTAssertEqual(stops.last?.alpha ?? -1, 0.04, accuracy: 0.0001)

        for i in 1..<stops.count {
            XCTAssertGreaterThanOrEqual(stops[i].location, stops[i - 1].location)
            XCTAssertLessThanOrEqual(stops[i].alpha, stops[i - 1].alpha)
        }
    }
}
