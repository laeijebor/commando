import CommandoControlProtocol
import Foundation
import IOKit.pwr_mgt

/// Types the login password into the lock screen. The password is only ever an argument here: it
/// is not kept, logged or put into a message.
@MainActor
enum LockScreenTyper {
    static func unlock(with password: String, poster: EventPoster) async -> Notice? {
        // Anywhere but at the lock screen this would type the password into whatever is in front,
        // so it is checked again before every step.
        guard ScreenLock.isLocked else { return Notice(level: .info, code: "unlock.notLocked", message: "The Mac is not locked.") }
        var assertion: IOPMAssertionID = 0
        IOPMAssertionDeclareUserActivity("Unlocking from Commando Control" as CFString, kIOPMUserActiveLocal, &assertion)
        try? await Task.sleep(for: .milliseconds(700))
        guard ScreenLock.isLocked else { return nil }

        // The first key only dismisses a screen saver. After it, these clear a half-typed attempt.
        poster.press(MacKey.a.rawValue, flags: KeyMapping.flags(.command))
        poster.press(MacKey.delete.rawValue, flags: KeyMapping.base)
        try? await Task.sleep(for: .milliseconds(400))
        for piece in TextChunker.pieces(password) {
            guard ScreenLock.isLocked else { return nil }
            if case .characters(let characters) = piece { poster.typeCharacters(characters) }
        }
        guard ScreenLock.isLocked else { return nil }
        poster.press(MacKey.return.rawValue, flags: KeyMapping.base)

        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(200))
            if !ScreenLock.isLocked { return nil }
        }
        return Notice(level: .warning, code: "unlock.failed", message: "The Mac is still locked. Check the password and try again.")
    }
}
