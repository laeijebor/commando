#if canImport(UIKit)
import Combine
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// The pointer, owned by the viewer: it moves at once here and the Mac follows.
@MainActor
public final class PointerController: ObservableObject {
    private unowned let session: ControlSession
    /// Mac points on the streamed display.
    @Published public internal(set) var position: CGPoint = .zero
    @Published public internal(set) var cursor: CursorImage?
    @Published public internal(set) var isVisible = true
    /// 0.25...4; multiplies trackpad movement. Persisted by the UI.
    public var speed: Double = 1
    /// Called after a button is released, wherever the click came from.
    public var onClick: (() -> Void)?

    /// The display view shows the Mac this much larger than normal, so the pointer moves less.
    var magnification: CGFloat = 1
    /// Fires for movement made here, not for corrections from the Mac.
    let movedLocally = PassthroughSubject<CGPoint, Never>()

    private var images: [String: CursorImage] = [:]
    private var reconciler = CursorReconciler()
    private var counter = ClickCounter()
    private var heldButton: (button: PointerEvent.Button, clicks: Int)?
    private var hasPosition = false
    private var settling: DispatchWorkItem?
    private var lastMove: TimeInterval = 0

    init(session: ControlSession) { self.session = session }

    // MARK: Input

    /// Relative movement in viewer points; speed and acceleration are applied here.
    public func move(by delta: CGPoint, velocity: CGPoint = .zero) {
        let now = Self.now
        var fingerSpeed = hypot(velocity.x, velocity.y)
        if fingerSpeed == 0 {
            // Callers without a velocity: judge by the time since the previous movement.
            fingerSpeed = hypot(delta.x, delta.y) / min(0.1, max(0.004, now - lastMove))
        }
        lastMove = now
        let gain = PointerAcceleration.gain(speed: fingerSpeed) * min(4, max(0.25, speed)) * displayFactor / pow(magnification, 0.7)
        move(to: CGPoint(x: position.x + delta.x * gain, y: position.y + delta.y * gain))
    }

    public func move(to point: CGPoint) {
        let target = clamp(point)
        hasPosition = true
        if !isVisible { isVisible = true }
        guard target != position else { return }
        reconciler.moved(to: target, time: Self.now)
        position = target
        movedLocally.send(target)
        send(.move, button: heldButton?.button, clicks: heldButton?.clicks ?? 1)
    }

    /// A single click counts together with the clicks just before it, like a mouse button does.
    /// With a higher `count` it sends the whole double or triple click.
    public func click(_ button: PointerEvent.Button = .left, count: Int = 1) {
        guard count > 1 else { press(button); release(button); return }
        for clicks in 1...min(count, 3) {
            press(button, clicks: clicks)
            release(button)
        }
        counter.reset()
    }

    public func press(_ button: PointerEvent.Button = .left) {
        press(button, clicks: counter.press(button, at: position, time: Self.now))
    }

    func press(_ button: PointerEvent.Button, clicks: Int) {
        if let held = heldButton { release(held.button) }
        heldButton = (button, clicks)
        send(.down, button: button, clicks: clicks)
    }

    public func release(_ button: PointerEvent.Button = .left) {
        guard let held = heldButton, held.button == button else { return }
        heldButton = nil
        send(.up, button: button, clicks: held.clicks)
        onClick?()
    }

    /// `delta` is in Mac points.
    public func scroll(by delta: CGPoint, phase: ScrollEvent.Phase) {
        session.send(.scroll(ScrollEvent(x: position.x, y: position.y, dx: delta.x, dy: delta.y, phase: phase, modifiers: session.activeModifiers)))
    }

    /// The Mac lets go of everything itself (`releaseAll`); forget what was held.
    func letGo() {
        heldButton = nil
        counter.reset()
    }

    private func send(_ kind: PointerEvent.Kind, button: PointerEvent.Button?, clicks: Int) {
        session.send(.pointer(PointerEvent(kind: kind, x: position.x, y: position.y, button: button, clicks: clicks, modifiers: session.activeModifiers)))
    }

    // MARK: Reports from the Mac

    func report(_ state: CursorState) {
        if let image = state.image { images[image.id] = image }
        if let id = state.imageId ?? state.image?.id, let image = images[id], image != cursor { cursor = image }
        if state.visible != isVisible { isVisible = state.visible }
        let point = CGPoint(x: state.x, y: state.y)
        if !hasPosition { return adopt(point) }
        if let correction = reconciler.reported(point, time: Self.now) { return adopt(correction) }
        settling?.cancel()
        guard reconciler.pending != nil else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self, let point = self.reconciler.settle(time: Self.now) else { return }
            self.adopt(point)
        }
        settling = work
        DispatchQueue.main.asyncAfter(deadline: .now() + CursorReconciler.quiet, execute: work)
    }

    /// The streamed display changed: keep the pointer on it.
    func displayChanged(from old: DisplayState?, to new: DisplayState) {
        guard hasPosition, let old, old.width > 0, old.height > 0 else {
            if !hasPosition { position = CGPoint(x: new.width / 2, y: new.height / 2) }
            return
        }
        position = clamp(CGPoint(x: position.x * new.width / old.width, y: position.y * new.height / old.height))
    }

    private func adopt(_ point: CGPoint) {
        hasPosition = true
        let target = clamp(point)
        if target != position { position = target }
    }

    // MARK: Geometry

    /// The last column and row still belong to the display; one further is outside it.
    private func clamp(_ point: CGPoint) -> CGPoint {
        guard let display = session.display else { return point }
        return CGPoint(x: min(max(0, point.x), max(0, display.width - 1)), y: min(max(0, point.y), max(0, display.height - 1)))
    }

    /// On a display much larger than a laptop's, crossing it should not take many more swipes.
    private var displayFactor: Double {
        guard let display = session.display else { return 1 }
        return min(2.5, max(1, display.width / 1600))
    }

    private static var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
}
#endif
