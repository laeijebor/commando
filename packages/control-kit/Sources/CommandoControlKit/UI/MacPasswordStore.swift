#if canImport(UIKit)
import Foundation
import LocalAuthentication
import Security

/// A Mac's login password, if the user asked to remember it. It stays in this device's keychain:
/// never in backups or iCloud, and gone when the device's passcode is turned off.
enum MacPasswordStore {
    private static let service = "CommandoControl.macPassword"

    private static func query(_ mac: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: mac]
    }

    static func has(_ mac: String) -> Bool {
        var query = query(mac)
        query[kSecReturnAttributes] = true
        return SecItemCopyMatching(query as CFDictionary, nil) == errSecSuccess
    }

    /// False when the device has no passcode, and the password is then not kept.
    @discardableResult
    static func save(_ password: String, for mac: String) -> Bool {
        forget(mac)
        var item = query(mac)
        item[kSecValueData] = Data(password.utf8)
        item[kSecAttrAccessible] = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    static func forget(_ mac: String) { SecItemDelete(query(mac) as CFDictionary) }

    /// Asks for Face ID, Touch ID or the passcode first, so a phone left unlocked does not open the Mac.
    @MainActor
    static func read(_ mac: String) async -> String? {
        let context = LAContext()
        // Face ID needs a reason in the app's Info.plist; without one iOS stops the app.
        let canAsk = Bundle.main.object(forInfoDictionaryKey: "NSFaceIDUsageDescription") != nil || context.biometryType != .faceID
        if canAsk, context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) {
            guard (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock your Mac")) == true else { return nil }
        }
        var query = query(mac)
        query[kSecReturnData] = true
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
}
#endif
