import ApplicationServices
import Foundation

/// Moves windows through Accessibility and checks what came of it. Runs on the app's queue, where
/// waiting is fine.
enum WindowMover {
    /// Moves and resizes until the window is where it should be, or as close as its app allows.
    /// Returns the frame it ended up with, or nil when the window is gone or the permit ran out.
    static func place(_ window: AXNode, _ placement: Placement, natural: CGSize, app: AXNode, permit: Permit) -> CGRect? {
        // Apps in this mode (set by assistive apps) animate frame changes and end up elsewhere.
        let isEnhanced = app.bool("AXEnhancedUserInterface")
        if isEnhanced { app.set("AXEnhancedUserInterface", false) }
        defer { if isEnhanced { app.set("AXEnhancedUserInterface", true) } }

        let size = placement.size(natural: natural)
        var previous: CGRect?
        for _ in 0..<5 {
            guard permit.isValid else { return nil }
            // A window cannot grow larger than the display it is on, and an app may tie its
            // position to its size, hence the size before and after the move.
            if placement.canResize { window.set(size: size) }
            window.set(position: placement.origin(actual: size))
            if placement.canResize { window.set(size: size) }
            guard var frame = settledFrame(of: window, expecting: CGRect(origin: placement.origin(actual: size), size: size)) else { return nil }

            let origin = placement.origin(actual: frame.size)
            if !DesktopGeometry.isClose(CGRect(origin: origin, size: frame.size), frame) {
                window.set(position: origin)
                guard let moved = settledFrame(of: window, expecting: CGRect(origin: origin, size: frame.size)) else { return nil }
                frame = moved
            }
            if DesktopGeometry.isClose(frame.size, size) && DesktopGeometry.isClose(CGRect(origin: origin, size: frame.size), frame) { return frame }
            // The same answer twice: this is the app's minimum or maximum size, or its grid.
            if let previous, DesktopGeometry.isClose(previous, frame) { return frame }
            previous = frame
        }
        return previous
    }

    /// Waits for a window to stop changing. Many apps answer before they have really moved, so an
    /// unexpected frame only counts after it held still for a while.
    private static func settledFrame(of window: AXNode, expecting expected: CGRect) -> CGRect? {
        var last: CGRect?
        var still = 0
        for _ in 0..<25 {
            guard let frame = window.frame else {
                if window.isGone { return nil }
                usleep(40_000)
                continue
            }
            if DesktopGeometry.isClose(frame, expected) { return frame }
            still = frame == last ? still + 1 : 0
            if still >= 4 { return frame }
            last = frame
            usleep(30_000)
        }
        return last
    }

    /// Full screen is a Space of its own, and leaving it is animated.
    static func leaveFullScreen(_ window: AXNode) -> CGRect? {
        window.set("AXFullScreen", false)
        return waitForFullScreen(window, false)
    }

    static func enterFullScreen(_ window: AXNode) {
        window.set("AXFullScreen", true)
        _ = waitForFullScreen(window, true)
    }

    private static func waitForFullScreen(_ window: AXNode, _ wanted: Bool) -> CGRect? {
        var last: CGRect?
        for _ in 0..<50 {
            usleep(80_000)
            if window.isGone { return nil }
            guard window.bool("AXFullScreen") == wanted, let frame = window.frame else { continue }
            if frame == last { return frame }
            last = frame
        }
        return last ?? window.frame
    }

    /// macOS reports success but does nothing while a window has only just changed displays, so
    /// this keeps asking.
    @discardableResult
    static func minimize(_ window: AXNode, patience: TimeInterval) -> Bool {
        let deadline = Date(timeIntervalSinceNow: patience)
        while !window.bool(kAXMinimizedAttribute) {
            guard Date() < deadline, window.set(kAXMinimizedAttribute, true) else { return false }
            for _ in 0..<6 where !window.bool(kAXMinimizedAttribute) { usleep(80_000) }
        }
        return true
    }

    /// Returns false when the window is still there but could not be put back, or not all the way
    /// before the permit ran out.
    static func restore(_ window: AXNode, to placement: Placement, origin: WindowOrigin, app: AXNode, permit: Permit) -> Bool {
        let isDone = tryToRestore(window, to: placement, origin: origin, app: app, permit: permit)
        return counts(isDone, isLocked: ScreenLock.isLocked)
    }

    /// Behind the lock screen apps say yes and do nothing, whatever kind of window it is. It is
    /// tried again once the Mac is unlocked, which changes nothing for a window that did move.
    static func counts(_ isDone: Bool, isLocked: Bool) -> Bool { isDone && !isLocked }

    private static func tryToRestore(_ window: AXNode, to placement: Placement, origin: WindowOrigin, app: AXNode, permit: Permit) -> Bool {
        guard permit.isValid else { return false }
        let isFullScreen = window.bool("AXFullScreen")
        // The session ended before it was brought over, and its ordinary frame is not known.
        if isFullScreen, origin.fullScreen, case .exact(let target) = placement.rule, let now = window.frame, DesktopGeometry.isClose(now, target) { return true }
        if isFullScreen { _ = leaveFullScreen(window) }
        guard var frame = place(window, placement, natural: origin.frame.size, app: app, permit: permit) else { return window.isGone }
        if isFullScreen {
            // The end of the animation can still move it (see `WindowStager.stage`).
            for _ in 0..<12 {
                usleep(250_000)
                guard permit.isValid else { return false }
                guard let now = window.frame, !DesktopGeometry.isClose(now, frame) else { continue }
                frame = place(window, placement, natural: origin.frame.size, app: app, permit: permit) ?? now
            }
        }
        guard permit.isValid else { return false }
        let isMinimized = window.bool(kAXMinimizedAttribute)
        if origin.minimized {
            minimize(window, patience: 1.5)
        } else if isMinimized {
            window.set(kAXMinimizedAttribute, false)
            // Some apps ignore a new frame while minimized.
            _ = place(window, placement, natural: origin.frame.size, app: app, permit: permit)
        }
        guard permit.isValid else { return false }
        if origin.fullScreen { enterFullScreen(window) }
        return true
    }
}
