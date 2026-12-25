import CoreGraphics
import Foundation

/// Coordinate maths between the viewer, the streamed display and macOS global space (origin at
/// the main display's top left, y down, the space CGEvent and Accessibility use).
enum DesktopGeometry {
    /// The last position macOS itself gives a pointer pushed against a display's far edge. One
    /// step further belongs to the next display, and the Dock and hot corners need the true edge.
    private static let edge = 1.0 / 256

    static func globalPoint(x: Double, y: Double, in bounds: CGRect) -> CGPoint {
        CGPoint(
            x: bounds.minX + min(max(x, 0), max(bounds.width - edge, 0)),
            y: bounds.minY + min(max(y, 0), max(bounds.height - edge, 0))
        )
    }

    /// Display points for a global point, or nil when it is not on the display.
    static func displayPoint(_ point: CGPoint, in bounds: CGRect) -> CGPoint? {
        guard bounds.contains(point) else { return nil }
        return CGPoint(x: point.x - bounds.minX, y: point.y - bounds.minY)
    }

    /// The part of a display windows can use, below the menu bar and beside the Dock.
    /// `screenFrame` and `visibleFrame` are NSScreen's (y up). NSScreen lags behind a display that
    /// just changed size, but its insets stay right, so only those are taken from it.
    static func usableArea(bounds: CGRect, screenFrame: CGRect?, visibleFrame: CGRect?) -> CGRect {
        guard let screen = screenFrame, let visible = visibleFrame else { return bounds }
        let left = max(0, visible.minX - screen.minX), right = max(0, screen.maxX - visible.maxX)
        let top = max(0, screen.maxY - visible.maxY), bottom = max(0, visible.minY - screen.minY)
        let area = CGRect(x: bounds.minX + left, y: bounds.minY + top, width: bounds.width - left - right, height: bounds.height - top - bottom)
        return area.width > 0 && area.height > 0 ? area : bounds
    }

    static func isClose(_ a: CGRect, _ b: CGRect, tolerance: Double = 1.5) -> Bool {
        abs(a.minX - b.minX) <= tolerance && abs(a.minY - b.minY) <= tolerance && isClose(a.size, b.size, tolerance: tolerance)
    }

    static func isClose(_ a: CGSize, _ b: CGSize, tolerance: Double = 1.5) -> Bool {
        abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
    }

    /// How far apart two rectangles are; 0 when they touch.
    static func distance(_ a: CGRect, _ b: CGRect) -> Double {
        hypot(max(0, a.minX - b.maxX, b.minX - a.maxX), max(0, a.minY - b.maxY, b.minY - a.maxY))
    }

    static func overlap(_ a: CGRect, _ b: CGRect) -> Double {
        let shared = a.intersection(b)
        return shared.isNull ? 0 : shared.width * shared.height
    }
}
