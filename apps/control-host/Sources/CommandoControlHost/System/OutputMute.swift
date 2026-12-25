import CoreAudio
import Foundation

/// Silences the Mac's sound output and brings back exactly what was there. What it changed is
/// written to a file first, so a crashed helper's successor can undo it.
@MainActor
final class OutputMute {
    struct Change: Codable, Equatable {
        enum Control: String, Codable { case mute, volume }
        var device: String
        var control: Control
        /// Channel and value before; channel 0 is the device's master control.
        var before: [UInt32: Float]
    }

    private let journal: URL
    private var changes: [Change] = []
    private var deviceListener: AudioObjectPropertyListenerBlock?

    init(port: Int) {
        journal = HostFiles.url("-audio.json", port: port)
    }

    var isMuted: Bool { !changes.isEmpty }

    /// Something is left over from a helper that did not get to restore.
    static func needsRecovery(port: Int) -> Bool {
        FileManager.default.fileExists(atPath: HostFiles.url("-audio.json", port: port).path)
    }

    func recover() {
        guard let data = try? Data(contentsOf: journal) else { return }
        changes = (try? JSONDecoder().decode([Change].self, from: data)) ?? []
        restore()
    }

    /// Returns false when the current output has no control for it, as with many HDMI displays.
    @discardableResult
    func mute() -> Bool {
        let result = muteCurrentDevice()
        guard deviceListener == nil else { return result }
        // Headphones that connect during the session become the output, and must be silent too.
        let listener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            MainActor.assumeIsolated { _ = self?.muteCurrentDevice() }
        }
        deviceListener = listener
        var address = Self.defaultOutput
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, .main, listener)
        return result
    }

    func restore() {
        if let deviceListener {
            var address = Self.defaultOutput
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, .main, deviceListener)
            self.deviceListener = nil
        }
        for change in changes {
            guard let device = Self.device(uid: change.device) else { continue }
            for (channel, value) in change.before {
                switch change.control {
                // Someone at the Mac who turned the sound back on meanwhile has the last word.
                case .mute: if Self.read(UInt32.self, device, kAudioDevicePropertyMute, channel) == 1 { Self.write(UInt32(value), device, kAudioDevicePropertyMute, channel) }
                case .volume: if Self.read(Float.self, device, kAudioDevicePropertyVolumeScalar, channel) == 0 { Self.write(value, device, kAudioDevicePropertyVolumeScalar, channel) }
                }
            }
        }
        changes = []
        try? FileManager.default.removeItem(at: journal)
    }

    private func muteCurrentDevice() -> Bool {
        guard let device = Self.currentDevice, let uid = Self.uid(of: device) else { return false }
        if changes.contains(where: { $0.device == uid }) { return true }
        guard let change = Self.plan(for: device, uid: uid) else { return false }
        changes.append(change)
        do { try JSONEncoder().encode(changes).write(to: journal, options: .atomic) } catch {
            // Without the journal a crash would leave the Mac silent for good.
            changes.removeLast()
            return false
        }
        for channel in change.before.keys {
            switch change.control {
            case .mute: Self.write(UInt32(1), device, kAudioDevicePropertyMute, channel)
            case .volume: Self.write(Float(0), device, kAudioDevicePropertyVolumeScalar, channel)
            }
        }
        return true
    }

    /// The mute switch if the device has one, else its volume, on the master channel or on both sides.
    private static func plan(for device: AudioObjectID, uid: String) -> Change? {
        for channels in [[UInt32(0)], [1, 2]] {
            if channels.allSatisfy({ isSettable(device, kAudioDevicePropertyMute, $0) }) {
                let values = channels.compactMap { channel in read(UInt32.self, device, kAudioDevicePropertyMute, channel).map { (channel, Float($0)) } }
                return Change(device: uid, control: .mute, before: Dictionary(uniqueKeysWithValues: values))
            }
        }
        for channels in [[UInt32(0)], [1, 2]] {
            if channels.allSatisfy({ isSettable(device, kAudioDevicePropertyVolumeScalar, $0) }) {
                let values = channels.compactMap { channel in read(Float.self, device, kAudioDevicePropertyVolumeScalar, channel).map { (channel, $0) } }
                return Change(device: uid, control: .volume, before: Dictionary(uniqueKeysWithValues: values))
            }
        }
        return nil
    }

    // MARK: - Core Audio

    private static let defaultOutput = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain
    )

    private static func address(_ selector: AudioObjectPropertySelector, _ channel: UInt32) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioDevicePropertyScopeOutput, mElement: channel)
    }

    private static func isSettable(_ device: AudioObjectID, _ selector: AudioObjectPropertySelector, _ channel: UInt32) -> Bool {
        var address = address(selector, channel), settable: DarwinBoolean = false
        return AudioObjectHasProperty(device, &address) && AudioObjectIsPropertySettable(device, &address, &settable) == noErr && settable.boolValue
    }

    private static func read<Value: Numeric & BitwiseCopyable>(_ type: Value.Type, _ device: AudioObjectID, _ selector: AudioObjectPropertySelector, _ channel: UInt32) -> Value? {
        var address = address(selector, channel), value: Value = 0, size = UInt32(MemoryLayout<Value>.size)
        return AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr ? value : nil
    }

    private static func write<Value: Numeric & BitwiseCopyable>(_ value: Value, _ device: AudioObjectID, _ selector: AudioObjectPropertySelector, _ channel: UInt32) {
        var address = address(selector, channel), value = value
        AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<Value>.size), &value)
    }

    private static var currentDevice: AudioObjectID? {
        var address = defaultOutput, device = AudioObjectID(kAudioObjectUnknown), size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }

    private static func uid(of device: AudioObjectID) -> String? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var uid: Unmanaged<CFString>?, size = UInt32(MemoryLayout<CFString?>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid) == noErr else { return nil }
        return uid?.takeRetainedValue() as String?
    }

    private static func device(uid: String) -> AudioObjectID? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslateUIDToDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var device = AudioObjectID(kAudioObjectUnknown), size = UInt32(MemoryLayout<AudioObjectID>.size)
        var cfUID = uid as CFString
        let status = withUnsafeMutablePointer(to: &cfUID) {
            AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, UInt32(MemoryLayout<CFString>.size), $0, &size, &device)
        }
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }
}
