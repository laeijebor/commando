#if canImport(UIKit)
import Combine
import GameController
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/// The whole remote-control screen. Hosts present it full screen, or embed it as a child.
///
/// It connects by itself once it knows how large the picture will be, and leaves the session when
/// the user closes it. `title` names the Mac until the Mac introduces itself.
@MainActor
public final class ControlViewController: UIViewController {
    public let session: ControlSession
    /// The user closed the session; the owner removes the screen.
    public var onClose: (() -> Void)?
    /// Set before presenting, or later to change colours on the spot.
    public var theme = ControlTheme.commando {
        didSet { if theme != oldValue, isViewLoaded { rebuildChrome() } }
    }
    public override var title: String? { didSet { chrome?.setFallbackName(title ?? "") } }

    private let preferences: ControlPreferences
    private let modifiers = ModifierController()
    private let transfers: TransferModel
    private let menuModel = ControlMenuModel()
    private lazy var hardwareKeyboard = HardwareKeyboard(session: session)
    private lazy var systemKeyboard = SystemKeyboard(session: session, modifiers: modifiers)
    private var displayView: ControlDisplayView!
    private var chrome: ControlChrome!
    private var menuHost: UIViewController?
    private var subscriptions: Set<AnyCancellable> = []

    private var environment: ControlLayout.Environment?
    private var layout: ControlLayout?
    private var hasHinge: Bool?
    private var hasAppeared = false
    /// The panel on a flat phone, where the Mac may have the whole screen.
    private var flatPanel = ControlPanel.hidden
    private var hardwareKeyboardAttached = false
    /// The user asked for the on-screen keys although a real keyboard is there.
    private var wantsKeysAnyway = false
    private var systemKeyboardHeight: CGFloat = 0
    private var isDockVisible = true
    private var dockTimer: DispatchWorkItem?
    private var viewportTimer: DispatchWorkItem?
    private var unlockTimer: DispatchWorkItem?
    private var startMessage: String?
    private var passwordToRemember: String?
    private var accessibilityDismissed = false
    private var wasIdleTimerDisabled = false
    private var hasStarted = false

    private static let dockDelay: TimeInterval = 4

    public convenience init(session: ControlSession) {
        self.init(session: session, preferences: ControlPreferences())
    }

    init(session: ControlSession, preferences: ControlPreferences) {
        self.session = session
        self.preferences = preferences
        transfers = TransferModel(session: session)
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }

    // MARK: - System chrome

    /// The Duo's inner screen keeps its status bar: iOS puts it in the corner around the camera and
    /// reports that corner, which the Mac must stay clear of, only while the bar is there.
    public override var prefersStatusBarHidden: Bool { hasHinge == false }
    public override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
    public override var prefersHomeIndicatorAutoHidden: Bool { true }
    /// Drags from the edges reach the Mac first; the second one is for iOS. The bottom edge matters
    /// only with keys near it; iOS cannot hide the home indicator while any edge is deferred.
    public override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
        layout?.panel == nil ? [] : .all
    }
    public override var canBecomeFirstResponder: Bool { true }

    // MARK: - Life

    public override func loadView() {
        let root = ControlRootView(frame: UIScreen.main.bounds)
        root.onLayout = { [weak self] in self?.update($0) }
        view = root
    }

    public override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        displayView = ControlDisplayView(session: session)
        displayView.accessibilityIdentifier = "control.display"
        view.addSubview(displayView)
        view.addSubview(systemKeyboard)
        systemKeyboard.onActiveChange = { [weak self] active in self?.systemKeyboardChanged(active) }
        connectModifiers()
        rebuildChrome()
        observe()
        applyPreferences()
    }

    public override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        wasIdleTimerDisabled = UIApplication.shared.isIdleTimerDisabled
        updateIdleTimer()
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        hasAppeared = true
        becomeFirstResponder()
        scheduleViewport()
        showDock()
    }

    public override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        letGo()
        UIApplication.shared.isIdleTimerDisabled = wasIdleTimerDisabled
    }

    /// Needs the size of the picture, so it waits for the first layout.
    private func start() {
        guard !hasStarted, layout != nil else { return }
        hasStarted = true
        sendViewport()
        guard session.phase == .idle else { return }
        if let stored = preferences.stream { session.settings = stored }
        session.connect()
    }

    private func close() {
        letGo()
        session.disconnect()
        onClose?()
    }

    private func reconnect() {
        startMessage = nil
        session.disconnect()
        session.connect()
    }

    /// No key or button may stay down on the Mac without a finger here to lift it.
    private func letGo() {
        chrome?.cancelTouches()
        modifiers.releaseAll()
        hardwareKeyboard.cancel()
    }

    // MARK: - Building

    private func connectModifiers() {
        modifiers.send = { [session] in session.send(.key($0)) }
        modifiers.onChange = { [weak self] in
            guard let self else { return }
            session.heldModifiers = modifiers.held
            chrome?.refreshKeys()
        }
        session.pointer.onClick = { [weak self] in
            self?.modifiers.use()
            self?.modifiers.consume()
        }
    }

    private func rebuildChrome() {
        chrome?.remove()
        menuHost?.view.removeFromSuperview()
        menuHost?.removeFromParent()
        menuHost = nil
        view.backgroundColor = theme.background
        view.tintColor = theme.accent
        let chrome = ControlChrome(session: session, preferences: preferences, modifiers: modifiers, theme: theme, in: view)
        self.chrome = chrome
        chrome.setFallbackName(title ?? "")

        chrome.sessionBar.onClose = { [weak self] in self?.close() }
        chrome.sessionBar.onMenu = { [weak self] in self?.toggleMenu() }
        chrome.sessionBar.onTransfer = { [weak self] in self?.toggleMenu(.transfer) }
        chrome.dock.onMenu = { [weak self] in self?.toggleMenu() }
        chrome.dock.onPanel = { [weak self] in self?.choose($0) }
        chrome.dock.onHide = { [weak self] in self?.hidePanel() }
        chrome.dock.onUse = { [weak self] in self?.showDock() }
        chrome.dock.onSystemKeyboard = { [weak self] in self?.toggleSystemKeyboard() }
        chrome.shortcuts.onEdit = { [weak self] in self?.toggleMenu(.shortcuts) }
        chrome.handle.addAction(UIAction { [weak self] _ in self?.toggleDock() }, for: .primaryActionTriggered)
        chrome.zoomReset.addAction(UIAction { [weak self] _ in self?.displayView.resetZoom(animated: true) }, for: .primaryActionTriggered)
        chrome.trackpad.trackpad.onPinch = { [weak self] in self?.displayView.pinch(scale: $0, state: $1) }
        for keys in [chrome.keyboard, chrome.keyRow] { connect(keys.engine) }
        chrome.cover.onRetry = { [weak self] in self?.reconnect() }
        chrome.cover.onClose = { [weak self] in self?.close() }
        chrome.cover.onUnlock = { [weak self] in self?.unlock($0, remember: $1) }
        chrome.cover.onForget = { [weak self] in
            guard let self else { return }
            MacPasswordStore.forget(macKey)
            updateStatus()
        }
        displayView.onZoomChange = { [weak self] zoom in self?.chrome.showZoom(zoom) }
        transfers.announce = { [weak self] in self?.announce($0) }

        menuModel.fallbackName = title ?? ""
        menuModel.close = { [weak self] in self?.setMenu(nil) }
        menuModel.endSession = { [weak self] in self?.close() }
        menuModel.pickPhotos = { [weak self] in self?.pickPhotos() }
        menuModel.pickFiles = { [weak self] in self?.pickFiles() }
        menuModel.share = { [weak self] in self?.share($0) }

        layout = nil
        applyPreferences()
        updateStatus()
        view.setNeedsLayout()
    }

    private func connect(_ engine: KeyboardEngine) {
        engine.send = { [session] in session.send(.key($0)) }
        engine.perform = { [session] in session.send(.action($0)) }
        engine.openSystemKeyboard = { [weak self] in self?.toggleSystemKeyboard() }
        engine.movePointer = { [session] in session.pointer.move(by: $0, velocity: $1) }
        engine.click = { [session] in session.pointer.click(.left) }
        engine.scroll = { [weak self] delta, phase in
            guard let self else { return }
            // Fingers move in points of this screen, the Mac scrolls in its own.
            let scale = displayView.bounds.width > 0 ? (session.display?.width ?? 0) / displayView.bounds.width : 1
            session.pointer.scroll(by: CGPoint(x: delta.x * scale, y: delta.y * scale), phase: phase)
        }
    }

    // MARK: - Observing

    private func observe() {
        // `@Published` fires before the value is stored; the hop reads it afterwards.
        session.objectWillChange.receive(on: DispatchQueue.main).sink { [weak self] _ in self?.updateStatus() }.store(in: &subscriptions)
        session.$settings.dropFirst().removeDuplicates().sink { [weak self] settings in
            guard let self, hasStarted, !settings.paused else { return }
            preferences.stream = settings
        }.store(in: &subscriptions)
        session.$focus.removeDuplicates().receive(on: DispatchQueue.main).sink { [weak self] in self?.focusChanged($0) }.store(in: &subscriptions)
        session.notices.receive(on: DispatchQueue.main).sink { [weak self] in self?.show($0) }.store(in: &subscriptions)
        preferences.objectWillChange.receive(on: DispatchQueue.main).sink { [weak self] _ in self?.applyPreferences() }.store(in: &subscriptions)
        menuModel.$page.receive(on: DispatchQueue.main).sink { [weak self] page in
            guard let self, menuHost != nil else { return }
            chrome.sessionBar.setSheet(page)
        }.store(in: &subscriptions)

        let center = NotificationCenter.default
        for name in [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification] {
            center.publisher(for: name).sink { [weak self] in self?.keyboardMoved($0) }.store(in: &subscriptions)
        }
        center.publisher(for: UIApplication.willResignActiveNotification).sink { [weak self] _ in self?.letGo() }.store(in: &subscriptions)
        for name in [Notification.Name.GCKeyboardDidConnect, .GCKeyboardDidDisconnect] {
            center.publisher(for: name).receive(on: DispatchQueue.main).sink { [weak self] _ in self?.updateHardwareKeyboard() }.store(in: &subscriptions)
        }
        updateHardwareKeyboard()
    }

    private func applyPreferences() {
        guard let chrome else { return }
        displayView.touchMode = preferences.touchMode
        displayView.hapticsEnabled = preferences.haptics
        chrome.trackpad.trackpad.hapticsEnabled = preferences.haptics
        session.pointer.speed = preferences.pointerSpeed
        chrome.keyboard.engine.functionKeysFirst = preferences.functionKeysFirst
        chrome.refreshKeys()
        view.setNeedsLayout()
    }

    // MARK: - Layout

    /// What the lower part should hold, given the posture and any real keyboard.
    private func panel(folded: Bool) -> ControlPanel {
        let wanted = folded ? preferences.lowerPanel : flatPanel
        guard wanted == .keyboard, hardwareKeyboardAttached, !wantsKeysAnyway else { return wanted }
        return folded ? .trackpad : .hidden
    }

    private func update(_ base: ControlLayout.Environment) {
        guard let chrome, base.size.width > 0, base.size.height > 0 else { return }
        var next = base
        next.panel = panel(folded: base.division != nil)
        next.systemKeyboardHeight = systemKeyboardHeight
        let previous = environment
        environment = next
        let target = ControlLayout(next)
        let old = layout
        if let found = (view as? ControlRootView)?.hasHinge, found != hasHinge {
            hasHinge = found
            setNeedsStatusBarAppearanceUpdate()
        }
        guard target != old else { return }
        layout = target
        if (old?.panel == nil) != (target.panel == nil) {
            setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
            setNeedsUpdateOfHomeIndicatorAutoHidden()
        }
        if old?.posture != target.posture { postureChanged(from: old?.posture, to: target.posture) }

        let apply = { [self] in
            displayView.frame = target.display
            chrome.apply(target, panel: next.panel, systemKeyboard: next.systemKeyboardHeight > 0, dockVisible: isDockVisible)
            layoutMenu(target)
            layoutPill(target)
        }
        // Rotation and resizing bring their own animation; folding and panels need one.
        if old == nil || view.window == nil {
            UIView.performWithoutAnimation(apply)
        } else if previous?.size != next.size {
            apply()
        } else if UIAccessibility.isReduceMotionEnabled {
            UIView.transition(with: view, duration: 0.2, options: .transitionCrossDissolve) { UIView.performWithoutAnimation(apply) }
        } else {
            UIView.animate(withDuration: 0.34, delay: 0, usingSpringWithDamping: 0.92, initialSpringVelocity: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: apply)
        }
        menuModel.showsStatus = target.sessionBar == nil
        scheduleViewport()
    }

    private func postureChanged(from old: ControlLayout.Posture?, to new: ControlLayout.Posture) {
        guard old != nil else { return }
        chrome.cancelTouches()
        // Opened flat, the Mac gets the whole screen again; folded, the bar has a place of its own.
        if new == .flat { showDock() }
    }

    /// Resizing the Mac's display takes it a moment, so it is told once things have settled. That
    /// goes for the first size too: around the Duo's camera it changes as the status bar appears.
    private func scheduleViewport() {
        viewportTimer?.cancel()
        // Before that iOS knows neither the hinge nor the camera.
        guard hasAppeared else { return }
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            if hasStarted { sendViewport() } else { start() }
        }
        viewportTimer = item
        // The camera's area arrives with a layout of its own, which ends the wait; the two seconds
        // only count when an app hides the status bar and it never comes.
        let isWaitingForCamera = hasHinge == true && environment?.occlusions.isEmpty != false
        DispatchQueue.main.asyncAfter(deadline: .now() + (hasStarted ? 0.4 : isWaitingForCamera ? 2 : 0.05), execute: item)
    }

    private func sendViewport() {
        guard let display = layout?.display else { return }
        let scale = view.window?.screen.scale ?? traitCollection.displayScale
        session.setViewport(Viewport(width: display.width, height: display.height, scale: scale))
    }

    // MARK: - Panels

    private func choose(_ panel: ControlPanel) {
        setMenu(nil)
        let hadSystemKeyboard = systemKeyboard.isFirstResponder
        dismissSystemKeyboard()
        if layout?.posture == .flat {
            // Tapping the side that is already on puts the panel away.
            flatPanel = flatPanel == panel && !hadSystemKeyboard ? .hidden : panel
        }
        preferences.lowerPanel = panel
        wantsKeysAnyway = panel == .keyboard
        if preferences.haptics { UISelectionFeedbackGenerator().selectionChanged() }
        view.setNeedsLayout()
    }

    private func hidePanel() {
        dismissSystemKeyboard()
        setMenu(nil)
        flatPanel = .hidden
        showDock()
        view.setNeedsLayout()
    }

    private func updateHardwareKeyboard() {
        #if targetEnvironment(simulator)
        // The simulator always reports the Mac's keyboard.
        let attached = ProcessInfo.processInfo.environment["CONTROL_HARDWARE_KEYBOARD"] == "1"
        #else
        let attached = GCKeyboard.coalesced != nil
        #endif
        guard attached != hardwareKeyboardAttached else { return }
        hardwareKeyboardAttached = attached
        wantsKeysAnyway = false
        view.setNeedsLayout()
    }

    // MARK: - Floating dock

    private func showDock() {
        dockTimer?.cancel()
        setDock(visible: true)
        // With VoiceOver on, things must not move away from under the reader.
        guard layout?.dockFloats == true, !UIAccessibility.isVoiceOverRunning else { return }
        let item = DispatchWorkItem { [weak self] in
            guard let self, menuHost == nil, layout?.dockFloats == true else { return }
            setDock(visible: false)
        }
        dockTimer = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.dockDelay, execute: item)
    }

    private func toggleDock() {
        if isDockVisible {
            dockTimer?.cancel()
            setDock(visible: false)
        } else {
            showDock()
        }
    }

    private func setDock(visible: Bool) {
        isDockVisible = visible
        guard let layout, let chrome else { return }
        UIView.animate(withDuration: 0.26, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut]) {
            chrome.placeDock(layout, visible: visible)
        }
    }

    // MARK: - Menu

    private func toggleMenu(_ page: ControlMenuPage? = nil) {
        if menuHost != nil, page == nil || page == menuModel.page { setMenu(nil) } else { setMenu(page ?? (menuModel.page == .transfer ? .picture : menuModel.page)) }
    }

    private func setMenu(_ page: ControlMenuPage?) {
        chrome.sessionBar.setSheet(page)
        chrome.dock.setMenu(on: page != nil)
        guard let page else {
            guard let host = menuHost else { return }
            menuHost = nil
            chrome.menuBackdrop.isHidden = true
            host.view.endEditing(true)
            UIView.animate(withDuration: 0.2, delay: 0, options: .curveEaseIn) {
                host.view.transform = CGAffineTransform(translationX: 0, y: 40)
                host.view.alpha = 0
            } completion: { _ in
                host.willMove(toParent: nil)
                host.view.removeFromSuperview()
                host.removeFromParent()
            }
            showDock()
            becomeFirstResponder()
            return
        }
        menuModel.page = page
        dismissSystemKeyboard()
        guard menuHost == nil, let layout else { return }
        chrome.cancelTouches()
        let host = makeControlMenu(model: menuModel, session: session, preferences: preferences, transfers: transfers, theme: theme)
        host.view.backgroundColor = theme.deck
        host.view.clipsToBounds = true
        host.view.layer.cornerCurve = .continuous
        host.view.accessibilityViewIsModal = true
        menuHost = host
        addChild(host)
        view.addSubview(host.view)
        host.didMove(toParent: self)
        chrome.menuBackdrop.isHidden = layout.posture != .flat
        layoutMenu(layout)
        host.view.layoutIfNeeded()
        host.view.transform = CGAffineTransform(translationX: 0, y: UIAccessibility.isReduceMotionEnabled ? 0 : 40)
        host.view.alpha = 0
        UIView.animate(withDuration: 0.28, delay: 0, usingSpringWithDamping: 0.9, initialSpringVelocity: 0) {
            host.view.transform = .identity
            host.view.alpha = 1
        }
        if chrome.menuBackdrop.allTargets.isEmpty {
            chrome.menuBackdrop.addAction(UIAction { [weak self] _ in self?.setMenu(nil) }, for: .touchUpInside)
        }
    }

    private func layoutMenu(_ layout: ControlLayout) {
        guard let sheet = menuHost?.view else { return }
        sheet.transform = .identity
        sheet.frame = layout.sheet
        let floats = layout.posture == .flat
        sheet.layer.cornerRadius = floats ? 20 : 0
        sheet.layer.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
        sheet.layer.borderWidth = floats ? 1 : 0
        sheet.layer.borderColor = theme.border.cgColor
        chrome.menuBackdrop.frame = view.bounds
    }

    // MARK: - iOS keyboard

    private func toggleSystemKeyboard() {
        setMenu(nil)
        if systemKeyboard.isFirstResponder { dismissSystemKeyboard() } else { _ = systemKeyboard.becomeFirstResponder() }
    }

    private func dismissSystemKeyboard() {
        if systemKeyboard.isFirstResponder { _ = systemKeyboard.resignFirstResponder() }
    }

    private func systemKeyboardChanged(_ active: Bool) {
        chrome.dock.setSystemKeyboard(on: active)
        guard !active else { return }
        systemKeyboardHeight = 0
        view.setNeedsLayout()
        // Hardware keys come to whoever is first responder.
        DispatchQueue.main.async { [weak self] in
            guard let self, view.window != nil, presentedViewController == nil else { return }
            becomeFirstResponder()
        }
    }

    private func keyboardMoved(_ notification: Notification) {
        guard let end = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
        let hides = notification.name == UIResponder.keyboardWillHideNotification
        let frame = view.convert(end, from: nil)
        let covered = hides ? 0 : max(0, view.bounds.maxY - frame.minY)
        // The Mac password is typed here, not on the Mac, so the picture stays as it is.
        chrome.cover.coveredHeight = max(0, covered - (view.bounds.maxY - displayView.frame.maxY))
        guard systemKeyboard.isFirstResponder else { return }
        if hides {
            // Put away with the iOS keyboard's own button.
            dismissSystemKeyboard()
            return
        }
        guard covered != systemKeyboardHeight else { return }
        systemKeyboardHeight = covered
        view.setNeedsLayout()
        view.layoutIfNeeded()
        revealCaret()
    }

    private func focusChanged(_ focus: FocusState?) {
        // Typing continues in a new place, so what the iOS keyboard remembers no longer applies.
        if systemKeyboard.isFirstResponder { systemKeyboard.forgetText() }
        revealCaret()
    }

    private func revealCaret() {
        guard let focus = session.focus, focus.isTextInput, let x = focus.caretX, let y = focus.caretY else { return }
        displayView.reveal(CGPoint(x: x, y: y), animated: true)
    }

    // MARK: - Status

    private var macName: String {
        if let name = session.host?.hostName, !name.isEmpty { return name }
        return title.flatMap { $0.isEmpty ? nil : $0 } ?? "your Mac"
    }

    /// Keeps a password with the address it was used for.
    private var macKey: String { session.endpoint.baseURL.host ?? macName }

    private func updateStatus() {
        guard let chrome else { return }
        updateIdleTimer()
        let permissions = session.hostState?.permissions ?? session.host?.permissions
        let locked = session.hostState?.locked == true
        let content: StatusCover.Content?
        switch session.phase {
        case .idle, .connecting: content = .connecting(mac: macName, message: startMessage)
        case .reconnecting: content = session.hasPicture ? nil : .connecting(mac: macName, message: startMessage)
        case let .failed(failure): content = .failed(failure, mac: macName)
        case .ended: content = nil
        case .live:
            startMessage = nil
            if permissions?.screenRecording == false {
                content = .screenRecording(mac: macName)
            } else if locked {
                content = .locked(mac: macName, remembered: MacPasswordStore.has(macKey))
            } else {
                content = session.hasPicture ? nil : .connecting(mac: macName, message: nil)
            }
        }
        if chrome.cover.content != content || content == nil { chrome.cover.show(content, overPicture: session.hasPicture && locked) }
        if !locked { unlocked() }

        let reconnecting: Bool = if case .reconnecting = session.phase { session.hasPicture } else { false }
        chrome.setReconnecting(reconnecting, picture: displayView)
        showPermissionPill(session.phase == .live && permissions?.accessibility == false && permissions?.screenRecording == true)
        if let layout { layoutPill(layout) }
    }

    private func updateIdleTimer() {
        guard viewIfLoaded?.window != nil || isBeingPresented else { return }
        let active: Bool = switch session.phase {
        case .live, .connecting, .reconnecting: true
        case .idle, .failed, .ended: false
        }
        UIApplication.shared.isIdleTimerDisabled = active || wasIdleTimerDisabled
    }

    private var isShowingPermissionPill = false

    private func showPermissionPill(_ missing: Bool) {
        if !missing {
            if isShowingPermissionPill { chrome.pill.hide() }
            isShowingPermissionPill = false
            accessibilityDismissed = false
            return
        }
        guard !isShowingPermissionPill, !accessibilityDismissed else { return }
        isShowingPermissionPill = true
        chrome.pill.show(
            "You can watch but not type or click. On the Mac, open Commando's Settings, then Remote control, and choose Allow beside Accessibility.",
            symbol: "hand.raised", colour: theme.warning
        ) { [weak self] in
            self?.accessibilityDismissed = true
            self?.isShowingPermissionPill = false
        }
    }

    private func show(_ notice: Notice) {
        if session.phase != .live, notice.level == .info {
            startMessage = notice.message
            updateStatus()
            return
        }
        // These have a place of their own on the screen.
        guard !notice.code.hasPrefix("permission.") else { return }
        switch notice.level {
        case .info: announce(notice.message)
        case .warning: announce(notice.message, symbol: "exclamationmark.triangle", colour: theme.warning)
        case .error: announce(notice.message, symbol: "exclamationmark.octagon", colour: theme.bad)
        }
    }

    private func announce(_ message: String, symbol: String = "checkmark", colour: UIColor? = nil) {
        guard !isShowingPermissionPill else { return }
        chrome.pill.show(message, symbol: symbol, colour: colour ?? theme.good)
        if let layout { layoutPill(layout) }
    }

    private func layoutPill(_ layout: ControlLayout) {
        for pill in [chrome.pill, chrome.reconnecting] {
            let size = pill.sizeThatFits(CGSize(width: min(layout.display.width - 24, 520), height: 200))
            pill.frame = CGRect(x: layout.display.midX - size.width / 2, y: layout.display.minY + 10, width: size.width, height: size.height)
        }
    }

    // MARK: - Lock screen

    private func unlock(_ password: String?, remember: Bool) {
        if let password {
            passwordToRemember = remember ? password : nil
            send(password)
        } else {
            Task { [macKey] in
                if let stored = await MacPasswordStore.read(macKey) { send(stored) }
            }
        }
    }

    private func send(_ password: String) {
        session.send(.unlock(password))
        unlockTimer?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self, session.hostState?.locked == true else { return }
            passwordToRemember = nil
            announce("Still locked. Check the password and try again.", symbol: "lock", colour: theme.warning)
        }
        unlockTimer = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: item)
    }

    /// Only a password that worked is worth keeping.
    private func unlocked() {
        guard let password = passwordToRemember, session.phase == .live else { return }
        passwordToRemember = nil
        if !MacPasswordStore.save(password, for: macKey) {
            announce("The password wasn't saved. Set a passcode on this device first.", symbol: "key", colour: theme.warning)
        }
    }

    // MARK: - Files

    private func pickPhotos() {
        var configuration = PHPickerConfiguration()
        configuration.selectionLimit = 0
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        present(picker, animated: true)
    }

    private func pickFiles() {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = self
        present(picker, animated: true)
    }

    private func share(_ file: ControlSession.RemoteFile) {
        Task {
            guard let url = await transfers.fetch(file) else { return }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: url) }
            let source: UIView = menuHost?.view ?? view
            sheet.popoverPresentationController?.sourceView = source
            sheet.popoverPresentationController?.sourceRect = CGRect(x: source.bounds.midX, y: source.bounds.midY, width: 1, height: 1)
            present(sheet, animated: true)
        }
    }

    // MARK: - Hardware keys

    /// Text fields of this screen handle their own keys.
    private var typesLocally: Bool { !isFirstResponder }

    public override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = typesLocally ? presses : hardwareKeyboard.began(presses)
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }

    public override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let rest = typesLocally ? presses : hardwareKeyboard.ended(presses)
        if rest.count < presses.count { modifiers.consume() }
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }

    public override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        hardwareKeyboard.cancel()
        super.pressesCancelled(presses, with: event)
    }
}

extension ControlViewController: PHPickerViewControllerDelegate, UIDocumentPickerDelegate {
    public func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        transfers.send(results)
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { transfers.send(urls) }
}
#endif
