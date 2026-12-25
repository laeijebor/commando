import CommandoControlProtocol
import CoreGraphics
import Foundation

enum WindowKind: String, Equatable, Sendable {
    /// A document or main window: fills the display.
    case standard
    /// Dialogs, panels and palettes: centred, keeping their size.
    case dialog
    /// Tooltips, overlays and the like: left alone.
    case ignored

    static func of(role: String?, subrole: String?, isModal: Bool, size: CGSize) -> WindowKind {
        guard role == "AXWindow" else { return .ignored }
        switch subrole {
        case "AXStandardWindow": return isModal ? .dialog : .standard
        case "AXDialog", "AXSystemDialog", "AXFloatingWindow", "AXSystemFloatingWindow": return .dialog
        // Borderless windows. Small ones are popups the app positions itself.
        default: return size.width >= 200 && size.height >= 120 ? .dialog : .ignored
        }
    }
}

/// Where a window goes, decided before moving it. The app has the last word on its size, so the
/// position is worked out again from the size it really took.
struct Placement: Equatable, Sendable {
    enum Rule: Equatable, Sendable {
        case fill(CGRect)
        /// Centred in the area, shrunk only when it does not fit.
        case centre(CGRect)
        /// Back to a remembered frame.
        case exact(CGRect)
    }
    var rule: Rule
    var canResize: Bool

    static func staged(kind: WindowKind, canResize: Bool, fill: Bool, in area: CGRect) -> Placement {
        Placement(rule: kind == .standard && canResize && fill ? .fill(area) : .centre(area), canResize: canResize)
    }

    /// The size to ask for, given the size the window would like to have.
    func size(natural: CGSize) -> CGSize {
        switch rule {
        case .fill(let area): return canResize ? area.size : natural
        case .centre(let area):
            guard canResize else { return natural }
            return CGSize(width: min(natural.width, area.width), height: min(natural.height, area.height))
        case .exact(let frame): return canResize ? frame.size : natural
        }
    }

    /// Where the window ends up if its app agrees with that size.
    func target(natural: CGSize) -> CGRect {
        let size = size(natural: natural)
        return CGRect(origin: origin(actual: size), size: size)
    }

    /// The position for the size the window ended up with. One larger than the area keeps its top
    /// left corner in sight, where the title bar and its buttons are.
    func origin(actual: CGSize) -> CGPoint {
        switch rule {
        case .fill(let area):
            return CGPoint(x: area.minX + max(0, ((area.width - actual.width) / 2).rounded(.down)), y: area.minY)
        case .centre(let area):
            return CGPoint(
                x: area.minX + max(0, ((area.width - actual.width) / 2).rounded(.down)),
                y: area.minY + max(0, ((area.height - actual.height) / 2).rounded(.down))
            )
        case .exact(let frame): return frame.origin
        }
    }
}

/// One of the Mac's displays while windows are being put back.
struct DisplayPlace: Equatable, Sendable {
    var uuid: String
    var bounds: CGRect
    var usable: CGRect
}

/// What a window was like before a session touched it. The frame is relative to its display's
/// origin, because the display itself moves in global space whenever the main display changes.
struct WindowOrigin: Codable, Equatable, Sendable {
    /// Display UUID; nil for a window that opened on the streamed display during the session.
    var display: String?
    var frame: CGRect
    var fullScreen = false
    var minimized = false

    /// `home` is the Mac's own main display.
    static func of(frame: CGRect, fullScreen: Bool, minimized: Bool, displays: [DisplayPlace], streamed: String?, home: String?) -> WindowOrigin {
        func origin(_ display: String?, at corner: CGPoint) -> WindowOrigin {
            WindowOrigin(display: display, frame: frame.offsetBy(dx: -corner.x, dy: -corner.y), fullScreen: fullScreen, minimized: minimized)
        }
        let best = displays.max { DesktopGeometry.overlap($0.bounds, frame) < DesktopGeometry.overlap($1.bounds, frame) }
        if let best, DesktopGeometry.overlap(best.bounds, frame) > 0 {
            return origin(best.uuid == streamed ? nil : best.uuid, at: best.bounds.origin)
        }
        // On no display at all: the one it belongs to is still waking up. It did not open during
        // the session, so its place is noted from the display next to it.
        let others = displays.filter { $0.uuid != streamed }
        let nearest = others.min { DesktopGeometry.distance($0.bounds, frame) < DesktopGeometry.distance($1.bounds, frame) }
        return origin(nearest?.uuid ?? home, at: nearest?.bounds.origin ?? .zero)
    }

    enum WayBack: Equatable, Sendable {
        /// Where it belongs, and the end of it.
        case home(Placement)
        /// Its display is unplugged or its lid is shut. This will do until that is back.
        case meanwhile(Placement)
        /// There is no display but the streamed one.
        case nowhere

        var placement: Placement? {
            switch self {
            case .home(let placement), .meanwhile(let placement): placement
            case .nowhere: nil
            }
        }
    }

    /// Where to put the window back. One that opened during the session goes to the middle of the
    /// Mac's own main display.
    func wayBack(displays: [DisplayPlace], home: String?, streamed: String?, canResize: Bool) -> WayBack {
        let others = displays.filter { $0.uuid != streamed }
        if let place = others.first(where: { $0.uuid == display }) {
            let target = frame.offsetBy(dx: place.bounds.minX, dy: place.bounds.minY)
            // Out of sight when it was next to a display that is gone now.
            if others.contains(where: { DesktopGeometry.overlap($0.bounds, target) > 0 }) { return .home(Placement(rule: .exact(target), canResize: canResize)) }
        }
        guard let place = others.first(where: { $0.uuid == home }) ?? others.first else { return .nowhere }
        let middle = Placement(rule: .centre(place.usable), canResize: canResize)
        return display == nil ? .home(middle) : .meanwhile(middle)
    }

    /// Plain windows first: they are instant. Minimizing animates, and each window going back to
    /// full screen moves the display to another Space, which would disturb anything after it.
    var restoreStage: Int { fullScreen ? 2 : minimized ? 1 : 0 }
}

/// Where windows were just before the streamed display appeared. It becomes the main display, and
/// macOS moves windows of its own accord when that happens.
struct WindowNotes: Equatable, Sendable {
    private struct Note: Equatable, Sendable {
        var pid: pid_t
        var origin: WindowOrigin
        var isCorrected = false
    }
    private var notes: [CGWindowID: Note] = [:]

    var isEmpty: Bool { notes.isEmpty }
    var pids: Set<pid_t> { Set(notes.values.map(\.pid)) }

    /// A note that is still there is from before an earlier switch, and nobody has moved the window
    /// since, so it is the better one.
    mutating func add(_ id: CGWindowID, pid: pid_t, origin: WindowOrigin) {
        if notes[id]?.pid != pid { notes[id] = Note(pid: pid, origin: origin) }
    }

    /// For a window the session itself has moved, or put back.
    mutating func correct(_ id: CGWindowID, pid: pid_t, to origin: WindowOrigin) { notes[id] = Note(pid: pid, origin: origin, isCorrected: true) }

    /// Somebody has moved the window: where it was is of no interest any more.
    mutating func forget(_ id: CGWindowID) { notes[id] = nil }

    /// Where a window belongs that is somewhere else now. Nil for one that is in its place, was not
    /// noted, or has nothing to do with places because it is full screen or its display is away.
    /// Nil too if it was somewhere else when it was `seen` a moment ago: then a person is moving it.
    func stray(_ window: WindowSnapshot, pid: pid_t, displays: [DisplayPlace], seen: CGRect? = nil) -> WindowOrigin? {
        if let seen, !DesktopGeometry.isClose(seen, window.frame, tolerance: 4) { return nil }
        guard let note = notes[window.id], note.pid == pid, !note.origin.fullScreen, !window.fullScreen,
              case .home(let placement) = note.origin.wayBack(displays: displays, home: nil, streamed: nil, canResize: window.canResize),
              case .exact = placement.rule, !DesktopGeometry.isClose(placement.target(natural: window.frame.size), window.frame, tolerance: 4) else { return nil }
        var origin = note.origin
        origin.minimized = window.minimized
        return origin
    }

    /// Nil for a window that was not there, or went into or out of full screen since: its frame then
    /// was a different kind of frame.
    func origin(of id: CGWindowID, pid: pid_t, fullScreen: Bool) -> WindowOrigin? {
        guard let note = notes[id], note.pid == pid, note.isCorrected || note.origin.fullScreen == fullScreen else { return nil }
        return note.origin
    }
}

/// A place the helper gave a window, to tell later whether anybody has touched it since. The frame
/// and the usable area are both relative to their display's origin.
struct RestingPlace: Codable, Equatable, Sendable {
    var frame: CGRect
    var area: CGRect
    private static let tolerance = 4.0

    init(_ frame: CGRect, on display: DisplayPlace) {
        self.frame = frame.offsetBy(dx: -display.bounds.minX, dy: -display.bounds.minY)
        area = display.usable.offsetBy(dx: -display.bounds.minX, dy: -display.bounds.minY)
    }

    /// Nil for a frame that is on none of them.
    init?(_ frame: CGRect, among displays: [DisplayPlace]) {
        guard let display = Self.display(under: frame, displays) else { return nil }
        self.init(frame, on: display)
    }

    private static func display(under frame: CGRect, _ displays: [DisplayPlace]) -> DisplayPlace? {
        let best = displays.max { DesktopGeometry.overlap($0.bounds, frame) < DesktopGeometry.overlap($1.bounds, frame) }
        return best.flatMap { DesktopGeometry.overlap($0.bounds, frame) > 0 ? $0 : nil }
    }

    /// Whether a window that is at `now` was left alone. Its display may be gone: macOS then moves
    /// it to another one, keeping its size and either its distance to the corner of the usable area
    /// or its proportions there (observed on macOS 26).
    func isUntouched(now: CGRect, displays: [DisplayPlace]) -> Bool {
        guard DesktopGeometry.isClose(now.size, frame.size, tolerance: Self.tolerance) else { return false }
        // On no display: its app has not noticed yet that the display is gone.
        guard let display = Self.display(under: now, displays) else { return true }
        // The Dock may have been hidden when macOS moved the window.
        let withoutDock = CGRect(x: display.bounds.minX, y: display.usable.minY, width: display.bounds.width, height: display.bounds.maxY - display.usable.minY)
        var places = [CGPoint(x: display.bounds.minX + frame.minX, y: display.bounds.minY + frame.minY)]
        for target in [display.usable, withoutDock] {
            places.append(CGPoint(x: target.minX + frame.minX - area.minX, y: target.minY + frame.minY - area.minY))
            places.append(CGPoint(
                x: target.minX + (target.width - frame.width) * Self.share(frame.minX - area.minX, of: area.width - frame.width),
                y: target.minY + (target.height - frame.height) * Self.share(frame.minY - area.minY, of: area.height - frame.height)
            ))
        }
        return places.contains { DesktopGeometry.isClose(CGRect(origin: $0, size: now.size), now, tolerance: Self.tolerance) }
    }

    /// Whether macOS took the window back to the display it came from when this one went away. It
    /// remembers the position there, but the window keeps the size it has. If it is too tall for
    /// that position now, it was seen both pushed up and cut off at the bottom.
    func isBack(now: CGRect, at origin: WindowOrigin, displays: [DisplayPlace]) -> Bool {
        guard let home = displays.first(where: { $0.uuid == origin.display }) else { return false }
        let position = CGPoint(x: home.bounds.minX + origin.frame.minX, y: home.bounds.minY + origin.frame.minY)
        let inside = CGPoint(
            x: max(home.usable.minX, min(position.x, home.usable.maxX - frame.width)),
            y: max(home.usable.minY, min(position.y, home.usable.maxY - frame.height))
        )
        // Down to the Dock or to the edge of the display, or less if the window cannot be that small.
        let cut = CGRect(origin: position, size: CGSize(width: frame.width, height: max(min(now.height, frame.height), min(frame.height, home.usable.maxY - position.y))))
        return [CGRect(origin: position, size: frame.size), CGRect(origin: inside, size: frame.size), cut].contains {
            DesktopGeometry.isClose($0, now, tolerance: Self.tolerance)
        }
    }

    /// A window that filled the area had no room to be anywhere else, and ends up in the middle.
    private static func share(_ offset: Double, of room: Double) -> Double { room > 0 ? offset / room : 0.5 }
}

/// What staging needs to know about a window already on the display.
struct StagedSummary: Equatable, Sendable {
    var id: CGWindowID
    var pid: pid_t
    var frame: CGRect
    var origin: WindowOrigin
}

/// Two windows sharing a full screen Space. Taking one out ends that, and nothing can bring the
/// pair back.
enum SplitView {
    /// The windows of every full screen Space with more than one, from the WindowServer's list of
    /// Spaces per display.
    static func pairs(in displays: [[String: Any]]) -> [Set<CGWindowID>] {
        displays.flatMap { $0["Spaces"] as? [[String: Any]] ?? [] }.compactMap { space in
            let tiles = (space["TileLayoutManager"] as? [String: Any])?["TileSpaces"] as? [[String: Any]] ?? []
            let windows = Set(tiles.compactMap { ($0["TileWindowID"] ?? $0["fs_wid"]) as? CGWindowID })
            return windows.count > 1 ? windows : nil
        }
    }

    /// Once per window when it comes to the front by itself. The viewer picking it gets an answer
    /// each time, but not a second one for the same tap.
    static func shouldTell(wasAsked: Bool, lastTold: Date?, now: Date) -> Bool {
        guard let lastTold else { return true }
        return wasAsked && now.timeIntervalSince(lastTold) > 3
    }

    /// Mirroring goes by this name in the viewer's menu.
    static func notice(app: String?) -> Notice {
        Notice(level: .info, code: "window.splitView", message: "\(app ?? "This window") is in Split View on your Mac, so it stays there. To see it, set Show to “The Mac's display” in the menu.")
    }
}

enum HiddenWindow {
    static func notice(app: String?) -> Notice {
        Notice(level: .info, code: "window.hidden", message: "\(app ?? "This app") has a window on your Mac that cannot be brought here, so it stays where it is. To see it, set Show to “The Mac's display” in the menu.")
    }
}

enum StagingRules {
    /// Every tab of a native tab group is a window of its own, and only the front one is listed by
    /// its app. A window that appears exactly where an unlisted staged window of the same app was
    /// is its neighbouring tab, and shares its place to go back to.
    static func tabSibling(pid: pid_t, frame: CGRect, listed: Set<CGWindowID>, staged: [StagedSummary]) -> StagedSummary? {
        staged.first { $0.pid == pid && !listed.contains($0.id) && DesktopGeometry.isClose($0.frame, frame) }
    }

    static func isOversized(_ size: CGSize, in area: CGRect) -> Bool {
        size.width > area.width + 1.5 || size.height > area.height + 1.5
    }
}
