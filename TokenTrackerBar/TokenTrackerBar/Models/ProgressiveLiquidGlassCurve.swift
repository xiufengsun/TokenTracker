import CoreGraphics
import Foundation

/// One gradient stop `(location, alpha)` along a vertical progressive
/// Liquid Glass transition from a solid/anchored top edge into clear glass.
struct ProgressiveGlassStop: Equatable {
    let location: CGFloat
    let alpha: CGFloat
}

/// Pure, deterministic 16-segment quintic smoothstep curve for progressive
/// Liquid Glass surfaces (expanded Dynamic Island and menu-bar Popover).
enum ProgressiveLiquidGlassCurve {
    static let minGlassDegree: Double = 0.20
    static let maxGlassDegree: Double = 0.85
    static let defaultIslandGlassDegree: Double = 0.48
    static let defaultPopoverGlassDegree: Double = 0.78
    static let sampleCount: Int = 16

    static func clampedGlassDegree(_ raw: Double, fallback: Double = defaultIslandGlassDegree) -> Double {
        guard raw.isFinite else { return fallback }
        return min(maxGlassDegree, max(minGlassDegree, raw))
    }

    static func quinticSmoothstep(_ t: CGFloat) -> CGFloat {
        let clamped = max(0.0, min(1.0, t))
        return clamped * clamped * clamped * (clamped * (clamped * 6.0 - 15.0) + 10.0)
    }

    /// Generates vertical opacity stops that keep the top `(1 - glassDegree)`
    /// apron at `topAlpha`, smoothly ease across `fadeFraction` of the lower
    /// region via quintic smoothstep, and settle at `bottomAlpha` so the lower
    /// surface reveals crisp Liquid Glass refraction.
    static func stops(
        glassDegree rawDegree: Double = defaultIslandGlassDegree,
        topAlpha: CGFloat = 1.0,
        bottomAlpha: CGFloat = 0.0,
        fadeFraction: CGFloat = 0.70
    ) -> [ProgressiveGlassStop] {
        let degree = clampedGlassDegree(rawDegree)
        let clampedTop = max(0.0, min(1.0, topAlpha))
        let clampedBottom = max(0.0, min(clampedTop, bottomAlpha))
        let clampedFade = max(0.1, min(1.0, fadeFraction))

        let apronEnd = CGFloat(1.0 - degree)
        let fadeEnd = min(1.0, apronEnd + CGFloat(degree) * clampedFade)

        var result: [ProgressiveGlassStop] = [
            ProgressiveGlassStop(location: 0.0, alpha: clampedTop),
            ProgressiveGlassStop(location: apronEnd, alpha: clampedTop),
        ]

        for step in 1...sampleCount {
            let t = CGFloat(step) / CGFloat(sampleCount)
            let smooth = quinticSmoothstep(t)
            let alpha = clampedTop + (clampedBottom - clampedTop) * smooth
            let loc = apronEnd + (fadeEnd - apronEnd) * t
            result.append(ProgressiveGlassStop(location: loc, alpha: max(0.0, min(1.0, alpha))))
        }

        if fadeEnd < 1.0 {
            result.append(ProgressiveGlassStop(location: 1.0, alpha: clampedBottom))
        }
        return result
    }
}
