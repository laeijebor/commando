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
    private let link: ControlLink
    private var loopback: LoopbackServer?
    private var session: HostSession?
    private var statusItem: StatusItem?
    private var signals: [DispatchSourceSignal] = []
    private var timer: Timer?
    private var recovery: Task<Void, Never>?
    private var isQuitting = false

    init(arguments: Arguments, lock: InstanceLock) {
        self.arguments = arguments
        self.lock = lock
        link = ControlLink(options: arguments.options)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        handleSignals()
        // Leftovers of a helper that crashed come first; a viewer waits for them.
        recovery = Task {
            if OutputMute.needsRecovery(port: arguments.options.port) { OutputMute(port: arguments.options.port).recover() }
            if DesktopController.needsRecovery(options: arguments.options) { await DesktopController.recover(options: arguments.options) }
        }
        permissions.onChange = { [weak self] in
            self?.session?.permissionsChanged()
            self?.reportStatus()
        }
        permissions.onNeedsRelaunch = { [weak self] in self?.relaunch() }

        if let port = arguments.loopbackPort {
            do {
                loopback = try LoopbackServer(port: port) { [weak self] in self?.open($0, deviceName: "Loopback") }
            } catch {
                FileHandle.standardError.write(Data("Cannot listen on port \(port): \(error)\n".utf8))
                exit(1)
            }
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
        case .quit: NSApp.terminate(nil)
        }
    }

    // MARK: - Session

    private func open(_ socket: MessageSocket, deviceName: String) {
        if let session, !session.isRestoring {
            session.attach(socket, deviceName: deviceName)
        } else {
            let previous = session, recovery = recovery
            let session = HostSession(options: arguments.options, permissions: permissions, deviceName: deviceName, printsStats: arguments.printsStats)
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
        if let session, !session.isRestoring {
            let item = statusItem ?? StatusItem { [weak self] in self?.session?.endOnMac() }
            statusItem = item
            item.update(deviceName: session.deviceName, isWaiting: session.isWaiting)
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
        if isAlone, session == nil { NSApp.terminate(nil) }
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
                    NSApp.terminate(nil)
                }
            }
            source.resume()
            signals.append(source)
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let session else { return .terminateNow }
        guard !isQuitting else { return .terminateLater }
        isQuitting = true
        // An app that hangs must not keep the helper, and with it a logout, waiting for ever.
        // What it leaves behind is journaled and put back at the next launch.
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { exit(1) }
        Task {
            await session.end()
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    /// Screen Recording only works in a process that started after it was granted. The new one
    /// waits for this one's lock.
    private func relaunch() {
        guard !isQuitting else { return }
        let launched: () -> Void = { NSApp.terminate(nil) }
        let rest = Array(CommandLine.arguments.dropFirst())
        guard Bundle.main.bundleURL.pathExtension == "app" else {
            let process = Process()
            process.executableURL = Bundle.main.executableURL
            process.arguments = rest
            if (try? process.run()) != nil { launched() }
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.arguments = rest
        configuration.createsNewApplicationInstance = true
        configuration.activates = false
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { app, _ in
            guard app != nil else { return }
            DispatchQueue.main.async { launched() }
        }
    }
}
