#if canImport(UIKit)
import Combine
import Network
import UIKit
import VideoToolbox
#if canImport(CommandoControlProtocol)
@_exported import CommandoControlProtocol
#endif

/// Where the daemon is and how to prove who we are.
public struct ControlEndpoint: Equatable, Sendable {
    /// The daemon's origin, e.g. `http://studio.tail-1a2b.ts.net:4310`.
    public var baseURL: URL
    /// `Authorization` or `Cookie`, sent on the socket and on file transfers.
    public var headers: [String: String]
    public init(baseURL: URL, headers: [String: String]) { self.baseURL = baseURL; self.headers = headers }
}

public enum ControlFailure: Equatable, Sendable {
    /// Remote control is turned off in Commando's settings on the Mac.
    case disabled
    case unauthorized
    /// The helper app is missing or did not start.
    case hostUnavailable(String)
    case takenOver
    case endedOnMac
    case unreachable(String)
}

public enum ControlPhase: Equatable, Sendable {
    case idle
    case connecting
    /// Dropped, trying again; the last picture stays up.
    case reconnecting(attempt: Int)
    case live
    case failed(ControlFailure)
    case ended
}

/// One remote session: the socket, the stream and everything the Mac reports. The UI observes
/// the published values and calls the methods; it never touches the socket.
@MainActor
public final class ControlSession: ObservableObject {
    public let endpoint: ControlEndpoint
    @Published public internal(set) var phase: ControlPhase = .idle
    @Published public internal(set) var host: HostHello?
    @Published public internal(set) var hostState: HostState?
    @Published public internal(set) var display: DisplayState?
    @Published public internal(set) var apps: [AppInfo] = []
    @Published public internal(set) var focus: FocusState?
    @Published public internal(set) var latency: TimeInterval?
    /// Last clipboard the Mac sent.
    @Published public internal(set) var macClipboard: ClipboardContent?
    /// A picture has been shown. Stays true while reconnecting, because the last one stays up.
    @Published public internal(set) var hasPicture = false
    @Published public internal(set) var statistics = StreamStatistics()
    public let notices = PassthroughSubject<Notice, Never>()
    /// Icons by bundle id, kept because the Mac sends each once.
    public internal(set) var icons: [String: UIImage] = [:]

    /// Changing any field sends the whole value.
    @Published public var settings: StreamSettings { didSet { if settings != oldValue { settingsChanged() } } }
    /// Modifiers latched on the on-screen keyboard; added to clicks, scrolls and `tap`.
    @Published public var heldModifiers: Modifiers = []
    public private(set) lazy var pointer = PointerController(session: self)

    /// Held on a hardware keyboard.
    var hardwareModifiers: Modifiers = []
    var activeModifiers: Modifiers { heldModifiers.union(hardwareModifiers) }

    /// The display whose picture is on screen. It trails `display` while the Mac changes format, so
    /// that the old picture is not squeezed into the new shape.
    @Published var shownDisplay: DisplayState?
    let video = VideoPipeline(surface: VideoSurface())
    let audio = AudioPlayer()

    #if DEBUG
    /// Previews and tests: messages go here instead of to a Mac, and no connection is made.
    public var debugSink: ((ClientMessage) -> Void)?
    #endif

    var policy = ReconnectPolicy()
    /// Tells the daemon a phone that comes back from another one that wants to take over.
    private let clientId = UUID().uuidString
    private var socket: ControlSocket?
    private var viewport: Viewport?
    /// The one the Mac knows about.
    private var sharedViewport: Viewport?
    private var isOpen = false
    /// Hears everything the user does, whichever control it comes from.
    var willSend: ((ClientMessage) -> Void)?
    private var saidHello = false
    private var attempt = 0
    /// The Mac has answered since `connect()`, so further tries only ask to resume.
    private var wasGreeted = false
    /// This connection has shown a picture, or had lasted long enough when a pause ended.
    private var hasWorked = false
    /// Since when this connection has been live but paused, when no picture is due.
    private var pausedSince: TimeInterval?
    /// How long a paused connection has to last to count as working.
    var pausedProof: TimeInterval = 5
    /// When a working connection was last lost; nil before the first time.
    private var lastLive: TimeInterval?
    private var retry: DispatchWorkItem?
    private var heartbeat: Timer?
    private var lastHeard: TimeInterval = 0
    private var lastStatistics: TimeInterval = 0
    /// Set while a quick answer is expected, after a network change or coming back to the app.
    private var probeDeadline: TimeInterval?
    private var isInBackground = false
    private var pathMonitor: NWPathMonitor?
    private var lastPath: NWPath?
    private var lifecycle: [NSObjectProtocol] = []

    private static let pingInterval: TimeInterval = 1
    /// Without any word from the Mac for this long, the connection is dead whatever TCP says.
    private static let silenceLimit: TimeInterval = 6
    /// Starting the helper on the Mac can take a while.
    private static let startLimit: TimeInterval = 40
    private static let probeLimit: TimeInterval = 2

    public init(endpoint: ControlEndpoint, settings: StreamSettings = StreamSettings()) {
        self.endpoint = endpoint
        self.settings = settings
        video.requestKeyframe = { [weak self] in DispatchQueue.main.async { self?.send(.keyframe) } }
        video.onEpochShown = { [weak self] epoch in DispatchQueue.main.async { self?.epochShown(epoch) } }
    }

    deinit {
        retry?.cancel()
        heartbeat?.invalidate()
        pathMonitor?.cancel()
        lifecycle.forEach(NotificationCenter.default.removeObserver)
        audio.setEnabled(false)
        socket?.close()
    }

    // MARK: Connection

    /// Starts, or starts again after a failure. The Mac is greeted once `setViewport` has been
    /// called too, in either order.
    public func connect() {
        if isDebugging { return }
        switch phase {
        case .connecting, .reconnecting, .live: return
        case .idle, .failed, .ended: break
        }
        attempt = 0
        lastLive = nil
        wasGreeted = false
        phase = .connecting
        observeLifecycle()
        openSocket()
    }

    /// Leaves on purpose, so the Mac restores itself at once.
    public func disconnect() {
        if isDebugging { return }
        guard phase != .idle, phase != .ended else { return }
        let socket = socket
        let greeted = saidHello
        stop(.ended)
        guard let socket else { return }
        // The app may be on its way to the background; give `bye` the moment it needs.
        let task = UIApplication.shared.beginBackgroundTask(withName: "Commando Control bye")
        socket.close(sending: greeted ? .bye : nil) {
            DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(task) }
        }
    }

    /// The part of the screen that shows the Mac, in points. Safe to call on every layout.
    public func setViewport(_ viewport: Viewport) {
        guard viewport.width > 0, viewport.height > 0 else { return }
        self.viewport = viewport
        if acceptsInput { shareViewport() } else { sayHello() }
    }

    /// iOS lays the app out in every orientation for the app switcher once it is in the background.
    /// The Mac must not follow, so changes wait for the app to come back.
    private func shareViewport() {
        guard !isInBackground, let viewport, viewport != sharedViewport else { return }
        sharedViewport = viewport
        send(.viewport(viewport))
    }

    /// Sent as given; nothing is added. Dropped while there is no connection, because late input
    /// would land on something else.
    public func send(_ message: ClientMessage) {
        willSend?(message)
        #if DEBUG
        if let debugSink { debugSink(message); return }
        #endif
        guard saidHello else { return }
        socket?.send(message)
    }

    /// Presses and releases a key with `modifiers` plus the held ones.
    public func tap(_ key: MacKey, modifiers: Modifiers = []) {
        let all = modifiers.union(activeModifiers)
        send(.key(KeyEvent(code: key.rawValue, down: true, modifiers: all)))
        send(.key(KeyEvent(code: key.rawValue, down: false, modifiers: all)))
    }

    /// Whether `send` reaches anything.
    var acceptsInput: Bool { isDebugging || saidHello }

    private var isDebugging: Bool {
        #if DEBUG
        return debugSink != nil
        #else
        return false
        #endif
    }

    private func settingsChanged() {
        send(.settings(effectiveSettings))
        audio.setEnabled(phase == .live && effectiveSettings.audio && !effectiveSettings.paused)
        trackPause()
    }

    private func trackPause() {
        if phase == .live, effectiveSettings.paused {
            if pausedSince == nil { pausedSince = Self.now }
        } else {
            hasWorked = isProven
            pausedSince = nil
        }
    }

    /// Whether this connection got further than a greeting. A Mac that says hello and then fails
    /// would otherwise look like a fresh start every time, and be tried for ever.
    var isProven: Bool { hasWorked || pausedSince.map { Self.now - $0 >= pausedProof } ?? false }

    private var effectiveSettings: StreamSettings {
        var value = settings
        value.paused = value.paused || isInBackground
        return value
    }

    private func openSocket() {
        retry?.cancel()
        retry = nil
        isOpen = false
        saidHello = false
        hasWorked = false
        pausedSince = nil
        lastHeard = Self.now
        probeDeadline = nil
        let video = video, audio = audio
        video.reset()
        audio.reset()

        // Asking to resume lets the daemon refuse when another phone took over in the meantime.
        var query = [URLQueryItem(name: "client", value: clientId)]
        if wasGreeted { query.append(URLQueryItem(name: "resume", value: "1")) }

        let link = Link(session: self)
        let socket = ControlSocket(
            request: endpoint.request(path: "/ws/control", query: query, socket: true),
            onOpen: { link.onMain { $0.socketOpened() } },
            onText: { text in
                // Unknown types come from a newer Mac and are skipped.
                guard let message = try? ControlCodec.decode(HostMessage.self, from: text) else { return link.onMain { $0.heard() } }
                if case .display(let display) = message { video.expect(display.epoch) }
                link.onMain { $0.heard(); $0.handle(message) }
            },
            onData: { data in
                guard let packet = MediaPacket(data) else { return }
                switch packet.kind {
                case .video: link.socket?.send(.ack(video.receive(packet)))
                case .audio: audio.receive(packet)
                }
                if link.shouldReportTraffic() { link.onMain { $0.heard() } }
            },
            onClose: { closure in link.onMain { $0.socketClosed(closure) } })
        link.socket = socket
        self.socket = socket
        socket.open()
        startHeartbeat()
    }

    /// Carries a socket's callbacks from its queue to the session, in order. Whatever arrives after
    /// the session moved on to another socket is dropped.
    private final class Link: @unchecked Sendable {
        weak var socket: ControlSocket?
        private weak var session: ControlSession?
        private var lastReport: TimeInterval = 0

        init(session: ControlSession) { self.session = session }

        func onMain(_ body: @escaping @MainActor (ControlSession) -> Void) {
            DispatchQueue.main.async { [self] in
                guard let session, let socket, socket === session.socket else { return }
                body(session)
            }
        }

        /// Frames prove that the connection works, but the main thread need not hear of each one.
        func shouldReportTraffic() -> Bool {
            guard ControlSession.now - lastReport > 0.25 else { return false }
            lastReport = ControlSession.now
            return true
        }
    }

    private func socketOpened() {
        isOpen = true
        lastHeard = Self.now
        sayHello()
    }

    private func sayHello() {
        guard isOpen, !saidHello, let viewport else { return }
        saidHello = true
        sharedViewport = viewport
        send(.hello(ClientHello(
            deviceName: UIDevice.current.name, deviceModel: Self.deviceModel, codecs: Self.codecs,
            viewport: viewport, settings: effectiveSettings)))
    }

    private func socketClosed(_ closure: SocketClosure) {
        socket = nil
        switch closure.outcome {
        case .fail(let failure): stop(.failed(failure))
        case .retry(let failure): reconnect(orFail: failure)
        }
    }

    private func reconnect(orFail failure: ControlFailure) {
        if isProven { lastLive = Self.now; attempt = 0 }
        attempt += 1
        saidHello = false
        isOpen = false
        letGoOfInput()
        audio.setEnabled(false)
        stopHeartbeat()
        latency = nil
        statistics = StreamStatistics()
        let elapsed = lastLive.map { Self.now - $0 } ?? 0
        guard policy.shouldRetry(attempt: attempt, wasLive: lastLive != nil, elapsed: elapsed) else { return stop(.failed(failure)) }
        let next: ControlPhase = lastLive == nil ? .connecting : .reconnecting(attempt: attempt)
        if phase != next { phase = next }
        // iOS closes sockets in the background; coming back to the front reconnects.
        guard !isInBackground else { return }
        let work = DispatchWorkItem { [weak self] in self?.openSocket() }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + policy.delay(attempt: attempt), execute: work)
    }

    /// Ends in `phase` without trying again.
    private func stop(_ phase: ControlPhase) {
        retry?.cancel()
        retry = nil
        socket = nil
        isOpen = false
        saidHello = false
        letGoOfInput()
        audio.setEnabled(false)
        stopHeartbeat()
        lifecycle.forEach(NotificationCenter.default.removeObserver)
        lifecycle = []
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPath = nil
        latency = nil
        statistics = StreamStatistics()
        self.phase = phase
    }

    // MARK: Heartbeat

    private func startHeartbeat() {
        stopHeartbeat()
        lastStatistics = Self.now
        let timer = Timer(timeInterval: Self.pingInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.beat() }
        }
        // `common` keeps it going while something scrolls.
        RunLoop.main.add(timer, forMode: .common)
        heartbeat = timer
    }

    private func stopHeartbeat() {
        heartbeat?.invalidate()
        heartbeat = nil
    }

    private func beat() {
        guard !isInBackground else { return }
        let now = Self.now
        let limit = phase == .live ? Self.silenceLimit : Self.startLimit
        // Until a viewport is known the Mac has nothing to answer.
        if now - lastHeard > limit, viewport != nil {
            socket?.abandon("The Mac stopped answering.")
            return
        }
        if let probeDeadline, now > probeDeadline {
            self.probeDeadline = nil
            socket?.abandon("The connection to the Mac was lost.")
            return
        }
        send(.ping(now))
        guard phase == .live else { return }
        let next = video.takeStatistics(over: max(0.1, now - lastStatistics))
        lastStatistics = now
        if next != statistics { statistics = next }
    }

    private func heard() {
        lastHeard = Self.now
        probeDeadline = nil
    }

    /// Is the connection still there? Finds out in two seconds instead of six.
    private func probe() {
        guard phase == .live else { return }
        probeDeadline = Self.now + Self.probeLimit
        send(.ping(Self.now))
    }

    // MARK: Messages

    private func handle(_ message: HostMessage) {
        switch message {
        case .hello(let hello):
            host = hello
            wasGreeted = true
            phase = .live
            trackPause()
            audio.setEnabled(effectiveSettings.audio && !effectiveSettings.paused)
        case .display(let state):
            let old = display
            display = state
            pointer.displayChanged(from: old, to: state)
            // Without a picture there is nothing to keep in shape.
            if !hasPicture { shownDisplay = state }
        case .cursor(let state): pointer.report(state)
        case .apps(let list):
            for app in list { if let icon = app.icon, let image = UIImage(data: icon) { icons[app.bundleId] = image } }
            apps = list
        case .focus(let state): focus = state
        case .state(let state): hostState = state
        case .clipboard(let content): macClipboard = content
        case .notice(let notice): notices.send(notice)
        case .pong(let sent):
            let sample = Self.now - sent
            guard sample >= 0, sample < 60 else { return }
            latency = latency.map { $0 * 0.7 + sample * 0.3 } ?? sample
        }
    }

    private func epochShown(_ epoch: UInt16) {
        // A picture may still arrive just after its connection was lost.
        if phase == .live { hasWorked = true }
        if !hasPicture { hasPicture = true }
        if let display, display.epoch == epoch, shownDisplay != display { shownDisplay = display }
    }

    /// The Mac drops held input itself when a connection ends.
    private func letGoOfInput() {
        pointer.letGo()
        hardwareModifiers = []
    }

    // MARK: App lifecycle and network

    private func observeLifecycle() {
        guard lifecycle.isEmpty else { return }
        isInBackground = UIApplication.shared.applicationState == .background
        func on(_ name: Notification.Name, _ body: @escaping @MainActor (ControlSession) -> Void) {
            lifecycle.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { if let self { body(self) } }
            })
        }
        on(UIApplication.didEnterBackgroundNotification) { $0.enteredBackground() }
        on(UIApplication.willEnterForegroundNotification) { $0.enteringForeground() }
        on(UIApplication.didBecomeActiveNotification) { if $0.acceptsInput { $0.shareViewport() } }
        on(UIApplication.willResignActiveNotification) { session in
            // Keys and buttons released outside the app are never reported to it.
            session.send(.releaseAll)
            session.letGoOfInput()
        }

        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            MainActor.assumeIsolated { self?.networkChanged(to: path) }
        }
        monitor.start(queue: .main)
        pathMonitor = monitor
    }

    private func enteredBackground() {
        guard !isInBackground else { return }
        isInBackground = true
        let task = UIApplication.shared.beginBackgroundTask(withName: "Commando Control pause")
        settingsChanged()
        video.suspend()
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { UIApplication.shared.endBackgroundTask(task) }
    }

    private func enteringForeground() {
        guard isInBackground else { return }
        isInBackground = false
        lastHeard = Self.now
        if socket == nil { return retryNow() }
        settingsChanged()
        send(.keyframe)
        probe()
    }

    private func networkChanged(to path: NWPath) {
        defer { lastPath = path }
        guard let lastPath, lastPath != path, path.status == .satisfied else { return }
        if socket == nil { retryNow() } else { probe() }
    }

    /// Skips the rest of the waiting time.
    private func retryNow() {
        guard !isInBackground, socket == nil else { return }
        switch phase {
        case .connecting, .reconnecting: openSocket()
        default: break
        }
    }

    // MARK: Device

    nonisolated static var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    private static var codecs: [VideoCodec] {
        VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) ? [.hevc, .h264] : [.h264, .hevc]
    }

    private static var deviceModel: String {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }
}
#endif
