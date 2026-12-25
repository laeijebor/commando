import Foundation

/// Silences the Mac's sound output and brings back exactly what was there. There is one for the
/// whole process, not one per session: headphones that are taken off while silenced can only be put
/// right when they come back. What it changes is written to a file first, so that the next helper
/// can undo it if this one crashes, or if they never come back in its time.
@MainActor
final class OutputMute {
    struct Change: Codable, Equatable {
        enum Control: String, Codable {
            case mute, volume
            /// The value that makes no sound.
            var silence: Float { self == .mute ? 1 : 0 }
        }
        var device: String
        var control: Control
        /// Channel and value before; channel 0 is the device's master control.
        var before: [UInt32: Float]
    }

    /// Whether the output should be silent, even if the current one has no control for it.
    private(set) var isWanted = false
    private let journal: URL
    private let outputs: SoundOutputs
    /// Everything that is not back to how it was.
    private var changes: [Change]

    init(journal: URL, outputs: SoundOutputs) {
        self.journal = journal
        self.outputs = outputs
        changes = (try? JSONDecoder().decode([Change].self, from: Data(contentsOf: journal))) ?? []
        outputs.onChange = { [weak self] in self?.outputsChanged() }
    }

    /// Whether the output that would play now is silent.
    var isMuted: Bool { isWanted && changes.contains { $0.device == outputs.current } }

    /// Returns false when the current output has no control for it, as with many HDMI displays.
    @discardableResult
    func mute() -> Bool {
        isWanted = true
        return muteCurrentDevice()
    }

    /// Also call it at launch, for what an earlier helper left silent.
    func restore() {
        isWanted = false
        guard !changes.isEmpty else { return }
        changes = changes.filter { !undo($0) }
        try? save()
    }

    /// Headphones that connect during the session become the output, and must be silent too.
    /// Those that come back after it must not stay silent.
    private func outputsChanged() {
        if isWanted { muteCurrentDevice() } else { restore() }
    }

    /// Returns false while the device is away.
    private func undo(_ change: Change) -> Bool {
        for (channel, value) in change.before {
            guard let now = outputs.value(of: change.control, on: change.device, channel: channel) else { return false }
            // Someone at the Mac who turned the sound back on meanwhile has the last word.
            if now == change.control.silence { outputs.set(change.control, on: change.device, channel: channel, to: value) }
        }
        return true
    }

    @discardableResult
    private func muteCurrentDevice() -> Bool {
        guard let device = outputs.current else { return false }
        if changes.contains(where: { $0.device == device }) { return true }
        guard let change = outputs.silencer(of: device) else { return false }
        changes.append(change)
        do { try save() } catch {
            // Without the journal a crash would leave the Mac silent for good.
            changes.removeLast()
            return false
        }
        for channel in change.before.keys { outputs.set(change.control, on: device, channel: channel, to: change.control.silence) }
        return true
    }

    private func save() throws {
        if changes.isEmpty { try FileManager.default.removeItem(at: journal) } else { try JSONEncoder().encode(changes).write(to: journal, options: .atomic) }
    }
}
