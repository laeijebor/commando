import AppKit
import XCTest
@testable import CommandoDesktop

@MainActor
private final class FirstResponderChildView: NSView {
    override var acceptsFirstResponder: Bool { true }
}

@MainActor
private final class EscapeResponderView: NSView {
    override var acceptsFirstResponder: Bool { true }
    private(set) var receivedKeys: [UInt16] = []
    override func keyDown(with event: NSEvent) {
        receivedKeys.append(event.keyCode)
        // Exercise the unhandled-key fallback through the window as well.
        tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: self)
    }
}

@MainActor
private final class DesktopWebHostSpy: DesktopWebHosting {
    let rootView = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 600))
    private(set) var reloadCount = 0
    private(set) var appliedZoomPercents: [Int] = []
    private(set) var reapplyCount = 0
    private(set) var cleanUpCount = 0
    private(set) var windowActivity: [Bool] = []
    private(set) var windowPresenting: [Bool] = []
    private(set) var detachedWebPaneIds: [[String]] = []
    private(set) var paneShortcuts: [String] = []

    func reload(_ sender: Any?) { reloadCount += 1 }
    func applyZoomPercent(_ percent: Int) { appliedZoomPercents.append(percent) }
    func reapplyTerminalFrames() { reapplyCount += 1 }
    func setWindowActive(_ active: Bool) { windowActivity.append(active) }
    func setWindowPresenting(_ presenting: Bool) { windowPresenting.append(presenting) }
    func authorizeClipboardWrite() {}
    func sendPaneShortcut(_ key: String) { paneShortcuts.append(key) }
    func setWindowCommandHandler(_ handler: (any DesktopWindowCommandHandling)?) {}
    func setDetachedWebPaneIds(_ webPaneIds: [String]) { detachedWebPaneIds.append(webPaneIds) }
    func setTilesDetached(_ detached: Bool) {}
    func cleanUp() { cleanUpCount += 1 }
}

@MainActor
private final class DesktopWindowControllerSpy: DesktopWindowControlling {
    let window: NSWindow
    let role: DesktopWindowRole
    let restoredFrame: NSRect?
    private(set) var showCount = 0
    private(set) var revealCount = 0
    private(set) var closeCount = 0
    private(set) var tilesDetached: [Bool] = []
    private(set) var enterFullScreenCount = 0
    var isFullScreen = false
    private(set) var reloadCount = 0
    private(set) var appliedZoomPercents: [Int] = []
    private(set) var reapplyCount = 0
    private(set) var cleanUpCount = 0
    private(set) var windowActivity: [Bool] = []
    private(set) var windowPresenting: [Bool] = []
    private(set) var detachedWebPaneIds: [[String]] = []
    private(set) weak var windowCommandHandler: (any DesktopWindowCommandHandling)?

    init(restoredFrame: NSRect? = nil, role: DesktopWindowRole = .workspace) {
        self.restoredFrame = restoredFrame
        self.role = role
        window = NSWindow(
            contentRect: restoredFrame ?? NSRect(x: 10, y: 20, width: 800, height: 600),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
    }

    func show() { showCount += 1 }
    func reveal() { revealCount += 1 }
    func close() { closeCount += 1 }
    func enterFullScreen() { enterFullScreenCount += 1 }
    func setTilesDetached(_ detached: Bool) { tilesDetached.append(detached) }
    func reload() { reloadCount += 1 }
    func applyZoomPercent(_ percent: Int) { appliedZoomPercents.append(percent) }
    func reapplyTerminalFrames() { reapplyCount += 1 }
    func setWindowActive(_ active: Bool) { windowActivity.append(active) }
    func setWindowPresenting(_ presenting: Bool) { windowPresenting.append(presenting) }
    func setWindowCommandHandler(_ handler: (any DesktopWindowCommandHandling)?) {
        windowCommandHandler = handler
    }
    func setDetachedWebPaneIds(_ webPaneIds: [String]) { detachedWebPaneIds.append(webPaneIds) }

    func cleanUp() {
        cleanUpCount += 1
        window.delegate = nil
        window.orderOut(nil)
    }
}

@MainActor
private final class WindowRestorationStoreSpy: WindowRestorationStoring {
    var framesToLoad: [NSRect] = []
    private(set) var requestedVisibleFrames: [[NSRect]] = []
    private(set) var savedFrames: [[NSRect]] = []

    func loadFrames(visibleFrames: [NSRect]) -> [NSRect] {
        requestedVisibleFrames.append(visibleFrames)
        return framesToLoad
    }

    func saveFrames(_ frames: [NSRect]) {
        savedFrames.append(frames)
    }

    var tilesToLoad: TilesWindowRestoration?
    private(set) var savedTiles: [TilesWindowRestoration] = []

    func loadTilesWindow(visibleFrames: [NSRect]) -> TilesWindowRestoration? { tilesToLoad }
    func saveTilesWindow(_ state: TilesWindowRestoration) {
        savedTiles.append(state)
        tilesToLoad = state
    }
}

@MainActor
private final class ZoomPreferenceStoreSpy: ZoomPreferenceStoring {
    var percentToLoad = ZoomPreference.defaultPercent
    private(set) var savedPercents: [Int] = []

    func loadZoomPercent() -> Int { percentToLoad }
    func saveZoomPercent(_ percent: Int) { savedPercents.append(percent) }
}

@MainActor
private final class KeyWindowProviderSpy {
    var window: NSWindow?
}

@MainActor
final class DesktopApplicationTests: XCTestCase {
    func testMainMenuProvidesNewWindowReloadZoomAndStandardWindowActions() throws {
        let actionTarget = NSObject()
        let menu = DesktopMainMenu.make(actionTarget: actionTarget)

        XCTAssertEqual(menu.items.map(\.title), ["Commando", "File", "Edit", "View", "Window"])
        let applicationMenu = try XCTUnwrap(menu.items[0].submenu)
        XCTAssertEqual(applicationMenu.items.first?.title, "About Commando")
        XCTAssertEqual(applicationMenu.items.last?.title, "Quit Commando")

        let fileMenu = try XCTUnwrap(menu.items[1].submenu)
        let newWindow = try XCTUnwrap(fileMenu.item(withTitle: "New Window"))
        XCTAssertEqual(newWindow.keyEquivalent, "n")
        XCTAssertEqual(newWindow.action, #selector(DesktopAppDelegate.newWindow(_:)))
        XCTAssertTrue(newWindow.target === actionTarget)
        let closeWindow = try XCTUnwrap(fileMenu.item(withTitle: "Close Window"))
        XCTAssertEqual(closeWindow.keyEquivalent, "w")
        XCTAssertEqual(closeWindow.keyEquivalentModifierMask, [.command, .shift])
        XCTAssertEqual(closeWindow.action, #selector(NSWindow.performClose(_:)))
        XCTAssertEqual(fileMenu.item(withTitle: "New Pane")?.keyEquivalent, "t")
        XCTAssertEqual(fileMenu.item(withTitle: "New Pane")?.action, #selector(DesktopWindow.newPane(_:)))
        XCTAssertEqual(fileMenu.item(withTitle: "Close Pane")?.keyEquivalent, "w")
        XCTAssertEqual(fileMenu.item(withTitle: "Close Pane")?.action, #selector(DesktopWindow.closePane(_:)))

        let editMenu = try XCTUnwrap(menu.items[2].submenu)
        let editActions = editMenu.items.filter { !$0.isSeparatorItem }
        XCTAssertEqual(editActions.map(\.title), [
            "Undo", "Redo", "Cut", "Copy", "Paste", "Select All", "Find", "Find Next", "Find Previous"
        ])
        XCTAssertEqual(editMenu.items.indices.filter { editMenu.items[$0].isSeparatorItem }, [2, 7])
        XCTAssertEqual(editActions.map(\.keyEquivalent), ["z", "z", "x", "c", "v", "a", "f", "g", "g"])
        XCTAssertEqual(editActions.map(\.keyEquivalentModifierMask), [
            .command, [.command, .shift], .command, .command, .command, .command,
            .command, .command, [.command, .shift]
        ])
        XCTAssertEqual(editActions.map(\.action), [
            Selector(("undo:")), Selector(("redo:")), #selector(NSText.cut(_:)),
            #selector(NSText.copy(_:)), #selector(NSText.paste(_:)), #selector(NSText.selectAll(_:)),
            #selector(NSResponder.performTextFinderAction(_:)),
            #selector(NSResponder.performTextFinderAction(_:)),
            #selector(NSResponder.performTextFinderAction(_:))
        ])
        XCTAssertTrue(editActions.allSatisfy { $0.target == nil })
        XCTAssertEqual(editMenu.item(withTitle: "Find")?.tag, NSTextFinder.Action.showFindInterface.rawValue)
        XCTAssertEqual(editMenu.item(withTitle: "Find")?.keyEquivalent, "f")
        XCTAssertEqual(editMenu.item(withTitle: "Find Next")?.tag, NSTextFinder.Action.nextMatch.rawValue)
        XCTAssertEqual(editMenu.item(withTitle: "Find Previous")?.tag, NSTextFinder.Action.previousMatch.rawValue)
        XCTAssertEqual(editMenu.item(withTitle: "Find Previous")?.keyEquivalentModifierMask, [.command, .shift])

        let viewMenu = try XCTUnwrap(menu.items[3].submenu)
        let viewActions = viewMenu.items.filter { !$0.isSeparatorItem }
        XCTAssertEqual(
            viewActions.map(\.title),
            ["Reload", "Zoom Out", "Zoom In", "Actual Size", "Enter Full Screen"]
        )
        XCTAssertEqual(viewActions.map(\.keyEquivalent), ["r", "-", "=", "0", "f"])
        XCTAssertEqual(viewActions[3].action, #selector(DesktopAppDelegate.actualSize(_:)))
        let zoomActions = viewActions.prefix(4)
        XCTAssertTrue(zoomActions.allSatisfy { $0.keyEquivalentModifierMask == .command })
        XCTAssertTrue(zoomActions.allSatisfy { $0.target === actionTarget })
        XCTAssertEqual(viewActions[0].action, #selector(DesktopAppDelegate.reload(_:)))
        let fullScreen = try XCTUnwrap(viewMenu.item(withTitle: "Enter Full Screen"))
        XCTAssertEqual(fullScreen.action, #selector(NSWindow.toggleFullScreen(_:)))
        XCTAssertEqual(fullScreen.keyEquivalentModifierMask, [.command, .control])
        XCTAssertNil(fullScreen.target)

        let windowMenu = try XCTUnwrap(menu.items[4].submenu)
        XCTAssertEqual(
            windowMenu.items.filter { !$0.isSeparatorItem }.map(\.title),
            ["Minimize", "Zoom", "Bring All to Front"]
        )
        XCTAssertEqual(windowMenu.item(withTitle: "Minimize")?.keyEquivalent, "m")
        XCTAssertEqual(
            windowMenu.item(withTitle: "Bring All to Front")?.action,
            #selector(NSApplication.arrangeInFront(_:))
        )
    }

    func testCommandFindOpensFindBarOnlyForFocusedTerminal() throws {
        let window = DesktopWindow(
            contentRect: NSRect(x: 0, y: 0, width: 600, height: 400),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let first = HostedTerminalView(frame: NSRect(x: 0, y: 0, width: 250, height: 300))
        let second = HostedTerminalView(frame: NSRect(x: 300, y: 0, width: 250, height: 300))
        window.contentView?.addSubview(first)
        window.contentView?.addSubview(second)
        defer {
            window.contentView = nil
            window.orderOut(nil)
        }

        XCTAssertTrue(window.makeFirstResponder(second))
        second.feed(text: "needle one needle")
        let commandF = try XCTUnwrap(keyEvent(key: "f", modifiers: .command, keyCode: 3))
        window.sendEvent(commandF)

        let findBar = try XCTUnwrap(second.subviews.compactMap { $0 as? NSVisualEffectView }.first)
        XCTAssertTrue(first.subviews.compactMap { $0 as? NSVisualEffectView }.isEmpty)
        let stack = try XCTUnwrap(findBar.subviews.compactMap { $0 as? NSStackView }.first)
        let field = try XCTUnwrap(stack.arrangedSubviews.compactMap { $0 as? NSSearchField }.first)
        field.stringValue = "needle"
        window.sendEvent(try XCTUnwrap(keyEvent(key: "g", modifiers: .command, keyCode: 5)))
        XCTAssertEqual(second.getSelection(), "needle")
        window.sendEvent(commandF)
        XCTAssertEqual(second.subviews.compactMap { $0 as? NSVisualEffectView }.count, 1)
    }

    func testWindowRegistryTracksControllersByWindowAndPreservesOrder() {
        let registry = DesktopWindowRegistry()
        let first = DesktopWindowControllerSpy()
        let second = DesktopWindowControllerSpy(role: .webPane(id: "w-abcd1234"))

        registry.register(first)
        registry.register(second)
        registry.register(first)

        XCTAssertEqual(registry.count, 2)
        XCTAssertTrue(registry.controller(for: first.window) === first)
        XCTAssertTrue(registry.controller(for: second.window) === second)
        XCTAssertTrue(registry.last === second)
        XCTAssertTrue(registry.lastWorkspace === first)
        XCTAssertEqual(registry.detachedWebPaneIds, ["w-abcd1234"])
        XCTAssertTrue(registry.controller(forWebPaneId: "w-abcd1234") === second)
        XCTAssertTrue(registry.all[0] === first)
        XCTAssertTrue(registry.remove(window: first.window) === first)
        XCTAssertNil(registry.controller(for: first.window))
        XCTAssertEqual(registry.count, 1)
        XCTAssertEqual(registry.removeAll().count, 1)
        XCTAssertEqual(registry.count, 0)
        first.cleanUp()
        second.cleanUp()
    }

    func testDetachedWebPaneWindowsAreUniqueFocusableAndReattachWithoutDeletingPane() {
        var detached: [DesktopWindowControllerSpy] = []
        let delegate = DesktopAppDelegate(
            sessionFactory: { DesktopWindowControllerSpy(restoredFrame: $0) },
            detachedSessionFactory: { webPaneId in
                let controller = DesktopWindowControllerSpy(role: .webPane(id: webPaneId))
                detached.append(controller)
                return controller
            },
            restorationStore: WindowRestorationStoreSpy(),
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        let workspace = delegate.openWindow() as! DesktopWindowControllerSpy

        delegate.openWebPaneWindow(webPaneId: "w-abcd1234")
        delegate.openWebPaneWindow(webPaneId: "w-abcd1234")
        delegate.focusWebPaneWindow(webPaneId: "w-abcd1234")

        XCTAssertEqual(detached.count, 1)
        XCTAssertEqual(detached[0].showCount, 3)
        XCTAssertEqual(workspace.detachedWebPaneIds.last, ["w-abcd1234"])
        XCTAssertEqual(detached[0].detachedWebPaneIds.last, ["w-abcd1234"])
        XCTAssertTrue(workspace.windowCommandHandler === delegate)
        XCTAssertTrue(detached[0].windowCommandHandler === delegate)

        delegate.reattachWebPaneWindow(webPaneId: "w-abcd1234")
        XCTAssertEqual(detached[0].closeCount, 1)

        delegate.windowWillClose(Notification(
            name: NSWindow.willCloseNotification,
            object: detached[0].window
        ))
        XCTAssertEqual(workspace.detachedWebPaneIds.last, [])
        XCTAssertEqual(delegate.registry.count, 1)
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testTilesWindowIsASingletonThatHidesTheWorkspacePanelUntilItCloses() {
        var tiles: [DesktopWindowControllerSpy] = []
        let store = WindowRestorationStoreSpy()
        let savedFrame = NSRect(x: 1_600, y: 40, width: 900, height: 700)
        store.tilesToLoad = TilesWindowRestoration(frame: savedFrame, open: false, fullScreen: false)
        let delegate = DesktopAppDelegate(
            sessionFactory: { DesktopWindowControllerSpy(restoredFrame: $0) },
            tilesSessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame, role: .tiles)
                tiles.append(controller)
                return controller
            },
            restorationStore: store,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        let workspace = delegate.openWindow() as! DesktopWindowControllerSpy

        delegate.showTilesWindow()
        delegate.openTilesWindow()
        delegate.openTilesWindow()
        delegate.showTilesWindow()

        XCTAssertEqual(tiles.count, 1)
        XCTAssertEqual(tiles[0].restoredFrame, savedFrame)
        XCTAssertEqual(tiles[0].showCount, 2)
        XCTAssertEqual(tiles[0].revealCount, 1)
        XCTAssertEqual(workspace.tilesDetached.last, true)
        XCTAssertEqual(tiles[0].tilesDetached.last, true)
        XCTAssertTrue(tiles[0].windowCommandHandler === delegate)
        XCTAssertEqual(store.savedTiles.last?.open, true)

        delegate.reattachTilesWindow()
        XCTAssertEqual(tiles[0].closeCount, 1)
        delegate.windowWillClose(Notification(name: NSWindow.willCloseNotification, object: tiles[0].window))

        XCTAssertEqual(workspace.tilesDetached.last, false)
        XCTAssertEqual(store.savedTiles.last?.open, false)
        XCTAssertEqual(delegate.registry.count, 1)
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testTilesWindowStaysOpenAcrossLaunchesAndReturnsToFullscreen() {
        var tiles: [DesktopWindowControllerSpy] = []
        let store = WindowRestorationStoreSpy()
        let windowedFrame = NSRect(x: 1_600, y: 40, width: 900, height: 700)
        let delegate = DesktopAppDelegate(
            sessionFactory: { DesktopWindowControllerSpy(restoredFrame: $0) },
            tilesSessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame ?? windowedFrame, role: .tiles)
                tiles.append(controller)
                return controller
            },
            restorationStore: store,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        _ = delegate.openWindow()
        delegate.openTilesWindow()
        let windowFrame = tiles[0].window.frame
        tiles[0].isFullScreen = true
        delegate.windowDidEnterFullScreen(Notification(name: NSWindow.didEnterFullScreenNotification, object: tiles[0].window))
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))

        XCTAssertEqual(store.savedTiles.last, TilesWindowRestoration(frame: windowFrame, open: true, fullScreen: true))

        let relaunched = DesktopAppDelegate(
            sessionFactory: { DesktopWindowControllerSpy(restoredFrame: $0) },
            tilesSessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame, role: .tiles)
                tiles.append(controller)
                return controller
            },
            restorationStore: store,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        relaunched.restoreWindows()

        XCTAssertEqual(tiles.count, 2)
        XCTAssertEqual(tiles[1].restoredFrame, windowFrame)
        XCTAssertEqual(tiles[1].enterFullScreenCount, 1)
        // The workspace keeps focus; the tiles window only comes forward.
        XCTAssertEqual(tiles[1].showCount, 0)
        XCTAssertEqual(tiles[1].revealCount, 1)
        relaunched.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testRejectsMalformedDetachedWebPaneIds() {
        var detachedCount = 0
        let delegate = DesktopAppDelegate(
            detachedSessionFactory: { _ in
                detachedCount += 1
                return DesktopWindowControllerSpy()
            },
            restorationStore: WindowRestorationStoreSpy(),
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )

        delegate.openWebPaneWindow(webPaneId: "not-a-pane")

        XCTAssertEqual(detachedCount, 0)
    }

    func testMenuActionsRouteToTheKeyWindowAndNewWindowCreatesAnIndependentSession() {
        var created: [DesktopWindowControllerSpy] = []
        let keyWindow = KeyWindowProviderSpy()
        let store = WindowRestorationStoreSpy()
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame)
                created.append(controller)
                return controller
            },
            restorationStore: store,
            keyWindowProvider: { keyWindow.window },
            visibleFramesProvider: { [] }
        )
        let first = delegate.openWindow() as! DesktopWindowControllerSpy
        let second = delegate.openWindow() as! DesktopWindowControllerSpy

        keyWindow.window = first.window
        delegate.reload(nil)
        XCTAssertEqual(first.reloadCount, 1)
        XCTAssertEqual(second.reloadCount, 0)

        keyWindow.window = second.window
        delegate.reload(nil)
        XCTAssertEqual(first.reloadCount, 1)
        XCTAssertEqual(second.reloadCount, 1)

        delegate.newWindow(nil)
        XCTAssertEqual(created.count, 3)
        XCTAssertEqual(delegate.registry.count, 3)
        XCTAssertEqual(created[2].showCount, 1)
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testStoredZoomIsAppliedToRestoredAndLaterWindows() {
        var created: [DesktopWindowControllerSpy] = []
        let restorationStore = WindowRestorationStoreSpy()
        restorationStore.framesToLoad = [NSRect(x: 0, y: 0, width: 900, height: 700)]
        let zoomStore = ZoomPreferenceStoreSpy()
        zoomStore.percentToLoad = 130
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame)
                created.append(controller)
                return controller
            },
            detachedSessionFactory: { webPaneId in
                let controller = DesktopWindowControllerSpy(role: .webPane(id: webPaneId))
                created.append(controller)
                return controller
            },
            restorationStore: restorationStore,
            zoomStore: zoomStore,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )

        delegate.restoreWindows()
        delegate.newWindow(nil)
        delegate.openWebPaneWindow(webPaneId: "w-abcd1234")

        XCTAssertEqual(created.count, 3)
        XCTAssertTrue(created.allSatisfy { $0.appliedZoomPercents == [130] })
        XCTAssertEqual(zoomStore.savedPercents, [])
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testZoomCommandsRetuneEveryWindowAndPersistImmediately() {
        var created: [DesktopWindowControllerSpy] = []
        let zoomStore = ZoomPreferenceStoreSpy()
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame)
                created.append(controller)
                return controller
            },
            detachedSessionFactory: { webPaneId in
                let controller = DesktopWindowControllerSpy(role: .webPane(id: webPaneId))
                created.append(controller)
                return controller
            },
            restorationStore: WindowRestorationStoreSpy(),
            zoomStore: zoomStore,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        _ = delegate.openWindow()
        delegate.openWebPaneWindow(webPaneId: "w-abcd1234")

        delegate.zoomIn(nil)

        XCTAssertEqual(created.count, 2)
        XCTAssertTrue(created.allSatisfy { $0.appliedZoomPercents == [100, 110] })
        XCTAssertEqual(zoomStore.savedPercents, [110])

        for _ in 0..<20 { delegate.zoomIn(nil) }
        XCTAssertEqual(zoomStore.savedPercents.last, ZoomPreference.maximumPercent)
        let savedAtCeiling = zoomStore.savedPercents.count
        delegate.zoomIn(nil)
        XCTAssertEqual(zoomStore.savedPercents.count, savedAtCeiling)
        XCTAssertEqual(created[0].appliedZoomPercents.last, ZoomPreference.maximumPercent)

        delegate.actualSize(nil)
        XCTAssertEqual(zoomStore.savedPercents.last, 100)
        XCTAssertTrue(created.allSatisfy { $0.appliedZoomPercents.last == 100 })
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testWindowClosureCleansOnlyItsOwnWebHostAndPersistsRemainingFrames() {
        var created: [DesktopWindowControllerSpy] = []
        let store = WindowRestorationStoreSpy()
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame)
                created.append(controller)
                return controller
            },
            restorationStore: store,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        let first = delegate.openWindow() as! DesktopWindowControllerSpy
        let second = delegate.openWindow() as! DesktopWindowControllerSpy

        delegate.windowWillClose(Notification(
            name: NSWindow.willCloseNotification,
            object: first.window
        ))

        XCTAssertEqual(first.cleanUpCount, 1)
        XCTAssertEqual(first.windowActivity, [false])
        XCTAssertEqual(second.cleanUpCount, 0)
        XCTAssertEqual(delegate.registry.count, 1)
        XCTAssertEqual(store.savedFrames.last, [second.window.frame])

        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
        XCTAssertEqual(first.cleanUpCount, 1)
        XCTAssertEqual(second.cleanUpCount, 1)
        XCTAssertTrue(created.allSatisfy { $0.cleanUpCount == 1 })
    }

    func testDetachedWindowsAreExcludedFromWorkspaceRestoration() {
        let store = WindowRestorationStoreSpy()
        let delegate = DesktopAppDelegate(
            sessionFactory: { DesktopWindowControllerSpy(restoredFrame: $0) },
            detachedSessionFactory: {
                DesktopWindowControllerSpy(role: .webPane(id: $0))
            },
            restorationStore: store,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        let workspace = delegate.openWindow() as! DesktopWindowControllerSpy
        delegate.openWebPaneWindow(webPaneId: "w-abcd1234")

        delegate.windowDidMove(Notification(
            name: NSWindow.didMoveNotification,
            object: workspace.window
        ))

        XCTAssertEqual(store.savedFrames.last, [workspace.window.frame])
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testKeyWindowNotificationsPublishActivityOnlyToTheirSession() {
        var created: [DesktopWindowControllerSpy] = []
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame)
                created.append(controller)
                return controller
            },
            restorationStore: WindowRestorationStoreSpy(),
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        let first = delegate.openWindow() as! DesktopWindowControllerSpy
        let second = delegate.openWindow() as! DesktopWindowControllerSpy

        delegate.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification, object: first.window))
        delegate.windowDidResignKey(Notification(name: NSWindow.didResignKeyNotification, object: first.window))

        XCTAssertEqual(first.windowActivity, [true, false])
        XCTAssertTrue(second.windowActivity.isEmpty)
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
        XCTAssertEqual(second.windowActivity, [false])
        XCTAssertEqual(created.count, 2)
    }

    func testOcclusionNotificationsPublishPresentingOnlyToTheirSession() {
        var created: [DesktopWindowControllerSpy] = []
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame)
                created.append(controller)
                return controller
            },
            restorationStore: WindowRestorationStoreSpy(),
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        let first = delegate.openWindow() as! DesktopWindowControllerSpy
        let second = delegate.openWindow() as! DesktopWindowControllerSpy

        // These windows are never ordered front, so the window server reports
        // them as not visible - which is exactly the state the gate cares about.
        delegate.windowDidChangeOcclusionState(
            Notification(name: NSWindow.didChangeOcclusionStateNotification, object: first.window)
        )

        XCTAssertEqual(first.windowPresenting, [first.window.occlusionState.contains(.visible)])
        XCTAssertTrue(second.windowPresenting.isEmpty)
        XCTAssertEqual(created.count, 2)
    }

    func testOcclusionNotificationsForUnknownWindowsAreIgnored() {
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in DesktopWindowControllerSpy(restoredFrame: frame) },
            restorationStore: WindowRestorationStoreSpy(),
            keyWindowProvider: { nil },
            visibleFramesProvider: { [] }
        )
        let tracked = delegate.openWindow() as! DesktopWindowControllerSpy
        let stranger = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 100, height: 100),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )

        delegate.windowDidChangeOcclusionState(
            Notification(name: NSWindow.didChangeOcclusionStateNotification, object: stranger)
        )
        delegate.windowDidChangeOcclusionState(
            Notification(name: NSWindow.didChangeOcclusionStateNotification, object: nil)
        )

        XCTAssertTrue(tracked.windowPresenting.isEmpty)
        stranger.orderOut(nil)
    }

    func testDesktopWindowSessionCleanupIsIdempotentAndReleasesItsContentView() {
        let webHost = DesktopWebHostSpy()
        let frame = NSRect(x: 30, y: 40, width: 900, height: 650)
        let session = DesktopWindowSession(restoredFrame: frame, webHost: webHost)

        session.reload()
        session.applyZoomPercent(120)
        session.reapplyTerminalFrames()
        session.setWindowPresenting(false)
        session.cleanUp()
        session.cleanUp()

        XCTAssertEqual(session.window.frame, frame)
        XCTAssertEqual(webHost.reloadCount, 1)
        XCTAssertEqual(webHost.appliedZoomPercents, [120])
        XCTAssertEqual(webHost.reapplyCount, 1)
        XCTAssertEqual(webHost.cleanUpCount, 1)
        XCTAssertEqual(webHost.windowActivity, [false])
        XCTAssertEqual(webHost.windowPresenting, [false])
        XCTAssertNil(session.window.contentView)
        XCTAssertFalse(session.window.isRestorable)
        session.window.orderOut(nil)
    }

    func testRestoresWindowCountAndFramesAndDockReopenShowsOrCreatesAWindow() {
        let firstFrame = NSRect(x: 10, y: 20, width: 800, height: 600)
        let secondFrame = NSRect(x: 100, y: 120, width: 900, height: 700)
        let visibleFrame = NSRect(x: 0, y: 0, width: 1_920, height: 1_080)
        let store = WindowRestorationStoreSpy()
        store.framesToLoad = [firstFrame, secondFrame]
        var created: [DesktopWindowControllerSpy] = []
        let delegate = DesktopAppDelegate(
            sessionFactory: { frame in
                let controller = DesktopWindowControllerSpy(restoredFrame: frame)
                created.append(controller)
                return controller
            },
            restorationStore: store,
            keyWindowProvider: { nil },
            visibleFramesProvider: { [visibleFrame] }
        )

        delegate.restoreWindows()

        XCTAssertEqual(created.map(\.restoredFrame), [firstFrame, secondFrame])
        XCTAssertEqual(delegate.registry.count, 2)
        XCTAssertEqual(store.requestedVisibleFrames, [[visibleFrame]])
        delegate.handleReopen(hasVisibleWindows: false)
        XCTAssertEqual(created[1].showCount, 2)
        delegate.handleReopen(hasVisibleWindows: true)
        XCTAssertEqual(created[1].showCount, 2)

        for controller in created {
            delegate.windowWillClose(Notification(
                name: NSWindow.willCloseNotification,
                object: controller.window
            ))
        }
        delegate.handleReopen(hasVisibleWindows: false)
        XCTAssertEqual(created.count, 3)
        XCTAssertEqual(delegate.registry.count, 1)
        XCTAssertFalse(delegate.applicationShouldTerminateAfterLastWindowClosed(NSApplication.shared))
        XCTAssertTrue(delegate.applicationSupportsSecureRestorableState(NSApplication.shared))
        delegate.applicationWillTerminate(Notification(name: NSApplication.willTerminateNotification))
    }

    func testWindowDeliversEscapeToContentAndConsumesUnhandledCancellation() throws {
        let window = DesktopWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false
        )
        let responder = EscapeResponderView(frame: .zero)
        window.contentView?.addSubview(responder)
        XCTAssertTrue(window.makeFirstResponder(responder))
        defer {
            _ = window.makeFirstResponder(nil)
            window.contentView = nil
            window.orderOut(nil)
        }

        window.sendEvent(try XCTUnwrap(keyEvent(key: "\u{1b}", modifiers: [], keyCode: 53)))

        XCTAssertEqual(responder.receivedKeys, [53])
        XCTAssertTrue(window.tryToPerform(#selector(NSResponder.cancelOperation(_:)), with: nil))
    }

    func testWindowStillSendsEscapeToTheFocusedTerminal() throws {
        var inputs: [Data] = []
        let surface = TerminalSurface(
            identity: .init(paneId: "%1", attachmentId: "window-escape"),
            ariaLabel: "Terminal", prefersMetal: false
        ) { event in
            if case let .input(data) = event { inputs.append(data) }
        }
        let window = DesktopWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled], backing: .buffered, defer: false
        )
        window.contentView?.addSubview(surface.view)
        XCTAssertTrue(window.makeFirstResponder(surface.view))
        defer {
            _ = window.makeFirstResponder(nil)
            surface.destroy()
            window.contentView = nil
            window.orderOut(nil)
        }

        window.sendEvent(try XCTUnwrap(keyEvent(key: "\u{1b}", modifiers: [], keyCode: 53)))

        XCTAssertEqual(inputs, [Data([0x1b])])
    }

    func testWindowRoutesControlVThroughTheFocusedTerminalResponderChain() throws {
        var inputs: [Data] = []
        let pasteboard = NSPasteboard(name: .init("CommandoDesktopTests.\(UUID().uuidString)"))
        pasteboard.clearContents()
        pasteboard.setString("text", forType: .string)
        defer { pasteboard.clearContents() }
        let surface = TerminalSurface(
            identity: .init(paneId: "%1", attachmentId: "window-control-v"),
            ariaLabel: "Terminal",
            prefersMetal: false,
            pasteboard: pasteboard
        ) { event in
            if case let .input(data) = event { inputs.append(data) }
        }
        let window = DesktopWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.contentView?.addSubview(surface.view)
        let child = FirstResponderChildView(frame: .zero)
        surface.view.addSubview(child)
        XCTAssertTrue(window.makeFirstResponder(child))
        let controlV = try XCTUnwrap(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: .control,
            timestamp: 0,
            windowNumber: window.windowNumber,
            context: nil,
            characters: "v",
            charactersIgnoringModifiers: "v",
            isARepeat: false,
            keyCode: 9
        ))

        window.sendEvent(controlV)

        XCTAssertEqual(inputs, [Data([0x16])])
        _ = window.makeFirstResponder(nil)
        surface.destroy()
        window.contentView = nil
        window.orderOut(nil)
    }

    func testWindowRoutesOptionLeftAndRightAsWordNavigation() throws {
        var inputs: [Data] = []
        let surface = TerminalSurface(
            identity: .init(paneId: "%1", attachmentId: "window-option-arrows"),
            ariaLabel: "Terminal",
            prefersMetal: false
        ) { event in
            if case let .input(data) = event { inputs.append(data) }
        }
        let window = DesktopWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.contentView?.addSubview(surface.view)
        XCTAssertTrue(window.makeFirstResponder(surface.view))
        let optionLeft = try XCTUnwrap(keyEvent(key: "", modifiers: .option, keyCode: 123))
        let optionRight = try XCTUnwrap(keyEvent(key: "", modifiers: .option, keyCode: 124))

        window.sendEvent(optionLeft)
        window.sendEvent(optionRight)

        XCTAssertEqual(inputs, [Data([0x1b, 0x62]), Data([0x1b, 0x66])])
        _ = window.makeFirstResponder(nil)
        surface.destroy()
        window.contentView = nil
        window.orderOut(nil)
    }

    func testWindowRoutesOnlyUnshiftedCommandZoomShortcuts() throws {
        var shortcuts: [String] = []
        let window = DesktopWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        window.zoomShortcutWasPressed = { shortcuts.append($0) }
        let commandMinus = try XCTUnwrap(keyEvent(key: "-", modifiers: .command, keyCode: 27))
        let commandEquals = try XCTUnwrap(keyEvent(key: "=", modifiers: .command, keyCode: 24))
        let commandZero = try XCTUnwrap(keyEvent(key: "0", modifiers: .command, keyCode: 29))
        let commandPlus = try XCTUnwrap(keyEvent(key: "+", modifiers: [.command, .shift], keyCode: 24))

        window.sendEvent(commandMinus)
        window.sendEvent(commandEquals)
        window.sendEvent(commandZero)
        window.sendEvent(commandPlus)

        XCTAssertEqual(shortcuts, ["-", "=", "0"])
        window.zoomShortcutWasPressed = nil
        window.orderOut(nil)
    }

    func testCommandWClosesTheTilesWindowInsteadOfAPane() throws {
        let host = DesktopWebHostSpy()
        let tiles = DesktopWindowSession(role: .tiles, webHost: host)
        defer { tiles.cleanUp() }
        let window = try XCTUnwrap(tiles.window as? DesktopWindow)
        let closePane = NSMenuItem(title: "Close Pane", action: #selector(DesktopWindow.closePane(_:)), keyEquivalent: "w")
        let newPane = NSMenuItem(title: "New Pane", action: #selector(DesktopWindow.newPane(_:)), keyEquivalent: "t")
        XCTAssertTrue(window.validateMenuItem(closePane))
        XCTAssertFalse(window.validateMenuItem(newPane))

        tiles.show()
        XCTAssertTrue(window.isVisible)
        window.closePane(nil)

        XCTAssertFalse(window.isVisible)
        XCTAssertTrue(host.paneShortcuts.isEmpty)
    }

    func testWindowRoutesPaneShortcutsToItsOwnHostWithoutTerminalInput() throws {
        let firstHost = DesktopWebHostSpy()
        let secondHost = DesktopWebHostSpy()
        let first = DesktopWindowSession(webHost: firstHost)
        let second = DesktopWindowSession(webHost: secondHost)
        defer { first.cleanUp(); second.cleanUp() }
        var terminalInput: [Data] = []
        let surface = TerminalSurface(
            identity: .init(paneId: "%1", attachmentId: "pane-shortcuts"),
            ariaLabel: "Terminal",
            prefersMetal: false
        ) { event in
            if case let .input(data) = event { terminalInput.append(data) }
        }
        defer { surface.destroy() }
        firstHost.rootView.addSubview(surface.view)
        XCTAssertTrue(first.window.makeFirstResponder(surface.view))

        first.window.sendEvent(try XCTUnwrap(keyEvent(key: "t", modifiers: .command, keyCode: 17)))
        first.window.sendEvent(try XCTUnwrap(keyEvent(key: "w", modifiers: .command, keyCode: 13)))
        first.window.sendEvent(try XCTUnwrap(keyEvent(key: "t", modifiers: [.command, .shift], keyCode: 17)))
        first.window.sendEvent(try XCTUnwrap(keyEvent(key: "t", modifiers: .command, keyCode: 17, isARepeat: true)))
        first.window.sendEvent(try XCTUnwrap(keyEvent(key: "t", modifiers: [.command, .shift], keyCode: 17, isARepeat: true)))

        XCTAssertEqual(firstHost.paneShortcuts, ["t", "w", "T"])
        XCTAssertTrue(secondHost.paneShortcuts.isEmpty)
        XCTAssertTrue(terminalInput.isEmpty)
        (second.window as? DesktopWindow)?.newPane(nil)
        (second.window as? DesktopWindow)?.closePane(nil)
        XCTAssertEqual(secondHost.paneShortcuts, ["t", "w"])
    }

    private func keyEvent(
        key: String,
        modifiers: NSEvent.ModifierFlags,
        keyCode: UInt16,
        isARepeat: Bool = false
    ) -> NSEvent? {
        NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: modifiers,
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: key,
            charactersIgnoringModifiers: key,
            isARepeat: isARepeat,
            keyCode: keyCode
        )
    }
}
