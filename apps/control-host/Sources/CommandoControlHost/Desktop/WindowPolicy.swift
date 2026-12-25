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

/// A window as the WindowServer lists it.
struct ListedWindow: Equatable, Sendable {
    var id: CGWindowID
    var pid: pid_t
    var frame: CGRect
}

/// Where windows were just before the streamed display appeared. It becomes the main display, and
/// macOS moves windows of its own accord when that happens.
struct WindowNotes: Equatable, Sendable {
    private struct Note: Equatable, Sendable { var pid: pid_t; var origin: WindowOrigin }
    private var notes: [CGWindowID: Note] = [:]

    init() {}

    init(_ windows: [ListedWindow], displays: [DisplayPlace], home: String?) {
        for window in windows {
            let origin = WindowOrigin.of(frame: window.frame, fullScreen: false, minimized: false, displays: displays, streamed: nil, home: home)
            notes[window.id] = Note(pid: window.pid, origin: origin)
        }
    }

    func origin(of id: CGWindowID, pid: pid_t, fullScreen: Bool, minimized: Bool) -> WindowOrigin? {
        guard let note = notes[id], note.pid == pid else { return nil }
        return WindowOrigin(display: note.origin.display, frame: note.origin.frame, fullScreen: fullScreen, minimized: minimized)
    }

    /// For a window that is not where it belongs while the notes are taken.
    mutating func correct(_ id: CGWindowID, to origin: WindowOrigin) { notes[id]?.origin = origin }
    mutating func forget(_ id: CGWindowID) { notes[id] = nil }
}

/// What staging needs to know about a window already on the display.
struct StagedSummary: Equatable, Sendable {
    var id: CGWindowID
    var pid: pid_t
    var frame: CGRect
    var origin: WindowOrigin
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
