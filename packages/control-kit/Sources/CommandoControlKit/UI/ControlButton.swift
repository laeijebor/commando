#if canImport(UIKit)
import UIKit

/// A symbol button for the bars: 44 points to touch, quiet until pressed or on.
@MainActor
final class ControlButton: UIButton {
    private let theme: ControlTheme
    private let symbolSize: CGFloat
    /// Drawn as switched on, e.g. while the panel it opened is showing.
    var isOn = false { didSet { if isOn != oldValue { setNeedsUpdateConfiguration() } } }

    init(symbol: String, label: String, identifier: String, theme: ControlTheme, size: CGFloat = 17, title: String? = nil, action: @escaping () -> Void) {
        self.theme = theme
        symbolSize = size
        super.init(frame: .zero)
        var configuration = UIButton.Configuration.plain()
        configuration.image = UIImage(systemName: symbol)
        configuration.preferredSymbolConfigurationForImage = ControlFont.symbol(size)
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8)
        configuration.imagePadding = 6
        configuration.background.cornerRadius = 9
        configuration.background.backgroundInsets = NSDirectionalEdgeInsets(top: 4, leading: 2, bottom: 4, trailing: 2)
        if let title {
            var text = AttributedString(title)
            text.font = ControlFont.text(14, .medium)
            configuration.attributedTitle = text
        }
        self.configuration = configuration
        configurationUpdateHandler = { [weak self] _ in self?.updateColours() }
        accessibilityLabel = label
        accessibilityIdentifier = identifier
        isPointerInteractionEnabled = true
        addAction(UIAction { _ in action() }, for: .primaryActionTriggered)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func setSymbol(_ name: String) { configuration?.image = UIImage(systemName: name) }

    private func updateColours() {
        configuration?.baseForegroundColor = isOn ? theme.accent : theme.textSoft
        configuration?.background.backgroundColor = isHighlighted ? theme.key : isOn ? theme.accent.withAlphaComponent(0.14) : .clear
        accessibilityTraits = isOn ? [.button, .selected] : .button
    }
}

/// Keyboard or trackpad: the switch on the hinge that turns the whole lower half.
@MainActor
final class PanelSwitch: UIControl {
    /// `hidden` shows neither side on, as when the flat phone gives everything to the Mac.
    private(set) var selection = ControlPanel.keyboard
    var onSelect: (ControlPanel) -> Void = { _ in }
    /// Names beside the symbols, where there is room.
    var showsTitles = false { didSet { if showsTitles != oldValue { invalidateIntrinsicContentSize(); setNeedsLayout() } } }

    private let theme: ControlTheme
    private let thumb = UIView()
    private let sides: [Side]

    private final class Side: UIView {
        let panel: ControlPanel
        let image = UIImageView()
        let title = UILabel()
        var onActivate: () -> Void = {}

        init(panel: ControlPanel, image: UIImage?, title: String) {
            self.panel = panel
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            self.image.image = image
            self.image.contentMode = .center
            self.title.text = title
            self.title.font = ControlFont.text(14, .semibold)
            addSubview(self.image)
            addSubview(self.title)
            isAccessibilityElement = true
            accessibilityLabel = title
            accessibilityIdentifier = "control.panel.\(panel.rawValue)"
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

        override func accessibilityActivate() -> Bool {
            onActivate()
            return true
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            let imageWidth: CGFloat = 26
            let titleWidth = title.isHidden ? 0 : ceil(title.intrinsicContentSize.width) + 6
            let x = (bounds.width - imageWidth - titleWidth) / 2
            image.frame = CGRect(x: x, y: 0, width: imageWidth, height: bounds.height)
            title.frame = CGRect(x: x + imageWidth + 6, y: 0, width: max(0, titleWidth - 6), height: bounds.height)
        }
    }

    init(theme: ControlTheme) {
        self.theme = theme
        sides = [
            Side(panel: .keyboard, image: UIImage(systemName: "keyboard", withConfiguration: ControlFont.symbol(16)), title: "Keyboard"),
            Side(panel: .trackpad, image: Self.trackpadSymbol, title: "Trackpad"),
        ]
        super.init(frame: .zero)
        backgroundColor = theme.background
        layer.cornerCurve = .continuous
        layer.cornerRadius = 11
        layer.borderWidth = 1
        layer.borderColor = theme.border.withAlphaComponent(0.7).cgColor
        thumb.backgroundColor = theme.accent
        thumb.layer.cornerCurve = .continuous
        thumb.layer.cornerRadius = 8
        thumb.isUserInteractionEnabled = false
        addSubview(thumb)
        for side in sides {
            side.onActivate = { [weak self] in self?.onSelect(side.panel) }
            addSubview(side)
        }
        addInteraction(UIPointerInteraction())
        updateColours()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: CGSize { CGSize(width: showsTitles ? 216 : 96, height: 38) }

    func select(_ panel: ControlPanel, animated: Bool) {
        guard panel != selection else { return }
        let wasHidden = selection == .hidden
        selection = panel
        if wasHidden { UIView.performWithoutAnimation { layoutThumb() } }
        guard animated, !UIAccessibility.isReduceMotionEnabled else { updateColours(); layoutThumb(); return }
        UIView.animate(withDuration: 0.24, delay: 0, usingSpringWithDamping: 0.86, initialSpringVelocity: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.layoutThumb()
            self.updateColours()
        }
    }

    private func updateColours() {
        thumb.alpha = selection == .hidden ? 0 : 1
        for side in sides {
            let on = side.panel == selection
            side.image.tintColor = on ? theme.accentInk : theme.textSoft
            side.title.textColor = on ? theme.accentInk : theme.textSoft
            side.title.isHidden = !showsTitles
            side.accessibilityTraits = on ? [.button, .selected] : .button
            side.accessibilityHint = on ? nil : "Turns the lower half into a \(side.panel.rawValue)"
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = bounds.width / CGFloat(sides.count)
        for (index, side) in sides.enumerated() {
            side.title.isHidden = !showsTitles
            side.frame = CGRect(x: CGFloat(index) * width, y: 0, width: width, height: bounds.height)
            side.setNeedsLayout()
        }
        layoutThumb()
        accessibilityElements = sides
    }

    private func layoutThumb() {
        guard let side = sides.first(where: { $0.panel == selection }) else { return }
        thumb.frame = side.frame.insetBy(dx: 3, dy: 3)
    }

    // A generous target around the switch, and it answers when the finger lands.
    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool { bounds.insetBy(dx: -4, dy: -5).contains(point) }

    override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        onSelect(touch.location(in: self).x < bounds.midX ? .keyboard : .trackpad)
        return false
    }

    /// The Mac trackpad as seen from above: a plate with its click edge.
    private static let trackpadSymbol: UIImage = {
        let size = CGSize(width: 23, height: 17)
        return UIGraphicsImageRenderer(size: size).image { _ in
            let plate = UIBezierPath(roundedRect: CGRect(x: 0.75, y: 0.75, width: size.width - 1.5, height: size.height - 1.5), cornerRadius: 3.5)
            plate.move(to: CGPoint(x: 0.75, y: 11.75))
            plate.addLine(to: CGPoint(x: size.width - 0.75, y: 11.75))
            plate.move(to: CGPoint(x: size.width / 2, y: 11.75))
            plate.addLine(to: CGPoint(x: size.width / 2, y: size.height - 0.75))
            plate.lineWidth = 1.4
            UIColor.black.setStroke()
            plate.stroke()
        }.withRenderingMode(.alwaysTemplate)
    }()
}
#endif
