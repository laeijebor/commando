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

    static func of(frame: CGRect, fullScreen: Bool, minimized: Bool, displays: [DisplayPlace], streamed: String?) -> WindowOrigin {
        let home = displays.max { DesktopGeometry.overlap($0.bounds, frame) < DesktopGeometry.overlap($1.bounds, frame) }
        guard let home, DesktopGeometry.overlap(home.bounds, frame) > 0 else {
            return WindowOrigin(display: nil, frame: frame, fullScreen: fullScreen, minimized: minimized)
        }
        return WindowOrigin(
            display: home.uuid == streamed ? nil : home.uuid,
            frame: frame.offsetBy(dx: -home.bounds.minX, dy: -home.bounds.minY),
            fullScreen: fullScreen, minimized: minimized
        )
    }

    /// Where to put the window back. A window without a display to return to, because it opened
    /// during the session or its display was unplugged, is centred on the Mac's own main one.
    func placement(displays: [DisplayPlace], home: String?, streamed: String?, canResize: Bool) -> Placement? {
        if let place = displays.first(where: { $0.uuid == display }) {
            return Placement(rule: .exact(frame.offsetBy(dx: place.bounds.minX, dy: place.bounds.minY)), canResize: canResize)
        }
        let others = displays.filter { $0.uuid != streamed }
        guard let place = others.first(where: { $0.uuid == home }) ?? others.first else { return nil }
        return Placement(rule: .centre(place.usable), canResize: canResize)
    }

    /// Plain windows first: they are instant. Minimizing animates, and each window going back to
    /// full screen moves the display to another Space, which would disturb anything after it.
    var restoreStage: Int { fullScreen ? 2 : minimized ? 1 : 0 }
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
