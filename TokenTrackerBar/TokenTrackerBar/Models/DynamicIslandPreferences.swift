import CoreGraphics
import Foundation

/// Surface appearance for the expanded Dynamic Island.
///
/// The collapsed bar always stays solid black so it blends seamlessly with the
/// hardware display notch. When expanded, `.liquidGlass` keeps a top black apron
/// that melts via a quintic smoothstep into native macOS 26 Liquid Glass (or a
/// dark translucent material on macOS 12–25).
enum DynamicIslandMaterialStyle: String, CaseIterable, Equatable {
    case liquidGlass = "liquid_glass"
    case classicSolid = "classic_solid"
}

/// Multi-display placement strategy for the Dynamic Island panel.
enum DynamicIslandScreenFollowMode: String, CaseIterable, Equatable {
    case hardwareNotch = "hardware_notch"
    case mousePointer = "mouse_pointer"
    case activeWindow = "active_window"
    case fixedDisplay = "fixed_display"
}

/// Expanded quota layout mode inside the Dynamic Island.
enum DynamicIslandLimitsStyle: String, CaseIterable, Equatable {
    case ringGrid = "ring_grid"
    case bars = "bars"
}

/// Built-in macOS system alert sound presets (zero bundled audio assets).
enum AlertSoundPreset: String, CaseIterable, Equatable {
    case glass
    case hero
    case ping
    case purr
    case submarine

    var macOSSoundName: String {
        switch self {
        case .glass: return "Glass"
        case .hero: return "Hero"
        case .ping: return "Ping"
        case .purr: return "Purr"
        case .submarine: return "Submarine"
        }
    }
}

/// One gradient stop `(location, blackAlpha)` used by the top-black -> bottom-glass
/// transition so the hardware notch seam stays invisible while the lower body
/// reveals Liquid Glass refraction.
struct IslandGradientStop: Equatable {
    let location: CGFloat
    let alpha: CGFloat
}

/// Pure, deterministic gradient curve math for the Liquid Glass apron.
enum DynamicIslandGlassCurve {
    static let minGlassDegree: Double = 0.20
    static let maxGlassDegree: Double = 0.80
    static let defaultGlassDegree: Double = 0.45
    static let sampleCount: Int = 16

    static func clampedGlassDegree(_ raw: Double) -> Double {
        guard raw.isFinite else { return defaultGlassDegree }
        return min(maxGlassDegree, max(minGlassDegree, raw))
    }

    /// Computes a 16-segment quintic smoothstep fade (`1 - (6t^5 - 15t^4 + 10t^3)`).
    ///
    /// - `blackApronEnd = 1 - glassDegree` (e.g. `0.45` -> top 55% stays opaque black)
    /// - Fade spans 70% of the remaining lower height, leaving the bottom 30%
    ///   purely transparent clear glass so wallpaper refraction stays crisp.
    static func blackGradientStops(glassDegree rawDegree: Double) -> [IslandGradientStop] {
        let degree = clampedGlassDegree(rawDegree)
        let apronEnd = CGFloat(1.0 - degree)
        let fadeLength = CGFloat(degree * 0.70)
        let fadeEnd = min(1.0, apronEnd + fadeLength)

        var stops: [IslandGradientStop] = [
            IslandGradientStop(location: 0.0, alpha: 1.0),
            IslandGradientStop(location: apronEnd, alpha: 1.0),
        ]

        for step in 1...sampleCount {
            let t = CGFloat(step) / CGFloat(sampleCount)
            let smooth = t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
            let alpha = max(0.0, min(1.0, 1.0 - smooth))
            let loc = apronEnd + (fadeEnd - apronEnd) * t
            stops.append(IslandGradientStop(location: loc, alpha: alpha))
        }

        if fadeEnd < 1.0 {
            stops.append(IslandGradientStop(location: 1.0, alpha: 0.0))
        }
        return stops
    }
}

/// Pure 150ms dwell state machine for pointer-following across multiple displays.
///
/// Prevents accidental display hopping when the user's cursor grazes a screen edge
/// or while the user is dragging a window, hovering inside the island, or using a
/// context menu.
struct DynamicIslandScreenDwellTracker: Equatable {
    static let defaultDwellSeconds: TimeInterval = 0.15

    let dwellSeconds: TimeInterval
    private(set) var activeScreenID: UInt32?
    private(set) var candidateScreenID: UInt32?
    private(set) var candidateSince: TimeInterval?

    init(dwellSeconds: TimeInterval = defaultDwellSeconds, initialScreenID: UInt32? = nil) {
        self.dwellSeconds = dwellSeconds
        self.activeScreenID = initialScreenID
    }

    mutating func resetCandidate() {
        candidateScreenID = nil
        candidateSince = nil
    }

    mutating func syncActiveScreen(_ screenID: UInt32?) {
        activeScreenID = screenID
        resetCandidate()
    }

    /// Evaluates one pointer sample. Returns the newly committed screen ID when
    /// the pointer has dwelled continuously on a different display for at least
    /// `dwellSeconds` without being blocked; otherwise returns `nil`.
    mutating func sample(
        pointerScreenID: UInt32?,
        now: TimeInterval,
        interactionBlocked: Bool
    ) -> UInt32? {
        guard !interactionBlocked, let pointerScreenID else {
            resetCandidate()
            return nil
        }

        if activeScreenID == nil {
            activeScreenID = pointerScreenID
            resetCandidate()
            return pointerScreenID
        }

        if pointerScreenID == activeScreenID {
            resetCandidate()
            return nil
        }

        if candidateScreenID != pointerScreenID {
            candidateScreenID = pointerScreenID
            candidateSince = now
            return nil
        }

        guard let since = candidateSince, now - since >= dwellSeconds else {
            return nil
        }

        activeScreenID = pointerScreenID
        resetCandidate()
        return pointerScreenID
    }
}

/// Centralized UserDefaults persistence for Dynamic Island visual/interaction
/// preferences, Alert Sounds, and Reset Radar toggles.
enum DynamicIslandPreferences {
    static let materialStyleKey = "DynamicIslandMaterialStyle"
    static let glassDegreeKey = "DynamicIslandGlassDegree"
    static let screenFollowModeKey = "DynamicIslandScreenFollowMode"
    static let fixedDisplayIDKey = "DynamicIslandFixedDisplayID"
    static let floatingCapsuleKey = "DynamicIslandFloatingCapsuleEnabled"
    static let limitsStyleKey = "DynamicIslandLimitsStyle"
    static let shortcutsEnabledKey = "DynamicIslandShortcutsEnabled"
    static let resetRadarEnabledKey = "ResetRadarEnabled"

    static let alertSoundEnabledKey = "AlertSoundEnabled"
    static let alertSoundPresetKey = "AlertSoundPreset"
    static let alertSoundVolumeKey = "AlertSoundVolume"

    static func materialStyle(_ defaults: UserDefaults = .standard) -> DynamicIslandMaterialStyle {
        guard let raw = defaults.string(forKey: materialStyleKey),
              let style = DynamicIslandMaterialStyle(rawValue: raw) else {
            return .liquidGlass
        }
        return style
    }

    static func setMaterialStyle(_ style: DynamicIslandMaterialStyle, _ defaults: UserDefaults = .standard) {
        defaults.set(style.rawValue, forKey: materialStyleKey)
    }

    static func glassDegree(_ defaults: UserDefaults = .standard) -> Double {
        guard defaults.object(forKey: glassDegreeKey) != nil else {
            return DynamicIslandGlassCurve.defaultGlassDegree
        }
        return DynamicIslandGlassCurve.clampedGlassDegree(defaults.double(forKey: glassDegreeKey))
    }

    static func setGlassDegree(_ value: Double, _ defaults: UserDefaults = .standard) {
        defaults.set(DynamicIslandGlassCurve.clampedGlassDegree(value), forKey: glassDegreeKey)
    }

    static func screenFollowMode(_ defaults: UserDefaults = .standard) -> DynamicIslandScreenFollowMode {
        guard let raw = defaults.string(forKey: screenFollowModeKey),
              let mode = DynamicIslandScreenFollowMode(rawValue: raw) else {
            return .mousePointer
        }
        return mode
    }

    static func setScreenFollowMode(_ mode: DynamicIslandScreenFollowMode, _ defaults: UserDefaults = .standard) {
        defaults.set(mode.rawValue, forKey: screenFollowModeKey)
    }

    static func fixedDisplayID(_ defaults: UserDefaults = .standard) -> UInt32? {
        guard defaults.object(forKey: fixedDisplayIDKey) != nil else { return nil }
        let raw = defaults.integer(forKey: fixedDisplayIDKey)
        return raw > 0 ? UInt32(raw) : nil
    }

    static func setFixedDisplayID(_ id: UInt32?, _ defaults: UserDefaults = .standard) {
        if let id {
            defaults.set(Int(id), forKey: fixedDisplayIDKey)
        } else {
            defaults.removeObject(forKey: fixedDisplayIDKey)
        }
    }

    static func floatingCapsuleEnabled(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: floatingCapsuleKey) as? Bool ?? true
    }

    static func setFloatingCapsuleEnabled(_ enabled: Bool, _ defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: floatingCapsuleKey)
    }

    static func limitsStyle(_ defaults: UserDefaults = .standard) -> DynamicIslandLimitsStyle {
        guard let raw = defaults.string(forKey: limitsStyleKey),
              let style = DynamicIslandLimitsStyle(rawValue: raw) else {
            return .ringGrid
        }
        return style
    }

    static func setLimitsStyle(_ style: DynamicIslandLimitsStyle, _ defaults: UserDefaults = .standard) {
        defaults.set(style.rawValue, forKey: limitsStyleKey)
    }

    static func shortcutsEnabled(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: shortcutsEnabledKey) as? Bool ?? true
    }

    static func setShortcutsEnabled(_ enabled: Bool, _ defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: shortcutsEnabledKey)
    }

    static func resetRadarEnabled(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: resetRadarEnabledKey) as? Bool ?? true
    }

    static func setResetRadarEnabled(_ enabled: Bool, _ defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: resetRadarEnabledKey)
    }

    static func alertSoundEnabled(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: alertSoundEnabledKey) as? Bool ?? true
    }

    static func setAlertSoundEnabled(_ enabled: Bool, _ defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: alertSoundEnabledKey)
    }

    static func alertSoundPreset(_ defaults: UserDefaults = .standard) -> AlertSoundPreset {
        guard let raw = defaults.string(forKey: alertSoundPresetKey),
              let preset = AlertSoundPreset(rawValue: raw) else {
            return .glass
        }
        return preset
    }

    static func setAlertSoundPreset(_ preset: AlertSoundPreset, _ defaults: UserDefaults = .standard) {
        defaults.set(preset.rawValue, forKey: alertSoundPresetKey)
    }

    static func alertSoundVolume(_ defaults: UserDefaults = .standard) -> Double {
        guard defaults.object(forKey: alertSoundVolumeKey) != nil else { return 0.7 }
        let raw = defaults.double(forKey: alertSoundVolumeKey)
        guard raw.isFinite else { return 0.7 }
        return min(1.0, max(0.0, raw))
    }

    static func setAlertSoundVolume(_ volume: Double, _ defaults: UserDefaults = .standard) {
        let clamped = volume.isFinite ? min(1.0, max(0.0, volume)) : 0.7
        defaults.set(clamped, forKey: alertSoundVolumeKey)
    }
}
