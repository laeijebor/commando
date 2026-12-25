import AppKit
import ApplicationServices

/// A window as its app describes it at one moment.
struct WindowSnapshot: Sendable {
    var id: CGWindowID
    var node: AXNode
    var title: String
    var frame: CGRect
    var kind: WindowKind
    var canResize: Bool
    var minimized: Bool
    var fullScreen: Bool
}

enum AppEvent: Sendable {
    /// Watching works from here on; whatever happened before went unnoticed.
    case ready
    /// Another window of the app came to its front, or a new one opened.
    case frontWindow
    /// Windows opened, closed, were renamed or minimized.
    case windows
    /// A window was moved or resized, by whomever.
    case moved
    /// Typing goes somewhere else, or the caret moved.
    case focus
}

/// Accessibility for one running app, on a queue of its own: an app that hangs holds up nothing
/// but itself.
final class AppAccess: @unchecked Sendable {
    let pid: pid_t
    let app: AXNode
    @MainActor var onEvent: ((AppAccess, AppEvent) -> Void)?

    private let queue: DispatchQueue
    // Only touched on `queue`.
    private var observer: AXObserver?
    private var known: [CGWindowID: AXNode] = [:]
    /// How often a window the WindowServer lists could not be found through Accessibility. Some
    /// never can.
    private var misses: [CGWindowID: Int] = [:]
    /// The last `windows()` ran out of time.
    private(set) var isWorthAnotherLook = false
    // Only touched on the main thread.
    @MainActor private var source: CFRunLoopSource?
    @MainActor private var isInvalid = false

    init(pid: pid_t) {
        self.pid = pid
        app = AXNode(element: AXUIElementCreateApplication(pid))
        queue = DispatchQueue(label: "co.commando.control-host.ax.\(pid)", qos: .userInitiated)
    }

    /// An app gets this long to answer each question before it counts as hanging.
    static let timeout: Float = 1
    static func setTimeout() { AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), timeout) }

    /// Runs `work` on the app's queue. Nil when the app does not answer, without trying `work`.
    func run<Result>(_ work: @escaping (AppAccess) -> Result?) async -> Result? {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume(returning: self.answers ? work(self) : nil) }
        }
    }

    /// Asks the main actor something from inside `run`. The main thread never waits for an app's
    /// queue, or this would lock up both.
    static func onMain<Result>(_ question: @MainActor () -> Result) -> Result {
        DispatchQueue.main.sync { MainActor.assumeIsolated(question) }
    }

    private var answers: Bool {
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(app.element, kAXRoleAttribute as CFString, &value)
        return error != .cannotComplete && error != .invalidUIElement && error != .apiDisabled
    }

    // MARK: Watching

    private static let notifications: [String: AppEvent] = [
        kAXFocusedWindowChangedNotification: .frontWindow,
        kAXMainWindowChangedNotification: .frontWindow,
        kAXWindowCreatedNotification: .frontWindow,
        kAXWindowDeminiaturizedNotification: .frontWindow,
        kAXWindowMiniaturizedNotification: .windows,
        kAXTitleChangedNotification: .windows,
        kAXUIElementDestroyedNotification: .windows,
        kAXWindowMovedNotification: .moved,
        kAXWindowResizedNotification: .moved,
        kAXFocusedUIElementChangedNotification: .focus,
        kAXSelectedTextChangedNotification: .focus,
    ]

    @MainActor
    func watch() { queue.async { self.startObserving(retries: 6, delay: 0.2) } }

    private func startObserving(retries: Int, delay: TimeInterval) {
        guard observer == nil else { return }
        var created: AXObserver?
        let callback: AXObserverCallback = { _, _, name, context in
            guard let context, let event = AppAccess.notifications[name as String] else { return }
            let access = Unmanaged<AppAccess>.fromOpaque(context).takeUnretainedValue()
            // The observer's source is on the main run loop.
            MainActor.assumeIsolated { access.onEvent?(access, event) }
        }
        if AXObserverCreate(pid, callback, &created) == .success, let created {
            let context = Unmanaged.passUnretained(self).toOpaque()
            let results = Self.notifications.keys
                .filter { $0 != kAXUIElementDestroyedNotification }
                .map { AXObserverAddNotification(created, app.element, $0 as CFString, context) }
            if results.contains(.success) {
                observer = created
                let source = AXObserverGetRunLoopSource(created)
                DispatchQueue.main.async {
                    guard !self.isInvalid else { return }
                    self.source = source
                    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
                    self.onEvent?(self, .ready)
                }
                return
            }
        }
        // An app that is still launching does not answer yet.
        guard retries > 0 else { return }
        queue.asyncAfter(deadline: .now() + delay) { [weak self] in self?.startObserving(retries: retries - 1, delay: delay * 2) }
    }

    /// Must be called before letting go of this object: the observer points at it unretained.
    @MainActor
    func invalidate() {
        isInvalid = true
        onEvent = nil
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        source = nil
    }

    // MARK: Windows (on `queue`, inside `run`)

    /// The window in front in this app, with the ids of every window it lists right now.
    func frontWindow() -> (window: WindowSnapshot, listed: Set<CGWindowID>)? {
        var node = app.node(kAXFocusedWindowAttribute) ?? app.node(kAXMainWindowAttribute)
        // A sheet belongs to the window it hangs from and moves with it.
        while let sheet = node, [kAXSheetRole, kAXDrawerRole].contains(sheet.string(kAXRoleAttribute) ?? "") { node = sheet.node(kAXParentAttribute) }
        guard let node, let window = snapshot(node) else { return nil }
        return (window, Set(app.nodes(kAXWindowsAttribute).compactMap(\.windowID)))
    }

    /// Every window of the app that a person would call one, on any Space.
    func windows() -> [WindowSnapshot] {
        var nodes = app.nodes(kAXWindowsAttribute)
        nodes += [app.node(kAXFocusedWindowAttribute), app.node(kAXMainWindowAttribute)].compactMap { $0 }
        var listed: Set<CGWindowID> = []
        for node in nodes { if let id = node.windowID { remember(node, id); listed.insert(id) } }

        let elsewhere = WindowServer.windowsOnSpaces(pid: pid).subtracting(listed)
        findWindows(elsewhere.subtracting(known.keys).filter { misses[$0, default: 0] < 3 })
        isWorthAnotherLook = elsewhere.subtracting(known.keys).contains { misses[$0, default: 0] < 3 }
        return known.keys.filter { listed.contains($0) || elsewhere.contains($0) }.sorted()
            .compactMap { id in known[id].flatMap(snapshot) }
            .filter { $0.kind != .ignored }
    }

    func window(_ id: CGWindowID) -> WindowSnapshot? {
        if known[id] == nil { _ = windows() }
        return known[id].flatMap(snapshot)
    }

    func snapshot(_ node: AXNode) -> WindowSnapshot? {
        guard let id = node.windowID, let values = node.values([
            kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXPositionAttribute, kAXSizeAttribute,
            kAXMinimizedAttribute, "AXFullScreen", kAXModalAttribute,
        ]), let position = AXNode.point(values[kAXPositionAttribute]), let size = AXNode.size(values[kAXSizeAttribute]) else { return nil }
        remember(node, id)
        return WindowSnapshot(
            id: id, node: node, title: values[kAXTitleAttribute] as? String ?? "", frame: CGRect(origin: position, size: size),
            kind: .of(role: values[kAXRoleAttribute] as? String, subrole: values[kAXSubroleAttribute] as? String, isModal: values[kAXModalAttribute] as? Bool ?? false, size: size),
            canResize: node.canSet(kAXSizeAttribute),
            minimized: values[kAXMinimizedAttribute] as? Bool ?? false, fullScreen: values["AXFullScreen"] as? Bool ?? false
        )
    }

    private func remember(_ node: AXNode, _ id: CGWindowID) {
        guard known.updateValue(node, forKey: id) != node, let observer else { return }
        AXObserverAddNotification(observer, node.element, kAXUIElementDestroyedNotification as CFString, Unmanaged.passUnretained(self).toOpaque())
    }

    /// Looks for windows on other Spaces by element number. Windows get low numbers, so this ends
    /// early; the limits are for apps that never give theirs up.
    private func findWindows(_ wanted: Set<CGWindowID>) {
        var missing = wanted
        let deadline = Date(timeIntervalSinceNow: 1.5)
        var number: UInt64 = 0
        while !missing.isEmpty, number < 1000, Date() < deadline {
            if let node = AXNode.numbered(number, pid: pid), let id = node.windowID, missing.contains(id), node.string(kAXRoleAttribute) == kAXWindowRole {
                remember(node, id)
                missing.remove(id)
            }
            number += 1
        }
        for id in missing { misses[id, default: 0] += 1 }
    }
}

enum WindowServer {
    private static let connection = PrivateSymbols.find("CGSMainConnectionID", as: (@convention(c) () -> Int32).self)
    private static let spaces = PrivateSymbols.find("CGSCopySpacesForWindows", as: (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self)

    private static let managedSpaces = PrivateSymbols.find("CGSCopyManagedDisplaySpaces", as: (@convention(c) (Int32) -> Unmanaged<CFArray>?).self)

    /// Whether the window shares a full screen Space with another one. False when this macOS does
    /// not say.
    static func isInSplitView(_ id: CGWindowID) -> Bool {
        guard let connection, let list = managedSpaces?(connection())?.takeRetainedValue() as? [[String: Any]] else { return false }
        return SplitView.pairs(in: list).contains { $0.contains(id) }
    }

    /// Also answers for minimized windows, which the window lists for the screen leave out.
    static func owner(of id: CGWindowID) -> pid_t? {
        var number = UnsafeRawPointer(bitPattern: UInt(id))
        guard let ids = CFArrayCreate(nil, &number, 1, nil), let list = CGWindowListCreateDescriptionFromArray(ids) as? [[String: Any]] else { return nil }
        return list.first?[kCGWindowOwnerPID as String] as? pid_t
    }

    /// Every ordinary window of other processes, on any Space or minimized, without asking its app.
    /// The frames are those Accessibility gives.
    static func everyWindow() -> [ListedWindow] {
        let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return list.compactMap { window in
            guard window[kCGWindowLayer as String] as? Int == 0, let id = window[kCGWindowNumber as String] as? CGWindowID,
                  let pid = window[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(),
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary, let frame = CGRect(dictionaryRepresentation: bounds) else { return nil }
            return ListedWindow(id: id, pid: pid, frame: frame)
        }
    }

    /// Windows of a process that are on some Space, showing or not. Closed windows an app keeps
    /// around and the background tabs of a tab group are on none.
    static func windowsOnSpaces(pid: pid_t) -> Set<CGWindowID> {
        guard let connection, let spaces,
              let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
        let candidates = list.filter {
            $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0 && $0[kCGWindowAlpha as String] as? Double ?? 0 > 0
        }.compactMap { $0[kCGWindowNumber as String] as? CGWindowID }
        let everySpace: Int32 = 7
        return Set(candidates.filter { id in
            let found = spaces(connection(), everySpace, [id] as CFArray)?.takeRetainedValue()
            return found.map { CFArrayGetCount($0) > 0 } ?? false
        })
    }
}
