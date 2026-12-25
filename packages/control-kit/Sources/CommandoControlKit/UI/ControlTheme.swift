#if canImport(UIKit)
import UIKit

/// The control screen's colours. The embedding app sets its own; the default is Commando's.
public struct ControlTheme: Equatable, Sendable {
    /// Behind everything.
    public var background: UIColor
    /// Bars and the deck the keys sit in.
    public var deck: UIColor
    /// Letter keys and buttons.
    public var key: UIColor
    /// Modifiers, function row and arrows: a step darker than letters.
    public var keyQuiet: UIColor
    public var border: UIColor
    public var text: UIColor
    public var textSoft: UIColor
    public var muted: UIColor
    /// What is on, pressed or selected.
    public var accent: UIColor
    /// Text on `accent`.
    public var accentInk: UIColor
    public var good: UIColor
    public var warning: UIColor
    public var bad: UIColor

    public init(
        background: UIColor = UIColor(controlHex: 0x0C0A14),
        deck: UIColor = UIColor(controlHex: 0x100D1A),
        key: UIColor = UIColor(controlHex: 0x231D36),
        keyQuiet: UIColor = UIColor(controlHex: 0x191428),
        border: UIColor = UIColor(controlHex: 0x363048),
        text: UIColor = UIColor(controlHex: 0xF5F3FA),
        textSoft: UIColor = UIColor(controlHex: 0xC6C0D6),
        muted: UIColor = UIColor(controlHex: 0x8F87A6),
        accent: UIColor = UIColor(controlHex: 0xB9A3FF),
        accentInk: UIColor = UIColor(controlHex: 0x0E0A1C),
        good: UIColor = UIColor(controlHex: 0x85F4B1),
        warning: UIColor = UIColor(controlHex: 0xF3C66B),
        bad: UIColor = UIColor(controlHex: 0xFF8D89)
    ) {
        self.background = background; self.deck = deck; self.key = key; self.keyQuiet = keyQuiet; self.border = border
        self.text = text; self.textSoft = textSoft; self.muted = muted; self.accent = accent; self.accentInk = accentInk
        self.good = good; self.warning = warning; self.bad = bad
    }

    public static let commando = ControlTheme()
}

public extension UIColor {
    /// `0xRRGGBB`.
    convenience init(controlHex hex: UInt32) {
        self.init(red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

/// The type on keys and bars: San Francisco, a touch narrower where words must fit a key.
enum ControlFont {
    static func text(_ size: CGFloat, _ weight: UIFont.Weight = .regular) -> UIFont { .systemFont(ofSize: size, weight: weight) }
    static func narrow(_ size: CGFloat, _ weight: UIFont.Weight = .regular) -> UIFont { .systemFont(ofSize: size, weight: weight, width: .condensed) }
    static func digits(_ size: CGFloat, _ weight: UIFont.Weight = .medium) -> UIFont { .monospacedDigitSystemFont(ofSize: size, weight: weight) }
    static func symbol(_ size: CGFloat, _ weight: UIImage.SymbolWeight = .regular) -> UIImage.SymbolConfiguration { .init(pointSize: size, weight: weight) }
}
#endif
