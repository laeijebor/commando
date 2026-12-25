import CommandoControlKit
import Foundation
import Security

/// A Mac running the Commando daemon, and the token that proves this device may use it.
struct Mac: Codable, Equatable, Identifiable {
    var id = UUID()
    var name: String
    /// The daemon's origin, e.g. `http://studio.tail-1a2b.ts.net:4310`.
    var baseURL: URL
    var token: String

    var endpoint: ControlEndpoint {
        ControlEndpoint(baseURL: baseURL, headers: ["Authorization": "Bearer \(token)"])
    }
}

/// The saved Macs. The whole list lives in the keychain because it carries tokens.
@MainActor
final class MacStore: ObservableObject {
    @Published private(set) var macs: [Mac]

    init() {
        macs = Keychain.read().flatMap { try? JSONDecoder().decode([Mac].self, from: $0) } ?? []
    }

    /// Pairing a known address again replaces its token instead of listing the Mac twice.
    func add(_ mac: Mac) throws {
        var updated = macs
        if let index = updated.firstIndex(where: { $0.baseURL == mac.baseURL }) {
            updated[index].name = mac.name
            updated[index].token = mac.token
        } else {
            updated.append(mac)
        }
        try save(updated)
    }

    func remove(at offsets: IndexSet) throws {
        var updated = macs
        updated.remove(atOffsets: offsets)
        try save(updated)
    }

    private func save(_ updated: [Mac]) throws {
        try Keychain.write(JSONEncoder().encode(updated))
        macs = updated
    }
}

private enum Keychain {
    struct WriteError: LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "Could not save to the keychain (\(status))." }
    }

    private static let item: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword,
        kSecAttrService: "com.commando.control",
        kSecAttrAccount: "macs",
    ]

    static func read() -> Data? {
        var result: CFTypeRef?
        let query = item.merging([kSecReturnData: true]) { $1 }
        return SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess ? result as? Data : nil
    }

    static func write(_ data: Data) throws {
        let value: [CFString: Any] = [kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var status = SecItemUpdate(item as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(item.merging(value) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw WriteError(status: status) }
    }
}
