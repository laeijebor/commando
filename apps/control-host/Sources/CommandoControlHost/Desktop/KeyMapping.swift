import CommandoControlProtocol
import CoreGraphics

/// Keys on the special row that are not key codes to macOS but "system-defined" events
/// (`NX_KEYTYPE_*` in IOKit's ev_keymap.h).
enum MediaKey: Int32, Equatable, Sendable {
    case volumeUp = 0, volumeDown = 1, brightnessUp = 2, brightnessDown = 3, mute = 7
    case playPause = 16, next = 17, previous = 18
}

/// Key codes and flags as a real Apple keyboard would report them. Shortcuts that macOS itself
/// handles, such as ⌃← for Spaces, only match when every one of these flags is right.
enum KeyMapping {
    /// Set on every event from a physical keyboard or mouse (`NX_NONCOALSESCEDMASK`).
    static let base = CGEventFlags(rawValue: 0x100)

    private static let arrows: Set<UInt16> = [123, 124, 125, 126]
    private static let keypad: Set<UInt16> = [65, 67, 69, 71, 75, 76, 78, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92]
    /// F1 to F20, Help, Home, End, Page Up and Down, and forward delete.
    private static let functionRow: Set<UInt16> = [
        122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
        114, 115, 116, 117, 119, 121,
    ]

    /// Which physical key holds a modifier: its general flag plus the bit that tells left from
    /// right (`NX_DEVICEL…KEYMASK`), which terminals and virtual machines look at.
    private static let modifierKeys: [(code: UInt16, modifier: Modifiers, device: UInt64)] = [
        (56, .shift, 0x2), (60, .shift, 0x4), (59, .control, 0x1), (62, .control, 0x2000),
        (58, .option, 0x20), (61, .option, 0x40), (55, .command, 0x8), (54, .command, 0x10),
    ]
    private static let general: [(Modifiers, CGEventFlags)] = [
        (.shift, .maskShift), (.control, .maskControl), (.option, .maskAlternate), (.command, .maskCommand),
        (.function, .maskSecondaryFn), (.capsLock, .maskAlphaShift),
    ]

    /// Modifiers whose key is pressed for real around a shortcut. Fn and Caps Lock are left out:
    /// tapping them does something of its own.
    static let pressable: [(Modifiers, UInt16)] = [(.control, 59), (.option, 58), (.shift, 56), (.command, 55)]

    static func modifier(_ code: UInt16) -> Modifiers? { MacKey(rawValue: code)?.modifier }

    static func flags(_ modifiers: Modifiers, held: Set<UInt16> = []) -> CGEventFlags {
        var flags = base
        for (modifier, flag) in general where modifiers.contains(modifier) { flags.insert(flag) }
        for modifier in [Modifiers.shift, .control, .option, .command] where modifiers.contains(modifier) {
            let keys = modifierKeys.filter { $0.modifier == modifier }
            let down = keys.filter { held.contains($0.code) }
            for key in down.isEmpty ? [keys[0]] : down { flags.insert(CGEventFlags(rawValue: key.device)) }
        }
        return flags
    }

    static func modifiers(_ flags: CGEventFlags) -> Modifiers {
        general.reduce(into: []) { result, pair in if flags.contains(pair.1) { result.insert(pair.0) } }
    }

    static func flags(forKey code: UInt16, _ modifiers: Modifiers, held: Set<UInt16> = []) -> CGEventFlags {
        var flags = flags(modifiers, held: held)
        if arrows.contains(code) { flags.formUnion([.maskSecondaryFn, .maskNumericPad]) }
        if keypad.contains(code) { flags.insert(.maskNumericPad) }
        if functionRow.contains(code) { flags.insert(.maskSecondaryFn) }
        return flags
    }

    /// Apple keyboards turn Fn with these keys into another key before macOS sees them.
    static func withFunction(_ code: UInt16) -> UInt16 {
        switch code {
        case 123: 115 // ← Home
        case 124: 119 // → End
        case 126: 116 // ↑ Page Up
        case 125: 121 // ↓ Page Down
        case 51: 117 // Delete, forward delete
        case 36: 76 // Return, Enter
        default: code
        }
    }

    /// Codes that exist on keyboards from other makers; macOS only acts on the media event.
    static func mediaKey(_ code: UInt16) -> MediaKey? {
        switch code {
        case 72: .volumeUp
        case 73: .volumeDown
        case 74: .mute
        default: nil
        }
    }
}
