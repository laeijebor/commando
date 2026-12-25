#if canImport(UIKit)
import UIKit

/// One key: a face on a slightly darker base, so it visibly goes down when pressed. It only
/// draws; the keyboard view tracks the fingers.
@MainActor
final class KeyCapView: UIView {
    struct Look: Equatable {
        var pressed = false
        var modifier = ModifierController.State.off
        /// Shift is in effect, so the upper legend is what gets typed.
        var shifted = false
        /// The function row shows F1 instead of its picture.
        var functionLegend = false
    }

    let spec: KeySpec
    var onActivate: () -> Void = {}
    private let theme: ControlTheme
    private let face = CALayer()
    private let edge = CALayer()
    private let legend = UILabel()
    private let shiftedLegend = UILabel()
    private let symbol = UIImageView()
    private var look = Look()

    init(spec: KeySpec, theme: ControlTheme) {
        self.spec = spec
        self.theme = theme
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        layer.cornerCurve = .continuous
        face.cornerCurve = .continuous
        layer.backgroundColor = UIColor.black.withAlphaComponent(0.55).cgColor
        edge.backgroundColor = UIColor.white.withAlphaComponent(0.07).cgColor
        layer.addSublayer(face)
        face.addSublayer(edge)
        for label in [legend, shiftedLegend] {
            label.adjustsFontSizeToFitWidth = true
            label.minimumScaleFactor = 0.7
            label.baselineAdjustment = .alignCenters
            addSubview(label)
        }
        symbol.contentMode = .center
        addSubview(symbol)
        legend.text = spec.legend
        shiftedLegend.text = spec.shifted
        isAccessibilityElement = true
        accessibilityLabel = spec.label
        accessibilityIdentifier = "control.key.\(spec.id)"
        accessibilityTraits = .keyboardKey
        apply(look, animated: false)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func accessibilityActivate() -> Bool {
        onActivate()
        return true
    }

    func apply(_ next: Look, animated: Bool) {
        let released = look.pressed && !next.pressed
        look = next
        accessibilityValue = switch next.modifier {
        case .off: nil
        case .held: "Held"
        case .latched: "On for the next key"
        case .locked: "Locked"
        }

        let filled = next.pressed || next.modifier == .locked || next.modifier == .held
        let base = isQuiet ? theme.keyQuiet : theme.key
        let ink: UIColor = filled ? theme.accentInk : next.modifier == .latched ? theme.accent : isQuiet ? theme.textSoft : theme.text
        // Down at once, up slowly: the fading trail shows what was typed under the thumbs.
        CATransaction.begin()
        CATransaction.setAnimationDuration(released && animated ? 0.22 : 0)
        face.backgroundColor = (filled ? theme.accent : base).cgColor
        face.borderColor = theme.accent.cgColor
        face.borderWidth = next.modifier == .latched && !filled ? 1.5 : 0
        edge.isHidden = filled
        CATransaction.commit()

        let showsFunction = next.functionLegend && !spec.legend.isEmpty && isFunctionKey
        symbol.isHidden = spec.symbol == nil || showsFunction
        legend.isHidden = isFunctionKey ? !showsFunction : spec.legend.isEmpty
        symbol.tintColor = ink
        let dim = filled ? ink.withAlphaComponent(0.55) : theme.muted
        legend.textColor = spec.shifted != nil && next.shifted ? dim : ink
        shiftedLegend.textColor = next.shifted ? ink : dim
        setNeedsLayout()
    }

    private var isFunctionKey: Bool {
        switch spec.action {
        case .media, .systemKeyboard: true
        default: false
        }
    }

    /// Everything that does not type a character.
    private var isQuiet: Bool { spec.style != .character && spec.id != "space" }

    override func layoutSubviews() {
        super.layoutSubviews()
        let radius = min(bounds.height * 0.2, 8)
        layer.cornerRadius = radius
        let travel: CGFloat = look.pressed ? 1 : 0
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        face.frame = CGRect(x: 0, y: travel, width: bounds.width, height: max(0, bounds.height - 1.5))
        face.cornerRadius = radius
        edge.frame = CGRect(x: radius * 0.7, y: 0, width: max(0, bounds.width - radius * 1.4), height: 1)
        CATransaction.commit()

        let area = face.frame
        switch spec.style {
        case .character: layoutCharacter(in: area)
        case .named: layoutNamed(in: area)
        case .small: layoutSmall(in: area)
        }
    }

    private func layoutCharacter(in area: CGRect) {
        legend.textAlignment = .center
        if spec.shifted == nil {
            legend.font = ControlFont.text(min(area.height * 0.4, 21))
            legend.frame = area
            return
        }
        // Both legends stacked, the shifted one on top, as printed on the real key.
        let size = min(area.height * 0.31, 17)
        legend.font = ControlFont.text(size)
        shiftedLegend.font = ControlFont.text(size * 0.86)
        shiftedLegend.textAlignment = .center
        let line = size * 1.2
        let top = area.midY - line
        shiftedLegend.frame = CGRect(x: area.minX, y: top - 1, width: area.width, height: line)
        legend.frame = CGRect(x: area.minX, y: top + line + 1, width: area.width, height: line)
    }

    private func layoutNamed(in area: CGRect) {
        let inset = min(7, area.width / spec.width * 0.13)
        guard !spec.legend.isEmpty, spec.symbol != nil else {
            legend.font = ControlFont.text(min(area.height * 0.32, 15), .medium)
            legend.textAlignment = .center
            legend.frame = area.insetBy(dx: 3, dy: 0)
            layoutSymbol(size: min(area.height * 0.36, 17), in: area, alignment: .center)
            return
        }
        // Symbol in the outer top corner, name in the outer bottom corner.
        // Sized by the key unit, so every name on the keyboard is set in one size.
        let word = min(max(area.width / spec.width * 0.235, 8.5), 12)
        legend.font = ControlFont.narrow(word, .medium)
        legend.textAlignment = spec.alignsRight ? .right : .left
        legend.frame = CGRect(x: area.minX + inset, y: area.maxY - inset - word * 1.1, width: area.width - 2 * inset, height: word * 1.25)
        layoutSymbol(
            size: min(area.height * 0.24, 13),
            in: CGRect(x: area.minX + inset, y: area.minY + inset - 1, width: area.width - 2 * inset, height: area.height * 0.32),
            alignment: spec.alignsRight ? .right : .left
        )
    }

    private func layoutSmall(in area: CGRect) {
        legend.textAlignment = .center
        legend.font = ControlFont.text(min(area.height * 0.4, 13), .medium)
        legend.frame = area.insetBy(dx: 2, dy: 0)
        let arrow = spec.symbol?.hasPrefix("arrowtriangle") == true
        layoutSymbol(size: arrow ? min(area.height * 0.34, 10) : min(area.height * 0.42, 15), in: area, alignment: .center)
    }

    private func layoutSymbol(size: CGFloat, in area: CGRect, alignment: UIView.ContentMode) {
        guard let name = spec.symbol else { return }
        let held = look.modifier != .off && UIImage(systemName: name + ".fill") != nil
        let image = UIImage(systemName: held ? name + ".fill" : name, withConfiguration: ControlFont.symbol(size, .regular))
        if symbol.image != image { symbol.image = image }
        symbol.contentMode = alignment
        symbol.frame = area
    }
}
#endif
