#if canImport(UIKit)
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

extension MacKey {
    /// The Mac key at the same place on the keyboard. Keys are sent by position and the Mac applies
    /// its own layout, exactly as with a keyboard plugged into it.
    init?(_ usage: UIKeyboardHIDUsage) {
        guard let key = Self.byUsage[usage.rawValue] else { return nil }
        self = key
    }

    /// USB HID usages, page 7.
    private static let byUsage: [Int: MacKey] = {
        var map: [Int: MacKey] = [:]
        let letters: [MacKey] = [.a, .b, .c, .d, .e, .f, .g, .h, .i, .j, .k, .l, .m, .n, .o, .p, .q, .r, .s, .t, .u, .v, .w, .x, .y, .z]
        for (index, key) in letters.enumerated() { map[0x04 + index] = key }
        let digits: [MacKey] = [.one, .two, .three, .four, .five, .six, .seven, .eight, .nine, .zero]
        for (index, key) in digits.enumerated() { map[0x1E + index] = key }
        let functions: [MacKey] = [.f1, .f2, .f3, .f4, .f5, .f6, .f7, .f8, .f9, .f10, .f11, .f12]
        for (index, key) in functions.enumerated() { map[0x3A + index] = key }
        let more: [MacKey] = [.f13, .f14, .f15, .f16, .f17, .f18, .f19, .f20]
        for (index, key) in more.enumerated() { map[0x68 + index] = key }
        let keypad: [MacKey] = [
            .keypadDivide, .keypadMultiply, .keypadMinus, .keypadPlus, .keypadEnter, .keypad1, .keypad2, .keypad3, .keypad4,
            .keypad5, .keypad6, .keypad7, .keypad8, .keypad9, .keypad0, .keypadDecimal,
        ]
        for (index, key) in keypad.enumerated() { map[0x54 + index] = key }
        let others: [UIKeyboardHIDUsage: MacKey] = [
            .keyboardReturnOrEnter: .return, .keyboardEscape: .escape, .keyboardDeleteOrBackspace: .delete, .keyboardTab: .tab,
            .keyboardSpacebar: .space, .keyboardHyphen: .minus, .keyboardEqualSign: .equal, .keyboardOpenBracket: .leftBracket,
            .keyboardCloseBracket: .rightBracket, .keyboardBackslash: .backslash, .keyboardNonUSPound: .backslash,
            .keyboardSemicolon: .semicolon, .keyboardQuote: .quote, .keyboardGraveAccentAndTilde: .grave, .keyboardComma: .comma,
            .keyboardPeriod: .period, .keyboardSlash: .slash, .keyboardCapsLock: .capsLock, .keyboardNonUSBackslash: .section,
            .keyboardInsert: .help, .keyboardHelp: .help, .keyboardHome: .home, .keyboardPageUp: .pageUp,
            .keyboardDeleteForward: .forwardDelete, .keyboardEnd: .end, .keyboardPageDown: .pageDown,
            .keyboardRightArrow: .right, .keyboardLeftArrow: .left, .keyboardDownArrow: .down, .keyboardUpArrow: .up,
            .keypadNumLock: .keypadClear, .keypadEqualSign: .keypadEquals,
            .keyboardMute: .mute, .keyboardVolumeUp: .volumeUp, .keyboardVolumeDown: .volumeDown,
            .keyboardLeftControl: .control, .keyboardLeftShift: .shift, .keyboardLeftAlt: .option, .keyboardLeftGUI: .command,
            .keyboardRightControl: .rightControl, .keyboardRightShift: .rightShift, .keyboardRightAlt: .rightOption, .keyboardRightGUI: .rightCommand,
        ]
        for (usage, key) in others { map[usage.rawValue] = key }
        return map
    }()
}
#endif
