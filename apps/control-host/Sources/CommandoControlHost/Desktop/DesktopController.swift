import AppKit
import CommandoControlProtocol

/// Input, windows, apps, focus and clipboard for one Mac session.
@MainActor
final class DesktopController: DesktopControlling {
    var onMessage: ((HostMessage) -> Void)?

    private let options: HostOptions
    private let poster: EventPoster
    private var planner = InputPlanner()
    private let stager: WindowStager
    private let catalog: AppCatalog
    private let clipboard: ClipboardSync
    private let actions = SystemActions()

    private var display = StreamedDisplay(id: 0, mode: .mirror, bounds: .zero)
    private var settings = StreamSettings()
    private var isRunning = false
    private var isSuspended = false
    /// The session is over; only `stop` is still to come.
    private var isEnding = false
    private var stopping: Task<Void, Never>?
    private var accesses: [pid_t: AppAccess] = [:]
    private var observers: [NSObjectProtocol] = []
    private var poll: Timer?
    private var isTrusted = false
    /// Switching between `fit` and `mirror` puts windows back, which takes a moment.
    private var transition: Task<Void, Never>?
    private var pendingTransitions = 0
    private var focusCheck: Task<Void, Never>?
    private var sentFocus: FocusState?
    /// Apps the viewer has heard about that keep a window back, until it opens them again.
    private var toldAboutHidden: Set<pid_t> = []

    /// Create it while the Mac's own main display still is the main one: windows that open during
    /// the session go there at the end.
    init(options: HostOptions) {
        self.options = options
        poster = EventPoster(sandbox: options.sandboxPIDs)
        stager = WindowStager(options: options)
        catalog = AppCatalog(options: options)
        clipboard = ClipboardSync(options: options)
        AppAccess.setTimeout()

        stager.onChange = { [weak self] in self?.catalog.changed() }
        stager.onNotice = { [weak self] in self?.send(.notice($0)) }
        catalog.onChange = { [weak self] in self?.send(.apps($0)) }
        catalog.onFirstLook = { [weak self] windows in self?.stager.noteMinimized(windows.filter(\.minimized).map(\.id)) }
        catalog.isOversized = { [weak self] in self?.stager.isOversized($0) ?? false }
        clipboard.onMessage = { [weak self] in self?.send($0) }
        actions.onNotice = { [weak self] in self?.send(.notice($0)) }
        actions.offerScreenshot = { [weak self] in self?.clipboard.offer(png: $0) }
        actions.tap = { [weak self] code, modifiers in
            guard let self else { return }
            poster.post(planner.key(KeyEvent(code: code, down: true, modifiers: modifiers)))
            poster.post(planner.key(KeyEvent(code: code, down: false, modifiers: modifiers)))
        }
        actions.pressMedia = { [weak self] key in
            self?.poster.post([.media(key, down: true, isRepeat: false), .media(key, down: false, isRepeat: false)])
        }
    }

    // MARK: Leftovers

    /// Whether an earlier session still has something to put back.
    static func needsRecovery(options: HostOptions) -> Bool { WindowStager.hasLeftovers(options: options) }

    /// Whether windows are still on their way back, or will be without anybody's help: an attempt
    /// is under way or planned, or waits for the Mac to be unlocked. False once the attempts are
    /// used up; what is left then waits for its display, or for the next launch.
    static var owesWindows: Bool { attempts > 0 }
    /// Counted before the work begins, so there is no moment in between that looks idle.
    private static var attempts = 0

    /// Puts back whatever a helper that crashed mid-session left moved. Call once at launch,
    /// before the first session.
    static func recover(options: HostOptions) async {
        attempts += 1
        defer { attempts -= 1 }
        AppAccess.setTimeout()
        await WindowStager.putBackLeftovers(options: options)
        retryLeftovers(options: options)
    }

    private static func isLeftToDo(options: HostOptions) -> Bool { needsRecovery(options: options) || WindowStager.isWaitingForUnlock }

    private static var retries: Task<Void, Never>?
    private static var watches: [NSObjectProtocol] = []
    /// Seconds before each attempt. Shorter in tests.
    static var pauses: [Double] = [3, 10, 30]

    /// Windows of apps that were hanging, for a while. Windows whose display is unplugged or shut
    /// whenever a display comes or goes, and those that could not move behind the lock screen once
    /// it is gone. Does nothing if nothing is left.
    private static func retryLeftovers(options: HostOptions) {
        guard isLeftToDo(options: options) else { return }
        if watches.isEmpty {
            watches = [
                NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { _ in
                    MainActor.assumeIsolated { retryLeftovers(options: options) }
                },
                // Another chance for an app that hung for too long.
                DistributedNotificationCenter.default().addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { _ in
                    MainActor.assumeIsolated { if !owesWindows { retryLeftovers(options: options) } }
                },
            ]
        }
        retries?.cancel()
        attempts += 1
        retries = Task {
            defer { attempts -= 1 }
            for pause in pauses {
                try? await Task.sleep(for: .seconds(pause))
                // Nothing moves behind the lock screen, so that would be a wasted attempt.
                while ScreenLock.isLocked, !Task.isCancelled { try? await Task.sleep(for: .seconds(1)) }
                guard !Task.isCancelled else { return }
                await WindowStager.putBackWaiting(options: options)
                await WindowStager.putBackLeftovers(options: options)
                guard isLeftToDo(options: options) else { return }
            }
        }
    }

    // MARK: Session

    /// Remembers where every window is, to put it back there later. Call right before the virtual
    /// display is created.
    func noteWindows() async {
        guard !isEnding else { return }
        watchApps()
        await stager.noteWindows(of: Array(accesses.values))
    }

    func start(display: StreamedDisplay, settings: StreamSettings) {
        guard !isRunning, !isEnding else { return }
        isRunning = true
        isSuspended = false
        self.display = display
        self.settings = settings
        isTrusted = AXIsProcessTrusted()
        planner.bounds = display.bounds
        actions.display = display.bounds
        clipboard.isEnabled = settings.syncClipboard
        stager.start(display: display, fillWindows: settings.fillWindows, hideDock: hidesDock)
        observeWorkspace()
        catalog.start(accesses: accesses)
        watchApps()
        stageFront()
        checkFocus()
    }

    private var hidesDock: Bool { display.mode == .fit && options.sandboxPIDs == nil }

    func update(display: StreamedDisplay) {
        guard !isEnding else { return }
        let old = self.display
        self.display = display
        planner.bounds = display.bounds
        actions.display = display.bounds
        guard isRunning else { return }
        checkFocus()
        guard old.mode != display.mode else {
            // During a switch the new display is picked up at its end.
            if transition == nil { stager.update(display: display); stageFront() }
            return
        }
        let earlier = transition
        pendingTransitions += 1
        transition = Task {
            defer {
                pendingTransitions -= 1
                if pendingTransitions == 0 { transition = nil }
            }
            await earlier?.value
            guard isRunning, !isEnding else { return }
            await stager.stop()
            guard isRunning, !isEnding else { return }
            stager.start(display: self.display, fillWindows: settings.fillWindows, hideDock: hidesDock)
            for access in accesses.values where isFront(access) { stageFront(of: access) }
        }
    }

    /// Returns once windows are back in place after a switch to `mirror`. The virtual display must
    /// stay until then.
    func finishSwitching() async { await transition?.value }

    func update(settings: StreamSettings) {
        self.settings = settings
        clipboard.isEnabled = settings.syncClipboard
        stager.update(fillWindows: settings.fillWindows)
    }

    func suspend() {
        guard isRunning else { return }
        isSuspended = true
        releaseAll()
    }

    func resume() {
        guard isRunning, !isEnding else { return }
        isSuspended = false
        sentFocus = nil
        catalog.resend()
        checkFocus()
    }

    /// The part of `stop` that must not wait for anything: lets go of all input, takes no more, and
    /// shows the Dock again. Call it the moment the session ends; `stop` still has to follow.
    func prepareToStop() {
        isEnding = true
        isSuspended = true
        releaseAll()
        stager.stopStaging()
    }

    func stop() async {
        prepareToStop()
        let task = stopping ?? Task { await finish() }
        stopping = task
        await task.value
    }

    private func finish() async {
        // It may have ended before it began.
        guard isRunning else { return letGo() }
        isRunning = false
        poll?.invalidate()
        poll = nil
        for observer in observers {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            NotificationCenter.default.removeObserver(observer)
        }
        observers = []
        focusCheck?.cancel()
        catalog.stop()
        await transition?.value
        await stager.stop()
        letGo()
        Self.retryLeftovers(options: options)
    }

    /// Puts back windows that macOS itself moved because the main display changed. Call each time
    /// the virtual display is gone: after `stop`, and after a switch from `fit` to `mirror`.
    func putBackStrays() async {
        Self.attempts += 1
        defer { Self.attempts -= 1 }
        await stager.putBackStrays()
        Self.retryLeftovers(options: options)
    }

    private func letGo() {
        for access in accesses.values { access.invalidate() }
        accesses = [:]
        stager.close()
    }

    private func send(_ message: HostMessage) {
        guard isRunning, !isSuspended else { return }
        onMessage?(message)
    }

    private func releaseAll() { poster.post(planner.releaseAll()) }

    // MARK: Messages

    func handle(_ message: ClientMessage) {
        guard isRunning, !isEnding else { return }
        switch message {
        case .pointer(let event): poster.post(planner.pointer(event))
        case .scroll(let event): poster.post(planner.scroll(event))
        case .key(let event): poster.post(planner.key(event))
        case .text(let text): poster.post(planner.text(text))
        case .releaseAll: releaseAll()
        case .action(let action): if options.sandboxPIDs == nil { actions.perform(action) }
        case .app(let request): handle(request)
        case .window(let request): handle(request)
        case .setClipboard(let content): clipboard.set(content)
        case .getClipboard: clipboard.send()
        case .unlock(let password): unlock(password)
        case .hello, .viewport, .settings, .ack, .keyframe, .ping, .bye: break
        }
    }

    private func unlock(_ password: String) {
        guard options.sandboxPIDs == nil else { return }
        releaseAll()
        Task { if let notice = await LockScreenTyper.unlock(with: password, poster: poster) { send(.notice(notice)) } }
    }

    // MARK: Apps

    /// The app whose windows are in front. In sandbox mode the real frontmost app is the user's.
    private var front: AppAccess? {
        if let sandbox = options.sandboxPIDs { return sandbox.sorted().compactMap { accesses[$0] }.first }
        return NSWorkspace.shared.frontmostApplication.flatMap { accesses[$0.processIdentifier] }
    }

    private func isFront(_ access: AppAccess) -> Bool { options.sandboxPIDs != nil || front === access }

    private func observeWorkspace() {
        let center = NSWorkspace.shared.notificationCenter
        func observe(_ name: Notification.Name, _ handler: @escaping @MainActor (DesktopController, NSRunningApplication?) -> Void) {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                MainActor.assumeIsolated { if let self { handler(self, app) } }
            })
        }
        observe(NSWorkspace.didLaunchApplicationNotification) { controller, _ in controller.watchApps() }
        observe(NSWorkspace.didTerminateApplicationNotification) { controller, app in
            if let app { controller.stager.forget(pid: app.processIdentifier) }
            controller.watchApps()
        }
        observe(NSWorkspace.didActivateApplicationNotification) { controller, app in
            controller.watchApps()
            controller.catalog.changed(app?.processIdentifier)
            controller.stageFront()
            controller.checkFocus()
        }
        observe(NSWorkspace.didHideApplicationNotification) { controller, app in controller.catalog.changed(app?.processIdentifier) }
        observe(NSWorkspace.didUnhideApplicationNotification) { controller, app in controller.catalog.changed(app?.processIdentifier) }
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.screensChanged() }
        })
        let timer = Timer(timeInterval: 0.4, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        poll = timer
    }

    private func screensChanged() {
        stager.displaysChanged()
        guard transition == nil else { return }
        stager.screensChanged()
    }

    private func tick() {
        if !isSuspended { clipboard.poll() }
        // Accessibility was allowed while a viewer is connected.
        guard !isTrusted, AXIsProcessTrusted() else { return }
        isTrusted = true
        for access in accesses.values { access.watch() }
        catalog.resend()
        stageFront()
    }

    /// Follows the running apps: every regular one, and whatever else comes to the front, such as
    /// a launcher or a menu bar app's window.
    private func watchApps() {
        let running = NSWorkspace.shared.runningApplications.filter { app in
            if let sandbox = options.sandboxPIDs { return sandbox.contains(app.processIdentifier) }
            guard app.processIdentifier != getpid(), !Self.untouchable.contains(app.bundleIdentifier ?? "") else { return false }
            return app.activationPolicy == .regular || app.isActive || accesses[app.processIdentifier] != nil
        }
        // Not every process in the sandbox has to be an app NSWorkspace knows.
        let pids = Set(running.map(\.processIdentifier)).union(options.sandboxPIDs ?? [])
        for (pid, access) in accesses where !pids.contains(pid) {
            access.invalidate()
            accesses[pid] = nil
        }
        for pid in pids where accesses[pid] == nil {
            let access = AppAccess(pid: pid)
            access.onEvent = { [weak self] in self?.received($1, from: $0) }
            accesses[pid] = access
            access.watch()
        }
        catalog.update(accesses: accesses)
    }

    /// Parts of the system that own windows but are not apps to move around.
    private static let untouchable: Set<String> = [
        "com.apple.dock", "com.apple.loginwindow", "com.apple.WindowManager", "com.apple.controlcenter",
        "com.apple.notificationcenterui", "com.apple.Spotlight", "com.apple.screencaptureui", "com.apple.systemuiserver",
    ]

    private func received(_ event: AppEvent, from access: AppAccess) {
        switch event {
        case .ready, .frontWindow:
            catalog.changed(access.pid)
            guard isFront(access) else { return }
            stageFront(of: access)
            checkFocus()
        case .windows: catalog.changed(access.pid)
        case .moved(let window): stager.windowMoved(window, in: access)
        case .focus: if isFront(access) { checkFocus() }
        }
    }

    private func stageFront() {
        guard transition == nil else { return }
        if options.sandboxPIDs != nil {
            for access in accesses.values { stageFront(of: access) }
        } else if let front {
            stageFront(of: front)
        }
    }

    /// An app that is launching or busy may have nothing to show yet.
    private func stageFront(of access: AppAccess) {
        Task {
            for delay in [0, 300, 700, 1500, 3000] {
                if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
                guard isRunning, isFront(access) else { return }
                if await stager.stageFront(of: access) { return }
            }
            guard await access.run({ !$0.hidden.isEmpty }) == true, isRunning, isFront(access), toldAboutHidden.insert(access.pid).inserted else { return }
            send(.notice(HiddenWindow.notice(app: NSRunningApplication(processIdentifier: access.pid)?.localizedName)))
        }
    }

    private func handle(_ request: AppRequest) {
        if request.verb == .refresh { catalog.resend(); return }
        guard let bundleId = request.bundleId else { return }
        let running = NSWorkspace.shared.runningApplications.filter { app in
            AppCatalog.identifier(of: app) == bundleId && options.sandboxPIDs?.contains(app.processIdentifier) ?? true
        }
        switch request.verb {
        case .activate, .launch: open(bundleId, running: running.first)
        case .hide: for app in running { app.hide() }
        case .quit: for app in running { app.terminate() }
        case .refresh: break
        }
    }

    /// Opening an app through Launch Services is what clicking it in the Dock does: it comes to
    /// the front even though this helper is in the background, and opens a window if it has none.
    private func open(_ bundleId: String, running: NSRunningApplication?) {
        if let running { toldAboutHidden.remove(running.processIdentifier) }
        guard options.sandboxPIDs == nil else { stageFront(); return }
        guard let url = running?.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
            running?.activate()
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: configuration) { [weak self] _, error in
            DispatchQueue.main.async {
                guard let self, self.isRunning else { return }
                if let error {
                    self.send(.notice(Notice(level: .warning, code: "app.failed", message: "The app could not be opened: \(error.localizedDescription)")))
                    return
                }
                // It may have been in front all along, with its window sent away.
                self.stager.welcomeBack()
                self.stageFront()
            }
        }
    }

    // MARK: Windows

    private func handle(_ request: WindowRequest) {
        Task {
            guard let (access, window) = await find(request.windowId) else {
                send(.notice(Notice(level: .info, code: "window.gone", message: "That window is no longer open.")))
                return
            }
            switch request.verb {
            case .activate: await activate(window, of: access)
            case .fill: stager.stage(window, listed: [window.id], of: access, because: .fill)
            case .restore: _ = await stager.release(window.id)
            case .minimize: await stager.minimize(window, of: access)
            case .close: _ = await access.run { _ in window.node.node(kAXCloseButtonAttribute)?.perform(kAXPressAction) }
            }
            catalog.changed(access.pid)
        }
    }

    private func find(_ id: CGWindowID?) async -> (AppAccess, WindowSnapshot)? {
        guard let id else {
            guard let front, let window = await front.run({ $0.frontWindow() })?.window else { return nil }
            return (front, window)
        }
        guard let pid = WindowServer.owner(of: id), let access = accesses[pid],
              let window = await access.run({ $0.window(id) }) else { return nil }
        return (access, window)
    }

    private func activate(_ window: WindowSnapshot, of access: AppAccess) async {
        let takesFocus = options.sandboxPIDs == nil
        _ = await access.run { access in
            if window.minimized { window.node.set(kAXMinimizedAttribute, false) }
            window.node.set(kAXMainAttribute, true)
            window.node.perform(kAXRaiseAction)
            // Launch Services would bring up whichever window the app likes best.
            if takesFocus { access.app.set(kAXFrontmostAttribute, true) }
            return true
        }
        guard let now = await access.run({ $0.window(window.id) }) else { return }
        stager.stage(now, listed: [now.id], of: access, because: .asked)
    }

    // MARK: Focus

    private func checkFocus() {
        guard isRunning, focusCheck == nil else { return }
        focusCheck = Task {
            // Moving between two fields passes through having no focus at all.
            try? await Task.sleep(for: .milliseconds(80))
            focusCheck = nil
            guard !Task.isCancelled, isRunning else { return }
            let access = front
            let element = await access?.run { $0.focusedElement() }
            guard access === front else { checkFocus(); return }
            let bundleId = access.flatMap { NSRunningApplication(processIdentifier: $0.pid) }.map(AppCatalog.identifier)
            let state = FocusRules.state(element, bundleId: bundleId, display: display.bounds)
            guard state != sentFocus, !isSuspended else { return }
            sentFocus = state
            send(.focus(state))
        }
    }
}
