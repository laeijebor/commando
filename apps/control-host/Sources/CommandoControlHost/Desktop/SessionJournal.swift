import CoreGraphics
import Foundation

/// Everything a session must put back, on disk before anything is touched, so a helper that
/// crashes or is killed can still clean up the next time it starts.
struct SessionJournal: Codable, Equatable {
    struct Window: Codable, Equatable {
        var id: CGWindowID
        var pid: pid_t
        /// Process start time: ids are reused, and after a restart of the Mac they all are.
        var started: Double
        var origin: WindowOrigin
    }
    /// The Mac's own main display before the session.
    var home: String?
    /// The Dock was set to stay visible and must do so again.
    var showDock = false
    var windows: [Window] = []

    var isEmpty: Bool { !showDock && windows.isEmpty }

    static func url(port: Int) -> URL { HostFiles.url("-desktop.json", port: port) }

    static func load(from url: URL) -> SessionJournal {
        guard let data = try? Data(contentsOf: url), let journal = try? JSONDecoder().decode(SessionJournal.self, from: data) else { return SessionJournal() }
        return journal
    }

    func save(to url: URL) {
        if isEmpty { try? FileManager.default.removeItem(at: url); return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        do { try JSONEncoder().encode(self).write(to: url, options: .atomic) } catch {
            NSLog("Could not save %@: %@", url.lastPathComponent, error.localizedDescription)
        }
    }

    mutating func record(_ window: Window) {
        windows.removeAll { $0.id == window.id }
        windows.append(window)
    }

    /// What an earlier session noted about a window that is still the same one.
    func origin(of id: CGWindowID, pid: pid_t, started: Double) -> WindowOrigin? {
        windows.first { $0.id == id && $0.pid == pid && $0.started == started }?.origin
    }
}

enum ProcessInfoReader {
    /// Seconds since 1970, or nil when there is no such process.
    static func startTime(of pid: pid_t) -> Double? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&name, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
        let start = info.kp_proc.p_starttime
        return Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000
    }
}
