#if canImport(UIKit)
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Connects a view's touches to a `TouchEngine`: timers, haptics and gliding scrolls.
@MainActor
final class TouchSurface {
    /// What the view has to carry out. Glides arrive here as scrolls with a momentum phase.
    enum Output {
        case action(TouchEngine.Action)
        case glide(by: CGPoint, phase: ScrollEvent.Phase, fingers: Int)
    }

    var hapticsEnabled = true
    var style: TouchEngine.Style {
        get { engine.style }
        set {
            guard newValue != engine.style else { return }
            cancel()
            engine.style = newValue
        }
    }

    private unowned let view: UIView
    private let perform: (Output) -> Void
    private var engine: TouchEngine
    private var ids: [ObjectIdentifier: Int] = [:]
    private var nextId = 0
    private var timer: Timer?
    private var glide: (momentum: ScrollMomentum, fingers: Int, time: TimeInterval)?
    private var link: CADisplayLink?
    private let tapFeedback = UIImpactFeedbackGenerator(style: .light)
    private let holdFeedback = UIImpactFeedbackGenerator(style: .medium)

    init(view: UIView, style: TouchEngine.Style, perform: @escaping (Output) -> Void) {
        self.view = view
        self.perform = perform
        engine = TouchEngine(style: style)
    }

    // MARK: Touches

    func began(_ touches: Set<UITouch>) {
        let caught = stopGlide()
        // The order fingers are reported in is random; the first one down leads.
        let new = touches.sorted { $0.timestamp < $1.timestamp }.map { touch -> (id: Int, point: CGPoint) in
            nextId += 1
            ids[ObjectIdentifier(touch)] = nextId
            return (nextId, touch.location(in: view))
        }
        run(engine.began(new, at: time(of: touches), caught: caught))
    }

    func moved(_ touches: Set<UITouch>) {
        let changed = touches.compactMap { touch in ids[ObjectIdentifier(touch)].map { (id: $0, point: touch.location(in: view)) } }
        run(engine.moved(changed, at: time(of: touches)))
    }

    func ended(_ touches: Set<UITouch>) {
        moved(touches)
        run(engine.ended(touches.compactMap { ids.removeValue(forKey: ObjectIdentifier($0)) }, at: time(of: touches)))
    }

    /// Lets go of everything, e.g. when the system takes the touches or the view goes away.
    func cancel() {
        ids = [:]
        run(engine.cancelled())
        stopGlide()
    }

    private func time(of touches: Set<UITouch>) -> TimeInterval {
        touches.map(\.timestamp).max() ?? ProcessInfo.processInfo.systemUptime
    }

    private func run(_ actions: [TouchEngine.Action]) {
        for action in actions {
            feedback(for: action)
            if case .fling(let velocity, _, let fingers) = action { startGlide(velocity, fingers: fingers) }
            perform(.action(action))
        }
        timer?.invalidate()
        timer = nil
        guard let deadline = engine.deadline else { return }
        let timer = Timer(timeInterval: max(0, deadline - ProcessInfo.processInfo.systemUptime), repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.run(self.engine.tick(at: max(deadline, ProcessInfo.processInfo.systemUptime)))
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func feedback(for action: TouchEngine.Action) {
        guard hapticsEnabled else { return }
        switch action {
        case .click: tapFeedback.impactOccurred(intensity: 0.7)
        case .press, .swipe: tapFeedback.impactOccurred()
        case .hold: holdFeedback.impactOccurred()
        default: break
        }
    }

    // MARK: Gliding

    private func startGlide(_ velocity: CGPoint, fingers: Int) {
        guard let momentum = ScrollMomentum(velocity: velocity) else { return }
        glide = (momentum, fingers, CACurrentMediaTime())
        perform(.glide(by: .zero, phase: .momentumBegan, fingers: fingers))
        let link = CADisplayLink(target: DisplayLinkTarget { [weak self] in self?.glideOn() }, selector: #selector(DisplayLinkTarget.fire))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    private func glideOn() {
        guard var glide else { return }
        let now = CACurrentMediaTime()
        guard let delta = glide.momentum.step(now - glide.time) else { stopGlide(); return }
        glide.time = now
        self.glide = glide
        perform(.glide(by: delta, phase: .momentumChanged, fingers: glide.fingers))
    }

    @discardableResult
    func stopGlide() -> Bool {
        guard let glide else { return false }
        self.glide = nil
        link?.invalidate()
        link = nil
        perform(.glide(by: .zero, phase: .momentumEnded, fingers: glide.fingers))
        return true
    }
}

/// CADisplayLink keeps its target alive, so the target must not be the view.
@MainActor
private final class DisplayLinkTarget: NSObject {
    private let body: () -> Void
    init(_ body: @escaping () -> Void) { self.body = body }
    @objc func fire() { body() }
}

extension TouchEngine.Swipe {
    /// The same directions as on a Mac trackpad: the content follows the fingers, so moving left
    /// brings in the space on the right.
    var systemAction: SystemAction {
        switch self {
        case .up: .missionControl
        case .down: .appExpose
        case .left: .spaceRight
        case .right: .spaceLeft
        }
    }
}

extension TouchEngine.Stage {
    var scrollPhase: ScrollEvent.Phase {
        switch self {
        case .began: .began
        case .changed: .changed
        case .ended: .ended
        }
    }
    var recognizerState: UIGestureRecognizer.State {
        switch self {
        case .began: .began
        case .changed: .changed
        case .ended: .ended
        }
    }
}
#endif
