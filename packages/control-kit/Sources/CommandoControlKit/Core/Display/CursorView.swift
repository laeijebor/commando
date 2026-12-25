#if canImport(UIKit)
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// The Mac's pointer, drawn here because it is left out of the video. Its position is its hotspot.
@MainActor
final class CursorView: UIView {
    /// At its true size the pointer gets lost when a large display is shown small, and covers what
    /// it points at when zoomed in far.
    static let sizeRange: ClosedRange<CGFloat> = 0.8...1.8

    private let picture = CALayer()
    private var image: CursorImage?
    private var scale: CGFloat = 1

    init() {
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        layer.addSublayer(picture)
        picture.contentsGravity = .resize
        picture.minificationFilter = .trilinear
        show(nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func show(_ next: CursorImage?) {
        if let next, let decoded = UIImage(data: next.png)?.cgImage {
            image = next
            picture.contents = decoded
        } else {
            image = nil
            picture.contents = Self.arrow.cgImage
        }
        layoutPicture()
    }

    /// `next` is viewer points per Mac point.
    func setScale(_ next: CGFloat) {
        let clamped = min(Self.sizeRange.upperBound, max(Self.sizeRange.lowerBound, next))
        guard clamped != scale else { return }
        scale = clamped
        layoutPicture()
    }

    private func layoutPicture() {
        let size = image.map { CGSize(width: $0.width, height: $0.height) } ?? Self.arrowSize
        let hot = image.map { CGPoint(x: $0.hotX, y: $0.hotY) } ?? Self.arrowHotspot
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        picture.frame = CGRect(x: -hot.x * scale, y: -hot.y * scale, width: size.width * scale, height: size.height * scale)
        CATransaction.commit()
    }

    // MARK: The arrow shown until the Mac sends its own

    private static let arrowSize = CGSize(width: 14, height: 20)
    private static let arrowHotspot = CGPoint(x: 1.5, y: 1.5)
    private static let arrow: UIImage = {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 4
        return UIGraphicsImageRenderer(size: arrowSize, format: format).image { _ in
            let path = UIBezierPath()
            let points: [(CGFloat, CGFloat)] = [(1.5, 1.5), (1.5, 15.5), (4.8, 12.6), (7, 17.8), (9.3, 16.8), (7.1, 11.8), (11.5, 11.5)]
            path.move(to: CGPoint(x: points[0].0, y: points[0].1))
            for point in points.dropFirst() { path.addLine(to: CGPoint(x: point.0, y: point.1)) }
            path.close()
            path.lineJoinStyle = .round
            path.lineWidth = 2
            UIColor.white.setStroke()
            path.stroke()
            UIColor.black.setFill()
            path.fill()
        }
    }()
}
#endif
