import AppKit
import Carbon.HIToolbox
import CommandoControlProtocol
@preconcurrency import ScreenCaptureKit
import SystemConfiguration

/// One stretch of remote control, from the first viewer's hello until the Mac is put back. Viewers
/// may drop, come back or be replaced meanwhile; the Mac stays set up as long as one is expected.
///
/// Messages only record what is wanted. A single worker then brings the Mac there step by step, so
/// a display that takes half a second to change never runs into the next change.
@MainActor
final class HostSession {
    private(set) var deviceName: String
    /// The Mac is back to how it was; the session is over.
    var onEnded: (() -> Void)?
    var onChange: (() -> Void)?
    /// The Mac must not be touched before this is done.
    var waitsFor: Task<Void, Never>?

    private let options: HostOptions
    private let permissions: PermissionMonitor
    private var machine = SessionMachine()
    private var socket: MessageSocket?
    private let lastHeard = Clock()
    private var timer: Timer?
    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    private var codecs: [VideoCodec] = []
    private var viewport = Viewport(width: 0, height: 0, scale: 1)
    private var settings = StreamSettings()
    private var viewportSettles: Task<Void, Never>?

    private var wanted: SessionPlan?
    private var applied: SessionPlan?
    private var hasWork = false
    /// It is known where windows were before a virtual display changed the arrangement.
    private var hasNotes = false
    private var worker: Task<Void, Never>?
    private var restoration: Task<Void, Never>?

    private var desktop: DesktopControlling?
    private var virtualDisplay: VirtualDisplay?
    private var streamed: StreamedDisplay?
    /// What the viewer was told about the stream; nil until the encoder is set up for it.
    private var format: DisplayState?
    /// The socket that got the current state and receives packets.
    private weak var streamingSocket: MessageSocket?
    private let pipeline: VideoPipeline
    private var upcomingEncoder: (request: VideoEncoder.Request, encoder: Task<VideoEncoder, Error>)?
    private var capture: ScreenCapture?
    private var audio: AudioStream?
    private var captureFailures = 0

    private let cursor: CursorTracker
    private let power = PowerAssertions()
    private lazy var curtain = Curtain { [weak self] in
        Log.note("taken back at the Mac")
        self?.endOnMac()
    }
    private var curtainObstacle: Curtain.Obstacle?
    private let mute: OutputMute
    private var isLocked = ScreenLock.isLocked
    private var sentState: HostState?

    init(options: HostOptions, permissions: PermissionMonitor, mute: OutputMute, deviceName: String, printsStats: Bool) {
        self.options = options
        self.permissions = permissions
        self.deviceName = deviceName
        pipeline = VideoPipeline(printsStats: printsStats)
        cursor = CursorTracker(isSandboxed: options.isSandboxed)
        self.mute = mute
        cursor.onChange = { [weak self] in self?.send(.cursor($0)) }

        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.everySecond() } }
        timer.tolerance = 0.1
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        observe(DistributedNotificationCenter.default(), "com.apple.screenIsLocked") { $0.lockChanged(true) }
        observe(DistributedNotificationCenter.default(), "com.apple.screenIsUnlocked") { $0.lockChanged(false) }
        observe(.default, NSApplication.didChangeScreenParametersNotification.rawValue) { $0.screensChanged() }
    }

    private func observe(_ center: NotificationCenter, _ name: String, _ action: @escaping @MainActor (HostSession) -> Void) {
        let token = center.addObserver(forName: Notification.Name(name), object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { if let self { action(self) } }
        }
        observers.append((center, token))
    }

    /// Waiting for a viewer that dropped.
    var isWaiting: Bool { if case .grace = machine.phase { true } else { false } }
    /// Over, but the Mac is not back to how it was yet.
    var isRestoring: Bool { restoration != nil }
    private var isLive: Bool { machine.phase == .live }

    // MARK: - Viewers

    func attach(_ socket: MessageSocket, deviceName: String) {
        run(.attached)
        self.socket = socket
        self.deviceName = deviceName
        lastHeard.touch()
        socket.onText = { [weak self, weak socket, pipeline, lastHeard] text in
            guard let socket, let message = try? ControlCodec.decode(ClientMessage.self, from: text) else { return }
            lastHeard.touch()
            switch message {
            // Timing matters for these two, so they do not wait for the main thread.
            case .ack(let ack): pipeline.acknowledge(ack)
            case .ping(let time): Self.send(.pong(time), on: socket)
            default: DispatchQueue.main.async { MainActor.assumeIsolated { self?.receive(message, from: socket) } }
            }
        }
        socket.onClose = { [weak self, weak socket] code in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, let socket, socket === self.socket else { return }
                    self.socket = nil
                    self.run(.dropped(code))
                }
            }
        }
        socket.start()
        onChange?()
    }

    /// Someone at the Mac wants the viewer gone.
    func endOnMac() { run(.endedOnMac) }

    /// The helper is quitting. Returns once the Mac is back to how it was.
    func end() async {
        run(.bye)
        if machine.phase != .ended { run(.endedOnMac) }
        await restoration?.value
    }

    /// Returns once the Mac is back to how it was, if this session is on its way out.
    func finished() async { await restoration?.value }

    private func receive(_ message: ClientMessage, from sender: MessageSocket) {
        guard sender === socket else { return }
        switch message {
        case .hello(let hello):
            codecs = hello.codecs
            viewport = hello.viewport
            settings = hello.settings
            deviceName = hello.deviceName
            run(.hello)
        case .bye: run(.bye)
        default:
            // Everything else only makes sense from a viewer that introduced itself.
            guard isLive else { return }
            switch message {
            case .viewport(let viewport): viewportChanged(viewport)
            case .settings(let settings):
                self.settings = settings
                desktop?.update(settings: settings)
                replan()
            case .keyframe: pipeline.requestKeyframe()
            case .pointer(let event):
                cursor.viewerMoved(to: CGPoint(x: event.x, y: event.y))
                desktop?.handle(message)
            default: desktop?.handle(message)
            }
        }
    }

    private func viewportChanged(_ viewport: Viewport) {
        guard viewport != self.viewport else { return }
        self.viewport = viewport
        // Folding or rotating sends a burst of sizes, and each new display takes a moment.
        viewportSettles?.cancel()
        viewportSettles = Task {
            try? await Task.sleep(for: .milliseconds(150))
            if !Task.isCancelled { replan() }
        }
    }

    private func run(_ event: SessionMachine.Event) {
        let effects = machine.handle(event, now: VideoPipeline.now)
        if !effects.isEmpty { Log.note("\(event) -> \(machine.phase)") }
        for effect in effects {
            switch effect {
            case .close(let code):
                socket?.close(code)
                socket = nil
            case .begin: begin()
            case .resume:
                // Even the same socket gets the display and a keyframe again after a second hello.
                streamingSocket = nil
                desktop?.update(settings: settings)
                desktop?.resume()
                greet()
                replan()
            case .suspend:
                desktop?.suspend()
                cursor.stop()
                pipeline.detach()
                work()
            case .restore: restore()
            }
        }
        if !effects.isEmpty { onChange?() }
    }

    private func begin() {
        guard !endIfHeldOff() else { return }
        greet()
        guard let waitsFor else { return setUp() }
        Task {
            await waitsFor.value
            self.waitsFor = nil
            if restoration == nil { setUp() }
        }
    }

    private func setUp() {
        power.hold()
        // Counts as user activity, which a test must not fake.
        if !options.isSandboxed { power.wakeDisplay() }
        // Before the virtual display exists, so it can remember which display was the main one.
        Log.note("setting up")
        let desktop = DesktopController(options: options)
        desktop.onMessage = { [weak self] message in
            // Moving to a password field must not wait for the next tick to be known.
            if case .focus = message { self?.refreshState() }
            self?.send(message)
        }
        self.desktop = desktop
        replan()
    }

    /// Whether macOS keeps its displays off. Then there is nothing to show, the lock screen would
    /// ignore a password, and changing displays only leaves things behind, so a viewer is told and
    /// the session ends. Without one it just waits: the viewer or the grace period settles it.
    private func endIfHeldOff() -> Bool {
        guard DisplayPower.isHeldOff else { return false }
        guard isLive else { return true }
        Log.note("the displays are held off")
        socket?.close(ControlProtocol.CloseCode.hostUnavailable, reason: DisplayPower.explanation)
        socket = nil
        run(.endedOnMac)
        return true
    }

    private func greet() {
        send(.hello(HostHello(
            hostName: SCDynamicStoreCopyComputerName(nil, nil) as String? ?? ProcessInfo.processInfo.hostName,
            systemVersion: Self.systemVersion, permissions: permissions.current, displays: physicalDisplays()
        )))
        sentState = nil
        refreshState()
        if !permissions.current.screenRecording {
            notify(.error, "permission.screen", "Allow Screen Recording for Commando Control Host in System Settings on the Mac to see its screen.")
        }
        if !permissions.current.accessibility {
            notify(.warning, "permission.accessibility", "Allow Accessibility for Commando Control Host in System Settings on the Mac to control it.")
        }
    }

    // MARK: - Bringing the Mac to the plan

    private func replan() {
        guard desktop != nil else { return }
        wanted = SessionPlan(viewport: viewport, settings: settings, codecs: codecs, sandboxed: options.isSandboxed)
        work()
    }

    private func work() {
        hasWork = true
        guard worker == nil else { return }
        worker = Task {
            while restoration == nil {
                if hasWork {
                    hasWork = false
                    await step()
                } else if hasNotes, virtualDisplay == nil {
                    // It is gone and no new one is coming. This takes a second or two, so the
                    // viewer has got the new picture first.
                    hasNotes = false
                    await desktop?.putBackStrays()
                } else { break }
            }
            worker = nil
        }
    }

    private func step() async {
        // Without Screen Recording there is nothing to show, so leave the Mac's windows alone too.
        guard let plan = wanted, streamed != nil || permissions.current.screenRecording, !endIfHeldOff() else { return }
        let changes = plan.changes(from: applied)
        applied = plan

        if changes.contains(.display) || !isDisplayCurrent(plan.display) {
            await stopCapture()
            if case .fit(let geometry, _) = plan.display {
                let size = Self.limited(width: geometry.pixelWidth, height: geometry.pixelHeight, mode: .fit, codecs: plan.video.codecs)
                let request = VideoEncoder.Request(codecs: plan.video.codecs, width: size.width, height: size.height, fps: plan.video.maxFps)
                upcomingEncoder = (request, Self.makeEncoder(request))
            }
            await Log.timed("display") { await moveDisplay(to: plan.display) }
            format = nil
        } else {
            followDisplay()
        }
        guard restoration == nil, let streamed else { return }
        // By what is, not by what an earlier step planned: it may not have come this far. And before
        // the stream, which may fail to start.
        if plan.muteMac != mute.isWanted { updateMute(plan.muteMac) }
        updateCurtain(plan.curtain)
        if changes.contains(.format) { format = nil }
        if changes.contains(.bitrate) { pipeline.setMaxBitrate(plan.video.maxBitrate) }

        if format == nil {
            await stopCapture()
            guard await Log.timed("encoder", { await prepareStream(of: streamed, plan.video) }) else { return }
        }
        guard restoration == nil else { return }
        if isLive, let socket, socket !== streamingSocket, let format {
            streamingSocket = socket
            Self.send(.display(format), on: socket)
            cursor.start(on: streamed.bounds)
            audio?.restart()
            pipeline.attach(socket)
        }

        let isStreaming = plan.streams && isLive
        if isStreaming, capture == nil { await Log.timed("capture") { await startCapture(streamed) } }
        if !isStreaming { await stopCapture() }
        guard restoration == nil else { return }
        let hasSound = plan.audio && isLive
        if hasSound, audio == nil { await startAudio(streamed) }
        if !hasSound { await stopAudio() }

        refreshState()
    }

    private func moveDisplay(to plan: SessionPlan.Display) async {
        var next: StreamedDisplay?
        if case .fit(let geometry, let refreshRate) = plan {
            do {
                if let virtualDisplay {
                    try await virtualDisplay.resize(to: geometry, refreshRate: refreshRate)
                } else {
                    hasNotes = true
                    await desktop?.noteWindows()
                    if !options.isSandboxed { await DisplayPower.waitUntilOn() }
                    guard restoration == nil else { return }
                    let display = try await VirtualDisplay(
                        geometry: geometry, refreshRate: refreshRate, serial: UInt32(options.port), isMain: !options.isSandboxed,
                        isWanted: { [weak self] in self?.isRestoring == false },
                        onLost: { [weak self] in self?.virtualDisplayLost() }
                    )
                    // The session ended meanwhile.
                    guard restoration == nil else { return display.restoreArrangement() }
                    virtualDisplay = display
                    // Otherwise it stays on a display the viewer does not see.
                    if !options.isSandboxed { CGDisplayMoveCursorToPoint(display.id, CGPoint(x: geometry.width / 2, y: geometry.height / 2)) }
                }
                if virtualDisplay?.isRefusedMain == true {
                    notify(.info, "display.notMain", "macOS kept another display as the main one, so some windows may open there.")
                }
                next = virtualDisplay.map { StreamedDisplay(id: $0.id, mode: .fit, bounds: CGDisplayBounds($0.id)) }
            } catch {
                Log.note("virtual display \(geometry.width)x\(geometry.height) failed: \(error)")
                notify(.warning, "display.fallback", "macOS did not accept a display of this size, so you see the Mac's own display.")
            }
        }
        guard restoration == nil else { return }
        let current = next ?? {
            let id = mirrored(plan)
            return StreamedDisplay(id: id, mode: .mirror, bounds: CGDisplayBounds(id))
        }()
        let isFirst = streamed == nil
        streamed = current
        if isFirst { desktop?.start(display: current, settings: settings) } else { desktop?.update(display: current) }
        if !isLive { desktop?.suspend() }
        cursor.update(bounds: current.bounds)
        if current.mode == .mirror, let leaving = virtualDisplay {
            await desktop?.finishSwitching()
            guard restoration == nil else { return }
            leaving.restoreArrangement()
            virtualDisplay = nil
            // Its removal shifts the coordinates of the displays that stay.
            try? await Task.sleep(for: .milliseconds(300))
            hasWork = true
        }
        if curtain.isClosed { updateCurtain(true) }
    }

    /// The physical display to show; the main one if the chosen one is gone.
    private func mirrored(_ plan: SessionPlan.Display) -> CGDirectDisplayID {
        if case .mirror(let id?) = plan, CGDisplayIsOnline(id) != 0 { return id }
        let main = CGMainDisplayID()
        guard main == virtualDisplay?.id else { return main }
        return VirtualDisplay.others(than: main).first ?? main
    }

    /// Whether the display we stream still is what we told the viewer. A physical one may have been
    /// unplugged or switched to another resolution.
    private func isDisplayCurrent(_ plan: SessionPlan.Display) -> Bool {
        guard let streamed, streamed.bounds.size == CGDisplayBounds(streamed.id).size else { return false }
        if streamed.mode == .fit { return virtualDisplay?.isInPlace == true }
        guard streamed.id == mirrored(plan) else { return false }
        guard let format else { return true }
        let size = Self.encodedSize(of: streamed, codecs: codecs)
        return size.width == format.pixelWidth && size.height == format.pixelHeight
    }

    /// The same display in another place, because one next to it came, went or changed size.
    private func followDisplay() {
        guard var display = streamed, display.bounds != CGDisplayBounds(display.id) else { return }
        display.bounds = CGDisplayBounds(display.id)
        streamed = display
        desktop?.update(display: display)
        cursor.update(bounds: display.bounds)
    }

    private func screensChanged() {
        // While nobody watches there is no hurry, and a viewer that returns triggers this check too.
        if streamed != nil { work() }
        if curtain.isClosed { updateCurtain(true) }
    }

    private func virtualDisplayLost() {
        guard restoration == nil, virtualDisplay != nil else { return }
        virtualDisplay = nil
        applied = nil
        work()
    }

    // MARK: - Streaming

    private func prepareStream(of display: StreamedDisplay, _ video: SessionPlan.Video) async -> Bool {
        let size = Self.encodedSize(of: display, codecs: video.codecs)
        let request = VideoEncoder.Request(codecs: video.codecs, width: size.width, height: size.height, fps: video.maxFps)
        do {
            // Usually started while the display was being set up.
            let early = upcomingEncoder?.request == request ? upcomingEncoder?.encoder : nil
            upcomingEncoder = nil
            let encoder = try await (early ?? Self.makeEncoder(request)).value
            let epoch = machine.nextEpoch()
            await pipeline.start(epoch: epoch, encoder: encoder, maxBitrate: video.maxBitrate)
            let state = DisplayState(
                mode: display.mode, width: display.bounds.width, height: display.bounds.height,
                pixelWidth: size.width, pixelHeight: size.height, codec: encoder.codec, epoch: epoch
            )
            format = state
            // A viewer that is already attached; others hear it when they attach.
            if let streamingSocket, streamingSocket === socket { Self.send(.display(state), on: streamingSocket) }
            return true
        } catch {
            Log.note("encoder failed: \(error)")
            notify(.error, "stream.failed", "This Mac could not start its video encoder.")
            socket?.close(ControlProtocol.CloseCode.hostFailed, reason: "No video encoder")
            return false
        }
    }

    private static func makeEncoder(_ request: VideoEncoder.Request) -> Task<VideoEncoder, Error> {
        Task.detached(priority: .userInitiated) { try VideoEncoder.make(request) }
    }

    private func startCapture(_ display: StreamedDisplay) async {
        guard let format, let video = applied?.video, permissions.current.screenRecording else { return }
        let identity = Clock()
        let capture = ScreenCapture(
            display: display.id, width: format.pixelWidth, height: format.pixelHeight, fps: video.maxFps, queue: pipeline.queue,
            onPicture: { [pipeline] in pipeline.submit($0, time: $1) },
            onStop: { [weak self] error in DispatchQueue.main.async { MainActor.assumeIsolated { self?.captureStopped(error, identity) } } }
        )
        captureIdentity = identity
        self.capture = capture
        do {
            try await capture.start()
            // Stopped before it had really started.
            guard self.capture === capture else { return await capture.stop() }
            captureFailures = 0
        } catch { captureStopped(error, identity) }
    }

    /// Tells a capture that just failed from one that has been replaced since.
    private var captureIdentity: Clock?

    private func captureStopped(_ error: Error, _ identity: Clock) {
        guard identity === captureIdentity, capture != nil else { return }
        capture = nil
        // "Stop sharing" in the menu bar.
        if (error as? SCStreamError)?.code == .userStopped { return endOnMac() }
        captureFailures += 1
        Log.note("capture stopped: \(error)")
        if captureFailures == 3 { notify(.warning, "capture.failed", "The Mac's screen cannot be captured right now. Trying again.") }
        Task {
            try? await Task.sleep(for: .seconds(min(captureFailures, 5)))
            work()
        }
    }

    private func stopCapture() async {
        guard let stopping = capture else { return }
        capture = nil
        await stopping.stop()
    }

    private func startAudio(_ display: StreamedDisplay) async {
        guard permissions.current.screenRecording else { return }
        let audio = AudioStream(pipeline: pipeline, onStop: { [weak self] _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.audio = nil } }
        })
        self.audio = audio
        do {
            try await audio?.start(display: display.id)
            if self.audio !== audio { await audio?.stop() }
        } catch {
            self.audio = nil
            Log.note("audio failed: \(error)")
            notify(.warning, "audio.failed", "The Mac's sound cannot be captured right now.")
        }
    }

    private func stopAudio() async {
        guard let stopping = audio else { return }
        audio = nil
        await stopping.stop()
    }

    private func updateMute(_ isWanted: Bool) {
        guard isWanted else { return mute.restore() }
        if !mute.mute() { notify(.info, "audio.mute", "The Mac's current sound output has no mute, so it keeps playing there too.") }
    }

    private func updateCurtain(_ isWanted: Bool) {
        switch Curtain.move(isWanted: isWanted, isLocked: isLocked, isRestoring: restoration != nil) {
        case .stay: return
        case .open:
            curtainObstacle = nil
            if curtain.isClosed { curtain.open() }
            return
        case .close: break
        }
        let obstacle = curtain.close(streamed: streamed?.id, virtual: virtualDisplay?.id, deviceName: deviceName)
        // Every step tries again, but the viewer only needs to hear it once.
        if obstacle != curtainObstacle {
            switch obstacle {
            case .cannotListen:
                notify(.warning, "curtain.failed", "The Mac's displays stay on: without the Accessibility permission, someone at the Mac could not end the session.")
            case .displayRefused: notify(.warning, "curtain.failed", "The Mac's displays could not be blacked out.")
            case nil: break
            }
        }
        curtainObstacle = obstacle
    }

    // MARK: - State

    private func everySecond() {
        run(.tick)
        guard restoration == nil else { return }
        if isLive, lastHeard.age > 30 {
            // iOS suspends an app without closing its socket. A live viewer pings every second.
            socket?.close(1001)
            socket = nil
            run(.dropped(nil))
        }
        guard !endIfHeldOff() else { return }
        if curtain.isClosed { updateCurtain(true) }
        refreshState()
    }

    private func lockChanged(_ isLocked: Bool) {
        self.isLocked = isLocked
        updateCurtain(applied?.curtain ?? false)
        refreshState()
    }

    func permissionsChanged() {
        refreshState()
        work()
    }

    private func refreshState() {
        permissions.isWanted = isLive
        guard isLive else { return }
        let state = HostState(
            locked: isLocked, secureInput: IsSecureEventInputEnabled(), curtain: curtain.isClosed,
            macMuted: mute.isMuted, permissions: permissions.current
        )
        guard state != sentState else { return }
        sentState = state
        send(.state(state))
    }

    private func send(_ message: HostMessage) {
        guard isLive, let socket else { return }
        Self.send(message, on: socket)
    }

    nonisolated private static func send(_ message: HostMessage, on socket: MessageSocket) {
        guard let text = try? ControlCodec.encode(message) else { return }
        socket.send(text)
    }

    private func notify(_ level: Notice.Level, _ code: String, _ message: String) {
        send(.notice(Notice(level: level, code: code, message: message)))
    }

    // MARK: - Restoring

    private func restore() {
        guard restoration == nil else { return }
        viewportSettles?.cancel()
        permissions.isWanted = false
        let isLocking = settings.lockOnEnd && desktop != nil && !options.isSandboxed
        let steps = Restoration(
            letGo: { [self] in
                desktop?.prepareToStop()
                cursor.stop()
                pipeline.detach()
            },
            lock: isLocking ? ScreenLock.lockAndWait : nil,
            openCurtain: { [self] in if curtain.isClosed { curtain.open() } },
            unmute: { [self] in mute.restore() },
            settle: { [self] in await worker?.value },
            stopStreams: { [self] in
                await stopCapture()
                await stopAudio()
            },
            putWindowsBack: { [self] in await Log.timed("putting the desktop back") { await desktop?.stop() } },
            removeDisplay: { [self] in
                virtualDisplay?.restoreArrangement()
                virtualDisplay = nil
            },
            putStraysBack: { [self] in await Log.timed("strays") { await desktop?.putBackStrays() } }
        )
        restoration = Task {
            // Until the session before this one is done there is nothing of this one to put back.
            if let waitsFor { await Restoration.limited(to: 30, "the session before") { await waitsFor.value } }
            await steps.run()
            desktop = nil
            power.release()
            timer?.invalidate()
            for (center, token) in observers { center.removeObserver(token) }
            Log.note("restored")
            onEnded?()
        }
    }

    // MARK: - Facts about the Mac

    private static let systemVersion: String = {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        return "\(version.majorVersion).\(version.minorVersion)" + (version.patchVersion > 0 ? ".\(version.patchVersion)" : "")
    }()

    private func physicalDisplays() -> [DisplayInfo] {
        let main = CGMainDisplayID()
        return VirtualDisplay.others(than: virtualDisplay?.id ?? kCGNullDirectDisplay).map { id in
            let name = NSScreen.screens.first { $0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID == id }?.localizedName
            let bounds = CGDisplayBounds(id)
            return DisplayInfo(id: id, name: name ?? "Display", width: bounds.width, height: bounds.height, isMain: id == main)
        }
    }

    /// The display's own pixels, scaled down when a phone could not use or decode that many.
    private static func encodedSize(of display: StreamedDisplay, codecs: [VideoCodec]) -> (width: Int, height: Int) {
        let mode = CGDisplayCopyDisplayMode(display.id)
        return limited(
            width: mode?.pixelWidth ?? Int(display.bounds.width), height: mode?.pixelHeight ?? Int(display.bounds.height),
            mode: display.mode, codecs: codecs
        )
    }

    private static func limited(width: Int, height: Int, mode: DisplayMode, codecs: [VideoCodec]) -> (width: Int, height: Int) {
        let limit = codecs.first == .hevc ? (mode == .fit ? DisplayGeometry.maximumPixels : 3840) : 4096
        let scale = min(1, limit / Double(max(width, height, 1)))
        func even(_ value: Int) -> Int { max(2, Int((Double(value) * scale / 2).rounded()) * 2) }
        return (even(width), even(height))
    }
}

/// The time something last happened, readable from any thread.
final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var at = VideoPipeline.now
    func touch() { lock.withLock { at = VideoPipeline.now } }
    var age: TimeInterval { lock.withLock { VideoPipeline.now - at } }
}
