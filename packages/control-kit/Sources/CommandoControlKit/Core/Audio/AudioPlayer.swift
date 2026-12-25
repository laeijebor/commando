#if canImport(UIKit)
import AVFoundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Plays the Mac's sound. It mixes with other apps' audio, owns the audio session only while there
/// is something to play, and puts the session back afterwards because the host app may use it too.
final class AudioPlayer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "commando.control.audio", qos: .userInteractive)
    // Everything below is used on `queue`.
    private var enabled = false
    private var output: Output?
    private var jitter = AudioJitterBuffer()
    /// Bumped on every restart, so that late "played" callbacks are ignored.
    private var generation = 0
    private var lastStart: TimeInterval = 0
    private var previousSession: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)?
    private var resetObserver: NSObjectProtocol?

    /// Packets handed to the speaker since the start, for diagnostics.
    private var playedPackets = 0
    var packetsPlayed: Int { queue.sync { playedPackets } }

    private struct Output {
        let engine = AVAudioEngine()
        let node = AVAudioPlayerNode()
        let decoder: AudioDecoder

        init?() {
            guard let decoder = AudioDecoder() else { return nil }
            self.decoder = decoder
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: decoder.pcm)
        }
    }

    init() {
        // The media server crashed: every audio object is dead and has to be made again.
        resetObserver = NotificationCenter.default.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { [weak self] _ in
            guard let self else { return }
            self.queue.async { self.output = nil; self.restartBuffer() }
        }
    }

    deinit { resetObserver.map(NotificationCenter.default.removeObserver) }

    func setEnabled(_ value: Bool) {
        queue.async { [self] in
            guard enabled != value else { return }
            enabled = value
            if !value { stop() }
        }
    }

    /// Everything waiting belongs to a connection that is gone.
    func reset() { queue.async { [self] in output?.node.stop(); restartBuffer() } }

    func receive(_ packet: MediaPacket) {
        queue.async { [self] in
            guard enabled, ensureRunning(), let output, let sound = output.decoder.decode(packet.payload) else { return }
            let step = jitter.arrived()
            guard step != .drop else { return }
            let generation = generation
            output.node.scheduleBuffer(sound, completionCallbackType: .dataConsumed) { [weak self] _ in
                guard let self else { return }
                self.queue.async { self.played(generation) }
            }
            if step == .scheduleAndPlay { output.node.play() }
        }
    }

    private func played(_ generation: Int) {
        guard generation == self.generation else { return }
        playedPackets += 1
        guard jitter.played() else { return }
        output?.node.pause()
    }

    private func restartBuffer() {
        generation += 1
        jitter.reset()
    }

    /// Route changes, calls and other interruptions stop the engine. Trying again whenever sound
    /// arrives covers all of them; once a second is enough.
    private func ensureRunning() -> Bool {
        if let output, output.engine.isRunning { return true }
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastStart >= 1 else { return false }
        lastStart = now
        if output == nil { output = Output() }
        guard let output else { return false }
        let session = AVAudioSession.sharedInstance()
        if previousSession == nil { previousSession = (session.category, session.mode, session.categoryOptions) }
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try? session.setPreferredIOBufferDuration(0.01)
            try session.setActive(true)
            output.node.stop()
            restartBuffer()
            try output.engine.start()
            return true
        } catch {
            return false
        }
    }

    private func stop() {
        output?.node.stop()
        output?.engine.stop()
        output = nil
        restartBuffer()
        lastStart = 0
        guard let previous = previousSession else { return }
        previousSession = nil
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        try? session.setPreferredIOBufferDuration(0) // Back to the system's choice.
        try? session.setCategory(previous.category, mode: previous.mode, options: previous.options)
    }
}

/// One AAC-LC packet in, 1024 frames of sound out: 48 kHz stereo, as `MediaPacket` promises.
struct AudioDecoder {
    let pcm: AVAudioFormat
    private let aac: AVAudioFormat
    private let converter: AVAudioConverter

    private static let framesPerPacket: AVAudioFrameCount = 1024
    private static let maximumPacketSize = 8192

    init?() {
        var description = AudioStreamBasicDescription(
            mSampleRate: 48_000, mFormatID: kAudioFormatMPEG4AAC, mFormatFlags: AudioFormatFlags(MPEG4ObjectID.AAC_LC.rawValue),
            mBytesPerPacket: 0, mFramesPerPacket: Self.framesPerPacket, mBytesPerFrame: 0, mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0)
        guard let aac = AVAudioFormat(streamDescription: &description),
              let pcm = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2),
              let converter = AVAudioConverter(from: aac, to: pcm) else { return nil }
        converter.primeMethod = .none
        self.aac = aac; self.pcm = pcm; self.converter = converter
    }

    /// Nil for damaged packets, and for the first one, which only fills the decoder.
    func decode(_ payload: Data) -> AVAudioPCMBuffer? {
        guard !payload.isEmpty, payload.count <= Self.maximumPacketSize,
              let sound = AVAudioPCMBuffer(pcmFormat: pcm, frameCapacity: Self.framesPerPacket) else { return nil }
        let input = AVAudioCompressedBuffer(format: aac, packetCapacity: 1, maximumPacketSize: Self.maximumPacketSize)
        payload.withUnsafeBytes { input.data.copyMemory(from: $0.baseAddress!, byteCount: payload.count) }
        input.byteLength = UInt32(payload.count)
        input.packetCount = 1
        input.packetDescriptions?.pointee = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(payload.count))
        var given = false
        var error: NSError?
        let status = converter.convert(to: sound, error: &error) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return input
        }
        return status != .error && sound.frameLength > 0 ? sound : nil
    }
}
#endif
