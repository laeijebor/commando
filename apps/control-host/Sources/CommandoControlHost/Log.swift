import Foundation
import os

/// What the helper did and how long it took, for `log show --predicate 'subsystem == "dev.commando.control-host"'`.
/// Never what the user typed, copied or looked at.
enum Log {
    private static let logger = Logger(subsystem: "dev.commando.control-host", category: "session")
    /// Set once at launch, by `--stats`.
    nonisolated(unsafe) static var printsToo = false

    static func note(_ message: String) {
        logger.notice("\(message, privacy: .public)")
        if printsToo { print(message) }
    }

    /// For lines only a developer watching the terminal wants.
    static func print(_ message: String) {
        FileHandle.standardError.write(Data(String(format: "%.3f %@\n", ProcessInfo.processInfo.systemUptime, message).utf8))
    }

    /// Runs `work` and notes its duration.
    static func timed<Value>(_ name: String, isolation: isolated (any Actor)? = #isolation, _ work: () async throws -> Value) async rethrows -> Value {
        let startedAt = ProcessInfo.processInfo.systemUptime
        defer { note("\(name): \(Int((ProcessInfo.processInfo.systemUptime - startedAt) * 1000)) ms") }
        return try await work()
    }
}
