import AppKit
import WebKit

extension Notification.Name {
    static let commandoFirstResponderDidChange = Notification.Name(
        "CommandoDesktopFirstResponderDidChange"
    )
}

@MainActor
final class DesktopWindow: NSWindow {
    var zoomShortcutWasPressed: ((String) -> Void)?
    var commandCopyWasPressed: (() -> Void)?
    var paneShortcutWasPressed: ((String) -> Void)?
    /// A window without panes (the tiles window) treats ⌘W as Close Window.
    var commandWClosesWindow = false

    @objc func newPane(_ sender: Any?) { paneShortcutWasPressed?("t") }
    @objc func closePane(_ sender: Any?) {
        if let paneShortcutWasPressed {
            paneShortcutWasPressed("w")
        } else if commandWClosesWindow {
            performClose(sender)
        }
    }

    override func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem.action == #selector(newPane(_:)) {
            return paneShortcutWasPressed != nil && attachedSheet == nil
        }
        if menuItem.action == #selector(closePane(_:)) {
            return (paneShortcutWasPressed != nil || commandWClosesWindow) && attachedSheet == nil
        }
        return super.validateMenuItem(menuItem)
    }

    override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
        let previous = firstResponder
        let accepted = super.makeFirstResponder(responder)
        if accepted, previous !== firstResponder {
            NotificationCenter.default.post(name: .commandoFirstResponderDidChange, object: self)
        }
        return accepted
    }

    // Escape belongs to the focused content. Keep fullscreen changes explicit
    // through the View menu / Control-Command-F, even if content leaves it unhandled.
    override func cancelOperation(_ sender: Any?) {}

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown {
            let modifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])
            if event.keyCode == 53, modifiers.isEmpty, attachedSheet == nil {
                // NSWindow can consume Escape to leave fullscreen before WebKit
                // delivers it to the page. Route it straight to the first responder.
                if let responder = firstResponder, responder !== self {
                    responder.keyDown(with: event)
                }
                return
            }
            if modifiers == [.command, .shift],
               event.charactersIgnoringModifiers?.lowercased() == "t",
               let paneShortcutWasPressed,
               attachedSheet == nil {
                if !event.isARepeat { paneShortcutWasPressed("T") }
                return
            }
            if modifiers == .command,
               let key = event.charactersIgnoringModifiers?.lowercased(),
               key == "w" || key == "t",
               let paneShortcutWasPressed,
               attachedSheet == nil {
                if !event.isARepeat { paneShortcutWasPressed(key) }
                return
            }
            if modifiers == .command,
               let key = event.charactersIgnoringModifiers,
               key == "-" || key == "=" || key == "0" {
                zoomShortcutWasPressed?(key)
                return
            }
            if let terminalView = focusedTerminalView(),
               let key = event.charactersIgnoringModifiers?.lowercased() {
                let action: NSTextFinder.Action?
                if modifiers == .command && key == "f" {
                    action = .showFindInterface
                } else if modifiers == .command && key == "g" {
                    action = .nextMatch
                } else if modifiers == [.command, .shift] && key == "g" {
                    action = .previousMatch
                } else {
                    action = nil
                }
                if let action {
                    let item = NSMenuItem()
                    item.tag = action.rawValue
                    terminalView.performTextFinderAction(item)
                    return
                }
            }
            if let terminalView = focusedTerminalView(),
               terminalView.handleOptionBackspace(event) ||
               terminalView.handleOptionArrow(event) ||
               terminalView.handleControlV(event) ||
               terminalView.handleModifiedControlShiftS(event) {
                return
            }
            if (modifiers == .command || modifiers == [.command, .shift]),
               let key = event.charactersIgnoringModifiers?.lowercased(),
               (key == "f" && modifiers == .command) || key == "g",
               focusedTerminalView() == nil,
               focusedWebView() != nil,
               let responder = firstResponder {
                // The Edit menu's Find key equivalent otherwise takes Command-F/G
                // before the xterm fallback's DOM shortcut handler sees it.
                responder.keyDown(with: event)
                return
            }
            if modifiers == .command,
               event.charactersIgnoringModifiers?.lowercased() == "c",
               focusedTerminalView() == nil,
               focusedWebView() != nil,
               let responder = firstResponder {
                // AppKit's Edit menu otherwise consumes Command-C before the
                // focused WKWebView can deliver a trusted DOM keyboard event.
                commandCopyWasPressed?()
                responder.keyDown(with: event)
                return
            }
        }
        super.sendEvent(event)
    }

    private func focusedTerminalView() -> HostedTerminalView? {
        var responder = firstResponder
        while let current = responder {
            if let terminalView = current as? HostedTerminalView {
                return terminalView
            }
            responder = current.nextResponder
        }
        return nil
    }

    private func focusedWebView() -> WKWebView? {
        var view = firstResponder as? NSView
        while let current = view {
            if let webView = current as? WKWebView { return webView }
            view = current.superview
        }
        return nil
    }
}

@MainActor
enum DesktopMainMenu {
    static func make(actionTarget: AnyObject? = nil) -> NSMenu {
        let mainMenu = NSMenu()
        let applicationItem = NSMenuItem(title: "Commando", action: nil, keyEquivalent: "")
        let applicationMenu = NSMenu(title: "Commando")
        applicationMenu.addItem(
            withTitle: "About Commando",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        )
        applicationMenu.addItem(.separator())
        applicationMenu.addItem(
            withTitle: "Hide Commando",
            action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h"
        )
        applicationMenu.addItem(
            withTitle: "Hide Others",
            action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h"
        ).keyEquivalentModifierMask = [.command, .option]
        applicationMenu.addItem(.separator())
        applicationMenu.addItem(
            withTitle: "Quit Commando",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        )
        applicationItem.submenu = applicationMenu
        mainMenu.addItem(applicationItem)

        let fileItem = NSMenuItem(title: "File", action: nil, keyEquivalent: "")
        let fileMenu = NSMenu(title: "File")
        let newWindowItem = fileMenu.addItem(
            withTitle: "New Window",
            action: #selector(DesktopAppDelegate.newWindow(_:)),
            keyEquivalent: "n"
        )
        newWindowItem.target = actionTarget
        fileMenu.addItem(withTitle: "New Pane", action: #selector(DesktopWindow.newPane(_:)), keyEquivalent: "t")
        fileMenu.addItem(withTitle: "Close Pane", action: #selector(DesktopWindow.closePane(_:)), keyEquivalent: "w")
        fileMenu.addItem(
            withTitle: "Close Window",
            action: #selector(NSWindow.performClose(_:)),
            keyEquivalent: "w"
        ).keyEquivalentModifierMask = [.command, .shift]
        fileItem.submenu = fileMenu
        mainMenu.addItem(fileItem)

        let editItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
            .keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenu.addItem(.separator())
        let find = editMenu.addItem(withTitle: "Find", action: #selector(NSResponder.performTextFinderAction(_:)), keyEquivalent: "f")
        find.tag = NSTextFinder.Action.showFindInterface.rawValue
        let next = editMenu.addItem(withTitle: "Find Next", action: #selector(NSResponder.performTextFinderAction(_:)), keyEquivalent: "g")
        next.tag = NSTextFinder.Action.nextMatch.rawValue
        let previous = editMenu.addItem(withTitle: "Find Previous", action: #selector(NSResponder.performTextFinderAction(_:)), keyEquivalent: "g")
        previous.keyEquivalentModifierMask = [.command, .shift]
        previous.tag = NSTextFinder.Action.previousMatch.rawValue
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        let viewItem = NSMenuItem(title: "View", action: nil, keyEquivalent: "")
        let viewMenu = NSMenu(title: "View")
        let reloadItem = viewMenu.addItem(
            withTitle: "Reload",
            action: #selector(DesktopAppDelegate.reload(_:)),
            keyEquivalent: "r"
        )
        reloadItem.target = actionTarget
        viewMenu.addItem(.separator())
        let zoomOutItem = viewMenu.addItem(
            withTitle: "Zoom Out",
            action: #selector(DesktopAppDelegate.zoomOut(_:)),
            keyEquivalent: "-"
        )
        zoomOutItem.target = actionTarget
        let zoomInItem = viewMenu.addItem(
            withTitle: "Zoom In",
            action: #selector(DesktopAppDelegate.zoomIn(_:)),
            keyEquivalent: "="
        )
        zoomInItem.target = actionTarget
        let actualSizeItem = viewMenu.addItem(
            withTitle: "Actual Size",
            action: #selector(DesktopAppDelegate.actualSize(_:)),
            keyEquivalent: "0"
        )
        actualSizeItem.target = actionTarget
        viewMenu.addItem(.separator())
        // Nil target routes through the responder chain to the key window;
        // AppKit swaps the title to "Exit Full Screen" while in full screen.
        let fullScreenItem = viewMenu.addItem(
            withTitle: "Enter Full Screen",
            action: #selector(NSWindow.toggleFullScreen(_:)),
            keyEquivalent: "f"
        )
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        let windowItem = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(
            withTitle: "Minimize",
            action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m"
        )
        windowMenu.addItem(
            withTitle: "Zoom",
            action: #selector(NSWindow.performZoom(_:)),
            keyEquivalent: ""
        )
        windowMenu.addItem(.separator())
        windowMenu.addItem(
            withTitle: "Bring All to Front",
            action: #selector(NSApplication.arrangeInFront(_:)),
            keyEquivalent: ""
        )
        windowItem.submenu = windowMenu
        mainMenu.addItem(windowItem)
        return mainMenu
    }
}

@MainActor
protocol DesktopWebHosting: AnyObject {
    var rootView: NSView { get }
    func reload(_ sender: Any?)
    func applyZoomPercent(_ percent: Int)
    func reapplyTerminalFrames()
    func setWindowActive(_ active: Bool)
    func setWindowPresenting(_ presenting: Bool)
    func authorizeClipboardWrite()
    func sendPaneShortcut(_ key: String)
    func setWindowCommandHandler(_ handler: (any DesktopWindowCommandHandling)?)
    func setDetachedWebPaneIds(_ webPaneIds: [String])
    func setTilesDetached(_ detached: Bool)
    func cleanUp()
}

extension DesktopWebHost: DesktopWebHosting {}

@MainActor
protocol DesktopWindowControlling: AnyObject {
    var window: NSWindow { get }
    var role: DesktopWindowRole { get }
    func show()
    /// Brings the window forward without taking key focus from the window you are typing in.
    func reveal()
    func close()
    func reload()
    func applyZoomPercent(_ percent: Int)
    func reapplyTerminalFrames()
    func setWindowActive(_ active: Bool)
    func setWindowPresenting(_ presenting: Bool)
    func setWindowCommandHandler(_ handler: (any DesktopWindowCommandHandling)?)
    func setDetachedWebPaneIds(_ webPaneIds: [String])
    func setTilesDetached(_ detached: Bool)
    var isFullScreen: Bool { get }
    func enterFullScreen()
    func cleanUp()
}

@MainActor
final class DesktopWindowSession: DesktopWindowControlling {
    let window: NSWindow
    let role: DesktopWindowRole
    private let webHost: any DesktopWebHosting
    private weak var commandHandler: (any DesktopWindowCommandHandling)?
    private var cleanedUp = false

    init(
        restoredFrame: NSRect? = nil,
        role: DesktopWindowRole = .workspace,
        webHost: (any DesktopWebHosting)? = nil
    ) {
        self.role = role
        let webHost = webHost ?? DesktopWebHost(role: role)
        self.webHost = webHost
        let defaultSize: NSSize
        let title: String
        let minimumSize: NSSize
        switch role {
        case .workspace:
            defaultSize = NSSize(width: 1_180, height: 760)
            title = "Commando"
            minimumSize = WindowRestorationCodec.minimumWindowSize
        case .webPane:
            defaultSize = NSSize(width: 960, height: 680)
            title = "Commando Web Pane"
            minimumSize = NSSize(width: 480, height: 320)
        case .tiles:
            defaultSize = NSSize(width: 960, height: 760)
            title = "Commando Tiles"
            minimumSize = WindowRestorationCodec.minimumTilesWindowSize
        }
        let window = DesktopWindow(
            contentRect: NSRect(origin: .zero, size: defaultSize),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = title
        window.minSize = minimumSize
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.contentView = webHost.rootView
        self.window = window
        window.zoomShortcutWasPressed = { [weak self] key in
            switch key {
            case "-": self?.commandHandler?.zoomOut()
            case "0": self?.commandHandler?.actualSize()
            default: self?.commandHandler?.zoomIn()
            }
        }
        window.commandCopyWasPressed = { [weak webHost] in
            webHost?.authorizeClipboardWrite()
        }
        if role == .workspace {
            window.paneShortcutWasPressed = { [weak webHost] key in
                webHost?.sendPaneShortcut(key)
            }
        }
        window.commandWClosesWindow = role == .tiles
        if let restoredFrame {
            window.setFrame(restoredFrame, display: false)
        } else {
            window.center()
        }
    }

    func show() {
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
    }

    func reveal() {
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.orderFront(nil)
    }

    var isFullScreen: Bool {
        window.styleMask.contains(.fullScreen)
    }

    func enterFullScreen() {
        guard !isFullScreen else { return }
        window.toggleFullScreen(nil)
    }

    func close() {
        window.performClose(nil)
    }

    func reload() {
        webHost.reload(nil)
    }

    func applyZoomPercent(_ percent: Int) {
        webHost.applyZoomPercent(percent)
    }

    func reapplyTerminalFrames() {
        webHost.reapplyTerminalFrames()
    }

    func setWindowActive(_ active: Bool) {
        webHost.setWindowActive(active)
    }

    func setWindowPresenting(_ presenting: Bool) {
        webHost.setWindowPresenting(presenting)
    }

    func setWindowCommandHandler(_ handler: (any DesktopWindowCommandHandling)?) {
        commandHandler = handler
        webHost.setWindowCommandHandler(handler)
    }

    func setDetachedWebPaneIds(_ webPaneIds: [String]) {
        webHost.setDetachedWebPaneIds(webPaneIds)
    }

    func setTilesDetached(_ detached: Bool) {
        webHost.setTilesDetached(detached)
    }

    func cleanUp() {
        guard !cleanedUp else { return }
        cleanedUp = true
        commandHandler = nil
        (window as? DesktopWindow)?.zoomShortcutWasPressed = nil
        (window as? DesktopWindow)?.commandCopyWasPressed = nil
        (window as? DesktopWindow)?.paneShortcutWasPressed = nil
        webHost.setWindowActive(false)
        webHost.cleanUp()
        window.contentView = nil
    }
}

@MainActor
final class DesktopWindowRegistry {
    private var controllers: [ObjectIdentifier: any DesktopWindowControlling] = [:]
    private var order: [ObjectIdentifier] = []

    var count: Int { controllers.count }

    var all: [any DesktopWindowControlling] {
        order.compactMap { controllers[$0] }
    }

    var last: (any DesktopWindowControlling)? {
        order.last.flatMap { controllers[$0] }
    }

    var lastWorkspace: (any DesktopWindowControlling)? {
        all.last { $0.role == .workspace }
    }

    var detachedWebPaneIds: [String] {
        all.compactMap(\.role.webPaneId).sorted()
    }

    func register(_ controller: any DesktopWindowControlling) {
        let identifier = ObjectIdentifier(controller.window)
        if controllers[identifier] == nil {
            order.append(identifier)
        }
        controllers[identifier] = controller
    }

    func controller(for window: NSWindow?) -> (any DesktopWindowControlling)? {
        guard let window else { return nil }
        return controllers[ObjectIdentifier(window)]
    }

    func controller(forWebPaneId webPaneId: String) -> (any DesktopWindowControlling)? {
        all.first { $0.role.webPaneId == webPaneId }
    }

    var tiles: (any DesktopWindowControlling)? {
        all.first { $0.role == .tiles }
    }

    @discardableResult
    func remove(window: NSWindow) -> (any DesktopWindowControlling)? {
        let identifier = ObjectIdentifier(window)
        order.removeAll { $0 == identifier }
        return controllers.removeValue(forKey: identifier)
    }

    func removeAll() -> [any DesktopWindowControlling] {
        let removed = all
        controllers.removeAll()
        order.removeAll()
        return removed
    }
}

@MainActor
final class DesktopAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate,
    DesktopWindowCommandHandling {
    typealias SessionFactory = @MainActor (NSRect?) -> any DesktopWindowControlling
    typealias DetachedSessionFactory = @MainActor (String) -> any DesktopWindowControlling
    typealias TilesSessionFactory = @MainActor (NSRect?) -> any DesktopWindowControlling

    let registry = DesktopWindowRegistry()
    private let sessionFactory: SessionFactory
    private let detachedSessionFactory: DetachedSessionFactory
    private let tilesSessionFactory: TilesSessionFactory
    private let restorationStore: any WindowRestorationStoring
    private let zoomStore: any ZoomPreferenceStoring
    private let keyWindowProvider: @MainActor () -> NSWindow?
    private let visibleFramesProvider: @MainActor () -> [NSRect]
    private var zoomPercent: Int

    init(
        sessionFactory: @escaping SessionFactory = { DesktopWindowSession(restoredFrame: $0) },
        detachedSessionFactory: @escaping DetachedSessionFactory = {
            DesktopWindowSession(role: .webPane(id: $0))
        },
        tilesSessionFactory: @escaping TilesSessionFactory = {
            DesktopWindowSession(restoredFrame: $0, role: .tiles)
        },
        restorationStore: any WindowRestorationStoring = UserDefaultsWindowRestorationStore(),
        zoomStore: any ZoomPreferenceStoring = UserDefaultsZoomPreferenceStore(),
        keyWindowProvider: @escaping @MainActor () -> NSWindow? = { NSApp.keyWindow },
        visibleFramesProvider: @escaping @MainActor () -> [NSRect] = {
            NSScreen.screens.map(\.visibleFrame)
        }
    ) {
        self.sessionFactory = sessionFactory
        self.detachedSessionFactory = detachedSessionFactory
        self.tilesSessionFactory = tilesSessionFactory
        self.restorationStore = restorationStore
        self.zoomStore = zoomStore
        self.keyWindowProvider = keyWindowProvider
        self.visibleFramesProvider = visibleFramesProvider
        zoomPercent = ZoomPreference.sanitize(zoomStore.loadZoomPercent())
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let mainMenu = DesktopMainMenu.make(actionTarget: self)
        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = mainMenu.items.first(where: { $0.title == "Window" })?.submenu
        restoreWindows()
        _ = NSRunningApplication.current.activate(options: [.activateAllWindows])
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
        true
    }

    func applicationShouldHandleReopen(
        _ sender: NSApplication,
        hasVisibleWindows flag: Bool
    ) -> Bool {
        handleReopen(hasVisibleWindows: flag)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        persistWindowState()
        for controller in registry.removeAll() {
            controller.window.delegate = nil
            controller.setWindowActive(false)
            controller.cleanUp()
        }
    }

    @objc func newWindow(_ sender: Any?) {
        _ = openWindow()
    }

    @objc func reload(_ sender: Any?) {
        activeController?.reload()
    }

    @objc func zoomOut(_ sender: Any?) {
        zoomOut()
    }

    @objc func zoomIn(_ sender: Any?) {
        zoomIn()
    }

    @objc func actualSize(_ sender: Any?) {
        actualSize()
    }

    func zoomOut() {
        setZoomPercent(ZoomPreference.zoomedOut(from: zoomPercent))
    }

    func zoomIn() {
        setZoomPercent(ZoomPreference.zoomedIn(from: zoomPercent))
    }

    func actualSize() {
        setZoomPercent(ZoomPreference.defaultPercent)
    }

    /// Zoom is a single app-wide setting: every window re-renders at the new
    /// percent and the value is stored right away, so a crash cannot lose it.
    private func setZoomPercent(_ percent: Int) {
        guard percent != zoomPercent else { return }
        zoomPercent = percent
        zoomStore.saveZoomPercent(percent)
        for controller in registry.all {
            controller.applyZoomPercent(percent)
        }
    }

    @discardableResult
    func openWindow(restoredFrame: NSRect? = nil) -> any DesktopWindowControlling {
        let controller = sessionFactory(restoredFrame)
        prepare(controller)
        return controller
    }

    func openWebPaneWindow(webPaneId: String) {
        guard NativeWindowProtocol.isWebPaneId(webPaneId) else { return }
        if let existing = registry.controller(forWebPaneId: webPaneId) {
            existing.show()
            return
        }
        let controller = detachedSessionFactory(webPaneId)
        prepare(controller)
    }

    func focusWebPaneWindow(webPaneId: String) {
        if let existing = registry.controller(forWebPaneId: webPaneId) {
            existing.show()
        } else {
            openWebPaneWindow(webPaneId: webPaneId)
        }
    }

    func reattachWebPaneWindow(webPaneId: String) {
        registry.controller(forWebPaneId: webPaneId)?.close()
    }

    /// The tiles window is a singleton: opening it again only brings it forward.
    func openTilesWindow() {
        openTilesWindow(takingFocus: true)
    }

    /// Restoring at launch leaves focus with the workspace, so typing goes to the chat.
    private func openTilesWindow(takingFocus: Bool) {
        if let existing = registry.tiles {
            existing.show()
            return
        }
        let restored = restorationStore.loadTilesWindow(visibleFrames: visibleFramesProvider())
        let controller = tilesSessionFactory(restored?.frame)
        prepare(controller, takingFocus: takingFocus)
        persistTilesWindow()
    }

    func showTilesWindow() {
        registry.tiles?.reveal()
    }

    func reattachTilesWindow() {
        registry.tiles?.close()
    }

    private func prepare(_ controller: any DesktopWindowControlling, takingFocus: Bool = true) {
        controller.setWindowCommandHandler(self)
        controller.applyZoomPercent(zoomPercent)
        controller.window.delegate = self
        registry.register(controller)
        publishDetachedWebPaneIds()
        if takingFocus {
            controller.show()
        } else {
            controller.reveal()
        }
    }

    func restoreWindows() {
        let frames = restorationStore.loadFrames(visibleFrames: visibleFramesProvider())
        if frames.isEmpty {
            _ = openWindow()
        } else {
            for frame in frames {
                _ = openWindow(restoredFrame: frame)
            }
        }
        guard let tiles = restorationStore.loadTilesWindow(visibleFrames: visibleFramesProvider()),
              tiles.open
        else {
            return
        }
        openTilesWindow(takingFocus: false)
        if tiles.fullScreen {
            registry.tiles?.enterFullScreen()
        }
    }

    func handleReopen(hasVisibleWindows: Bool) {
        guard !hasVisibleWindows else { return }
        if let controller = activeController ?? registry.lastWorkspace {
            controller.show()
        } else {
            _ = openWindow()
        }
    }

    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow,
              let controller = registry.remove(window: window)
        else {
            return
        }
        window.delegate = nil
        controller.setWindowActive(false)
        controller.cleanUp()
        publishDetachedWebPaneIds()
        if controller.role == .tiles {
            persistTilesWindow(of: controller, open: false)
        }
        persistWindowState()
    }

    func windowDidResize(_ notification: Notification) {
        controller(from: notification)?.reapplyTerminalFrames()
    }

    func windowDidBecomeKey(_ notification: Notification) {
        controller(from: notification)?.setWindowActive(true)
    }

    func windowDidResignKey(_ notification: Notification) {
        controller(from: notification)?.setWindowActive(false)
    }

    func windowDidChangeBackingProperties(_ notification: Notification) {
        controller(from: notification)?.reapplyTerminalFrames()
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        guard let window = notification.object as? NSWindow else { return }
        registry.controller(for: window)?
            .setWindowPresenting(window.occlusionState.contains(.visible))
    }

    func windowDidMove(_ notification: Notification) {
        persistWindowState()
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        persistWindowState()
    }

    func windowDidEnterFullScreen(_ notification: Notification) {
        persistWindowState()
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        persistWindowState()
    }

    private var activeController: (any DesktopWindowControlling)? {
        registry.controller(for: keyWindowProvider())
    }

    private func controller(from notification: Notification) -> (any DesktopWindowControlling)? {
        registry.controller(for: notification.object as? NSWindow)
    }

    private func persistWindowState() {
        restorationStore.saveFrames(
            registry.all.filter { $0.role == .workspace }.map { $0.window.frame }
        )
        persistTilesWindow()
    }

    private func persistTilesWindow() {
        guard let tiles = registry.tiles else { return }
        persistTilesWindow(of: tiles, open: true)
    }

    /// A fullscreen frame is the whole screen, so the last windowed frame is kept instead.
    private func persistTilesWindow(of controller: any DesktopWindowControlling, open: Bool) {
        let previous = restorationStore.loadTilesWindow(visibleFrames: visibleFramesProvider())
        let fullScreen = controller.isFullScreen
        let frame = fullScreen ? previous?.frame ?? controller.window.frame : controller.window.frame
        restorationStore.saveTilesWindow(TilesWindowRestoration(
            frame: frame,
            open: open,
            fullScreen: fullScreen
        ))
    }

    private func publishDetachedWebPaneIds() {
        let ids = registry.detachedWebPaneIds
        let tilesDetached = registry.tiles != nil
        for controller in registry.all {
            controller.setDetachedWebPaneIds(ids)
            controller.setTilesDetached(tilesDetached)
        }
    }
}

@main
@MainActor
struct CommandoDesktopApp {
    static func main() {
        if !BundledTerminalFont.register() {
            NSLog(
                "CommandoDesktop failed to register bundled JetBrains Mono: %@",
                BundledTerminalFont.registrationFailure ?? "unknown error"
            )
        }
        let application = NSApplication.shared
        let delegate = DesktopAppDelegate()
        application.setActivationPolicy(.regular)
        application.delegate = delegate
        application.run()
    }
}
