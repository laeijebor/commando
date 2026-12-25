import AppKit

/// Ties the daemon, the running session, permissions and the menu bar together, and decides when
/// the helper may leave: never before the Mac is back to how it was.
@MainActor
final class HostApp: NSObject, NSApplicationDelegate {
    /// How long the helper stays without a daemon.
    private static let loneliness: TimeInterval = 60

    private let arguments: Arguments
    private let lock: InstanceLock
    private let permissions = PermissionMonitor()
    private let mute: OutputMute
    private let link: ControlLink
    #if DEVELOPMENT
    private var loopback: LoopbackServer?
    #endif
    private var session: HostSession?
    private var statusItem: StatusItem?
    private var signals: [DispatchSourceSignal] = []
    private var timer: Timer?
    private var recovery: Task<Void, Never>?
    private var isQuitting = false

    init(arguments: Arguments, lock: InstanceLock) {
        self.arguments = arguments
        self.lock = lock
        mute = OutputMute(journal: HostFiles.url("-audio.json", port: arguments.options.port), outputs: SystemSoundOutputs())
        link = ControlLink(options: arguments.options)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        handleSignals()
        VideoEncoder.preload()
        // Leftovers of a helper that crashed come first; a viewer waits for them.
        recovery = Task {
            mute.restore()
            if DesktopController.needsRecovery(options: arguments.options) { await DesktopController.recover(options: arguments.options) }
        }
        permissions.onChange = { [weak self] in
            self?.session?.permissionsChanged()
            self?.reportStatus()
        }
        permissions.onNeedsRelaunch = { [weak self] in self?.relaunch() }

        if let port = arguments.loopbackPort {
            #if DEVELOPMENT
            do {
                loopback = try LoopbackServer(port: port) { [weak self] in self?.open($0, deviceName: "Loopback") }
            } catch {
                Log.print("Cannot listen on port \(port): \(error)")
                exit(1)
            }
            #endif
        } else {
            link.onCommand = { [weak self] in self?.handle($0) }
            reportStatus()
            link.connect()
        }

        let timer = Timer(timeInterval: 2, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.everyTwoSeconds() } }
        timer.tolerance = 0.5
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func handle(_ command: ControlLink.Command) {
        switch command {
        case .open(let id, let deviceName):
            guard !isQuitting, let socket = link.makeSocket(session: id) else { return }
            open(socket, deviceName: deviceName)
        case .requestPermission(let kind): permissions.request(kind)
        case .quit: quit()
        }
    }

    // MARK: - Session

    private func open(_ socket: MessageSocket, deviceName: String) {
        if let session, !session.isRestoring {
            session.attach(socket, deviceName: deviceName)
        } else {
            let previous = session, recovery = recovery
            let session = HostSession(options: arguments.options, permissions: permissions, mute: mute, deviceName: deviceName, printsStats: arguments.printsStats)
            // The new session dials at once, or the daemon gives up on it, but leaves the Mac alone
            // until the one before has put it back.
            session.waitsFor = Task {
                await previous?.finished()
                await recovery?.value
            }
            session.onChange = { [weak self, weak session] in
                guard let self, let session, session === self.session else { return }
                sessionChanged()
            }
            session.onEnded = { [weak self, weak session] in
                guard let self, let session, session === self.session else { return }
                self.session = nil
                sessionChanged()
            }
            self.session = session
            session.attach(socket, deviceName: deviceName)
        }
        sessionChanged()
    }

    private func sessionChanged() {
        if let session {
            let item = statusItem ?? StatusItem { [weak self] in self?.session?.endOnMac() }
            statusItem = item
            item.update(deviceName: session.deviceName, state: session.isRestoring ? .restoring : session.isWaiting ? .waiting : .controlling)
        } else {
            statusItem?.remove()
            statusItem = nil
        }
        reportStatus()
    }

    private func reportStatus() {
        link.report(ControlLink.Status(
            version: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "dev", pid: getpid(),
            permissions: .init(screenRecording: permissions.current.screenRecording, accessibility: permissions.current.accessibility),
            session: session != nil
        ))
    }

    private func everyTwoSeconds() {
        permissions.poll()
        let isAlone = arguments.loopbackPort == nil && !link.isConnected && link.lastConnected.timeIntervalSinceNow < -Self.loneliness
        if isAlone, session == nil { quit() }
    }

    // MARK: - Leaving

    /// SIGTERM and Ctrl-C restore the Mac first. A second one means now.
    private func handleSignals() {
        for number in [SIGTERM, SIGINT, SIGHUP] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [weak self] in
                MainActor.assumeIsolated {
                    if self?.isQuitting == true { exit(1) }
                    self?.quit()
                }
            }
            source.resume()
            signals.append(source)
        }
    }

    /// Puts the Mac back, then exits. Not `NSApp.terminate`: it blocks the main queue while it
    /// waits for us, and everything there is to put back runs on that queue.
    private func quit() {
        guard !isQuitting else { return }
        isQuitting = true
        Log.note("quitting")
        // An app that hangs must not keep the helper, and with it a logout, waiting for ever. By
        // then only windows can be left (see `Restoration`), and the next launch puts those back.
        DispatchQueue.global().asyncAfter(deadline: .now() + 10) { exit(1) }
        Task {
            await session?.end()
            // It may have been started for nothing else than what the one before it left behind.
            await recovery?.value
            await link.flush()
            exit(0)
        }
    }

    /// Logging out, shutting down, or "Quit & Reopen" in System Settings.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard session != nil else { return .terminateNow }
        quit()
        return .terminateLater
    }

    /// Screen Recording only works in a process that started after it was granted. The new one
    /// waits for this one's lock.
    private func relaunch() {
        guard !isQuitting else { return }
        let rest = Array(CommandLine.arguments.dropFirst())
        guard Bundle.main.bundleURL.pathExtension == "app" else {
            let process = Process()
            process.executableURL = Bundle.main.executableURL
            process.arguments = rest
            if (try? process.run()) != nil { quit() }
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.arguments = rest
        configuration.createsNewApplicationInstance = true
        configuration.activates = false
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { [weak self] app, _ in
            guard app != nil else { return }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.quit() } }
        }
    }
}
