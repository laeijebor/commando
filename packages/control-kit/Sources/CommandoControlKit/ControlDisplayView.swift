#if canImport(UIKit)
import UIKit

/// How touches on the Mac's picture behave.
public enum ControlTouchMode: String, CaseIterable, Sendable {
    /// Fingers move the pointer from wherever it is, as on a trackpad.
    case trackpad
    /// Fingers touch what is under them.
    case direct
}

/// Shows the stream and the pointer, zooms and pans, and turns touches on the picture into input.
@MainActor
public final class ControlDisplayView: UIView {
    public let session: ControlSession
    public var touchMode: ControlTouchMode = .trackpad
    /// 1 shows the whole display; up to 5.
    public private(set) var zoom: CGFloat = 1
    /// Keeps a point (Mac points) visible, e.g. the caret or the pointer while zoomed in.
    public func reveal(_ point: CGPoint, animated: Bool) {}
    public func resetZoom(animated: Bool) {}

    public init(session: ControlSession) { self.session = session; super.init(frame: .zero) }
    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }
}

/// A Mac-like trackpad: move, tap, two-finger tap, tap-and-drag, two-finger scroll with momentum,
/// pinch (reported to `onPinch`), three-finger swipes for Mission Control and Spaces.
@MainActor
public final class TrackpadView: UIView {
    public let session: ControlSession
    public var onPinch: ((_ scale: CGFloat, _ state: UIGestureRecognizer.State) -> Void)?
    public init(session: ControlSession) { self.session = session; super.init(frame: .zero) }
    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }
}

/// Bluetooth and USB keyboards. The view controller forwards its presses here.
@MainActor
public final class HardwareKeyboard {
    private let session: ControlSession
    public init(session: ControlSession) { self.session = session }
    /// Returns the presses it did not use, for `super`.
    public func began(_ presses: Set<UIPress>) -> Set<UIPress> { presses }
    public func ended(_ presses: Set<UIPress>) -> Set<UIPress> { presses }
    public func cancel() {}
}
#endif
