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
    var onNotice: ((Notice) -> Void)?

    private let keeper: JournalKeeper
    private var journal: SessionJournal { keeper.journal }
    /// Bringing windows here ends when `stop` begins, putting them back when it returns: after that
    /// displays may move or vanish, and an app that wakes up later must not act on old plans.
    private var staging = Permit()
    private var restoring = Permit()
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
    private var notes = WindowNotes()
    /// Windows that moved, with the last time they did, until they are looked at.
    private var moved: [pid_t: [AXNode: Date]] = [:]
    /// Until then windows may be moving because displays changed, not because anybody moved them.
    private var quietUntil = Date.distantPast
    private static let unrest: TimeInterval = 4
    /// The virtual display that windows were on last.
    private var lastVirtualUUID: String?
    private let options: HostOptions
    /// When the viewer last heard that a window is in Split View.
    private var toldAboutSplitView: [CGWindowID: Date] = [:]

    init(options: HostOptions) {
        self.options = options
        keeper = JournalKeeper(SessionJournal.url(port: options.port))
        keeper.update { $0.home = Displays.mainUUID }
    }

    var isStaging: Bool { isActive && display.mode == .fit }

    // MARK: Session

    /// How long the notes may hold up the start of a session. An app that takes longer has its
    /// windows looked at when they are brought over.
    private static let noting: TimeInterval = 1.5

    /// Call before the display to stream exists.
    func noteWindows(of apps: [AppAccess]) async {
        // A panel that has just been woken takes a moment to be there.
        for _ in 0..<10 where Displays.all.isEmpty { try? await Task.sleep(for: .milliseconds(100)) }
        if virtualUUID == nil, let main = Displays.mainUUID { keeper.update { $0.home = main } }
        let displays = Displays.all
        var isLate = false
        quietUntil = .distantFuture
        // From a session that ended while the Mac was locked. Nobody can have moved anything since.
        if let waiting = Self.waiting { notes = waiting }
        Self.waiting = nil
        await Self.finish(within: Self.noting) {
            let looks = apps.map { access in
                Task {
                    for look in [AppAccess.listedWindows, AppAccess.windows] {
                        guard let windows = await access.run({ look($0)() }), !isLate else { return }
                        for window in windows { self.note(window, of: access.pid, displays) }
                    }
                    guard let hidden = await access.run({ $0.hidden }), !isLate else { return }
                    for id in hidden { self.note(hidden: id, of: access.pid, displays) }
                }
            }
            for look in looks { await look.value }
        }
        isLate = true
    }

    private func note(_ window: WindowSnapshot, of pid: pid_t, _ displays: [DisplayPlace]) {
        notes.add(window.id, pid: pid, origin: WindowOrigin.of(
            frame: window.frame, fullScreen: window.fullScreen, minimized: window.minimized, displays: displays, streamed: nil, home: journal.home
        ))
        // These are not where they belong right now.
        if let known = staged[window.id] {
            notes.correct(window.id, pid: pid, to: known.origin)
        } else if let owed = journal.windows.first(where: { $0.id == window.id && $0.pid == pid }), owed.isUntouched(now: window.frame, displays: displays) {
            notes.correct(window.id, pid: pid, to: owed.origin)
        }
    }

    /// If the viewer opens its app it is a window like any other, and has to find its way back.
    private func note(hidden id: CGWindowID, of pid: pid_t, _ displays: [DisplayPlace]) {
        guard let frame = WindowServer.frame(of: id) else { return }
        notes.add(id, pid: pid, origin: WindowOrigin.of(
            frame: frame, fullScreen: WindowServer.isFullScreen(id), minimized: false, displays: displays, streamed: nil, home: journal.home
        ))
    }

    func start(display: StreamedDisplay, fillWindows: Bool, hideDock: Bool) {
        isActive = true
        staging = Permit()
        restoring = Permit()
        quietUntil = Date(timeIntervalSinceNow: Self.unrest)
        self.fillWindows = fillWindows
        adopt(display)
        if hideDock { self.hideDock() }
    }

    private func adopt(_ display: StreamedDisplay) {
        self.display = display
        virtualUUID = display.mode == .fit ? Displays.uuid(of: display.id) : nil
        lastVirtualUUID = virtualUUID ?? lastVirtualUUID
        // The virtual display already was the main one when this object was made.
        if virtualUUID != nil, journal.home == virtualUUID { keeper.update { $0.home = Displays.all.first { $0.uuid != virtualUUID }?.uuid } }
        usable = Displays.usableArea(of: display.id, bounds: display.bounds)
    }

    func update(display: StreamedDisplay) {
        quietUntil = Date(timeIntervalSinceNow: Self.unrest)
        let changed = display != self.display
        adopt(display)
        if changed { layOutAgain() }
    }

    func update(fillWindows: Bool) {
        guard fillWindows != self.fillWindows else { return }
        self.fillWindows = fillWindows
        layOutAgain()
    }

    func displaysChanged() { quietUntil = max(quietUntil, Date(timeIntervalSinceNow: Self.unrest)) }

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
        keeper.update { $0.windows.removeAll { $0.pid == pid } }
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
            if isHere { left(window.id, at: window.frame) }
            if !isHere || reason == .fill { move(window.id) { await self.settle(window.id) } }
            return
        }

        // To have it fill the display is worth ending Split View for; coming to the front is not.
        if reason != .fill, WindowServer.isInSplitView(window.id) {
            guard SplitView.shouldTell(wasAsked: reason == .asked, lastTold: toldAboutSplitView[window.id], now: Date()) else { return }
            toldAboutSplitView[window.id] = Date()
            onNotice?(SplitView.notice(app: NSRunningApplication(processIdentifier: access.pid)?.localizedName))
            return
        }

        guard let started = ProcessInfoReader.startTime(of: access.pid) else { return }
        let isMinimized = window.minimized || minimizedBefore.contains(window.id)
        let displays = Displays.all
        let origin = StagingRules.tabSibling(pid: access.pid, frame: window.frame, listed: listed, staged: summaries)?.origin
            ?? notes.origin(of: window.id, pid: access.pid, fullScreen: window.fullScreen)
            ?? journal.origin(of: window.id, pid: access.pid, started: started, now: window.frame, displays: displays)
            ?? WindowOrigin.of(
                frame: window.frame, fullScreen: window.fullScreen, minimized: isMinimized,
                displays: displays, streamed: virtualUUID, home: journal.home
            )
        staged[window.id] = Staged(
            access: access, node: window.node, kind: window.kind, canResize: window.canResize, origin: origin,
            natural: origin.frame.size, frame: window.frame, alwaysFills: reason == .fill
        )
        let known = journal.windows.first { $0.id == window.id && $0.pid == access.pid && $0.started == started }
        keeper.update { $0.record(.init(id: window.id, pid: access.pid, started: started, origin: origin, left: known?.left ?? [])) }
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
        let permit = staging
        guard let window = staged[id],
              let frame = await window.access.run({ _ in permit.isValid ? WindowMover.leaveFullScreen(window.node) : nil }),
              restoring.isValid, var origin = staged[id]?.origin else { return }
        let display = origin.display
        origin = WindowOrigin.of(frame: frame, fullScreen: origin.fullScreen, minimized: origin.minimized, displays: Displays.all, streamed: virtualUUID, home: journal.home)
        // Out of full screen it can land on the streamed display, which took over the corner that
        // frames are counted from. It did not open there.
        if origin.display == nil { origin.display = display }
        staged[id]?.origin = origin
        staged[id]?.natural = frame.size
        keeper.update { journal in
            guard let index = journal.windows.firstIndex(where: { $0.id == id }) else { return }
            journal.windows[index].origin = origin
        }
    }

    /// Puts a staged window in its place, again if the display changed meanwhile.
    private func settle(_ id: CGWindowID) async {
        let permit = staging
        while permit.isValid, let window = staged[id], !window.isAway {
            let round = layout
            let area = usable
            let placement = Placement.staged(kind: window.kind, canResize: window.canResize, fill: fillWindows || window.alwaysFills, in: area)
            left(id, at: placement.target(natural: window.natural), isOnItsWay: true)
            let frame = await window.access.run { access in
                // The user made it full screen on the display: macOS keeps that fitting.
                window.node.bool("AXFullScreen") ? window.node.frame : WindowMover.place(window.node, placement, natural: window.natural, app: access.app, permit: permit)
            }
            guard let frame, permit.isValid, staged[id] != nil else { return }
            staged[id]?.frame = frame
            left(id, at: frame)
            staged[id]?.isOversized = StagingRules.isOversized(frame.size, in: display.mode == .fit ? area : display.bounds)
            onChange?()
            if round == layout { return }
        }
    }

    private func left(_ id: CGWindowID, at frame: CGRect, isOnItsWay: Bool = false) {
        guard let place = RestingPlace(frame, among: Displays.all) else { return }
        keeper.update { $0.left(id, at: [place], isOnItsWay: isOnItsWay) }
    }

    /// The viewer may drag windows about on the display. They still go back at the end, also when
    /// that end is a crash. Dragged to one of the Mac's own displays, they are somebody else's.
    /// And a window that somebody at the Mac moves meanwhile stays where they put it.
    func windowMoved(_ window: AXNode, in access: AppAccess) {
        guard isActive else { return }
        let isLookedAtSoon = moved[access.pid] != nil
        moved[access.pid, default: [:]][window] = Date()
        guard !isLookedAtSoon else { return }
        Task {
            // Dragging reports every step.
            try? await Task.sleep(for: .milliseconds(500))
            let moves = moved.removeValue(forKey: access.pid) ?? [:]
            let windows = await access.run { access in moves.keys.compactMap(access.snapshot) } ?? []
            for window in windows {
                guard isActive else { return }
                if let known = staged[window.id] {
                    guard !known.isAway, DesktopGeometry.overlap(window.frame, display.bounds) > 0, !DesktopGeometry.isClose(window.frame, known.frame) else { continue }
                    staged[window.id]?.frame = window.frame
                    left(window.id, at: window.frame)
                } else if moves[window.node] ?? .distantPast > quietUntil, notes.stray(window, pid: access.pid, displays: Displays.all) != nil {
                    notes.forget(window.id)
                }
            }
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
        await queuePuttingBack(id).value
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
        let permit = staging
        await move(window.id) {
            let frame = await access.run { access -> CGRect? in
                guard let frame = WindowMover.place(window.node, placement, natural: known.origin.frame.size, app: access.app, permit: permit) else { return nil }
                WindowMover.minimize(window.node, patience: 1.2)
                return frame
            }
            guard let frame, permit.isValid else { return }
            self.staged[window.id]?.frame = frame
            self.left(window.id, at: frame)
        }.value
    }

    private func queuePuttingBack(_ id: CGWindowID) -> Task<Void, Never> {
        let permit = restoring
        return move(id) { await self.putBack(id, permit) }
    }

    private func putBack(_ id: CGWindowID, _ permit: Permit) async {
        guard permit.isValid, let window = staged[id] else { return }
        let home = journal.home, streamed = virtualUUID
        let result = await window.access.run { access -> (way: WindowOrigin.WayBack, frame: CGRect?)? in
            // A slow app gets here late, so where the displays are is asked now.
            let way: WindowOrigin.WayBack = AppAccess.onMain {
                guard permit.isValid else { return .nowhere }
                let way = window.origin.wayBack(displays: Displays.all, home: home, streamed: streamed, canResize: window.canResize)
                if let placement = way.placement { self.left(id, at: placement.target(natural: window.origin.frame.size), isOnItsWay: true) }
                return way
            }
            // As on a Mac without a screen, or with its lid shut.
            guard let placement = way.placement else { return nil }
            var origin = window.origin
            if case .meanwhile = way { origin.fullScreen = false }
            return WindowMover.restore(window.node, to: placement, origin: origin, app: access.app, permit: permit) ? (way, window.node.frame) : nil
        }
        // Whatever could not be put back keeps its entry in the journal and gets another try later.
        guard let result, permit.isValid else { return }
        staged[id] = nil
        moves[id] = nil
        // So does a window that still has to go back to a display that is away.
        guard case .home = result.way else {
            if let frame = result.frame { left(id, at: frame) }
            return
        }
        notes.correct(id, pid: window.access.pid, to: window.origin)
        keeper.update { $0.windows.removeAll { $0.id == id } }
    }

    /// Brings no more windows over and shows the Dock again. Windows that are here stay until `stop`.
    func stopStaging() {
        isActive = false
        staging.revoke()
        restoreDock()
    }

    /// `HostSession` removes the display after 20 seconds, whether `stop` has returned or not.
    private static let patience: TimeInterval = 14

    /// Everything back as it was, apart from what hanging apps still owe. Those are not touched any
    /// more once this returns.
    func stop() async {
        stopStaging()
        let deadline = Date(timeIntervalSinceNow: Self.patience)
        let order = staged.keys.sorted()
        // Several windows can move at once, but macOS animates one full screen change at a time.
        let slow = order.filter { staged[$0]?.origin.restoreStage == 2 }
        await Self.finish(within: 5) {
            for stage in [0, 1] {
                let tasks = order.filter { self.staged[$0]?.origin.restoreStage == stage }.map(self.queuePuttingBack)
                for task in tasks { await task.value }
            }
        }
        for id in slow {
            let remaining = deadline.timeIntervalSinceNow
            guard remaining > 0 else { break }
            let task = queuePuttingBack(id)
            await Self.finish(within: min(6, remaining)) { await task.value }
        }
        restoring.revoke()
        staged = [:]
        moves = [:]
        released = nil
        minimizedBefore = []
        onChange?()
    }

    /// The session is over: the journal is free for the next one, or for what is left to put back.
    func close() { keeper.close() }

    private static func finish(within seconds: Double, _ work: @escaping @MainActor () async -> Void) async {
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
        keeper.update { $0.showDock = true }
        DockControl.setHidesAutomatically(true)
    }

    private func restoreDock() {
        guard journal.showDock else { return }
        DockControl.setHidesAutomatically(false)
        keeper.update { $0.showDock = false }
    }

    // MARK: After a crash

    /// False while a session has them in its care.
    static func hasLeftovers(options: HostOptions) -> Bool {
        let url = SessionJournal.url(port: options.port)
        return !JournalKeeper.isKept(url) && !SessionJournal.load(from: url).isEmpty
    }

    /// Puts back what the journal still lists: after a crash everything, after a normal session
    /// only windows whose app was hanging or whose display is away. This can be days later, so a
    /// window that is not where it was left stays where it is now. A session that starts meanwhile
    /// takes over.
    static func putBackLeftovers(options: HostOptions) async {
        // Behind the lock screen windows do not move. `DesktopController` tries again after it.
        guard hasLeftovers(options: options), !ScreenLock.isLocked else { return }
        let keeper = JournalKeeper(SessionJournal.url(port: options.port))
        await putBack(whatIsIn: keeper, options: options, permit: keeper.permit)
        keeper.close()
    }

    /// Everything in the journal, or `only` some windows while a session is using it.
    private static func putBack(whatIsIn keeper: JournalKeeper, only: Set<CGWindowID>? = nil, options: HostOptions, permit: Permit) async {
        let journal = keeper.journal
        let chosen = journal.windows.filter { only?.contains($0.id) ?? true }
        if only == nil, journal.showDock {
            if options.sandboxPIDs == nil { DockControl.setHidesAutomatically(false) }
            keeper.update { $0.showDock = false }
        }
        let windows = chosen.filter {
            (options.sandboxPIDs?.contains($0.pid) ?? true) && ProcessInfoReader.startTime(of: $0.pid) == $0.started
        }
        var remaining: [SessionJournal.Window] = []
        for (pid, group) in Dictionary(grouping: windows, by: \.pid) {
            let access = AppAccess(pid: pid)
            let waiting: [SessionJournal.Window]? = await access.run { access in
                group.sorted { $0.origin.restoreStage < $1.origin.restoreStage }.filter { window in
                    // On another Space it can take more than one look to find it.
                    guard let found = access.window(window.id) else { return WindowServer.owner(of: window.id) == pid }
                    let next = AppAccess.onMain {
                        let next = window.next(now: found.frame, canResize: found.canResize, displays: Displays.all, home: journal.home)
                        if case .putBack(let placement) = next, let target = RestingPlace(placement.target(natural: window.origin.frame.size), among: Displays.all) {
                            keeper.update { $0.left(window.id, at: [target], isOnItsWay: true) }
                        }
                        return next
                    }
                    switch next {
                    case .putBack(let placement): return !WindowMover.restore(found.node, to: placement, origin: window.origin, app: access.app, permit: permit)
                    case .wait: return true
                    case .leaveAlone:
                        Log.note("window \(window.id) is at \(found.frame), not where it was left, so it stays there")
                        return false
                    }
                }
            }
            remaining += waiting ?? group
        }
        let done = Set(chosen.map(\.id)).subtracting(remaining.map(\.id))
        keeper.update { $0.windows.removeAll { done.contains($0.id) } }
    }

    // MARK: Windows macOS moved

    /// Notes of a session that ended behind the lock screen, for when it is gone.
    private static var waiting: WindowNotes?
    static var isWaitingForUnlock: Bool { waiting != nil }

    /// Windows this session never touched can have moved all the same: macOS rearranges them when
    /// the main display changes, and again when it changes back. Call once the virtual display is
    /// gone, whether the session goes on or is over.
    func putBackStrays() async {
        let notes = notes
        self.notes = WindowNotes()
        await Self.putBack(notes, options: options, gone: lastVirtualUUID, keeper: keeper.permit.isValid ? keeper : nil)
    }

    /// The Mac was unlocked. A session that is running by now shows the Mac's own displays, or it
    /// would have taken the notes over: these windows are none of its own, and share its journal.
    static func putBackWaiting(options: HostOptions) async {
        guard let notes = waiting, !ScreenLock.isLocked else { return }
        waiting = nil
        await putBack(notes, options: options, gone: nil, keeper: JournalKeeper.current(SessionJournal.url(port: options.port)))
    }

    private static func putBack(_ notes: WindowNotes, options: HostOptions, gone: String?, keeper current: JournalKeeper?) async {
        guard !notes.isEmpty else { return }
        guard !ScreenLock.isLocked else { waiting = notes; return }
        let url = SessionJournal.url(port: options.port)
        guard current != nil || !JournalKeeper.isKept(url) else { return }
        let keeper = current ?? JournalKeeper(url)
        // A session that starts now takes the journal over, and the windows with it.
        let permit = Permit(needing: keeper.permit)
        await finish(within: 5) {
            await displaysSettle(without: gone)
            var seen: [CGWindowID: CGRect] = [:]
            // The second look is for apps that were too busy to answer the first time.
            for pause in [0, 800] {
                try? await Task.sleep(for: .milliseconds(pause))
                guard permit.isValid else { return }
                let (strays, frames) = await strays(from: notes, owed: Set(keeper.journal.windows.map(\.id)), seen: seen)
                seen = frames
                guard permit.isValid, !strays.isEmpty else { continue }
                Log.note("putting back \(strays.count) windows that macOS moved")
                // From here on they are like any window the session moved, also after a crash.
                keeper.update { journal in strays.forEach { journal.record($0) } }
                await putBack(whatIsIn: keeper, only: Set(strays.map(\.id)), options: options, permit: permit)
            }
        }
        permit.revoke()
        // Also when an app took too long: what is left needs the journal free to get another try.
        if current == nil { keeper.close() }
    }

    private static func displaysSettle(without gone: String?) async {
        var last = Displays.all, still = 0
        for _ in 0..<25 where still < 4 {
            try? await Task.sleep(for: .milliseconds(100))
            let now = Displays.all
            still = now == last && !now.contains { $0.uuid == gone } ? still + 1 : 0
            last = now
        }
    }

    /// With the frames of all windows it saw, for the next look.
    private static func strays(from notes: WindowNotes, owed: Set<CGWindowID>, seen: [CGWindowID: CGRect]) async -> ([SessionJournal.Window], frames: [CGWindowID: CGRect]) {
        let displays = Displays.all
        guard let first = displays.first else { return ([], [:]) }
        var found: [SessionJournal.Window] = []
        var frames: [CGWindowID: CGRect] = [:]
        await finish(within: 1.5) {
            let looks = notes.pids.map { pid in
                Task {
                    guard let started = ProcessInfoReader.startTime(of: pid), let windows = await AppAccess(pid: pid).run({ $0.windows() }) else { return }
                    for window in windows where !owed.contains(window.id) {
                        frames[window.id] = window.frame
                        guard let origin = notes.stray(window, pid: pid, displays: displays, seen: seen[window.id]) else { continue }
                        let place = RestingPlace(window.frame, among: displays) ?? RestingPlace(window.frame, on: first)
                        found.append(.init(id: window.id, pid: pid, started: started, origin: origin, left: [place]))
                    }
                }
            }
            for look in looks { await look.value }
        }
        return (found, frames)
    }
}
