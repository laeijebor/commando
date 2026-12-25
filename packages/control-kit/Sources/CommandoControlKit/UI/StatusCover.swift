#if canImport(UIKit)
import UIKit

/// What stands in for the Mac's picture when there is none, or covers it while the Mac is locked:
/// what is going on and what to do about it.
@MainActor
final class StatusCover: UIView, UITextFieldDelegate {
    enum Content: Equatable {
        case connecting(mac: String, message: String?)
        case failed(ControlFailure, mac: String)
        case screenRecording(mac: String)
        case locked(mac: String, remembered: Bool)
    }

    var onRetry: () -> Void = {}
    var onClose: () -> Void = {}
    /// The typed password, and whether to remember it. No password means the remembered one.
    var onUnlock: (_ password: String?, _ remember: Bool) -> Void = { _, _ in }
    var onForget: () -> Void = {}

    private(set) var content: Content?
    private let theme: ControlTheme
    private let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
    private let shade = UIView()
    private let scroll = UIScrollView()
    private let stack = UIStackView()
    private let field = UITextField()
    private let remember = UISwitch()

    init(theme: ControlTheme) {
        self.theme = theme
        super.init(frame: .zero)
        accessibilityIdentifier = "control.cover"
        clipsToBounds = true
        addSubview(blur)
        addSubview(shade)
        addSubview(scroll)
        scroll.addSubview(stack)
        scroll.alwaysBounceVertical = false
        scroll.showsVerticalScrollIndicator = false
        stack.axis = .vertical
        stack.alignment = .fill
        field.isSecureTextEntry = true
        field.textContentType = .password
        field.returnKeyType = .go
        field.delegate = self
        field.font = ControlFont.text(17)
        field.textColor = theme.text
        field.tintColor = theme.accent
        field.backgroundColor = theme.background
        field.layer.cornerRadius = 10
        field.layer.cornerCurve = .continuous
        field.layer.borderWidth = 1
        field.layer.borderColor = theme.border.cgColor
        field.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 14, height: 1))
        field.leftViewMode = .always
        field.attributedPlaceholder = NSAttributedString(string: "Mac password", attributes: [.foregroundColor: theme.muted])
        field.accessibilityIdentifier = "control.unlock.password"
        field.heightAnchor.constraint(equalToConstant: 46).isActive = true
        remember.onTintColor = theme.accent
        remember.accessibilityIdentifier = "control.unlock.remember"
        remember.accessibilityLabel = "Remember on this device"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// `overPicture` lets the last picture show through.
    func show(_ next: Content?, overPicture: Bool) {
        blur.isHidden = !overPicture
        shade.backgroundColor = overPicture ? theme.background.withAlphaComponent(0.6) : theme.background
        guard next != content else { return }
        content = next
        field.text = nil
        if next == nil { endEditing(true) } else { build() }
        let alpha: CGFloat = next == nil ? 0 : 1
        isHidden = false
        UIView.animate(withDuration: 0.2, delay: 0, options: .beginFromCurrentState) { self.alpha = alpha } completion: { _ in
            self.isHidden = self.content == nil
        }
        if next != nil { UIAccessibility.post(notification: .screenChanged, argument: stack) }
    }

    // MARK: - Content

    private func build() {
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        switch content {
        case let .connecting(mac, message):
            let spinner = UIActivityIndicatorView(style: .medium)
            spinner.color = theme.accent
            spinner.startAnimating()
            let row = UIStackView(arrangedSubviews: [spinner, label("Connecting to \(mac)", .title)])
            row.spacing = 12
            row.alignment = .center
            add(row, space: 8)
            if let message { add(label(message, .message), space: 16) }
            add(buttons(primary: nil, secondary: ("Cancel", onClose)), space: 0)
        case let .failed(failure, mac):
            let (title, message, retry) = Self.words(for: failure, mac: mac)
            add(label(title, .title), space: 8)
            add(label(message, .message), space: 20)
            add(buttons(primary: (retry, onRetry), secondary: ("Close", onClose)), space: 0)
        case let .screenRecording(mac):
            add(label("Let Commando show \(mac)", .title), space: 8)
            add(label("On the Mac, open Commando's Settings, then Remote control, and choose Allow beside Screen Recording. macOS then asks you to turn on Commando Control Host.", .message), space: 20)
            add(buttons(primary: ("Try again", onRetry), secondary: ("Close", onClose)), space: 0)
        case let .locked(mac, remembered):
            add(label("\(mac) is locked", .title), space: 14)
            if remembered {
                add(buttons(primary: ("Unlock", { [weak self] in self?.onUnlock(nil, true) }), secondary: ("Forget password", onForget)), space: 0)
            } else {
                add(field, space: 10)
                let row = UIStackView(arrangedSubviews: [label("Remember on this device", .message), remember])
                row.alignment = .center
                add(row, space: 14)
                add(buttons(primary: ("Unlock", { [weak self] in self?.submit() }), secondary: nil), space: 0)
            }
        case nil:
            break
        }
        setNeedsLayout()
    }

    static func words(for failure: ControlFailure, mac: String) -> (title: String, message: String, retry: String) {
        switch failure {
        case .disabled:
            ("Remote control is off", "On \(mac), open Commando's Settings, then Remote control, and turn it on.", "Try again")
        case .unauthorized:
            ("This device isn't signed in", "Connect to \(mac) in Commando again, then come back.", "Try again")
        case let .hostUnavailable(message):
            ("The Mac's helper didn't start", message.isEmpty ? "On \(mac), open Commando's Settings and look under Remote control." : message, "Try again")
        case .takenOver:
            ("Another device took over", "One device at a time can control \(mac).", "Take it back")
        case .endedOnMac:
            ("The session was ended on \(mac)", "Its windows are back where they were.", "Connect again")
        case let .unreachable(message):
            ("Can't reach \(mac)", message.isEmpty ? "Check that it is awake and that both devices are on Tailscale or the same network." : message, "Try again")
        }
    }

    private enum TextRole { case title, message }

    private func label(_ text: String, _ role: TextRole) -> UILabel {
        let label = UILabel()
        label.text = text
        label.numberOfLines = 0
        label.font = role == .title ? ControlFont.text(21, .semibold) : ControlFont.text(15)
        label.textColor = role == .title ? theme.text : theme.textSoft
        if role == .title { label.accessibilityTraits = .header }
        return label
    }

    private func add(_ view: UIView, space: CGFloat) {
        stack.addArrangedSubview(view)
        stack.setCustomSpacing(space, after: view)
    }

    private func buttons(primary: (String, () -> Void)?, secondary: (String, () -> Void)?) -> UIStackView {
        let row = UIStackView()
        row.spacing = 10
        for (index, item) in [primary, secondary].enumerated() {
            guard let (title, action) = item else { continue }
            var configuration = index == 0 ? UIButton.Configuration.filled() : UIButton.Configuration.gray()
            configuration.baseBackgroundColor = index == 0 ? theme.accent : theme.key
            configuration.baseForegroundColor = index == 0 ? theme.accentInk : theme.text
            configuration.background.cornerRadius = 10
            configuration.contentInsets = NSDirectionalEdgeInsets(top: 11, leading: 20, bottom: 11, trailing: 20)
            var text = AttributedString(title)
            text.font = ControlFont.text(16, .semibold)
            configuration.attributedTitle = text
            let button = UIButton(configuration: configuration, primaryAction: UIAction { _ in action() })
            button.accessibilityIdentifier = index == 0 ? "control.cover.primary" : "control.cover.secondary"
            row.addArrangedSubview(button)
        }
        // Buttons keep their own width at the leading edge.
        let filler = UIView()
        filler.setContentHuggingPriority(.init(1), for: .horizontal)
        row.addArrangedSubview(filler)
        return row
    }

    private func submit() {
        guard let password = field.text, !password.isEmpty else { return }
        field.text = nil
        endEditing(true)
        onUnlock(password, remember.isOn)
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        submit()
        return false
    }

    /// Part of the bottom that the iOS keyboard covers while the password is typed.
    var coveredHeight: CGFloat = 0 { didSet { if coveredHeight != oldValue { setNeedsLayout() } } }

    override func layoutSubviews() {
        super.layoutSubviews()
        blur.frame = bounds
        shade.frame = bounds
        let visible = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, bounds.height - coveredHeight))
        scroll.frame = visible
        let width = min(visible.width - 48, 400)
        let height = stack.systemLayoutSizeFitting(CGSize(width: width, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
        stack.frame = CGRect(x: (visible.width - width) / 2, y: max(16, (visible.height - height) / 2), width: width, height: height)
        scroll.contentSize = CGSize(width: visible.width, height: height + 32)
        scroll.isScrollEnabled = height + 32 > visible.height
    }
}

/// A line over the picture: news from the Mac, or something that needs doing but not now.
@MainActor
final class NoticePill: UIView {
    private let theme: ControlTheme
    private let icon = UIImageView()
    private let label = UILabel()
    private lazy var close = ControlButton(symbol: "xmark", label: "Dismiss", identifier: "control.notice.dismiss", theme: theme, size: 12) { [weak self] in
        self?.onDismiss?()
        self?.hide()
    }
    private var onDismiss: (() -> Void)?
    private var timer: DispatchWorkItem?

    init(theme: ControlTheme) {
        self.theme = theme
        super.init(frame: .zero)
        accessibilityIdentifier = "control.notice"
        backgroundColor = theme.deck.withAlphaComponent(0.96)
        layer.cornerRadius = 12
        layer.cornerCurve = .continuous
        layer.borderWidth = 1
        layer.borderColor = theme.border.cgColor
        label.numberOfLines = 3
        label.font = ControlFont.text(14, .medium)
        label.textColor = theme.text
        icon.contentMode = .center
        icon.preferredSymbolConfiguration = ControlFont.symbol(15, .medium)
        for view in [icon, label, close] { addSubview(view) }
        alpha = 0
        isHidden = true
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Goes away by itself, unless it is persistent or the user has to `dismiss` it.
    func show(_ message: String, symbol: String, colour: UIColor, persistent: Bool = false, dismiss: (() -> Void)? = nil) {
        timer?.cancel()
        label.text = message
        icon.image = UIImage(systemName: symbol)
        icon.tintColor = colour
        onDismiss = dismiss
        close.isHidden = dismiss == nil
        isHidden = false
        superview?.setNeedsLayout()
        UIView.animate(withDuration: 0.2) { self.alpha = 1 }
        UIAccessibility.post(notification: .announcement, argument: message)
        guard dismiss == nil, !persistent else { return }
        let item = DispatchWorkItem { [weak self] in self?.hide() }
        timer = item
        DispatchQueue.main.asyncAfter(deadline: .now() + min(3 + Double(message.count) * 0.03, 8), execute: item)
    }

    func hide() {
        timer?.cancel()
        UIView.animate(withDuration: 0.2) { self.alpha = 0 } completion: { _ in if self.alpha == 0 { self.isHidden = true } }
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        let extra: CGFloat = 40 + (close.isHidden ? 14 : 44)
        let text = label.sizeThatFits(CGSize(width: size.width - extra, height: .greatestFiniteMagnitude))
        return CGSize(width: min(size.width, ceil(text.width) + extra), height: max(40, ceil(text.height) + 20))
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        icon.frame = CGRect(x: 6, y: 0, width: 32, height: bounds.height)
        close.frame = CGRect(x: bounds.width - 42, y: 0, width: 40, height: bounds.height)
        let right = close.isHidden ? bounds.width - 14 : close.frame.minX
        label.frame = CGRect(x: 40, y: 0, width: max(0, right - 40), height: bounds.height)
    }
}
#endif
