import Foundation

/// The command line of the helper. Unknown arguments are skipped: macOS adds its own (`-psn_…`,
/// `-NSDocumentRevisionsDebugMode`), and a newer daemon may pass more than this helper knows.
struct Arguments: Equatable, Sendable {
    var options = HostOptions()
    /// Serve the session socket on this loopback port instead of dialling a daemon.
    #if DEVELOPMENT
    var loopbackPort: Int?
    #else
    var loopbackPort: Int? { nil }
    #endif
    /// Print stream timings to stderr once a second.
    var printsStats = false

    struct Invalid: Error, Equatable { var message: String }

    static func parse(_ arguments: [String]) throws -> Arguments {
        var parsed = Arguments()
        var rest = arguments[...]
        func value(of flag: String) throws -> String {
            guard let value = rest.popFirst(), !value.hasPrefix("--") else { throw Invalid(message: "\(flag) needs a value") }
            return value
        }
        func port(of flag: String) throws -> Int {
            guard let port = Int(try value(of: flag)), (1...65535).contains(port) else { throw Invalid(message: "\(flag) needs a port number") }
            return port
        }
        while let argument = rest.popFirst() {
            switch argument {
            case "--port": parsed.options.port = try port(of: argument)
            case "--token-file": parsed.options.tokenFile = try value(of: argument)
            #if DEVELOPMENT
            case "--sandbox":
                let pids = try value(of: argument).split(separator: ",").map { pid_t($0) }
                guard !pids.isEmpty, pids.allSatisfy({ ($0 ?? 0) > 0 }) else { throw Invalid(message: "--sandbox needs process ids") }
                parsed.options.sandboxPIDs = Set(pids.compactMap { $0 })
            case "--loopback": parsed.loopbackPort = try port(of: argument)
            #else
            // Skipping these like other unknown arguments would control the real Mac instead.
            case "--sandbox", "--loopback": throw Invalid(message: "\(argument) only exists in development builds")
            #endif
            case "--stats": parsed.printsStats = true
            default: break
            }
        }
        #if DEVELOPMENT
        // Loopback has no authentication, so it must never be able to control the real Mac.
        if let loopback = parsed.loopbackPort {
            guard parsed.options.isSandboxed else { throw Invalid(message: "--loopback needs --sandbox") }
            // Keeps the lock and journal files apart from a helper that serves a daemon.
            parsed.options.port = loopback
        }
        #endif
        return parsed
    }

    /// Where a daemon with default settings keeps its hook token (`server/agent-hook-token.ts`).
    /// From the user database, because whoever launches the helper chooses its environment.
    static var daemonTokenFile: String {
        let home = getpwuid(getuid()).map { String(cString: $0.pointee.pw_dir) } ?? NSHomeDirectory()
        return home + "/.commando/agent-hook-token"
    }

    /// The installed app may do things its launcher may not, so it does not take just any daemon.
    func requireDaemonToken(at expected: String = daemonTokenFile) throws {
        guard options.tokenFile == expected else { throw Invalid(message: "Refusing to start: --token-file has to be \(expected)") }
    }

    /// "Quit & Reopen" in System Settings starts the app again without its arguments, so the last
    /// daemon it was launched for is remembered.
    static func remembered(in defaults: UserDefaults = .standard) -> Arguments? {
        guard let tokenFile = defaults.string(forKey: "tokenFile"), defaults.integer(forKey: "port") > 0 else { return nil }
        return Arguments(options: HostOptions(port: defaults.integer(forKey: "port"), tokenFile: tokenFile))
    }

    func remember(in defaults: UserDefaults = .standard) {
        guard loopbackPort == nil, !options.isSandboxed else { return }
        defaults.set(options.port, forKey: "port")
        defaults.set(options.tokenFile, forKey: "tokenFile")
    }
}
