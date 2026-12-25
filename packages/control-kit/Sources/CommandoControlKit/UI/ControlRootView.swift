#if canImport(UIKit)
import UIKit

/// Lays the screen out itself, because that is where iOS reports changes of the fold: reading the
/// reserved regions in `layoutSubviews` makes UIKit call it again when they change.
@MainActor
final class ControlRootView: UIView {
    var onLayout: (ControlLayout.Environment) -> Void = { _ in }
    /// This screen folds, whether or not it is bent now; nil before the first layout.
    private(set) var hasHinge: Bool?

    override func layoutSubviews() {
        super.layoutSubviews()
        var environment = ControlLayout.Environment(size: bounds.size)
        environment.safeArea = ControlLayout.Insets(top: safeAreaInsets.top, left: safeAreaInsets.left, bottom: safeAreaInsets.bottom, right: safeAreaInsets.right)
        var hasHinge = false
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
        self.hasHinge = hasHinge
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

/// Brings the hidden bar back and puts it away. A chevron, because a bar would read as a second
/// home indicator.
@MainActor
final class DockHandle: UIControl {
    private let chevron = UIImageView()

    var opens = true {
        didSet {
            accessibilityLabel = opens ? "Show controls" : "Hide controls"
            chevron.transform = opens ? .identity : CGAffineTransform(scaleX: 1, y: -1)
        }
    }

    init(theme: ControlTheme) {
        super.init(frame: .zero)
        chevron.image = UIImage(systemName: "chevron.compact.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 24, weight: .medium))
        chevron.tintColor = theme.textSoft
        chevron.contentMode = .center
        addSubview(chevron)
        isAccessibilityElement = true
        accessibilityLabel = "Show controls"
        accessibilityTraits = .button
        accessibilityIdentifier = "control.handle"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        // Above the middle, where the home indicator is not.
        chevron.bounds = CGRect(x: 0, y: 0, width: 60, height: 14)
        chevron.center = CGPoint(x: bounds.midX, y: min(bounds.midY, 11))
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool { bounds.insetBy(dx: -40, dy: -4).contains(point) }

    override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        sendActions(for: .primaryActionTriggered)
        return false
    }
}
#endif
