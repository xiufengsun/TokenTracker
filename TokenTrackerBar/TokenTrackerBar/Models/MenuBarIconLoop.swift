import AppKit

/// One looping menu bar icon animation: which frames, and how long each one stays.
struct MenuBarIconLoop {
    let frames: [NSImage]
    let durations: [TimeInterval]

    /// Nil when there is nothing to animate.
    init?(frames: [NSImage], durations: [TimeInterval]) {
        guard frames.count > 1, frames.count == durations.count,
              durations.allSatisfy({ $0 > 0 }) else { return nil }
        self.frames = frames
        self.durations = durations
    }

    init?(frames: [NSImage], interval: TimeInterval) {
        self.init(frames: frames, durations: Array(repeating: interval, count: frames.count))
    }

    /// Mostly-open eyes with a short blink after each gap.
    static func blink(
        open: NSImage,
        closed: NSImage,
        gaps: [TimeInterval],
        closedDuration: TimeInterval = 0.15
    ) -> MenuBarIconLoop? {
        MenuBarIconLoop(
            frames: gaps.flatMap { _ in [open, closed] },
            durations: gaps.flatMap { [$0, closedDuration] }
        )
    }

    var duration: TimeInterval { durations.reduce(0, +) }

    /// Start of every frame as a fraction of the loop, closed by 1: Core Animation's
    /// discrete mode takes one more key time than it takes values.
    var keyTimes: [Double] {
        let total = duration
        var elapsed: TimeInterval = 0
        var times: [Double] = [0]
        for frameDuration in durations.dropLast() {
            elapsed += frameDuration
            times.append(elapsed / total)
        }
        times.append(1)
        return times
    }

    /// Same artwork at the same pace, so a running animation can be left alone.
    func isEquivalent(to other: MenuBarIconLoop) -> Bool {
        durations == other.durations && zip(frames, other.frames).allSatisfy { $0 === $1 }
    }
}
