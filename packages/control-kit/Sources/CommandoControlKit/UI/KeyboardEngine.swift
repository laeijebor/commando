import CoreGraphics
import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Turns touches on the keyboard into key events, or into pointer movement when a finger slides.
///
/// A character is typed when the finger lifts, when the next finger lands (so two thumbs can
/// overlap), or when it rests long enough to repeat. Until then the touch may still turn out to
/// be a slide, and a slide never types. Two fingers that land and slide together scroll. Free of UIKit so the rules can be tested with a fake clock.
final class KeyboardEngine {
    typealias TouchID = Int
    enum Feedback { case press, slide }

    var send: (KeyEvent) -> Void = { _ in }
    var perform: (SystemAction) -> Void = { _ in }
    var openSystemKeyboard: () -> Void = {}
    var showLayer: (KeyboardLayer) -> Void = { _ in }
    /// Points moved and points per second.
    var movePointer: (_ delta: CGPoint, _ velocity: CGPoint) -> Void = { _, _ in }
    var click: () -> Void = {}
    var scroll: (_ delta: CGPoint, _ phase: ScrollEvent.Phase) -> Void = { _, _ in }
    var feedback: (Feedback) -> Void = { _ in }
    /// Pressed keys or the slide state changed.
    var onChange: () -> Void = {}
    /// Runs the block after a delay; returns how to cancel it.
    var schedule: (TimeInterval, @escaping () -> Void) -> () -> Void = { _, _ in {} }
    var now: () -> TimeInterval = { 0 }

    /// F1 to F12 act as such, and fn gives the media keys.
    var functionKeysFirst = false

    enum Tuning {
        /// Resting this long presses the key,
        static let hold: TimeInterval = 0.24
        /// and resting this much longer starts repeating it.
        static let repeatDelay: TimeInterval = 0.2
        static let repeatInterval: TimeInterval = 0.04
        /// Thumbs roll a little while tapping; less than this is never a slide.
        static let wobble: CGFloat = 12
        /// Beyond the wobble, a slide has to last longer than a tap does; the further, the less long.
        static let tapDuration: TimeInterval = 0.16
        static let slide: CGFloat = 26
        static let flickDuration: TimeInterval = 0.1
        /// This far is a slide however quick it was.
        static let flick: CGFloat = 48
        /// While typing fast, fingers land sloppily: ask for more.
        static let typingPause: TimeInterval = 0.3
        static let typingFactor: CGFloat = 1.6
        /// Fingers landing this close together may be about to scroll.
        static let together: TimeInterval = 0.04
        static let secondFingerTap: TimeInterval = 0.3
        static let scrollStart: CGFloat = 6
    }

    private enum Role {
        /// Not decided yet: a tap, a press or a slide.
        case pending
        /// Its key is down on the Mac.
        case down(KeyEvent?)
        case modifier(MacKey)
        case pointer
        /// The second finger of a slide.
        case second(scrolling: Bool)
        case ignored
    }

    private struct Touch {
        var key: KeySpec?
        var role: Role
        var start: CGPoint
        var last: CGPoint
        var began: TimeInterval
        var moved: TimeInterval
        var cancelTimer: () -> Void = {}
    }

    let modifiers: ModifierController
    private var touches: [TouchID: Touch] = [:]
    /// Order fingers landed in.
    private var order: [TouchID] = []
    private var lastTyped: TimeInterval = -.infinity
    private(set) var isSliding = false

    init(modifiers: ModifierController) { self.modifiers = modifiers }

    /// Keys to draw pressed.
    var pressedKeys: Set<String> {
        Set(touches.values.compactMap { touch in
            switch touch.role {
            case .pending, .down, .modifier: touch.key?.id
            case .pointer, .second, .ignored: nil
            }
        })
    }

    var functionKeysActive: Bool { functionKeysFirst != modifiers.active.contains(.function) }

    // MARK: - Touches

    func began(_ id: TouchID, key: KeySpec?, at point: CGPoint) {
        let time = now()
        var touch = Touch(key: key, role: .ignored, start: point, last: point, began: time, moved: time)
        defer {
            touches[id] = touch
            order.append(id)
            onChange()
        }
        if isSliding {
            touch.role = secondFinger == nil ? .second(scrolling: false) : .ignored
            return
        }
        // The next finger settles what the previous one was doing: typing.
        if !mayScroll(with: key, at: time) { commitPending() }
        guard let key else { return }
        feedback(.press)
        switch key.action {
        case let .modifier(modifier):
            touch.role = .modifier(modifier)
            modifiers.press(modifier, at: time)
        case let .layer(layer):
            showLayer(layer)
        default:
            touch.role = .pending
            touch.cancelTimer = schedule(Tuning.hold) { [weak self] in self?.held(id) }
        }
    }

    func moved(_ id: TouchID, to point: CGPoint) {
        guard var touch = touches[id] else { return }
        let time = now()
        let delta = CGPoint(x: point.x - touch.last.x, y: point.y - touch.last.y)
        let elapsed = max(time - touch.moved, 0.001)
        touch.last = point
        if delta != .zero { touch.moved = time }
        touches[id] = touch

        switch touch.role {
        case .pending:
            guard isSlide(touch, at: time), !othersTyping(than: id) else { return slideTogether(id, at: time) }
            touch.cancelTimer()
            touches[id]?.role = .pointer
            isSliding = true
            feedback(.slide)
            onChange()
        case .pointer:
            if let second = secondFinger, case .second(scrolling: true) = touches[second]?.role {
                scroll(CGPoint(x: delta.x / 2, y: delta.y / 2), .changed)
            } else if secondFinger == nil {
                movePointer(delta, CGPoint(x: delta.x / elapsed, y: delta.y / elapsed))
            } else {
                startScrollIfMoving()
            }
        case .second(scrolling: true):
            scroll(CGPoint(x: delta.x / 2, y: delta.y / 2), .changed)
        case .second(scrolling: false):
            startScrollIfMoving()
        case .down, .modifier, .ignored:
            break
        }
    }

    func ended(_ id: TouchID) {
        if case .pending = touches[id]?.role { commitPending(before: id) }
        guard let touch = remove(id) else { return }
        switch touch.role {
        case .pending:
            commit(touch, id: nil)
        case let .down(event):
            release(event)
        case let .modifier(key):
            modifiers.release(key, at: now())
        case .pointer:
            if let second = secondFinger {
                // The finger that stays keeps steering.
                if case .second(scrolling: true) = touches[second]?.role { scroll(.zero, .ended) }
                touches[second]?.role = .pointer
            } else {
                isSliding = false
            }
        case let .second(scrolling):
            if scrolling {
                scroll(.zero, .ended)
            } else if now() - touch.began < Tuning.secondFingerTap {
                click()
            }
        case .ignored:
            break
        }
        onChange()
    }

    /// iOS took the touches away: undo what is held, type nothing.
    func cancelAll() {
        for id in order {
            guard let touch = remove(id) else { continue }
            switch touch.role {
            case let .down(event): release(event)
            case let .modifier(key): modifiers.release(key, at: .infinity)
            case .second(scrolling: true): scroll(.zero, .ended)
            default: break
            }
        }
        isSliding = false
        onChange()
    }

    /// One whole press, for VoiceOver.
    func activate(_ key: KeySpec) {
        switch key.action {
        case let .modifier(modifier):
            modifiers.press(modifier, at: now())
            modifiers.release(modifier, at: now())
        case let .layer(layer):
            showLayer(layer)
        default:
            commit(Touch(key: key, role: .pending, start: .zero, last: .zero, began: now(), moved: now()), id: nil)
        }
        onChange()
    }

    // MARK: - Deciding

    private var secondFinger: TouchID? {
        order.first { if case .second = touches[$0]?.role { true } else { false } }
    }

    private func isSlide(_ touch: Touch, at time: TimeInterval) -> Bool {
        let distance = hypot(touch.last.x - touch.start.x, touch.last.y - touch.start.y)
        let factor = time - lastTyped < Tuning.typingPause ? Tuning.typingFactor : 1
        let age = time - touch.began
        return distance >= Tuning.flick * factor
            || distance >= Tuning.slide * factor && age >= Tuning.flickDuration
            || distance >= Tuning.wobble * factor && age >= Tuning.tapDuration
    }

    /// Only a lone finger slides; modifiers may be held meanwhile.
    private func othersTyping(than id: TouchID) -> Bool {
        touches.contains { other, touch in
            guard other != id else { return false }
            switch touch.role {
            case .pending, .down: return true
            default: return false
            }
        }
    }

    /// Whether a finger landing now on `key` and the one before it may still turn out to scroll.
    private func mayScroll(with key: KeySpec?, at time: TimeInterval) -> Bool {
        switch key?.action {
        case .none, .modifier, .layer: return false
        default: break
        }
        let pending = order.filter { if case .pending = touches[$0]?.role { true } else { false } }
        guard pending.count == 1, let other = touches[pending[0]] else { return false }
        return time - other.began <= Tuning.together
    }

    /// Two undecided fingers that both went somewhere are scrolling.
    private func slideTogether(_ id: TouchID, at time: TimeInterval) {
        let pair = order.filter { if case .pending = touches[$0]?.role { true } else { false } }
        guard pair.count == 2, pair.contains(id),
              pair.allSatisfy({ id in
                  guard let touch = touches[id], time - touch.began >= Tuning.flickDuration else { return false }
                  let factor = time - lastTyped < Tuning.typingPause ? Tuning.typingFactor : 1
                  return hypot(touch.last.x - touch.start.x, touch.last.y - touch.start.y) >= Tuning.wobble * factor
              }) else { return }
        for finger in pair { touches[finger]?.cancelTimer() }
        touches[pair[0]]?.role = .pointer
        touches[pair[1]]?.role = .second(scrolling: true)
        isSliding = true
        feedback(.slide)
        scroll(.zero, .began)
        onChange()
    }

    private func startScrollIfMoving() {
        guard let second = secondFinger, let touch = touches[second],
              hypot(touch.last.x - touch.start.x, touch.last.y - touch.start.y) >= Tuning.scrollStart else { return }
        touches[second]?.role = .second(scrolling: true)
        scroll(.zero, .began)
    }

    private func held(_ id: TouchID) {
        guard let touch = touches[id], case .pending = touch.role else { return }
        // A finger still creeping along is about to slide; wait until it makes up its mind.
        let travelled = hypot(touch.last.x - touch.start.x, touch.last.y - touch.start.y)
        if travelled > 3, now() - touch.moved < 0.08 {
            touches[id]?.cancelTimer = schedule(0.08) { [weak self] in self?.held(id) }
            return
        }
        commitPending(before: id)
        commit(touch, id: id)
        onChange()
    }

    /// Types what is undecided, in the order the fingers landed.
    private func commitPending(before end: TouchID? = nil) {
        for id in order.prefix(while: { $0 != end }) {
            guard let touch = touches[id], case .pending = touch.role else { continue }
            commit(touch, id: id)
        }
    }

    // MARK: - Keys

    /// Presses the key. With an `id` the finger is still down, so the key stays down and repeats.
    private func commit(_ touch: Touch, id: TouchID?) {
        touch.cancelTimer()
        guard let key = touch.key else { return }
        lastTyped = now()
        modifiers.use()
        var event: KeyEvent?
        var again: (() -> Void)?
        switch resolve(key) {
        case let .key(code, flags):
            let down = KeyEvent(code: code.rawValue, down: true, modifiers: flags)
            event = down
            send(down)
            // Repeats follow the modifiers being held. One tapped for this key stays, as does fn, which
            // chose the key; one tapped meanwhile is for the next key.
            let kept = flags.intersection(modifiers.latched.union(.function))
            again = { [weak self] in
                guard let self else { return }
                modifiers.use()
                let current = modifiers.active.subtracting(modifiers.latched.union(.function)).union(kept)
                send(KeyEvent(code: code.rawValue, down: true, modifiers: current, isRepeat: true))
            }
        case let .action(action):
            perform(action)
            if [.volumeUp, .volumeDown, .brightnessUp, .brightnessDown].contains(action) { again = { [weak self] in self?.perform(action) } }
        case .systemKeyboard:
            openSystemKeyboard()
        case .none:
            break
        }
        guard let id else {
            release(event)
            return
        }
        touches[id]?.role = .down(event)
        if let again { startRepeating(id, after: Tuning.repeatDelay, again) }
        // The next key must not inherit a modifier meant for this one.
        modifiers.consume()
    }

    private func release(_ down: KeyEvent?) {
        if let down {
            // As pressed, without modifiers that went up meanwhile. fn may only be implied by the key.
            let flags = down.modifiers.intersection(modifiers.active.union(.function))
            send(KeyEvent(code: down.code, down: false, modifiers: flags))
        }
        modifiers.consume()
    }

    private func startRepeating(_ id: TouchID, after delay: TimeInterval, _ block: @escaping () -> Void) {
        touches[id]?.cancelTimer = schedule(delay) { [weak self] in
            guard let self, case .down = touches[id]?.role else { return }
            block()
            startRepeating(id, after: Tuning.repeatInterval, block)
        }
    }

    private enum Resolved { case key(MacKey, Modifiers), action(SystemAction), systemKeyboard, none }

    /// What a key does with fn in effect, as the keyboard's own firmware would decide it.
    private func resolve(_ key: KeySpec) -> Resolved {
        let active = modifiers.active
        switch key.action {
        case let .key(code):
            guard active.contains(.function) else { return .key(code, active) }
            let plain = active.subtracting(.function)
            switch code {
            case .left: return .key(.home, plain)
            case .right: return .key(.end, plain)
            case .up: return .key(.pageUp, plain)
            case .down: return .key(.pageDown, plain)
            case .delete: return .key(.forwardDelete, plain)
            default: return .key(code, active)
            }
        case let .media(action, code):
            return functionKeysActive ? .key(code, active.union(.function)) : .action(action)
        case let .systemKeyboard(code):
            return functionKeysActive ? .key(code, active.union(.function)) : .systemKeyboard
        case .modifier, .layer:
            return .none
        }
    }

    private func remove(_ id: TouchID) -> Touch? {
        order.removeAll { $0 == id }
        let touch = touches.removeValue(forKey: id)
        touch?.cancelTimer()
        return touch
    }
}
