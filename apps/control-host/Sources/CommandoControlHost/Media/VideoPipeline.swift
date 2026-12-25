import CommandoControlProtocol
import CoreMedia
import Foundation

/// Turns pictures of the display into packets for the viewer: always the newest picture, only when
/// the link has room for it, and a sharp one once the screen holds still. Everything runs on `queue`.
final class VideoPipeline: @unchecked Sendable {
    struct Format: Equatable, Sendable {
        var epoch: UInt16
        var width: Int
        var height: Int
        var codecs: [VideoCodec]
        var maxFps: Int
        var maxBitrate: Int
    }

    let queue = DispatchQueue(label: "dev.commando.control-host.video", qos: .userInteractive)
    private let stats: StreamStats?

    private var format: Format?
    private var encoder: VideoEncoder?
    private var rate = RateController(maxBitrate: RateController.startBitrate, fps: 60)
    private var socket: MessageSocket?
    private var sequence: UInt32 = 0
    private var lastTime = CMTime.zero

    private struct Picture { var buffer: CVPixelBuffer; var time: CMTime; var arrivedAt: TimeInterval }
    /// Kept after sending: a new viewer, a lost decoder and refinement all need it again.
    private var latest: Picture?
    private var isLatestSent = false
    private var needsKeyframe = true
    private var lastKeyframeAt: TimeInterval = 0
    private var encoding = 0

    /// How long the screen must hold still before it is worth sharpening.
    private static let stillness: TimeInterval = 0.12
    private var refinements = 0
    private var isRefining = false

    init(printsStats: Bool) { stats = printsStats ? StreamStats() : nil }

    static var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    // MARK: - Control

    /// Starts a new epoch. Returns the codec that will be used.
    func configure(_ format: Format) async throws -> VideoCodec {
        try await withCheckedThrowingContinuation { done in
            queue.async { [self] in
                done.resume(with: Result {
                    rate.setLimits(maxBitrate: format.maxBitrate, fps: format.maxFps)
                    let encoder = try VideoEncoder.make(codecs: format.codecs, width: format.width, height: format.height, fps: format.maxFps, bitrate: rate.bitrate)
                    self.format = format
                    self.encoder = encoder
                    // Pictures of the previous size would be stretched into the new one.
                    latest = nil
                    needsKeyframe = true
                    isRefining = false
                    encoding = 0
                    return encoder.codec
                })
            }
        }
    }

    func setMaxBitrate(_ bitrate: Int) {
        queue.async { [self] in
            guard var format else { return }
            format.maxBitrate = bitrate
            self.format = format
            rate.setLimits(maxBitrate: bitrate, fps: format.maxFps)
            encoder?.setBitrate(rate.bitrate)
        }
    }

    /// Streams to this viewer from now on, starting with a keyframe of what is on screen.
    func attach(_ socket: MessageSocket) {
        queue.async { [self] in
            self.socket = socket
            rate.restart()
            encoder?.setBitrate(rate.bitrate)
            needsKeyframe = true
            pump()
        }
    }

    func detach() {
        queue.async { [self] in socket = nil }
    }

    func acknowledge(_ ack: FrameAck) {
        queue.async { [self] in
            rate.acknowledged(sequence: ack.sequence, queued: ack.queued, at: Self.now)
            encoder?.setBitrate(rate.bitrate)
            pump()
            refine()
        }
    }

    func requestKeyframe() {
        queue.async { [self] in
            // A viewer that lost its decoder may ask several times before the first one arrives.
            let wait = lastKeyframeAt + 0.25 - Self.now
            guard wait <= 0 else {
                queue.asyncAfter(deadline: .now() + wait) { [self] in needsKeyframe = true; pump() }
                return
            }
            needsKeyframe = true
            pump()
        }
    }

    /// Audio shares the socket, and must not pile up behind video that does not get through.
    func sendAudio(_ make: @escaping (_ epoch: UInt16) -> Data) {
        queue.async { [self] in
            guard let socket, let format, !rate.isBlocked(at: Self.now) else { return }
            socket.send(make(format.epoch))
        }
    }

    // MARK: - Pictures

    /// Call on `queue`.
    func submit(_ buffer: CVPixelBuffer, time: CMTime) {
        guard let format, CVPixelBufferGetWidth(buffer) == format.width, CVPixelBufferGetHeight(buffer) == format.height else { return }
        latest = Picture(buffer: buffer, time: time, arrivedAt: Self.now)
        stats?.captured(dropped: !isLatestSent)
        isLatestSent = false
        pump()
        scheduleRefinement()
    }

    /// Encodes the newest picture if the viewer has not got it and the link has room.
    private func pump() {
        guard let latest, socket != nil, !isLatestSent || needsKeyframe, !isRefining, encoding < 2,
              rate.canSend(at: Self.now) else { return }
        isLatestSent = true
        refinements = 0
        encode(latest, keyframe: needsKeyframe, quality: nil)
    }

    private func encode(_ picture: Picture, keyframe: Bool, quality: Int?) {
        guard let encoder, let format else { return }
        if keyframe { needsKeyframe = false; lastKeyframeAt = Self.now }
        // A repeated picture needs a new time, and the encoder wants them strictly increasing.
        let time = max(picture.time, lastTime + CMTime(value: 1, timescale: 1_000_000))
        lastTime = time
        encoding += 1
        isRefining = quality != nil
        let startedAt = Self.now
        encoder.encode(picture.buffer, at: time, keyframe: keyframe, quality: quality) { [weak self] output in
            guard let self else { return }
            queue.async {
                // An encoder from before a format change may still finish a picture.
                guard self.encoder === encoder else { return }
                self.encoding -= 1
                self.isRefining = false
                if let output {
                    self.send(output, epoch: format.epoch, time: time, arrivedAt: quality == nil ? picture.arrivedAt : startedAt, startedAt: startedAt)
                } else if quality == nil {
                    // The encoder skips pictures to stay on its bitrate. Try the newest one again.
                    if keyframe { self.needsKeyframe = true }
                    self.isLatestSent = false
                    self.queue.asyncAfter(deadline: .now() + 1 / Double(format.maxFps)) { self.pump() }
                    return
                }
                self.pump()
            }
        }
    }

    private func send(_ output: VideoEncoder.Output, epoch: UInt16, time: CMTime, arrivedAt: TimeInterval, startedAt: TimeInterval) {
        guard let socket else { return }
        sequence &+= 1
        let packet = MediaPacket(
            kind: .video, keyframe: output.keyframe, epoch: epoch, sequence: sequence,
            timestamp: time.microseconds, config: output.config, payload: output.payload
        ).encoded()
        let encodedAt = Self.now
        rate.sent(sequence: sequence, bytes: packet.count, at: encodedAt)
        guard let stats else { return socket.send(packet) }
        let bitrate = rate.bitrate, roundTrip = rate.roundTrip
        socket.send(packet) { [weak self] in
            let writtenAt = Self.now
            self?.queue.async {
                stats.sent(bytes: packet.count, encode: encodedAt - startedAt, total: writtenAt - arrivedAt, bitrate: bitrate, roundTrip: roundTrip)
            }
        }
    }

    // MARK: - Refinement

    // Under motion the encoder trades sharpness for speed. Once the picture holds still, the same
    // picture goes out again at a finer quality, in steps, so new motion never waits long.

    private var refinementSteps: [Int] { rate.bitrate >= 6_000_000 ? [28, 20] : [36, 32, 28, 24, 20] }

    private func scheduleRefinement() {
        queue.asyncAfter(deadline: .now() + Self.stillness + 0.005) { [weak self] in self?.refine() }
    }

    private func refine() {
        let steps = refinementSteps
        guard let latest, socket != nil, isLatestSent, !needsKeyframe, encoding == 0, refinements < steps.count,
              rate.framesInFlight == 0, Self.now - latest.arrivedAt >= Self.stillness else { return }
        let step = steps[refinements]
        refinements += 1
        encode(latest, keyframe: false, quality: step)
    }
}

extension CMTime {
    /// Both capture streams and the host clock count from the same origin.
    var microseconds: UInt64 { UInt64(max(CMTimeConvertScale(self, timescale: 1_000_000, method: .default).value, 0)) }
}

/// Timings for `--stats`, printed once a second while something is being sent.
final class StreamStats {
    private var startedAt = VideoPipeline.now
    private var pictures = 0, dropped = 0, bytes = 0
    private var encode: [Double] = [], total: [Double] = []

    func captured(dropped isDropped: Bool) {
        pictures += 1
        if isDropped { dropped += 1 }
    }

    func sent(bytes: Int, encode: Double, total: Double, bitrate: Int, roundTrip: Double?) {
        self.bytes += bytes
        self.encode.append(encode * 1000)
        self.total.append(total * 1000)
        let elapsed = VideoPipeline.now - startedAt
        guard elapsed >= 1 else { return }
        func percentiles(_ values: [Double]) -> String {
            let sorted = values.sorted()
            return String(format: "%.1f/%.1f/%.1f", sorted[sorted.count / 2], sorted[sorted.count * 95 / 100], sorted.last ?? 0)
        }
        let line = String(
            format: "video %.0f fps captured, %d replaced, %.0f fps sent, %.1f Mbit/s of %.1f, rtt %.1f ms, encode %@ ms, capture to wire %@ ms (p50/p95/max)\n",
            Double(pictures) / elapsed, dropped, Double(self.total.count) / elapsed, Double(self.bytes * 8) / elapsed / 1e6,
            Double(bitrate) / 1e6, (roundTrip ?? 0) * 1000, percentiles(self.encode), percentiles(self.total)
        )
        FileHandle.standardError.write(Data(line.utf8))
        startedAt = VideoPipeline.now
        pictures = 0; dropped = 0; self.bytes = 0; self.encode = []; self.total = []
    }
}
