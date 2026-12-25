import Foundation

/// The size of the virtual display that shows a viewport at Retina scale.
public struct DisplayGeometry: Equatable, Sendable {
    /// Mac points. Pixels are always twice this.
    public var width: Int
    public var height: Int
    public var pixelWidth: Int { width * 2 }
    public var pixelHeight: Int { height * 2 }

    /// macOS (26.7) offers no usable Retina mode under 540 points tall: 1426 × 520 is refused,
    /// 1426 × 540 accepted. Under about 800 points wide, many app windows stop fitting.
    public static let minimumWidth = 800.0
    public static let minimumHeight = 540.0
    public static let maximumPixels = 5120.0

    public init(width: Int, height: Int) { self.width = width; self.height = height }

    /// At `standard`, one display pixel lands on one viewer pixel. A viewport too small for macOS
    /// keeps its shape and gets a proportionally larger display, scaled down on the viewer.
    public static func fit(_ viewport: Viewport, textSize: TextSize) -> DisplayGeometry {
        let base = max(viewport.scale, 1) / 2 * textSize.factor
        var width = max(viewport.width, 1) * base
        var height = max(viewport.height, 1) * base
        let grow = max(1, minimumWidth / width, minimumHeight / height)
        width *= grow; height *= grow
        let shrink = min(1, maximumPixels / (2 * max(width, height)))
        width *= shrink; height *= shrink
        return DisplayGeometry(width: even(width), height: even(height))
    }

    private static func even(_ value: Double) -> Int { max(2, Int((value / 2).rounded()) * 2) }
}
