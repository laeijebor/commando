import CommandoControlProtocol
import CoreGraphics
import Foundation

/// Functions macOS exports without a public header. Each is looked up by name, so a macOS version
/// that drops one loses that single feature instead of the whole helper.
enum PrivateSymbols {
    static func find<Function>(_ name: String, as type: Function.Type) -> Function? {
        // RTLD_DEFAULT, a macro Swift does not import.
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else { return nil }
        return unsafeBitCast(symbol, to: type)
    }
}

/// The Dock's own switches, as System Settings uses them.
enum DockControl {
    private static let isHiding = PrivateSymbols.find("CoreDockGetAutoHideEnabled", as: (@convention(c) () -> DarwinBoolean).self)
    private static let setHiding = PrivateSymbols.find("CoreDockSetAutoHideEnabled", as: (@convention(c) (DarwinBoolean) -> Void).self)
    private static let notify = PrivateSymbols.find("CoreDockSendNotification", as: (@convention(c) (CFString, Int32) -> Void).self)

    /// Nil when this macOS offers no way to ask or to change it.
    static var hidesAutomatically: Bool? {
        guard let isHiding, setHiding != nil else { return nil }
        return isHiding().boolValue
    }

    static func setHidesAutomatically(_ hides: Bool) { setHiding?(DarwinBoolean(hides)) }

    enum View: String {
        case missionControl = "com.apple.expose.awake"
        case appExpose = "com.apple.expose.front.awake"
        case showDesktop = "com.apple.showdesktop.awake"
        case launchpad = "com.apple.launchpad.toggle"
    }

    @discardableResult
    static func show(_ view: View) -> Bool {
        guard let notify else { return false }
        notify(view.rawValue as CFString, 0)
        return true
    }
}

/// Keyboard shortcuts from System Settings, by their number in `com.apple.symbolichotkeys`.
enum SystemShortcut: Int32 {
    case nextWindow = 27, spotlight = 64, spaceLeft = 79, spaceRight = 81

    struct Keys: Equatable {
        var code: UInt16
        var flags: UInt64

        /// What to hold with the key. macOS lists Fn for the arrow keys because their events always
        /// carry it; really holding it would turn ← into Home.
        var modifiers: Modifiers {
            let modifiers = KeyMapping.modifiers(CGEventFlags(rawValue: flags))
            return KeyMapping.flags(forKey: code, []).contains(.maskSecondaryFn) ? modifiers.subtracting(.function) : modifiers
        }
    }

    private typealias Value = @convention(c) (Int32, UnsafeMutablePointer<UInt16>?, UnsafeMutablePointer<UInt16>, UnsafeMutablePointer<UInt64>) -> Int32
    private typealias Enabled = @convention(c) (Int32) -> DarwinBoolean
    private static let value = PrivateSymbols.find("CGSGetSymbolicHotKeyValue", as: Value.self)
    private static let enabled = PrivateSymbols.find("CGSIsSymbolicHotKeyEnabled", as: Enabled.self)

    /// The user's own keys, or the factory ones. The factory keys are also right when the shortcut
    /// is switched off: people do that to give ⌘Space to another launcher.
    var keys: Keys {
        guard let value = Self.value, Self.enabled?(rawValue).boolValue == true else { return factory }
        var character: UInt16 = 0, code: UInt16 = 0, flags: UInt64 = 0
        guard value(rawValue, &character, &code, &flags) == 0, code != .max else { return factory }
        return Keys(code: code, flags: flags)
    }

    private var factory: Keys {
        switch self {
        case .nextWindow: Keys(code: 50, flags: 0x100000)
        case .spotlight: Keys(code: 49, flags: 0x100000)
        case .spaceLeft: Keys(code: 123, flags: 0x840000)
        case .spaceRight: Keys(code: 124, flags: 0x840000)
        }
    }
}
