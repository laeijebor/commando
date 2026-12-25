import CoreGraphics
import Foundation

/// Whether the Mac is locked, and locking it. Callers must not lock in sandbox mode.
enum ScreenLock {
    static var isLocked: Bool {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        return session?["CGSSessionScreenIsLocked"] as? Bool ?? false
    }

    /// The same call the Lock Screen menu item makes. It has no public equivalent: ⌃⌘Q can be
    /// remapped, and sleeping the display only locks when the user's settings say so.
    @discardableResult
    static func lock() -> Bool {
        guard let login = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY),
              let symbol = dlsym(login, "SACLockScreenImmediate") else { return false }
        typealias LockScreen = @convention(c) () -> Int32
        return unsafeBitCast(symbol, to: LockScreen.self)() == 0
    }
}
