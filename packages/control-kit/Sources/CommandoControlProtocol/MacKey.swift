import Foundation

/// macOS virtual key codes (Carbon `kVK_*`), named by their US ANSI position.
public enum MacKey: UInt16, CaseIterable, Sendable {
    case a = 0, s = 1, d = 2, f = 3, h = 4, g = 5, z = 6, x = 7, c = 8, v = 9, section = 10, b = 11
    case q = 12, w = 13, e = 14, r = 15, y = 16, t = 17
    case one = 18, two = 19, three = 20, four = 21, six = 22, five = 23, equal = 24, nine = 25
    case seven = 26, minus = 27, eight = 28, zero = 29, rightBracket = 30, o = 31, u = 32
    case leftBracket = 33, i = 34, p = 35, `return` = 36, l = 37, j = 38, quote = 39, k = 40
    case semicolon = 41, backslash = 42, comma = 43, slash = 44, n = 45, m = 46, period = 47
    case tab = 48, space = 49, grave = 50, delete = 51, escape = 53
    case rightCommand = 54, command = 55, shift = 56, capsLock = 57, option = 58, control = 59
    case rightShift = 60, rightOption = 61, rightControl = 62, function = 63
    case keypadDecimal = 65, keypadMultiply = 67, keypadPlus = 69, keypadClear = 71, keypadDivide = 75
    case keypadEnter = 76, keypadMinus = 78, keypadEquals = 81, keypad0 = 82, keypad1 = 83, keypad2 = 84
    case keypad3 = 85, keypad4 = 86, keypad5 = 87, keypad6 = 88, keypad7 = 89, keypad8 = 91, keypad9 = 92
    case f17 = 64, volumeUp = 72, volumeDown = 73, mute = 74, f18 = 79, f19 = 80, f20 = 90
    case f5 = 96, f6 = 97, f7 = 98, f3 = 99, f8 = 100, f9 = 101, f11 = 103, f13 = 105, f16 = 106
    case f14 = 107, f10 = 109, f12 = 111, f15 = 113, help = 114, home = 115, pageUp = 116
    case forwardDelete = 117, f4 = 118, end = 119, f2 = 120, pageDown = 121, f1 = 122
    case left = 123, right = 124, down = 125, up = 126

    public var modifier: Modifiers? {
        switch self {
        case .shift, .rightShift: .shift
        case .control, .rightControl: .control
        case .option, .rightOption: .option
        case .command, .rightCommand: .command
        case .function: .function
        case .capsLock: .capsLock
        default: nil
        }
    }
}
