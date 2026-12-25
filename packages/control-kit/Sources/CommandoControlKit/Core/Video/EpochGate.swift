import Foundation

/// Decides which video packets are worth decoding: none from an older format, and after a break
/// nothing until the next keyframe.
struct EpochGate {
    enum Verdict { case decode, stale, waitForKeyframe }
    private var epoch: UInt16?
    private var synced = false

    /// The host announced a format; its first packet will be a keyframe.
    mutating func announce(_ next: UInt16) {
        guard epoch != next else { return }
        epoch = next
        synced = false
    }

    mutating func needKeyframe() { synced = false }

    mutating func admit(epoch packet: UInt16, keyframe: Bool) -> Verdict {
        if let epoch, packet != epoch {
            // Epochs wrap around; a packet less than half the range ahead is newer.
            guard packet &- epoch < 0x8000 else { return .stale }
            synced = false
        }
        epoch = packet
        if keyframe { synced = true }
        return synced ? .decode : .waitForKeyframe
    }
}
