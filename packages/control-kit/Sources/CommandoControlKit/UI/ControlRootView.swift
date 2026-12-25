#if canImport(UIKit)
import UIKit

/// Lays the screen out itself, because that is where iOS reports changes of the fold: reading the
/// reserved regions in `layoutSubviews` makes UIKit call it again when they change.
@MainActor
final class ControlRootView: UIView {
    var onLayout: (ControlLayout.Environment) -> Void = { _ in }
    /// This screen folds, whether or not it is bent now.
    private(set) var hasHinge = false

    override func layoutSubviews() {
        super.layoutSubviews()
        var environment = ControlLayout.Environment(size: bounds.size)
        environment.safeArea = ControlLayout.Insets(top: safeAreaInsets.top, left: safeAreaInsets.left, bottom: safeAreaInsets.bottom, right: safeAreaInsets.right)
        #if compiler(>=6.3)
        if #available(iOS 27.1, *) {
            let divisions = reservedRegions(kind: .division, options: .includeInactive)
            hasHinge = !divisions.isEmpty
            environment.division = divisions.first(where: \.isActive).map { region in
                ControlLayout.Division(frame: region.frame, crease: region.frame.inset(by: region.margins))
            }
            environment.occlusions = reservedRegions(kind: .occlusion).filter(\.isActive).map(\.frame)
        }
        #endif
        onLayout(environment)
    }
}

/// Shade where the picture meets the hinge, so the bend reads as one.
@MainActor
final class HingeView: UIView {
    private let shade = CAGradientLayer()

    init(theme: ControlTheme) {
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        shade.colors = [UIColor.black.cgColor, theme.deck.cgColor]
        layer.addSublayer(shade)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Across for a laptop fold, where the shade starts at the crease; upright for a book fold,
    /// where it lies on the crease itself.
    var isBook = false {
        didSet {
            guard isBook != oldValue else { return }
            shade.startPoint = isBook ? CGPoint(x: 0, y: 0.5) : CGPoint(x: 0.5, y: 0)
            shade.endPoint = isBook ? CGPoint(x: 1, y: 0.5) : CGPoint(x: 0.5, y: 1)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        shade.frame = bounds
    }
}

/// The small grip that brings the hidden bar back.
@MainActor
final class DockHandle: UIControl {
    private let grip = UIView()

    init(theme: ControlTheme) {
        super.init(frame: .zero)
        grip.backgroundColor = theme.textSoft.withAlphaComponent(0.55)
        grip.layer.cornerRadius = 2.5
        grip.isUserInteractionEnabled = false
        addSubview(grip)
        isAccessibilityElement = true
        accessibilityLabel = "Show controls"
        accessibilityTraits = .button
        accessibilityIdentifier = "control.handle"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        grip.frame = CGRect(x: bounds.midX - 26, y: bounds.midY - 2.5, width: 52, height: 5)
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool { bounds.insetBy(dx: -40, dy: -4).contains(point) }

    override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        sendActions(for: .primaryActionTriggered)
        return false
    }
}
#endif
