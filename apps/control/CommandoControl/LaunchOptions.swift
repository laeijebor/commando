#if DEBUG
import CommandoControlKit
import Foundation

/// `-controlURL <url> -controlToken <token>` connects at launch, for end-to-end tests.
enum LaunchOptions {
    static var endpoint: ControlEndpoint? {
        guard let url = value(of: "-controlURL").flatMap(daemonOrigin), let token = value(of: "-controlToken") else { return nil }
        return ControlEndpoint(baseURL: url, headers: ["Authorization": "Bearer \(token)"])
    }

    // Read from the arguments themselves: UserDefaults would take a token that starts with "-"
    // for another option.
    private static func value(of option: String) -> String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: option), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }
}
#endif
