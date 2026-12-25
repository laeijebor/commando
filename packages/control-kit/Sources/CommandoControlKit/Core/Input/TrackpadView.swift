#if canImport(UIKit)
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// A Mac-like trackpad: move, tap, two-finger tap, tap-and-drag, two-finger scroll with momentum,
/// pinch (reported to `onPinch`), three-finger swipes for Mission Control and Spaces.
@MainActor
public final class TrackpadView: UIView {
    public let session: ControlSession
    public var onPinch: ((_ scale: CGFloat, _ state: UIGestureRecognizer.State) -> Void)?
    public var hapticsEnabled: Bool {
        get { surface.hapticsEnabled }
        set { surface.hapticsEnabled = newValue }
    }

    /// Mac points scrolled per finger point. A little more than one, because the trackpad is
    /// smaller than what it scrolls.
    static let scrollGain: CGFloat = 1.6

    private lazy var surface = TouchSurface(view: self, style: .trackpad) { [weak self] in self?.perform($0) }

    public init(session: ControlSession) {
        self.session = session
        super.init(frame: .zero)
        isMultipleTouchEnabled = true
        isExclusiveTouch = false
        isAccessibilityElement = true
        accessibilityLabel = "Trackpad"
        accessibilityHint = "Moves the pointer on the Mac"
        accessibilityTraits = .allowsDirectInteraction
    }

    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }

    private func perform(_ output: TouchSurface.Output) {
        let pointer = session.pointer
        switch output {
        case .glide(let delta, let phase, _): pointer.scroll(by: scaled(delta), phase: phase)
        case .action(let action):
            switch action {
            case .move(let delta, let velocity): pointer.move(by: delta, velocity: velocity)
            case .click(let button, _): pointer.click(button)
            case .press(_, let clicks): pointer.press(.left, clicks: clicks)
            case .release: pointer.release()
            case .scroll(let delta, _, _, let stage): pointer.scroll(by: scaled(delta), phase: stage.scrollPhase)
            case .pinch(let scale, _, _, let stage): onPinch?(scale, stage.recognizerState)
            case .swipe(let swipe): session.send(.action(swipe.systemAction))
            case .fling, .drag, .hold, .holdEnded: break
            }
        }
    }

    private func scaled(_ delta: CGPoint) -> CGPoint { CGPoint(x: delta.x * Self.scrollGain, y: delta.y * Self.scrollGain) }

    public override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) { surface.began(touches) }
    public override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) { surface.moved(touches) }
    public override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) { surface.ended(touches) }
    public override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { surface.cancel() }

    public override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        if newWindow == nil { surface.cancel() }
    }

    /// Three fingers mean Mission Control here, not iOS undo and paste.
    public override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }
}
#endif
