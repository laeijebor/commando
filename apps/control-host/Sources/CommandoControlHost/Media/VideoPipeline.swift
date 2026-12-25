import CommandoControlProtocol
import CoreMedia
import Foundation

/// Turns pictures of the display into packets for the viewer: always the newest picture, only when
/// the link has room for it, and a sharp one once the screen holds still. Everything runs on `queue`.
final class VideoPipeline: @unchecked Sendable {
    let queue = DispatchQueue(label: "dev.commando.control-host.video", qos: .userInteractive)
    private let stats: StreamStats?

    private var epoch: UInt16 = 0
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

    private var refinements = 0
    private var skippedRefinements = 0
    private var isRefinementScheduled = false
    private var isRefining = false

    init(printsStats: Bool) { stats = printsStats ? StreamStats() : nil }

    static var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    // MARK: - Control

    /// Starts a new epoch. Returns once no packet of the old one will follow.
    func start(epoch: UInt16, encoder: VideoEncoder, maxBitrate: Int) async {
        await withCheckedContinuation { done in
            queue.async { [self] in
                self.epoch = epoch
                self.encoder = encoder
                rate.setLimits(maxBitrate: maxBitrate, fps: encoder.request.fps)
                encoder.setBitrate(rate.bitrate)
                // Pictures of the previous size would be stretched into the new one.
                latest = nil
                needsKeyframe = true
                isRefining = false
                encoding = 0
                done.resume()
            }
        }
    }

    func setMaxBitrate(_ bitrate: Int) {
        queue.async { [self] in
            guard let encoder else { return }
            rate.setLimits(maxBitrate: bitrate, fps: encoder.request.fps)
            encoder.setBitrate(rate.bitrate)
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
            guard let socket, epoch != 0, !rate.isBlocked(at: Self.now) else { return }
            socket.send(make(epoch))
        }
    }

    // MARK: - Pictures

    /// Call on `queue`.
    func submit(_ buffer: CVPixelBuffer, time: CMTime) {
        guard let size = encoder?.request, CVPixelBufferGetWidth(buffer) == size.width, CVPixelBufferGetHeight(buffer) == size.height else { return }
        latest = Picture(buffer: buffer, time: time, arrivedAt: Self.now)
        stats?.captured(dropped: !isLatestSent)
        isLatestSent = false
        pump()
        scheduleRefinement(after: stillness)
    }

    /// Encodes the newest picture if the viewer has not got it and the link has room.
    private func pump() {
        guard let latest, socket != nil, !isLatestSent || needsKeyframe, !isRefining, encoding < 2,
              rate.canSend(at: Self.now) else { return }
        isLatestSent = true
        refinements = 0
        skippedRefinements = 0
        encode(latest, keyframe: needsKeyframe, quality: nil)
    }

    private func encode(_ picture: Picture, keyframe: Bool, quality: Int?) {
        guard let encoder else { return }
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
                    self.send(output, time: time, arrivedAt: quality == nil ? picture.arrivedAt : startedAt, startedAt: startedAt)
                    self.pump()
                } else if quality == nil {
                    // The encoder skips pictures to stay on its bitrate. Try the newest one again.
                    if keyframe { self.needsKeyframe = true }
                    self.isLatestSent = false
                    self.queue.asyncAfter(deadline: .now() + 1 / Double(encoder.request.fps)) { self.pump() }
                } else {
                    // It counts pictures rather than time, up to 31 after a large one. The link is
                    // free, so offer the same step until it goes through.
                    self.skippedRefinements += 1
                    if self.skippedRefinements < 300 { self.refinements -= 1 }
                    self.pump()
                    self.refine()
                }
            }
        }
    }

    private func send(_ output: VideoEncoder.Output, time: CMTime, arrivedAt: TimeInterval, startedAt: TimeInterval) {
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

    private var refinementSteps: [Int] { rate.bitrate >= 6_000_000 ? [28, 20] : Array(repeating: 51, count: 8) }

    /// How long the screen must hold still before it is worth sharpening. A step is some 50 kB, and
    /// new motion has to wait for it, so a slow link asks for more certainty.
    private var stillness: TimeInterval { min(max(400_000 / Double(rate.bitrate), 0.12), 1) }

    private func scheduleRefinement(after delay: TimeInterval) {
        guard !isRefinementScheduled else { return }
        isRefinementScheduled = true
        queue.asyncAfter(deadline: .now() + delay + 0.005) { [weak self] in
            self?.isRefinementScheduled = false
            self?.refine()
        }
    }

    private func refine() {
        let steps = refinementSteps
        guard let latest, socket != nil, isLatestSent, !needsKeyframe, encoding == 0, refinements < steps.count,
              rate.framesInFlight == 0 else { return }
        let wait = latest.arrivedAt + stillness - Self.now
        guard wait <= 0 else { return scheduleRefinement(after: wait) }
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
            format: "video %.0f fps captured, %d replaced, %.0f fps sent, %.1f Mbit/s of %.1f, rtt %.1f ms, encode %@ ms, capture to wire %@ ms (p50/p95/max)",
            Double(pictures) / elapsed, dropped, Double(self.total.count) / elapsed, Double(self.bytes * 8) / elapsed / 1e6,
            Double(bitrate) / 1e6, (roundTrip ?? 0) * 1000, percentiles(self.encode), percentiles(self.total)
        )
        Log.print(line)
        startedAt = VideoPipeline.now
        pictures = 0; dropped = 0; self.bytes = 0; self.encode = []; self.total = []
    }
}
