#if canImport(UIKit)
import CoreMedia
import Foundation
import QuartzCore
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Live numbers for the connection details, updated once a second.
public struct StreamStatistics: Equatable, Sendable {
    public var framesPerSecond: Double = 0
    public var bitsPerSecond: Double = 0
    /// Mean seconds from receiving a frame to having its picture.
    public var decodeTime: TimeInterval = 0
}

/// Video packets in, pictures on the surface. Packets come in on the socket's queue; decoding is
/// asynchronous and pictures go to the surface straight from the decoder's thread.
final class VideoPipeline: @unchecked Sendable {
    let surface: VideoSurface
    /// Ask the host for a keyframe. Any thread.
    var requestKeyframe: (@Sendable () -> Void)?
    /// The first picture of an epoch reached the surface. Any thread.
    var onEpochShown: (@Sendable (UInt16) -> Void)?

    /// Never held while calling into VideoToolbox, which may wait for a callback that needs it.
    private let lock = NSLock()
    private var decoder: VideoDecoder?
    /// After damaged data a decoder can refuse even the next keyframe, so that one gets a new one.
    private var decoderFailed = false
    private var gate = EpochGate()
    /// Bumped when queued work becomes stale, so late pictures from an old decoder are dropped.
    private var generation = 0
    private var shownEpoch: UInt16?
    private var inFlight = 0
    private var lastKeyframeRequest: TimeInterval = 0
    private var frames = 0, bytes = 0, decodeTime: TimeInterval = 0

    private static let keyframeRequestInterval: TimeInterval = 0.5

    init(surface: VideoSurface) { self.surface = surface }

    /// A new connection: its epochs start over and its first usable packet is a keyframe.
    func reset() {
        replaceDecoder(with: nil) { gate = EpochGate(); shownEpoch = nil; lastKeyframeRequest = 0 }
    }

    /// The host announced a new format; anything older still on its way is stale.
    func expect(_ epoch: UInt16) { locked { gate.announce(epoch) } }

    /// Drops the decoder, which iOS takes away in the background anyway.
    func suspend() { replaceDecoder(with: nil) { gate.needKeyframe() } }

    /// Returns the acknowledgement: every frame gets one, shown or not, because the host paces
    /// itself by them.
    func receive(_ packet: MediaPacket) -> FrameAck {
        let verdict = locked { () -> EpochGate.Verdict in
            bytes += packet.payload.count
            return gate.admit(epoch: packet.epoch, keyframe: packet.keyframe)
        }
        switch verdict {
        case .stale: break
        case .waitForKeyframe: askForKeyframe()
        case .decode: if !decode(packet) { breakStream() }
        }
        return FrameAck(sequence: packet.sequence, queued: locked { inFlight })
    }

    /// What happened since the last call.
    func takeStatistics(over seconds: TimeInterval) -> StreamStatistics {
        locked {
            defer { frames = 0; bytes = 0; decodeTime = 0 }
            return StreamStatistics(
                framesPerSecond: Double(frames) / seconds,
                bitsPerSecond: Double(bytes * 8) / seconds,
                decodeTime: frames > 0 ? decodeTime / Double(frames) : 0)
        }
    }

    private func decode(_ packet: MediaPacket) -> Bool {
        if let config = packet.config {
            guard let sets = MediaPacket.unpackParameterSets(config), let codec = VideoFormat.codec(ofParameterSets: sets),
                  let format = VideoFormat.description(codec: codec, parameterSets: sets) else { return false }
            let current = locked { decoderFailed ? nil : decoder?.format }
            if !CMFormatDescriptionEqual(current, otherFormatDescription: format) {
                replaceDecoder(with: VideoDecoder(format: format)) {}
            }
        }
        let (active, generation) = locked { (decoder, self.generation) }
        guard let active, let sample = VideoFormat.sampleBuffer(payload: packet.payload, format: active.format, timestamp: packet.timestamp) else { return false }
        let epoch = packet.epoch, started = CACurrentMediaTime()
        locked { inFlight += 1 }
        let accepted = active.decode(sample) { [weak self] image in
            self?.finished(image, generation: generation, epoch: epoch, started: started)
        }
        // A session that refuses frames (iOS invalidated it) never recovers.
        if !accepted { replaceDecoder(with: nil) {} }
        return accepted
    }

    private func finished(_ image: CVImageBuffer?, generation: Int, epoch: UInt16, started: TimeInterval) {
        let (current, first) = locked { () -> (Bool, Bool) in
            guard generation == self.generation else { return (false, false) }
            inFlight -= 1
            guard image != nil else { decoderFailed = true; return (true, false) }
            frames += 1
            decodeTime += CACurrentMediaTime() - started
            defer { shownEpoch = epoch }
            return (true, shownEpoch != epoch)
        }
        guard current else { return }
        guard let image else { return breakStream() }
        surface.show(image)
        if first { onEpochShown?(epoch) }
    }

    /// Later frames build on the lost one, so wait for a fresh start.
    private func breakStream() {
        locked { gate.needKeyframe() }
        askForKeyframe()
    }

    private func askForKeyframe() {
        let due = locked { () -> Bool in
            let now = CACurrentMediaTime()
            guard now - lastKeyframeRequest >= Self.keyframeRequestInterval else { return false }
            lastKeyframeRequest = now
            return true
        }
        if due { requestKeyframe?() }
    }

    private func replaceDecoder(with next: VideoDecoder?, also change: () -> Void) {
        // The old one is released after the lock: tearing it down can wait for its last callback.
        let old = locked { () -> VideoDecoder? in
            defer { decoder = next; decoderFailed = false; generation += 1; inFlight = 0; change() }
            return decoder
        }
        _ = old
    }

    private func locked<Value>(_ body: () -> Value) -> Value {
        lock.lock(); defer { lock.unlock() }
        return body()
    }
}
#endif
