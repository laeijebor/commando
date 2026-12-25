import CoreAudio
import Foundation

/// The Mac's sound outputs, by the identifiers they keep when they are unplugged.
@MainActor
protocol SoundOutputs: AnyObject {
    /// Another output became the current one, or one came or went.
    var onChange: (() -> Void)? { get set }
    var current: String? { get }
    /// What silences this output, with its present values: the mute switch if it has one, else its volume.
    func silencer(of device: String) -> OutputMute.Change?
    /// Nil when the device is not there.
    func value(of control: OutputMute.Change.Control, on device: String, channel: UInt32) -> Float?
    func set(_ control: OutputMute.Change.Control, on device: String, channel: UInt32, to value: Float)
}

@MainActor
final class SystemSoundOutputs: SoundOutputs {
    var onChange: (() -> Void)?

    init() {
        for selector in [kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDevices] {
            var address = Self.system(selector)
            AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, .main) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.onChange?() }
            }
        }
    }

    var current: String? { Self.currentDevice.flatMap(Self.uid) }

    func silencer(of device: String) -> OutputMute.Change? {
        guard let id = Self.device(uid: device) else { return nil }
        for control in [OutputMute.Change.Control.mute, .volume] {
            // The master channel, or else both sides.
            for channels in [[UInt32(0)], [1, 2]] where channels.allSatisfy({ Self.isSettable(id, control.selector, $0) }) {
                let values = channels.compactMap { channel in value(of: control, on: device, channel: channel).map { (channel, $0) } }
                return OutputMute.Change(device: device, control: control, before: Dictionary(uniqueKeysWithValues: values))
            }
        }
        return nil
    }

    func value(of control: OutputMute.Change.Control, on device: String, channel: UInt32) -> Float? {
        guard let id = Self.device(uid: device) else { return nil }
        return switch control {
        case .mute: Self.read(UInt32.self, id, control.selector, channel).map(Float.init)
        case .volume: Self.read(Float.self, id, control.selector, channel)
        }
    }

    func set(_ control: OutputMute.Change.Control, on device: String, channel: UInt32, to value: Float) {
        guard let id = Self.device(uid: device) else { return }
        switch control {
        case .mute: Self.write(UInt32(value), id, control.selector, channel)
        case .volume: Self.write(value, id, control.selector, channel)
        }
    }

    // MARK: - Core Audio

    private static func system(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    }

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
        var address = system(kAudioHardwarePropertyDefaultOutputDevice), device = AudioObjectID(kAudioObjectUnknown), size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }

    private static func uid(of device: AudioObjectID) -> String? {
        var address = system(kAudioDevicePropertyDeviceUID)
        var uid: Unmanaged<CFString>?, size = UInt32(MemoryLayout<CFString?>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid) == noErr else { return nil }
        return uid?.takeRetainedValue() as String?
    }

    private static func device(uid: String) -> AudioObjectID? {
        var address = system(kAudioHardwarePropertyTranslateUIDToDevice)
        var device = AudioObjectID(kAudioObjectUnknown), size = UInt32(MemoryLayout<AudioObjectID>.size)
        var cfUID = uid as CFString
        let status = withUnsafeMutablePointer(to: &cfUID) {
            AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, UInt32(MemoryLayout<CFString>.size), $0, &size, &device)
        }
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }
}

private extension OutputMute.Change.Control {
    var selector: AudioObjectPropertySelector { self == .mute ? kAudioDevicePropertyMute : kAudioDevicePropertyVolumeScalar }
}
