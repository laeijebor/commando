#if canImport(UIKit)
import UIKit

/// The trackpad with two real buttons along its near edge. Holding a button while moving on the
/// pad drags, as on a laptop.
@MainActor
final class TrackpadPanel: UIView {
    let trackpad: TrackpadView
    private let session: ControlSession
    private let theme: ControlTheme
    private let plate = UIView()
    private let left: ClickZone
    private let right: ClickZone
    private let rule = UIView()
    private let split = UIView()
    private static let buttonHeight: CGFloat = 58

    init(session: ControlSession, theme: ControlTheme) {
        self.session = session
        self.theme = theme
        trackpad = TrackpadView(session: session)
        left = ClickZone(button: .left, session: session, theme: theme)
        right = ClickZone(button: .right, session: session, theme: theme)
        super.init(frame: .zero)
        isMultipleTouchEnabled = true
        plate.backgroundColor = theme.keyQuiet
        plate.layer.cornerCurve = .continuous
        plate.layer.cornerRadius = 16
        plate.layer.borderWidth = 1
        plate.layer.borderColor = theme.border.withAlphaComponent(0.8).cgColor
        plate.clipsToBounds = true
        rule.backgroundColor = theme.border.withAlphaComponent(0.8)
        split.backgroundColor = theme.border.withAlphaComponent(0.8)
        for view in [rule, split] { view.isUserInteractionEnabled = false }
        trackpad.backgroundColor = .clear
        trackpad.accessibilityIdentifier = "control.trackpad"
        addSubview(plate)
        for view in [trackpad, left, right, rule, split] { plate.addSubview(view) }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        plate.frame = bounds.insetBy(dx: 6, dy: 0).inset(by: UIEdgeInsets(top: 4, left: 0, bottom: 0, right: 0))
        let area = plate.bounds
        let buttons = min(Self.buttonHeight, area.height * 0.3)
        trackpad.frame = CGRect(x: 0, y: 0, width: area.width, height: area.height - buttons)
        // Left is the one used most.
        let middle = (area.width * 0.6).rounded()
        left.frame = CGRect(x: 0, y: trackpad.frame.maxY, width: middle, height: buttons)
        right.frame = CGRect(x: middle, y: trackpad.frame.maxY, width: area.width - middle, height: buttons)
        rule.frame = CGRect(x: 0, y: trackpad.frame.maxY, width: area.width, height: 1)
        split.frame = CGRect(x: middle, y: trackpad.frame.maxY, width: 1, height: buttons)
    }
}

/// Down while the finger is down.
@MainActor
private final class ClickZone: UIControl {
    private let button: PointerEvent.Button
    private let session: ControlSession
    private let theme: ControlTheme
    private let title = UILabel()

    init(button: PointerEvent.Button, session: ControlSession, theme: ControlTheme) {
        self.button = button
        self.session = session
        self.theme = theme
        super.init(frame: .zero)
        title.text = button == .left ? "Click" : "Right click"
        title.font = ControlFont.text(13, .medium)
        title.textAlignment = .center
        title.textColor = theme.muted
        addSubview(title)
        isAccessibilityElement = true
        accessibilityLabel = title.text
        accessibilityTraits = .button
        accessibilityIdentifier = button == .left ? "control.click.left" : "control.click.right"
        addTarget(self, action: #selector(pressed), for: .touchDown)
        addTarget(self, action: #selector(released), for: [.touchUpInside, .touchUpOutside, .touchCancel])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func accessibilityActivate() -> Bool {
        session.pointer.click(button)
        return true
    }

    @objc private func pressed() {
        backgroundColor = theme.accent.withAlphaComponent(0.85)
        title.textColor = theme.accentInk
        session.pointer.press(button)
    }

    @objc private func released() {
        session.pointer.release(button)
        UIView.animate(withDuration: 0.2) { self.backgroundColor = .clear }
        title.textColor = theme.muted
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        title.frame = bounds
    }
}
#endif
