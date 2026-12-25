import Foundation

/// How much sound to hold back so that uneven arrival is not heard. Counts packets (21.3 ms each):
/// more after a gap was heard, less again after a quiet while.
struct AudioJitterBuffer {
    enum Step: Equatable {
        case schedule
        /// Enough is waiting: schedule this one and start playing.
        case scheduleAndPlay
        /// Too far behind the Mac; skipping one catches up by 21 ms.
        case drop
    }

    private(set) var queued = 0
    private(set) var isPlaying = false
    private(set) var target = minimumTarget
    private var steadyPackets = 0

    static let minimumTarget = 3
    static let maximumTarget = 9
    /// Packets above the target before one is dropped.
    static let slack = 5
    /// About ten seconds without a gap.
    static let calmPackets = 470

    mutating func arrived() -> Step {
        if isPlaying {
            steadyPackets += 1
            if steadyPackets >= Self.calmPackets { steadyPackets = 0; target = max(Self.minimumTarget, target - 1) }
            if queued >= target + Self.slack { return .drop }
        }
        queued += 1
        guard !isPlaying, queued >= target else { return .schedule }
        isPlaying = true
        return .scheduleAndPlay
    }

    /// A packet was played. Returns true when the buffer ran dry, so playback should pause and
    /// fill up again.
    mutating func played() -> Bool {
        queued = max(0, queued - 1)
        guard isPlaying, queued == 0 else { return false }
        isPlaying = false
        steadyPackets = 0
        target = min(Self.maximumTarget, target + 1)
        return true
    }

    mutating func reset() { self = AudioJitterBuffer() }
}
