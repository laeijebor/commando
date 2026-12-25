#if canImport(UIKit)
import Combine
import UIKit

/// The row between the dock and the keys, like a Touch Bar: shortcuts for every app and for the
/// one in front, and what the moment calls for.
@MainActor
final class ShortcutStrip: UIView {
    var onEdit: () -> Void = {}
    private let session: ControlSession
    private let preferences: ControlPreferences
    private let modifiers: ModifierController
    private let theme: ControlTheme
    private let scroll = UIScrollView()
    private let stack = UIStackView()
    private var shown: [ControlShortcut] = []
    private var oversizedWindow: UInt32?
    private var subscriptions: Set<AnyCancellable> = []
    private lazy var edit = ControlButton(symbol: "slider.horizontal.3", label: "Edit shortcuts", identifier: "control.shortcuts.edit", theme: theme, size: 14) { [weak self] in self?.onEdit() }

    init(session: ControlSession, preferences: ControlPreferences, modifiers: ModifierController, theme: ControlTheme) {
        self.session = session
        self.preferences = preferences
        self.modifiers = modifiers
        self.theme = theme
        super.init(frame: .zero)
        backgroundColor = theme.deck
        accessibilityIdentifier = "control.shortcuts"
        scroll.showsHorizontalScrollIndicator = false
        scroll.delaysContentTouches = false
        stack.spacing = 6
        stack.alignment = .fill
        addSubview(scroll)
        scroll.addSubview(stack)
        addSubview(edit)
        preferences.objectWillChange.merge(with: session.$apps.removeDuplicates().map { _ in }).receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.update() }.store(in: &subscriptions)
        rebuild()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private func update() {
        let active = session.apps.first(where: \.active)
        let window = session.settings.mode == .fit ? active?.windows.first { $0.focused && $0.oversized }?.id : nil
        let next = preferences.shortcuts(for: active?.bundleId)
        guard next != shown || window != oversizedWindow else { return }
        shown = next
        oversizedWindow = window
        rebuild()
    }

    private func rebuild() {
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        if let window = oversizedWindow {
            stack.addArrangedSubview(chip("Fit window", symbol: "arrow.down.right.and.arrow.up.left", label: "Fit the window to this screen", identifier: "control.fitWindow", accented: true) { [session] in
                session.send(.window(WindowRequest(verb: .fill, windowId: window)))
            })
        }
        if shown.isEmpty, oversizedWindow == nil { shown = preferences.shortcuts(for: nil) }
        for shortcut in shown {
            stack.addArrangedSubview(chip(shortcut.legend, symbol: shortcut.symbol, label: shortcut.title, identifier: "control.shortcut.\(shortcut.title)", accented: false) { [weak self] in
                self?.run(shortcut)
            })
        }
        setNeedsLayout()
    }

    private func run(_ shortcut: ControlShortcut) {
        switch shortcut.kind {
        case let .keys(code, flags):
            if let key = MacKey(rawValue: code) { session.tap(key, modifiers: flags) }
        case let .action(action):
            session.send(.action(action))
        }
        modifiers.use()
        modifiers.consume()
    }

    private func chip(_ title: String?, symbol: String, label: String, identifier: String, accented: Bool, action: @escaping () -> Void) -> UIButton {
        var configuration = UIButton.Configuration.plain()
        configuration.image = UIImage(systemName: symbol)
        configuration.preferredSymbolConfigurationForImage = ControlFont.symbol(13)
        configuration.imagePadding = 6
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 11, bottom: 0, trailing: 11)
        configuration.titleLineBreakMode = .byClipping
        if let title {
            var text = AttributedString(title)
            text.font = ControlFont.text(14, .medium)
            configuration.attributedTitle = text
        }
        configuration.background.cornerRadius = 7
        let button = UIButton(configuration: configuration)
        button.configurationUpdateHandler = { [theme] button in
            let pressed = button.isHighlighted
            button.configuration?.baseForegroundColor = pressed ? theme.accentInk : accented ? theme.accent : theme.textSoft
            button.configuration?.background.backgroundColor = pressed ? theme.accent : accented ? theme.accent.withAlphaComponent(0.16) : theme.keyQuiet
        }
        button.accessibilityLabel = label
        button.accessibilityIdentifier = identifier
        button.showsLargeContentViewer = true
        button.addAction(UIAction { [weak self] _ in
            if self?.preferences.haptics == true { UIImpactFeedbackGenerator(style: .light).impactOccurred(intensity: 0.75) }
            action()
        }, for: .primaryActionTriggered)
        return button
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        edit.frame = CGRect(x: bounds.width - 46, y: 0, width: 42, height: bounds.height)
        scroll.frame = CGRect(x: 0, y: 2, width: edit.frame.minX - 2, height: bounds.height - 7)
        let size = stack.systemLayoutSizeFitting(CGSize(width: UIView.layoutFittingCompressedSize.width, height: scroll.bounds.height))
        stack.frame = CGRect(x: 9, y: 0, width: size.width, height: scroll.bounds.height)
        scroll.contentSize = CGSize(width: size.width + 18, height: scroll.bounds.height)
    }
}
#endif
