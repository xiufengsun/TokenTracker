import AppKit
import Foundation

/// Plays subtle, non-intrusive native macOS sound cues for quota resets and
/// Reset Radar two-stage events using built-in system sounds.
@MainActor
final class AlertSoundManager {
    static let shared = AlertSoundManager()

    private init() {}

    func playLimitReset() {
        guard DynamicIslandPreferences.alertSoundEnabled() else { return }
        play(
            preset: DynamicIslandPreferences.alertSoundPreset(),
            volume: DynamicIslandPreferences.alertSoundVolume()
        )
    }

    func playRadarAnnouncement() {
        guard DynamicIslandPreferences.alertSoundEnabled() else { return }
        play(preset: .ping, volume: DynamicIslandPreferences.alertSoundVolume() * 0.85)
    }

    func playRadarConfirmed() {
        guard DynamicIslandPreferences.alertSoundEnabled() else { return }
        play(preset: .hero, volume: DynamicIslandPreferences.alertSoundVolume())
    }

    func preview(preset: AlertSoundPreset? = nil, volume: Double? = nil) {
        play(
            preset: preset ?? DynamicIslandPreferences.alertSoundPreset(),
            volume: volume ?? DynamicIslandPreferences.alertSoundVolume()
        )
    }

    private func play(preset: AlertSoundPreset, volume: Double) {
        let clamped = Float(min(1.0, max(0.0, volume)))
        guard clamped > 0.001 else { return }
        guard let sound = NSSound(named: NSSound.Name(preset.macOSSoundName)) else { return }
        sound.stop()
        sound.volume = clamped
        sound.play()
    }
}
