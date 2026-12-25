import CoreGraphics
import Foundation

/// Where the Mac's display sits inside the view: aspect fit, zoom from 1 to 5 and panning. Exact in
/// both directions, so a tap lands on the pixel it was aimed at.
struct DisplayTransform: Equatable {
    static let maximumZoom: CGFloat = 5

    /// Mac points.
    var display: CGSize { didSet { clamp() } }
    /// Viewer points.
    var view: CGSize { didSet { clamp() } }
    /// The display's width in pixels, and the screen's pixels per point: for a sharp 1:1 picture.
    var displayPixelWidth: CGFloat = 0
    var screenScale: CGFloat = 1
    private(set) var zoom: CGFloat = 1
    /// The Mac point in the middle of the view.
    private(set) var center: CGPoint

    init(display: CGSize, view: CGSize) {
        self.display = display
        self.view = view
        center = CGPoint(x: display.width / 2, y: display.height / 2)
    }

    var isValid: Bool { display.width > 0 && display.height > 0 && view.width > 0 && view.height > 0 }

    /// Viewer points per Mac point at zoom 1.
    var fittedScale: CGFloat {
        guard isValid else { return 1 }
        let fit = min(view.width / display.width, view.height / display.height)
        // The Mac rounds its display to even sizes, which leaves the picture a fraction of a
        // percent off. Showing pixels one to one instead keeps text sharp.
        if displayPixelWidth > 0, screenScale > 0 {
            let exact = displayPixelWidth / screenScale / display.width
            if abs(exact / fit - 1) < 0.01 { return exact }
        }
        return fit
    }

    var scale: CGFloat { fittedScale * zoom }

    /// The whole display's frame in the view, larger than the view when zoomed in.
    var frame: CGRect {
        let size = CGSize(width: display.width * scale, height: display.height * scale)
        var origin = CGPoint(x: view.width / 2 - center.x * scale, y: view.height / 2 - center.y * scale)
        if zoom == 1 {
            origin.x = (origin.x * screenScale).rounded() / screenScale
            origin.y = (origin.y * screenScale).rounded() / screenScale
        }
        return CGRect(origin: origin, size: size)
    }

    func viewPoint(_ mac: CGPoint) -> CGPoint {
        let frame = frame
        return CGPoint(x: frame.minX + mac.x * scale, y: frame.minY + mac.y * scale)
    }

    func macPoint(_ point: CGPoint) -> CGPoint {
        let frame = frame
        return CGPoint(x: (point.x - frame.minX) / scale, y: (point.y - frame.minY) / scale)
    }

    // MARK: Changes

    /// Zooms so that what is under `anchor` (view points) stays under it.
    mutating func setZoom(_ next: CGFloat, around anchor: CGPoint) {
        guard isValid else { return }
        let fixed = macPoint(anchor)
        zoom = min(Self.maximumZoom, max(1, next))
        center = CGPoint(x: fixed.x + (view.width / 2 - anchor.x) / scale, y: fixed.y + (view.height / 2 - anchor.y) / scale)
        clamp()
    }

    /// Moves the picture by a distance in view points.
    mutating func pan(by delta: CGPoint) {
        center = CGPoint(x: center.x - delta.x / scale, y: center.y - delta.y / scale)
        clamp()
    }

    mutating func reset() {
        zoom = 1
        clamp()
    }

    /// Pans as little as needed for `mac` to be at least `margin` view points from the edges.
    /// Returns whether anything moved.
    @discardableResult
    mutating func reveal(_ mac: CGPoint, margin: CGFloat) -> Bool {
        guard zoom > 1 else { return false }
        let before = center
        let point = viewPoint(mac)
        let insetX = min(margin, view.width / 3), insetY = min(margin, view.height / 3)
        pan(by: CGPoint(
            x: point.x < insetX ? insetX - point.x : min(0, view.width - insetX - point.x),
            y: point.y < insetY ? insetY - point.y : min(0, view.height - insetY - point.y)))
        return center != before
    }

    /// The picture covers the view where it is larger, and is centred where it is smaller.
    private mutating func clamp() {
        guard isValid else { return }
        func limit(_ value: CGFloat, _ length: CGFloat, _ visible: CGFloat) -> CGFloat {
            visible >= length ? length / 2 : min(max(value, visible / 2), length - visible / 2)
        }
        center = CGPoint(x: limit(center.x, display.width, view.width / scale), y: limit(center.y, display.height, view.height / scale))
    }
}
