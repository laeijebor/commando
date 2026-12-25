import CoreGraphics
import XCTest
@testable import CommandoControlKit

final class PointerMotionTests: XCTestCase {
    func testAccelerationIsPreciseWhenSlowAndRisesSteadily() {
        XCTAssertEqual(PointerAcceleration.gain(speed: 0), PointerAcceleration.slowGain)
        XCTAssertLessThan(PointerAcceleration.gain(speed: 60), 0.9)
        XCTAssertEqual(PointerAcceleration.gain(speed: PointerAcceleration.midSpeed), (PointerAcceleration.slowGain + PointerAcceleration.fastGain) / 2, accuracy: 0.001)
        let gains = stride(from: 0.0, through: 6000, by: 50).map(PointerAcceleration.gain)
        XCTAssertEqual(gains, gains.sorted())
        XCTAssertLessThan(gains.last!, PointerAcceleration.fastGain)
    }

    func testClickCounting() {
        var counter = ClickCounter()
        let point = CGPoint(x: 50, y: 50)
        XCTAssertEqual(counter.press(.left, at: point, time: 0), 1)
        XCTAssertEqual(counter.press(.left, at: CGPoint(x: 52, y: 51), time: 0.3), 2)
        XCTAssertEqual(counter.press(.left, at: point, time: 0.6), 3)
        XCTAssertEqual(counter.press(.left, at: point, time: 0.9), 1, "A fourth click starts over")
        XCTAssertEqual(counter.press(.right, at: point, time: 1), 1)
        XCTAssertEqual(counter.press(.left, at: point, time: 1.1), 1)
        XCTAssertEqual(counter.press(.left, at: CGPoint(x: 90, y: 50), time: 1.2), 1)
        XCTAssertEqual(counter.press(.left, at: CGPoint(x: 90, y: 50), time: 2), 1)
    }

    func testReconcilerIgnoresEchoesOfOurOwnMoves() {
        var reconciler = CursorReconciler()
        for step in 0..<10 { reconciler.moved(to: CGPoint(x: step * 10, y: 0), time: Double(step) * 0.016) }
        // The Mac's echo of an earlier position arrives while the finger is still moving.
        XCTAssertNil(reconciler.reported(CGPoint(x: 40.4, y: 0), time: 0.17))
        XCTAssertNil(reconciler.pending)
        XCTAssertNil(reconciler.reported(CGPoint(x: 90, y: 0), time: 0.6))
        XCTAssertNil(reconciler.pending)
    }

    func testReconcilerFollowsTheMacsOwnPointer() {
        var reconciler = CursorReconciler()
        XCTAssertEqual(reconciler.reported(CGPoint(x: 5, y: 5), time: 0), CGPoint(x: 5, y: 5))
        reconciler.moved(to: CGPoint(x: 100, y: 100), time: 1)
        XCTAssertEqual(reconciler.reported(CGPoint(x: 300, y: 300), time: 1.5), CGPoint(x: 300, y: 300))
    }

    func testReconcilerAppliesACorrectionOnceTheFingerRests() {
        var reconciler = CursorReconciler()
        reconciler.moved(to: CGPoint(x: 100, y: 0), time: 0)
        XCTAssertNil(reconciler.reported(CGPoint(x: 100, y: 25), time: 0.1))
        XCTAssertNotNil(reconciler.pending)
        XCTAssertNil(reconciler.settle(time: 0.2))
        XCTAssertEqual(reconciler.settle(time: 0.45), CGPoint(x: 100, y: 25))
        XCTAssertNil(reconciler.settle(time: 0.5))
        // An echo that arrives in the meantime means the Mac caught up after all.
        reconciler.moved(to: CGPoint(x: 200, y: 0), time: 1)
        XCTAssertNil(reconciler.reported(CGPoint(x: 150, y: 90), time: 1.05))
        XCTAssertNil(reconciler.reported(CGPoint(x: 200, y: 0), time: 1.1))
        XCTAssertNil(reconciler.settle(time: 2))
    }

    func testMomentumCoversTheSameDistanceAtAnyFrameRate() throws {
        func distance(frame: TimeInterval) throws -> CGFloat {
            var momentum = try XCTUnwrap(ScrollMomentum(velocity: CGPoint(x: 0, y: 1000)))
            var total: CGFloat = 0, steps = 0
            while let delta = momentum.step(frame) { total += delta.y; steps += 1; XCTAssertLessThan(steps, 2000) }
            return total
        }
        let slow = try distance(frame: 1.0 / 60), fast = try distance(frame: 1.0 / 120)
        XCTAssertEqual(slow, fast, accuracy: 2)
        XCTAssertEqual(slow, 493, accuracy: 5)
        XCTAssertNil(ScrollMomentum(velocity: CGPoint(x: 10, y: 10)))
        XCTAssertEqual(ScrollMomentum(velocity: CGPoint(x: 0, y: 90_000))?.velocity.y, ScrollMomentum.maximumSpeed)
    }

    func testVelocityNeedsRecentMovement() {
        var tracker = VelocityTracker()
        for step in 0...5 { tracker.add(CGPoint(x: step * 10, y: 0), at: Double(step) * 0.01) }
        XCTAssertEqual(tracker.velocity(at: 0.05).x, 1000, accuracy: 1)
        XCTAssertEqual(tracker.velocity(at: 0.3), .zero)
    }
}
