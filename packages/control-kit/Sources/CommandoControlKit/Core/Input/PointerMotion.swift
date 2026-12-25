import CoreGraphics
import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// How far the pointer goes for a finger movement: slow is precise, fast crosses the display.
enum PointerAcceleration {
    static let slowGain = 0.7
    static let fastGain = 3.4
    /// Finger speed, in points per second, halfway between the two.
    static let midSpeed = 700.0

    /// Mac points per finger point.
    static func gain(speed: Double) -> Double {
        let speed = max(0, speed)
        // Rises smoothly from a flat start, so tiny corrections stay tiny.
        let ratio = pow(speed / midSpeed, 1.4)
        return slowGain + (fastGain - slowGain) * ratio / (1 + ratio)
    }
}

/// Counts consecutive presses the way macOS does: close together in time and space.
struct ClickCounter {
    static let interval: TimeInterval = 0.5
    static let distance: CGFloat = 6

    private var count = 0
    private var last: (button: PointerEvent.Button, point: CGPoint, time: TimeInterval)?

    mutating func press(_ button: PointerEvent.Button, at point: CGPoint, time: TimeInterval) -> Int {
        if let last, last.button == button, time - last.time <= Self.interval,
           hypot(point.x - last.point.x, point.y - last.point.y) <= Self.distance {
            count = count % 3 + 1
        } else {
            count = 1
        }
        last = (button, point, time)
        return count
    }

    mutating func reset() { last = nil; count = 0 }
}

/// Decides when the Mac's pointer reports should move the local pointer. The Mac repeats every
/// position we send a round trip later; following those would pull the pointer back while it moves.
struct CursorReconciler {
    /// After a local move, reports wait this long, unless they are something new by then.
    static let quiet: TimeInterval = 0.3
    static let memory: TimeInterval = 1.5
    static let tolerance: CGFloat = 1.5

    private var sent: [(point: CGPoint, time: TimeInterval)] = []
    private(set) var pending: CGPoint?

    mutating func moved(to point: CGPoint, time: TimeInterval) {
        sent.removeAll { time - $0.time > Self.memory }
        sent.append((point, time))
    }

    /// Returns the position to adopt now, or nil. When `pending` is set afterwards, ask `settle`
    /// once `quiet` has passed.
    mutating func reported(_ point: CGPoint, time: TimeInterval) -> CGPoint? {
        pending = nil
        if sent.contains(where: { time - $0.time <= Self.memory && near($0.point, point) }) { return nil }
        if let last = sent.last, time - last.time < Self.quiet {
            pending = point
            return nil
        }
        return point
    }

    /// The report that was held back, once the finger has been still for long enough.
    mutating func settle(time: TimeInterval) -> CGPoint? {
        guard let point = pending else { return nil }
        if let last = sent.last, time - last.time < Self.quiet { return nil }
        pending = nil
        return point
    }

    private func near(_ a: CGPoint, _ b: CGPoint) -> Bool {
        abs(a.x - b.x) <= Self.tolerance && abs(a.y - b.y) <= Self.tolerance
    }
}

/// Finger movement over the last moments, for flings and acceleration.
struct VelocityTracker {
    private var samples: [(point: CGPoint, time: TimeInterval)] = []
    static let window: TimeInterval = 0.08

    mutating func reset() { samples = [] }

    mutating func add(_ point: CGPoint, at time: TimeInterval) {
        samples.removeAll { time - $0.time > Self.window }
        samples.append((point, time))
    }

    /// Points per second; zero when the finger rested before `time`.
    func velocity(at time: TimeInterval) -> CGPoint {
        let recent = samples.filter { time - $0.time <= Self.window }
        guard let first = recent.first, let last = recent.last, last.time - first.time > 0.004 else { return .zero }
        let span = max(last.time - first.time, time - first.time)
        return CGPoint(x: (last.point.x - first.point.x) / span, y: (last.point.y - first.point.y) / span)
    }
}

/// A scroll that goes on after the fingers left, slowing down like UIScrollView's.
struct ScrollMomentum {
    /// Speed kept per millisecond; `UIScrollView.DecelerationRate.normal`.
    static let retention = 0.998
    static let minimumSpeed: CGFloat = 40
    static let restSpeed: CGFloat = 12
    static let maximumSpeed: CGFloat = 8000

    private(set) var velocity: CGPoint

    /// Nil when the fingers were too slow for a fling.
    init?(velocity: CGPoint) {
        let speed = hypot(velocity.x, velocity.y)
        guard speed >= Self.minimumSpeed else { return nil }
        let scale = min(1, Self.maximumSpeed / speed)
        self.velocity = CGPoint(x: velocity.x * scale, y: velocity.y * scale)
    }

    /// The distance covered in `duration` seconds, or nil once it has come to rest.
    mutating func step(_ duration: TimeInterval) -> CGPoint? {
        guard hypot(velocity.x, velocity.y) > Self.restSpeed, duration > 0 else { return nil }
        let kept = pow(Self.retention, duration * 1000)
        // The integral of the decaying speed, so the distance does not depend on the frame rate.
        let seconds = (kept - 1) / (log(Self.retention) * 1000)
        defer { velocity = CGPoint(x: velocity.x * kept, y: velocity.y * kept) }
        return CGPoint(x: velocity.x * seconds, y: velocity.y * seconds)
    }
}
