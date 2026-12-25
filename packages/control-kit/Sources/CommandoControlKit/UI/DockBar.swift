#if canImport(UIKit)
import Combine
import UIKit

/// The bar on the hinge: the Mac's apps, Mission Control, Spotlight, and what the space below
/// it is for. On a flat phone the same bar floats over the picture until it is needed.
@MainActor
final class DockBar: UIView {
    struct Style: Equatable {
        var floats = false
        /// There is no session bar on this screen, so the menu opens from here.
        var showsMenu = false
        /// The panel below can be put away.
        var canHide = false
    }

    var onPanel: (ControlPanel) -> Void = { _ in }
    var onSystemKeyboard: () -> Void = {}
    var onMenu: () -> Void = {}
    var onHide: () -> Void = {}
    /// Any touch, so a floating dock knows it is in use.
    var onUse: () -> Void = {}
    var style = Style() { didSet { if style != oldValue { applyStyle() } } }
    let panelSwitch: PanelSwitch

    private let session: ControlSession
    private let theme: ControlTheme
    private let background = UIView()
    private let apps = FadingScrollView()
    private var appButtons: [String: AppButton] = [:]
    private var appOrder: [String] = []
    private var subscriptions: Set<AnyCancellable> = []
    private lazy var missionControl = button("rectangle.3.group", "Mission Control", "control.dock.missionControl") { [session] in session.send(.action(.missionControl)) }
    private lazy var spotlight = button("magnifyingglass", "Spotlight", "control.dock.spotlight") { [session] in session.send(.action(.spotlight)) }
    private lazy var systemKeyboard = button("mic", "iOS keyboard and dictation", "control.dock.systemKeyboard") { [weak self] in self?.onSystemKeyboard() }
    private lazy var menu = button("ellipsis.circle", "Menu", "control.dock.menu") { [weak self] in self?.onMenu() }
    private lazy var hide = button("chevron.down", "Hide the controls", "control.dock.hide") { [weak self] in self?.onHide() }

    init(session: ControlSession, theme: ControlTheme) {
        self.session = session
        self.theme = theme
        panelSwitch = PanelSwitch(theme: theme)
        super.init(frame: .zero)
        accessibilityIdentifier = "control.dock"
        background.layer.cornerCurve = .continuous
        addSubview(background)
        apps.showsHorizontalScrollIndicator = false
        apps.alwaysBounceHorizontal = false
        apps.delaysContentTouches = false
        for view in [apps, missionControl, spotlight, panelSwitch, systemKeyboard, menu, hide] { addSubview(view) }
        panelSwitch.onSelect = { [weak self] in self?.onUse(); self?.onPanel($0) }
        session.$apps.removeDuplicates().receive(on: DispatchQueue.main).sink { [weak self] in self?.show($0) }.store(in: &subscriptions)
        applyStyle()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private func button(_ symbol: String, _ label: String, _ identifier: String, action: @escaping () -> Void) -> ControlButton {
        ControlButton(symbol: symbol, label: label, identifier: identifier, theme: theme) { [weak self] in
            self?.onUse()
            action()
        }
    }

    func setSystemKeyboard(on: Bool) { systemKeyboard.isOn = on }
    func setMenu(on: Bool) { menu.isOn = on }

    private func applyStyle() {
        background.backgroundColor = style.floats ? theme.deck.withAlphaComponent(0.96) : theme.deck
        background.layer.cornerRadius = style.floats ? 15 : 0
        background.layer.borderWidth = style.floats ? 1 : 0
        background.layer.borderColor = theme.border.cgColor
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = style.floats ? 0.45 : 0
        layer.shadowRadius = 14
        layer.shadowOffset = CGSize(width: 0, height: 5)
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        background.frame = bounds
        let roomy = bounds.width >= 560
        panelSwitch.showsTitles = roomy
        missionControl.isHidden = !roomy
        spotlight.isHidden = !roomy
        menu.isHidden = !style.showsMenu
        hide.isHidden = !style.canHide

        // From the right edge inwards; the apps get what is left.
        var x = bounds.maxX - 6
        func place(_ view: UIView, width: CGFloat) {
            guard !view.isHidden else { return }
            x -= width
            view.frame = CGRect(x: x, y: 0, width: width, height: bounds.height)
        }
        place(hide, width: 40)
        place(menu, width: 42)
        place(systemKeyboard, width: 42)
        let size = panelSwitch.intrinsicContentSize
        x -= size.width + 4
        panelSwitch.frame = CGRect(x: x, y: (bounds.height - size.height) / 2, width: size.width, height: size.height)
        x -= 6
        place(spotlight, width: 42)
        place(missionControl, width: 44)
        apps.frame = CGRect(x: 6, y: 0, width: max(0, x - 10), height: bounds.height)
        layoutApps()
        layer.shadowPath = style.floats ? UIBezierPath(roundedRect: bounds, cornerRadius: 15).cgPath : nil
    }

    // MARK: - Apps

    private func show(_ list: [AppInfo]) {
        for app in list {
            let button = appButtons[app.bundleId] ?? {
                let button = AppButton(theme: theme)
                button.onTap = { [weak self] app in self?.open(app) }
                button.menuBuilder = { [weak self] app in self?.menu(for: app) }
                appButtons[app.bundleId] = button
                apps.addSubview(button)
                return button
            }()
            button.show(app, icon: session.icons[app.bundleId])
        }
        let ids = Set(list.map(\.bundleId))
        for (id, button) in appButtons where !ids.contains(id) {
            button.removeFromSuperview()
            appButtons[id] = nil
        }
        appOrder = list.map(\.bundleId)
        layoutApps()
    }

    private func layoutApps() {
        let width: CGFloat = 44
        for (index, id) in appOrder.enumerated() {
            appButtons[id]?.frame = CGRect(x: CGFloat(index) * width, y: 0, width: width, height: bounds.height)
        }
        apps.contentSize = CGSize(width: CGFloat(appOrder.count) * width, height: bounds.height)
        apps.accessibilityElements = appOrder.compactMap { appButtons[$0] }
    }

    private func open(_ app: AppInfo) {
        onUse()
        session.send(.app(AppRequest(verb: app.running ? .activate : .launch, bundleId: app.bundleId)))
    }

    private func menu(for app: AppInfo) -> UIMenu {
        onUse()
        let session = session
        guard app.running else {
            return UIMenu(title: app.name, children: [UIAction(title: "Open", image: UIImage(systemName: "arrow.up.forward.app")) { [weak self] _ in self?.open(app) }])
        }
        let windows = app.windows.map { window in
            UIAction(
                title: window.title.isEmpty ? app.name : window.title,
                image: UIImage(systemName: window.minimized ? "minus.rectangle" : "macwindow"),
                state: window.focused && app.active ? .on : .off
            ) { _ in session.send(.window(WindowRequest(verb: .activate, windowId: window.id))) }
        }
        var focused: [UIMenuElement] = []
        if let window = app.windows.first(where: \.focused) ?? app.windows.first, !window.minimized {
            focused.append(UIAction(title: "Fit window to this screen", image: UIImage(systemName: "arrow.down.right.and.arrow.up.left")) { _ in
                session.send(.window(WindowRequest(verb: .fill, windowId: window.id)))
            })
            focused.append(UIAction(title: "Close window", image: UIImage(systemName: "xmark")) { _ in
                session.send(.window(WindowRequest(verb: .close, windowId: window.id)))
            })
        }
        return UIMenu(title: app.name, children: [
            UIMenu(options: .displayInline, children: windows),
            UIMenu(options: .displayInline, children: focused),
            UIMenu(options: .displayInline, children: [
                UIAction(title: "Hide", image: UIImage(systemName: "eye.slash")) { _ in session.send(.app(AppRequest(verb: .hide, bundleId: app.bundleId))) },
                UIAction(title: "Quit", image: UIImage(systemName: "power"), attributes: .destructive) { _ in session.send(.app(AppRequest(verb: .quit, bundleId: app.bundleId))) },
            ]),
        ])
    }
}

/// Fades out at the side where there is more to see.
@MainActor
private final class FadingScrollView: UIScrollView {
    private let fade = CAGradientLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        fade.startPoint = CGPoint(x: 0, y: 0.5)
        fade.endPoint = CGPoint(x: 1, y: 0.5)
        layer.mask = fade
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let before = contentOffset.x > 1, after = contentOffset.x + bounds.width < contentSize.width - 1
        let edge = NSNumber(value: Double(min(22 / max(bounds.width, 1), 0.5)))
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        fade.frame = bounds
        fade.colors = [before ? UIColor.clear : .black, .black, .black, after ? UIColor.clear : .black].map(\.cgColor)
        fade.locations = [0, edge, NSNumber(value: 1 - edge.doubleValue), 1]
        CATransaction.commit()
    }
}

/// A Mac app: tap to go to it, long press for its windows.
@MainActor
private final class AppButton: UIButton {
    var onTap: (AppInfo) -> Void = { _ in }
    var menuBuilder: (AppInfo) -> UIMenu? = { _ in nil }
    private let theme: ControlTheme
    private let icon = UIImageView()
    private let initial = UILabel()
    private let dot = UIView()
    private var app: AppInfo?

    init(theme: ControlTheme) {
        self.theme = theme
        super.init(frame: .zero)
        icon.contentMode = .scaleAspectFit
        initial.textAlignment = .center
        initial.font = ControlFont.text(15, .semibold)
        initial.textColor = theme.textSoft
        initial.backgroundColor = theme.key
        initial.layer.cornerRadius = 8
        initial.layer.cornerCurve = .continuous
        initial.clipsToBounds = true
        dot.layer.cornerRadius = 1.5
        for view in [icon, initial, dot] {
            view.isUserInteractionEnabled = false
            addSubview(view)
        }
        isPointerInteractionEnabled = true
        addAction(UIAction { [weak self] _ in
            guard let self, let app = self.app else { return }
            self.onTap(app)
        }, for: .primaryActionTriggered)
        // Built when opened, so the windows are current.
        menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            guard let self, let app = self.app, let menu = self.menuBuilder(app) else { return done([]) }
            done(menu.children)
        }])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func show(_ app: AppInfo, icon image: UIImage?) {
        self.app = app
        icon.image = image
        icon.isHidden = image == nil
        initial.isHidden = image != nil
        initial.text = String(app.name.prefix(1))
        icon.alpha = app.running ? 1 : 0.45
        initial.alpha = icon.alpha
        dot.backgroundColor = app.active ? theme.accent : theme.muted
        dot.isHidden = !app.running
        accessibilityLabel = app.name
        accessibilityIdentifier = "control.app.\(app.bundleId)"
        accessibilityValue = app.active ? "In front" : app.running ? "Open" : "Not open"
        accessibilityHint = "Touch and hold for windows"
        setNeedsLayout()
    }

    override var isHighlighted: Bool {
        didSet {
            UIView.animate(withDuration: 0.12) { self.transform = self.isHighlighted ? CGAffineTransform(scaleX: 0.9, y: 0.9) : .identity }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let side: CGFloat = 34
        let frame = CGRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2 - 2, width: side, height: side)
        icon.frame = frame
        initial.frame = frame.insetBy(dx: 2, dy: 2)
        // The app in front gets a dash instead of a dot, readable without its colour.
        let width: CGFloat = app?.active == true ? 14 : 3
        dot.frame = CGRect(x: (bounds.width - width) / 2, y: frame.maxY + 2, width: width, height: 3)
    }
}
#endif
