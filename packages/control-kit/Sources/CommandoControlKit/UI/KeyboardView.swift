#if canImport(UIKit)
import UIKit

/// Mac keys on glass: the whole keyboard, or the slim row above the trackpad. Tracks every
/// finger itself so two thumbs can overlap, and leaves the rules to `KeyboardEngine`.
@MainActor
final class KeyboardView: UIView {
    enum Content: Equatable {
        case keyboard(ControlLayout.KeyboardStyle)
        case row(withEditing: Bool)
    }

    var content: Content { didSet { if content != oldValue { rebuild() } } }
    let engine: KeyboardEngine
    private let theme: ControlTheme
    private let preferences: ControlPreferences
    private var page = KeyboardLayer.letters { didSet { if page != oldValue { rebuild() } } }
    private var keys: [PlacedKey] = []
    private var caps: [String: KeyCapView] = [:]
    private var laidOutSize = CGSize.zero
    private var touchIDs: [UITouch: Int] = [:]
    private var nextTouch = 0
    private let impact = UIImpactFeedbackGenerator(style: .light)
    private let selection = UISelectionFeedbackGenerator()

    init(content: Content, modifiers: ModifierController, preferences: ControlPreferences, theme: ControlTheme) {
        self.content = content
        self.theme = theme
        self.preferences = preferences
        engine = KeyboardEngine(modifiers: modifiers)
        super.init(frame: .zero)
        isMultipleTouchEnabled = true
        isExclusiveTouch = false
        engine.now = { CACurrentMediaTime() }
        engine.schedule = { delay, block in
            let item = DispatchWorkItem(block: block)
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
            return { item.cancel() }
        }
        engine.showLayer = { [weak self] layer in self?.page = layer }
        engine.feedback = { [weak self] kind in
            guard let self, preferences.haptics else { return }
            switch kind {
            case .press: impact.impactOccurred(intensity: 0.75)
            case .slide: selection.selectionChanged()
            }
        }
        engine.onChange = { [weak self] in self?.refresh() }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Modifiers or preferences changed.
    func refresh() {
        let pressed = engine.pressedKeys
        let shifted = !engine.modifiers.active.isDisjoint(with: .shift)
        for (id, cap) in caps {
            var look = KeyCapView.Look(pressed: pressed.contains(id), shifted: shifted, functionLegend: engine.functionKeysActive)
            if case let .modifier(key) = cap.spec.action, let modifier = key.modifier { look.modifier = engine.modifiers.state(of: modifier) }
            cap.apply(look, animated: true)
        }
        let alpha: CGFloat = engine.isSliding ? 0.22 : 1
        guard let first = caps.values.first, first.alpha != alpha else { return }
        UIView.animate(withDuration: 0.16, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            for cap in self.caps.values { cap.alpha = alpha }
        }
    }

    /// The keyboard is leaving the screen or losing its fingers.
    func cancelTouches() {
        touchIDs = [:]
        engine.cancelAll()
    }

    private func rebuild() {
        laidOutSize = .zero
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.size != laidOutSize, bounds.width > 0, bounds.height > 0 else { return }
        laidOutSize = bounds.size
        keys = switch content {
        case let .keyboard(style): KeyboardLayout.keys(style: style, layer: page, in: bounds)
        case let .row(withEditing): KeyboardLayout.row(withEditing: withEditing, in: bounds)
        }
        var next: [String: KeyCapView] = [:]
        for key in keys {
            let cap: KeyCapView
            if let old = caps[key.id], old.spec == key.spec {
                cap = old
            } else {
                cap = KeyCapView(spec: key.spec, theme: theme)
                cap.onActivate = { [weak self] in self?.engine.activate(key.spec) }
                // New keys must not fly in from the corner when this runs inside an animation.
                UIView.performWithoutAnimation { cap.frame = key.frame }
                addSubview(cap)
            }
            cap.frame = key.frame
            next[key.id] = cap
        }
        for (id, cap) in caps where next[id] !== cap { cap.removeFromSuperview() }
        caps = next
        accessibilityElements = keys.compactMap { next[$0.id] }
        refresh()
    }

    // MARK: - Touches

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        if newWindow == nil { cancelTouches() } else { impact.prepare() }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches.sorted(by: { $0.timestamp < $1.timestamp }) {
            nextTouch += 1
            touchIDs[touch] = nextTouch
            let point = touch.location(in: self)
            engine.began(nextTouch, key: KeyboardLayout.key(at: point, in: keys)?.spec, at: point)
        }
        impact.prepare()
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches {
            guard let id = touchIDs[touch] else { continue }
            engine.moved(id, to: touch.location(in: self))
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        for touch in touches.sorted(by: { $0.timestamp < $1.timestamp }) {
            guard let id = touchIDs.removeValue(forKey: touch) else { continue }
            engine.ended(id)
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        cancelTouches()
    }
}
#endif
