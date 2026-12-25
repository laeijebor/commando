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
        /// Where the helper left it: usually one place, two while it is on the move, none before
        /// it was moved at all.
        var left: [RestingPlace] = []

        func isUntouched(now: CGRect, displays: [DisplayPlace]) -> Bool {
            left.contains { $0.isUntouched(now: now, displays: displays) || $0.isBack(now: now, at: origin, displays: displays) }
        }

        enum Next: Equatable, Sendable {
            case putBack(Placement)
            /// Its display is away.
            case wait
            /// Somebody moved it after the session, which may be days ago. It is theirs now.
            case leaveAlone
        }

        /// What to do with a window that a session left behind.
        func next(now: CGRect, canResize: Bool, displays: [DisplayPlace], home: String?) -> Next {
            guard isUntouched(now: now, displays: displays) else { return .leaveAlone }
            guard case .home(let placement) = origin.wayBack(displays: displays, home: home, streamed: nil, canResize: canResize) else { return .wait }
            return .putBack(placement)
        }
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

    /// What an earlier session noted about a window that is still the same one, and still where that
    /// session left it.
    func origin(of id: CGWindowID, pid: pid_t, started: Double, now: CGRect, displays: [DisplayPlace]) -> WindowOrigin? {
        windows.first { $0.id == id && $0.pid == pid && $0.started == started && $0.isUntouched(now: now, displays: displays) }?.origin
    }

    /// Notes where a window goes, before it does, or where it ended up.
    mutating func left(_ id: CGWindowID, at places: [RestingPlace], isOnItsWay: Bool = false) {
        guard let index = windows.firstIndex(where: { $0.id == id }) else { return }
        windows[index].left = (isOnItsWay ? windows[index].left : []) + places
    }
}

/// Whether work that waits its turn at a slow app may still go ahead when the app gets to it.
final class Permit: @unchecked Sendable {
    private let lock = NSLock()
    private var isRevoked = false
    private let others: [Permit]

    /// Ends with any of the others too.
    init(needing others: Permit...) { self.others = others }

    var isValid: Bool { lock.withLock { !isRevoked } && others.allSatisfy(\.isValid) }
    func revoke() { lock.withLock { isRevoked = true } }
}

/// A journal in use. Each file has one keeper at a time: a new one takes it over, and whatever the
/// one before is still busy with can neither change it nor move windows any more.
@MainActor
final class JournalKeeper {
    private struct Holder { weak var keeper: JournalKeeper? }
    private static var holders: [URL: Holder] = [:]

    let permit = Permit()
    private(set) var journal: SessionJournal
    private let url: URL

    init(_ url: URL) {
        self.url = url
        Self.holders[url]?.keeper?.close()
        journal = SessionJournal.load(from: url)
        Self.holders[url] = Holder(keeper: self)
    }

    /// The one that has it right now.
    static func current(_ url: URL) -> JournalKeeper? { holders[url]?.keeper.flatMap { $0.permit.isValid ? $0 : nil } }
    static func isKept(_ url: URL) -> Bool { current(url) != nil }

    func update(_ change: (inout SessionJournal) -> Void) {
        guard permit.isValid else { return }
        let old = journal
        change(&journal)
        if journal != old { journal.save(to: url) }
    }

    func close() { permit.revoke() }
}

extension SessionJournal.Window {
    /// Journals from before `left` was noted still count for the rest of what they say.
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(CGWindowID.self, forKey: .id)
        pid = try values.decode(pid_t.self, forKey: .pid)
        started = try values.decode(Double.self, forKey: .started)
        origin = try values.decode(WindowOrigin.self, forKey: .origin)
        left = try values.decodeIfPresent([RestingPlace].self, forKey: .left) ?? []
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
