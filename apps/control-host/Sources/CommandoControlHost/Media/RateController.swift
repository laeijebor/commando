import Foundation

/// Decides when the next frame may be encoded and at what bitrate, from the viewer's acks alone.
///
/// A frame that takes clearly longer than the quietest round trip met a queue. The slowest link on
/// the way carries one frame after the other, so the time it spent on each late one is known, and
/// with it its speed. When that is less than the bitrate, the bitrate drops just below it and
/// nothing is sent until the queue has drained. The first frame after that has the road to itself;
/// if even that one is late, the route itself got longer and the cut is taken back. Otherwise the
/// bitrate climbs slowly.
///
/// Frames are held back *before* encoding, so the decoder never misses a reference and nothing
/// piles up in the daemon or the network. Times are seconds on any monotonic clock.
struct RateController: Equatable {
    static let minimumBitrate = 400_000
    static let startBitrate = 8_000_000
    /// Delay beyond the quietest round trip that counts as a queue; below it is ordinary jitter.
    static let tolerance = 0.03
    /// How much queueing the bytes in flight may cause on top of the round trip.
    static let queueAllowance = 0.1

    private struct Frame: Equatable {
        var sequence: UInt32
        var sentAt: TimeInterval
        var bytes: Int
        /// Nothing else was on its way when it was sent.
        var isAlone: Bool
    }
    /// An unbroken run of late frames: what the link carried, and how long it was busy with that.
    private struct Late: Equatable { var bytes = 0; var busy: TimeInterval = 0 }
    private struct Cut: Equatable { var at: TimeInterval; var from: Int }

    private(set) var bitrate: Int
    private(set) var maxBitrate: Int
    private(set) var bytesInFlight = 0
    /// Frames the viewer has received but not shown.
    private(set) var viewerQueue = 0
    private var fps: Int
    private var frames: [Frame] = []
    private var base = BaseDelay()
    private var late = Late()
    private var lastArrival: TimeInterval = 0
    /// The last cut, until a frame that met no queue has shown whether it was right.
    private var unconfirmedCut: Cut?
    private var isDraining = false
    private var isStalled = false
    /// Whether the link's limit has been met. Until then the bitrate climbs fast.
    private var hasCut = false
    /// The speed at which the last large frame got through. The link can do at least that.
    private var proven: Double?
    private var raisedAt: TimeInterval = 0
    private var sentSinceRaise = 0

    init(maxBitrate: Int, fps: Int) {
        self.maxBitrate = max(maxBitrate, Self.minimumBitrate)
        self.fps = max(fps, 1)
        bitrate = min(self.maxBitrate, Self.startBitrate)
    }

    var framesInFlight: Int { frames.count }
    /// The quietest round trip seen lately; nil before the first ack.
    var roundTrip: TimeInterval? { base.value }

    mutating func setLimits(maxBitrate: Int, fps: Int) {
        self.maxBitrate = max(maxBitrate, Self.minimumBitrate)
        self.fps = max(fps, 1)
        bitrate = min(bitrate, self.maxBitrate)
    }

    /// A new socket: nothing sent on the old one will be acked, and its path may differ.
    mutating func restart() {
        self = RateController(maxBitrate: maxBitrate, fps: fps)
    }

    mutating func canSend(at now: TimeInterval) -> Bool {
        // With nothing on the way there is no ack to wait for, so holding back would hang.
        guard let oldest = frames.first else { return true }
        let roundTrip = base.value ?? 0.05
        // A large picture may take its time on a slow link.
        let ownTime = Double(oldest.bytes * 8) / Double(bitrate)
        if !isStalled, now - oldest.sentAt > max(1, 4 * roundTrip) + ownTime {
            isStalled = true
            hasCut = true
            raisedAt = now + 1
            setBitrate(Double(bitrate) * 0.5)
        }
        if isDraining || viewerQueue >= 4 { return false }
        let maxFrames = min(max(Int(((roundTrip + 0.05) * Double(fps)).rounded(.up)), 3), 40)
        let maxBytes = Double(bitrate) / 8 * (roundTrip + Self.queueAllowance)
        return frames.count < maxFrames && Double(bytesInFlight) < maxBytes
    }

    /// The viewer has not answered for a while, so more data would only queue up.
    func isBlocked(at now: TimeInterval) -> Bool {
        guard let oldest = frames.first else { return false }
        return now - oldest.sentAt > 0.5 + (base.value ?? 0)
    }

    mutating func sent(sequence: UInt32, bytes: Int, at now: TimeInterval) {
        // An idle stretch says nothing about how much of the bitrate gets used.
        if frames.isEmpty, now - raisedAt > 1 { raisedAt = now - 0.25; sentSinceRaise = 0 }
        bytesInFlight += bytes
        sentSinceRaise += bytes
        frames.append(Frame(sequence: sequence, sentAt: now, bytes: bytes, isAlone: frames.isEmpty))
    }

    mutating func acknowledged(sequence: UInt32, queued: Int, at now: TimeInterval) {
        viewerQueue = queued
        // Acks are cumulative. The difference wraps, so sequence numbers may too.
        guard let index = frames.lastIndex(where: { Int32(bitPattern: sequence &- $0.sequence) >= 0 }) else { return }
        let frame = frames[index]
        let arrived = frames[...index].reduce(0) { $0 + $1.bytes }
        bytesInFlight -= arrived
        frames.removeSubrange(...index)
        isStalled = false
        if frames.isEmpty { isDraining = false }

        let delay = max(now - frame.sentAt, 0.001)
        // Counts the whole round trip as sending time, so it can only be too low.
        let speed = Double(frame.bytes * 8) / delay
        if frame.bytes >= 30_000 { proven = speed }
        guard let quietest = base.value else {
            // The first frame is a large one and already says a lot about the link.
            base.add(delay, at: now)
            lastArrival = now
            if frame.bytes >= 30_000, speed < Double(bitrate) { setBitrate(speed) }
            return
        }
        base.add(delay, at: now)
        let excess = delay - quietest
        let busy = now - max(frame.sentAt + quietest, lastArrival)
        lastArrival = now

        if let cut = unconfirmedCut, frame.sentAt >= cut.at, frame.isAlone {
            unconfirmedCut = nil
            let ownTime = Double(frame.bytes * 8) / Double(bitrate)
            if excess - ownTime > Self.tolerance {
                base.reset(to: delay - ownTime, at: now)
                setBitrate(Double(cut.from))
                late = Late()
                return
            }
        }

        guard excess > Self.tolerance else {
            late = Late()
            raise(at: now)
            return
        }
        late.bytes += arrived
        late.busy += max(busy, 0)
        // A radio hiccup holds up a few frames for less than this. And when next to nothing was
        // sent, something other than our data was in the way.
        guard late.busy > 0.1, Double(late.bytes * 8) > Double(bitrate) * 0.05 else { return }
        let linkRate = Double(late.bytes * 8) / late.busy
        // A burst that is still on its way through a fast link needs no cut.
        if linkRate * 0.9 < Double(bitrate) { cut(to: linkRate, at: now) }
    }

    private mutating func cut(to linkRate: Double, at now: TimeInterval) {
        // Everything in flight was sent at the old bitrate; judging it again would cut twice.
        guard !isDraining else { return }
        unconfirmedCut = Cut(at: now, from: bitrate)
        setBitrate(max(min(linkRate * 0.85, Double(bitrate) * 0.95), Double(bitrate) * 0.4))
        isDraining = !frames.isEmpty
        hasCut = true
        proven = nil
        late = Late()
        raisedAt = now + 0.5
        sentSinceRaise = 0
    }

    private mutating func raise(at now: TimeInterval) {
        let elapsed = now - raisedAt
        guard elapsed >= 0.5 else { return }
        // Only climb while the picture uses what it has, because an idle screen proves nothing, or
        // when a single large frame has shown that there is plenty of room.
        if let proven, proven > Double(bitrate) * 2 {
            setBitrate(Double(bitrate) * 1.3)
        } else if Double(sentSinceRaise * 8) > Double(bitrate) * elapsed * 0.4 {
            setBitrate(Double(bitrate) * (hasCut ? 1.05 : 1.3))
        }
        raisedAt = now
        sentSinceRaise = 0
    }

    private mutating func setBitrate(_ value: Double) {
        bitrate = min(max(Int(value), Self.minimumBitrate), maxBitrate)
    }
}

/// The smallest delay of the last 10 to 20 seconds.
private struct BaseDelay: Equatable {
    private var current: TimeInterval?
    private var previous: TimeInterval?
    private var startedAt: TimeInterval = 0

    var value: TimeInterval? {
        guard let current else { return nil }
        return min(current, previous ?? current)
    }

    mutating func add(_ delay: TimeInterval, at now: TimeInterval) {
        if let current, now - startedAt <= 10 {
            self.current = min(current, delay)
        } else {
            previous = current
            current = delay
            startedAt = now
        }
    }

    mutating func reset(to delay: TimeInterval, at now: TimeInterval) {
        previous = nil
        current = delay
        startedAt = now
    }
}
