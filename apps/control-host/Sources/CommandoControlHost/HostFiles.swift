import Foundation

/// The helper's own files, next to Commando's. Each daemon port has its own set, so a test helper
/// never touches what the real one wrote.
enum HostFiles {
    static func url(_ name: String, port: Int) -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".commando", isDirectory: true)
            .appendingPathComponent("control-host-\(port)\(name)")
    }
}

/// One helper per port. The kernel drops the lock when the process ends, however it ends.
final class InstanceLock {
    private let descriptor: Int32

    /// Waits a moment, because a relaunching helper overlaps with the one it replaces.
    init?(port: Int, patience: TimeInterval = 12) {
        let url = HostFiles.url(".lock", port: port)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        descriptor = open(url.path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return nil }
        let deadline = Date(timeIntervalSinceNow: patience)
        while flock(descriptor, LOCK_EX | LOCK_NB) != 0 {
            guard Date() < deadline else { close(descriptor); return nil }
            usleep(50_000)
        }
    }

    deinit { close(descriptor) }
}
