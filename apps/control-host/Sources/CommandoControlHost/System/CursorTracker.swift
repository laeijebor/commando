import AppKit
import CommandoControlProtocol
import CryptoKit

/// Watches the Mac's pointer. The viewer draws it and usually moves it too, so this only reports
/// what the viewer cannot know: moves made by the Mac or by someone in front of it, a new shape,
/// and whether it can be seen.
@MainActor
final class CursorTracker {
    var onChange: ((CursorState) -> Void)?

    /// In a sandbox the pointer belongs to whoever sits at the Mac; only its shape is reported.
    private let isSandboxed: Bool
    private var bounds = CGRect.zero
    private var timer: Timer?
    private var tick = 0
    private var lastLocation = CGPoint.zero
    private var movedAt = Date.distantPast
    /// Where the viewer last put the pointer, and when.
    private var viewer = (point: CGPoint.zero, at: Date.distantPast)
    private var shapeSeed: Int32?
    private var image: CursorImage?
    private var sentImages: Set<String> = []
    private var reported: CursorState?

    /// Changes whenever the system pointer changes shape, and costs far less than fetching it.
    private static let currentSeed: (@convention(c) () -> Int32)? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGSCurrentCursorSeed").map {
        unsafeBitCast($0, to: (@convention(c) () -> Int32).self)
    }

    /// Whether apps let the pointer show; they hide it while typing and in full-screen video.
    /// Still exported, though Swift marks it unavailable.
    private static let systemVisibility: (@convention(c) () -> UInt32)? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGCursorIsVisible").map {
        unsafeBitCast($0, to: (@convention(c) () -> UInt32).self)
    }
    private var isVisible: Bool { Self.systemVisibility?() != 0 }

    init(isSandboxed: Bool) { self.isSandboxed = isSandboxed }

    /// Reports everything again to a viewer that has just arrived.
    func start(on bounds: CGRect) {
        self.bounds = bounds
        sentImages = []
        reported = nil
        lastLocation = location
        let start = !isSandboxed && bounds.contains(lastLocation) ? lastLocation : CGPoint(x: bounds.midX, y: bounds.midY)
        viewer = (start, Date())
        updateShape()
        report(at: start, visible: true)
        guard timer == nil else { return }
        let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.poll() } }
        timer.tolerance = 0.004
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    /// The display moved or changed size.
    func update(bounds: CGRect) {
        viewer.point.x += bounds.minX - self.bounds.minX
        viewer.point.y += bounds.minY - self.bounds.minY
        self.bounds = bounds
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    /// The viewer moved the pointer to this point of the streamed display.
    func viewerMoved(to point: CGPoint) {
        viewer = (CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), Date())
        if reported?.visible == false { report(at: viewer.point, visible: true) }
    }

    private var location: CGPoint { CGEvent(source: nil)?.location ?? .zero }

    private func poll() {
        tick += 1
        // Nothing has moved for a while: looking ten times a second is enough to notice a start.
        let now = Date()
        if now.timeIntervalSince(max(movedAt, viewer.at)) > 2, tick % 6 != 0 { return }
        let shapeChanged = tick % 3 == 0 && updateShape()
        let current = isSandboxed ? viewer.point : location
        if current != lastLocation { lastLocation = current; movedAt = now }
        // While the viewer steers, what we see here is its own movement a moment ago. And until
        // the pointer moves again after that, the viewer's idea of where it is stands.
        let isViewersMove = now.timeIntervalSince(viewer.at) < 0.15 || movedAt < viewer.at
            || (abs(current.x - viewer.point.x) <= 1.5 && abs(current.y - viewer.point.y) <= 1.5)
        if !isViewersMove {
            report(at: current, visible: isVisible && bounds.contains(current))
        } else if shapeChanged || isVisible != reported?.visible {
            report(at: viewer.point, visible: isVisible)
        }
    }

    private func report(at point: CGPoint, visible: Bool) {
        var state = CursorState(
            x: min(max(point.x - bounds.minX, 0), bounds.width), y: min(max(point.y - bounds.minY, 0), bounds.height),
            visible: visible, imageId: image?.id
        )
        guard state != reported else { return }
        reported = state
        if let image, sentImages.insert(image.id).inserted { state.image = image }
        onChange?(state)
    }

    /// Returns whether the pointer looks different now.
    @discardableResult
    private func updateShape() -> Bool {
        if let seed = Self.currentSeed?() {
            guard seed != shapeSeed else { return false }
            shapeSeed = seed
        }
        guard let cursor = NSCursor.currentSystem, let latest = Self.encode(cursor), latest.id != image?.id else { return false }
        image = latest
        return true
    }

    private static func encode(_ cursor: NSCursor) -> CursorImage? {
        let size = cursor.image.size
        // Three pixels per point stays crisp on every phone, zoomed in a little.
        let pixels = (width: Int((size.width * 3).rounded(.up)), height: Int((size.height * 3).rounded(.up)))
        guard (1...1536).contains(pixels.width), (1...1536).contains(pixels.height),
              let bitmap = NSBitmapImageRep(
                  bitmapDataPlanes: nil, pixelsWide: pixels.width, pixelsHigh: pixels.height, bitsPerSample: 8, samplesPerPixel: 4,
                  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
              ), let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.imageInterpolation = .high
        cursor.image.draw(in: NSRect(x: 0, y: 0, width: pixels.width, height: pixels.height))
        NSGraphicsContext.restoreGraphicsState()
        guard let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
        let digest = SHA256.hash(data: png + Data("\(cursor.hotSpot)".utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        return CursorImage(id: digest, png: png, width: size.width, height: size.height, hotX: cursor.hotSpot.x, hotY: cursor.hotSpot.y)
    }
}
