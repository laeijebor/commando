import AppKit
import CommandoControlProtocol

/// Brings windows onto the streamed display as they come to the front, and puts every one of them
/// back where it was. What it changed is journaled before it changes it.
@MainActor
final class WindowStager {
    enum Reason {
        /// The window came to the front by itself.
        case front
        /// The viewer picked it.
        case asked
        /// The viewer asked for it to fill the display.
        case fill
    }

    private struct Staged {
        let access: AppAccess
        let node: AXNode
        let kind: WindowKind
        let canResize: Bool
        var origin: WindowOrigin
        /// The size it had before it was made to fit.
        var natural: CGSize
        var frame: CGRect
        var isOversized = false
        /// The viewer asked for this one to fill the display, whatever the setting says.
        var alwaysFills = false
        /// Minimized from where it came from; layouts leave it there.
        var isAway = false
    }

    /// The set of staged or oversized windows changed.
    var onChange: (() -> Void)?

    private let url: URL
    private var journal: SessionJournal
    private var display = StreamedDisplay(id: 0, mode: .mirror, bounds: .zero)
    /// Set while a virtual display is streamed: windows must not go back there.
    private var virtualUUID: String?
    private var usable = CGRect.zero
    private var fillWindows = true
    private var isActive = false
    /// Bumped whenever staged windows have to be laid out again.
    private var layout = 0
    private var staged: [CGWindowID: Staged] = [:]
    /// Each window's moves happen one after the other.
    private var moves: [CGWindowID: Task<Void, Never>] = [:]
    /// The window the viewer sent away. It stays there until something else comes to the front.
    private var released: CGWindowID?
    private var minimizedBefore: Set<CGWindowID> = []

    init(options: HostOptions) {
        url = SessionJournal.url(port: options.port)
        journal = SessionJournal.load(from: url)
        journal.home = Displays.mainUUID
    }

    var isStaging: Bool { isActive && display.mode == .fit }

    // MARK: Session

    func start(display: StreamedDisplay, fillWindows: Bool, hideDock: Bool) {
        isActive = true
        self.fillWindows = fillWindows
        adopt(display)
        if hideDock { self.hideDock() }
    }

    private func adopt(_ display: StreamedDisplay) {
        self.display = display
        virtualUUID = display.mode == .fit ? Displays.uuid(of: display.id) : nil
        // The virtual display already was the main one when this object was made.
        if journal.home == virtualUUID { journal.home = Displays.all.first { $0.uuid != virtualUUID }?.uuid }
        usable = Displays.usableArea(of: display.id, bounds: display.bounds)
    }

    func update(display: StreamedDisplay) {
        let changed = display != self.display
        adopt(display)
        if changed { layOutAgain() }
    }

    func update(fillWindows: Bool) {
        guard fillWindows != self.fillWindows else { return }
        self.fillWindows = fillWindows
        layOutAgain()
    }

    /// NSScreen learns about display changes after CoreGraphics does, and the menu bar and Dock
    /// can change on their own.
    func screensChanged() {
        guard isActive else { return }
        let area = Displays.usableArea(of: display.id, bounds: display.bounds)
        guard area != usable else { return }
        usable = area
        layOutAgain()
    }

    private func layOutAgain() {
        layout += 1
        for id in staged.keys { move(id) { await self.settle(id) } }
        // macOS rearranges windows itself for a while after a display changed.
        check(Array(staged.keys), after: [800, 1200])
    }

    /// Brings back windows that something else moved off the display.
    private func check(_ ids: [CGWindowID], after delays: [Int]) {
        Task {
            for delay in delays {
                try? await Task.sleep(for: .milliseconds(delay))
                for id in ids {
                    guard isActive else { return }
                    guard let window = staged[id], !window.isAway, let frame = await window.access.run({ _ in window.node.frame }) else { continue }
                    if DesktopGeometry.overlap(frame, display.bounds) == 0 { move(id) { await self.settle(id) } }
                }
            }
        }
    }

    /// Noted on the first look at each app, because by the time a window is staged it no longer is.
    func noteMinimized(_ ids: [CGWindowID]) { minimizedBefore.formUnion(ids) }

    func isOversized(_ id: CGWindowID) -> Bool { staged[id]?.isOversized ?? false }

    func forget(pid: pid_t) {
        let ids = staged.filter { $0.value.access.pid == pid }.keys
        for id in ids { staged[id] = nil; moves[id] = nil }
        journal.windows.removeAll { $0.pid == pid }
        save()
    }

    // MARK: Staging

    /// The viewer picked an app, so its window may come even if it was sent away before.
    func welcomeBack() { released = nil }

    /// False when the app has no window in front, or does not answer.
    func stageFront(of access: AppAccess) async -> Bool {
        guard isStaging else { return true }
        guard let front = await access.run({ $0.frontWindow() }) else { return false }
        stage(front.window, listed: front.listed, of: access, because: .front)
        return true
    }

    func stage(_ window: WindowSnapshot, listed: Set<CGWindowID>, of access: AppAccess, because reason: Reason) {
        // Filling is a request of its own and also works on one of the Mac's own displays.
        guard isActive, isStaging || reason == .fill, window.kind != .ignored else { return }
        if window.id == released, reason == .front { return }
        released = nil

        if let known = staged[window.id] {
            staged[window.id]?.alwaysFills = known.alwaysFills || reason == .fill
            staged[window.id]?.frame = window.frame
            // Where the user put it on the display is up to them.
            let isHere = DesktopGeometry.overlap(window.frame, display.bounds) > 0
            staged[window.id]?.isAway = false
            if !isHere || reason == .fill { move(window.id) { await self.settle(window.id) } }
            return
        }

        guard let started = ProcessInfoReader.startTime(of: access.pid) else { return }
        let origin = journal.origin(of: window.id, pid: access.pid, started: started)
            ?? StagingRules.tabSibling(pid: access.pid, frame: window.frame, listed: listed, staged: summaries)?.origin
            ?? WindowOrigin.of(
                frame: window.frame, fullScreen: window.fullScreen,
                minimized: window.minimized || minimizedBefore.contains(window.id), displays: Displays.all, streamed: virtualUUID, home: journal.home
            )
        staged[window.id] = Staged(
            access: access, node: window.node, kind: window.kind, canResize: window.canResize, origin: origin,
            natural: origin.frame.size, frame: window.frame, alwaysFills: reason == .fill
        )
        journal.record(.init(id: window.id, pid: access.pid, started: started, origin: origin))
        save()
        let isFullScreen = window.fullScreen
        move(window.id) {
            if isFullScreen { await self.leaveFullScreen(window.id) }
            await self.settle(window.id)
            // An app that has just left full screen gives the window its old frame once the
            // animation is over, seconds after it said it was done.
            if isFullScreen { self.check([window.id], after: Array(repeating: 500, count: 10)) }
        }
    }

    private var summaries: [StagedSummary] {
        staged.map { StagedSummary(id: $0.key, pid: $0.value.access.pid, frame: $0.value.frame, origin: $0.value.origin) }
    }

    /// The frame to go back to only shows once the window is out of full screen.
    private func leaveFullScreen(_ id: CGWindowID) async {
        guard let window = staged[id], let frame = await window.access.run({ _ in WindowMover.leaveFullScreen(window.node) }) else { return }
        guard var origin = staged[id]?.origin else { return }
        origin = WindowOrigin.of(frame: frame, fullScreen: origin.fullScreen, minimized: origin.minimized, displays: Displays.all, streamed: virtualUUID, home: journal.home)
        staged[id]?.origin = origin
        staged[id]?.natural = frame.size
        guard let index = journal.windows.firstIndex(where: { $0.id == id }) else { return }
        journal.windows[index].origin = origin
        save()
    }

    /// Puts a staged window in its place, again if the display changed meanwhile.
    private func settle(_ id: CGWindowID) async {
        while isActive, let window = staged[id], !window.isAway {
            let round = layout
            let area = usable
            let placement = Placement.staged(kind: window.kind, canResize: window.canResize, fill: fillWindows || window.alwaysFills, in: area)
            let frame = await window.access.run { access in
                // The user made it full screen on the display: macOS keeps that fitting.
                window.node.bool("AXFullScreen") ? window.node.frame : WindowMover.place(window.node, placement, natural: window.natural, app: access.app)
            }
            guard let frame, staged[id] != nil else { return }
            staged[id]?.frame = frame
            staged[id]?.isOversized = StagingRules.isOversized(frame.size, in: display.mode == .fit ? area : display.bounds)
            onChange?()
            if round == layout { return }
        }
    }

    @discardableResult
    private func move(_ id: CGWindowID, _ work: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        let earlier = moves[id]
        let task = Task { await earlier?.value; await work() }
        moves[id] = task
        return task
    }

    // MARK: Putting back

    /// The viewer sends one window back. False when it was never moved, or has nowhere to go.
    func release(_ id: CGWindowID) async -> Bool {
        guard staged[id] != nil else { return false }
        released = id
        await move(id) { await self.putBack(id) }.value
        onChange?()
        if staged[id] != nil { released = nil }
        return staged[id] == nil
    }

    /// A virtual display that is not the main one has no Dock to minimize into, and there macOS
    /// ignores the request. The window then minimizes from where it came from.
    func minimize(_ window: WindowSnapshot, of access: AppAccess) async {
        let isStaged = staged[window.id] != nil
        guard await access.run({ _ in WindowMover.minimize(window.node, patience: isStaged ? 0.6 : 2) }) == false, let known = staged[window.id],
              let placement = known.origin.wayBack(displays: Displays.all, home: journal.home, streamed: virtualUUID, canResize: known.canResize).placement else { return }
        staged[window.id]?.isAway = true
        released = window.id
        await move(window.id) {
            let frame = await access.run { access in
                let frame = WindowMover.place(window.node, placement, natural: known.origin.frame.size, app: access.app)
                WindowMover.minimize(window.node, patience: 1.2)
                return frame
            }
            if let frame { self.staged[window.id]?.frame = frame }
        }.value
    }

    private func putBack(_ id: CGWindowID) async {
        guard let window = staged[id] else { return }
        let way = window.origin.wayBack(displays: Displays.all, home: journal.home, streamed: virtualUUID, canResize: window.canResize)
        // As on a Mac without a screen, or with its lid shut.
        guard let placement = way.placement else { return }
        var origin = window.origin
        if case .meanwhile = way { origin.fullScreen = false }
        let done = await window.access.run { [origin] in WindowMover.restore(window.node, to: placement, origin: origin, app: $0.app) }
        // An app that hangs keeps its entry in the journal and gets another try later.
        guard done == true else { return }
        staged[id] = nil
        moves[id] = nil
        // So does a window that still has to go back to a display that is away.
        guard case .home = way else { return }
        journal.windows.removeAll { $0.id == id }
        save()
    }

    /// Everything back as it was, apart from what hanging apps still owe.
    func stop() async {
        isActive = false
        let order = staged.keys.sorted()
        // Several windows can move at once, but macOS animates one full screen change at a time.
        let slow = order.filter { staged[$0]?.origin.restoreStage == 2 }
        await finish(within: 5) {
            for stage in [0, 1] {
                let tasks = order.filter { self.staged[$0]?.origin.restoreStage == stage }.map { id in self.move(id) { await self.putBack(id) } }
                for task in tasks { await task.value }
            }
        }
        for id in slow {
            let task = move(id) { await self.putBack(id) }
            await finish(within: 6) { await task.value }
        }
        restoreDock()
        staged = [:]
        moves = [:]
        released = nil
        minimizedBefore = []
        onChange?()
    }

    private func finish(within seconds: Double, _ work: @escaping @MainActor () async -> Void) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            var isDone = false
            @MainActor func end() {
                guard !isDone else { return }
                isDone = true
                continuation.resume()
            }
            Task { @MainActor in await work(); end() }
            Task { @MainActor in try? await Task.sleep(for: .seconds(seconds)); end() }
        }
    }

    // MARK: The Dock

    /// On a phone-sized display the Dock would take a tenth of the screen, and the viewer has its own.
    private func hideDock() {
        guard DockControl.hidesAutomatically == false else { return }
        journal.showDock = true
        save()
        DockControl.setHidesAutomatically(true)
    }

    private func restoreDock() {
        guard journal.showDock else { return }
        DockControl.setHidesAutomatically(false)
        journal.showDock = false
        save()
    }

    private func save() { journal.save(to: url) }

    // MARK: After a crash

    static func hasLeftovers(options: HostOptions) -> Bool { !SessionJournal.load(from: SessionJournal.url(port: options.port)).isEmpty }

    /// Puts back what the journal still lists: after a crash everything, after a normal session
    /// only windows whose app was hanging or whose display is away.
    static func putBackLeftovers(options: HostOptions) async {
        let url = SessionJournal.url(port: options.port)
        let journal = SessionJournal.load(from: url)
        guard !journal.isEmpty else { return }
        if journal.showDock, options.sandboxPIDs == nil { DockControl.setHidesAutomatically(false) }
        let displays = Displays.all
        let windows = journal.windows.filter {
            (options.sandboxPIDs?.contains($0.pid) ?? true) && ProcessInfoReader.startTime(of: $0.pid) == $0.started
        }
        var remaining: [SessionJournal.Window] = []
        for (pid, group) in Dictionary(grouping: windows, by: \.pid) {
            let access = AppAccess(pid: pid)
            let waiting: [SessionJournal.Window]? = await access.run { access in
                group.sorted { $0.origin.restoreStage < $1.origin.restoreStage }.filter { window in
                    guard let found = access.window(window.id) else { return false }
                    guard case .home(let placement) = window.origin.wayBack(displays: displays, home: journal.home, streamed: nil, canResize: found.canResize) else { return true }
                    return !WindowMover.restore(found.node, to: placement, origin: window.origin, app: access.app)
                }
            }
            remaining += waiting ?? group
        }
        SessionJournal(home: journal.home, windows: remaining).save(to: url)
    }
}
