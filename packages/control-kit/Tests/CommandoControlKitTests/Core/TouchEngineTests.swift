import CoreGraphics
import XCTest
@testable import CommandoControlKit

final class TouchEngineTests: XCTestCase {
    private typealias Action = TouchEngine.Action
    private var engine = TouchEngine(style: .trackpad)
    private var log: [Action] = []

    override func setUp() { engine = TouchEngine(style: .trackpad); log = [] }

    private func down(_ touches: [(Int, CGFloat, CGFloat)], _ time: TimeInterval, caught: Bool = false) {
        log += engine.began(touches.map { ($0.0, CGPoint(x: $0.1, y: $0.2)) }, at: time, caught: caught)
    }
    private func move(_ touches: [(Int, CGFloat, CGFloat)], _ time: TimeInterval) {
        log += engine.moved(touches.map { ($0.0, CGPoint(x: $0.1, y: $0.2)) }, at: time)
    }
    private func up(_ ids: [Int], _ time: TimeInterval) { log += engine.ended(ids, at: time) }
    private func tick(_ time: TimeInterval) { log += engine.tick(at: time) }
    /// Moves every finger by the same distance in small steps, 8 ms apart.
    private func slide(_ touches: [(Int, CGFloat, CGFloat)], by delta: CGPoint, steps: Int = 10, from time: TimeInterval) -> TimeInterval {
        for step in 1...steps {
            let part = CGFloat(step) / CGFloat(steps)
            move(touches.map { ($0.0, $0.1 + delta.x * part, $0.2 + delta.y * part) }, time + Double(step) * 0.008)
        }
        return time + Double(steps) * 0.008
    }

    // MARK: Trackpad

    func testTapClicksOnceAtOnce() {
        down([(1, 100, 100)], 0)
        move([(1, 101, 101)], 0.05)
        up([1], 0.1)
        XCTAssertEqual(log, [.click(.left, at: CGPoint(x: 100, y: 100))])
        XCTAssertNil(engine.deadline)
    }

    func testRestingFingerDoesNotClick() {
        down([(1, 100, 100)], 0)
        up([1], 0.6)
        XCTAssertEqual(log, [])
    }

    func testMovingReportsEveryStepWithVelocityAndDoesNotClick() {
        down([(1, 0, 0)], 0)
        let end = slide([(1, 0, 0)], by: CGPoint(x: 80, y: 0), from: 0)
        up([1], end)
        var total: CGFloat = 0
        for case .move(let delta, let velocity) in log { total += delta.x; XCTAssertGreaterThan(velocity.x, 300) }
        XCTAssertEqual(total, 72, accuracy: 0.01, "Everything after the first step past the slop")
        XCTAssertFalse(log.contains { if case .click = $0 { true } else { false } })
    }

    func testTwoFingerTapRightClicksWhenFingersLandAndLeaveApart() {
        down([(1, 100, 100)], 0)
        down([(2, 160, 100)], 0.03)
        up([2], 0.12)
        move([(1, 103, 100)], 0.13)
        up([1], 0.15)
        XCTAssertEqual(log, [.click(.right, at: CGPoint(x: 130, y: 100))])
    }

    func testTapAndDragPressesAsASingleClick() {
        down([(1, 100, 100)], 0)
        up([1], 0.08)
        down([(1, 102, 100)], 0.2)
        move([(1, 112, 100)], 0.22)
        move([(1, 130, 100)], 0.24)
        up([1], 0.5)
        XCTAssertEqual(log.count, 4)
        XCTAssertEqual(log[1], .press(at: CGPoint(x: 102, y: 100), clicks: 1))
        guard case .move(let delta, _) = log[2] else { return XCTFail("\(log)") }
        XCTAssertEqual(delta, CGPoint(x: 18, y: 0))
        XCTAssertEqual(log[3], .release)
    }

    func testDoubleTapAndDragSelectsByWord() {
        for start in [0.0, 0.2] { down([(1, 100, 100)], start); up([1], start + 0.05) }
        down([(1, 100, 100)], 0.4)
        move([(1, 120, 100)], 0.45)
        XCTAssertEqual(log.last, .press(at: CGPoint(x: 100, y: 100), clicks: 2))
    }

    func testHoldingAfterATapPicksUpWithoutMoving() throws {
        down([(1, 100, 100)], 0)
        up([1], 0.05)
        down([(1, 100, 100)], 0.2)
        tick(try XCTUnwrap(engine.deadline))
        XCTAssertEqual(log.last, .press(at: CGPoint(x: 100, y: 100), clicks: 1))
        up([1], 1)
        XCTAssertEqual(log.last, .release)
    }

    func testTwoFingerScrollThenFling() {
        down([(1, 100, 300), (2, 160, 300)], 0)
        let end = slide([(1, 100, 300), (2, 160, 300)], by: CGPoint(x: 0, y: 100), from: 0)
        up([1], end)
        up([2], end + 0.02)
        XCTAssertEqual(log.first, .scroll(by: .zero, at: CGPoint(x: 130, y: 300), fingers: 2, stage: .began))
        var total: CGFloat = 0
        for case .scroll(let delta, _, _, .changed) in log { total += delta.y }
        XCTAssertEqual(total, 90, accuracy: 0.01)
        guard case .fling(let velocity, _, 2) = log.last else { return XCTFail("\(log)") }
        XCTAssertEqual(velocity.y, 1250, accuracy: 50)
        XCTAssertEqual(log.filter { if case .scroll(_, _, _, .ended) = $0 { true } else { false } }.count, 1)
    }

    func testNoFlingAfterAPause() {
        down([(1, 100, 300), (2, 160, 300)], 0)
        let end = slide([(1, 100, 300), (2, 160, 300)], by: CGPoint(x: 0, y: 60), from: 0)
        up([1, 2], end + 0.2)
        XCTAssertEqual(log.last, .scroll(by: .zero, at: CGPoint(x: 130, y: 360), fingers: 2, stage: .ended))
    }

    func testPinchReportsScaleRelativeToItsStart() {
        down([(1, 100, 100), (2, 200, 100)], 0)
        move([(1, 80, 100), (2, 220, 100)], 0.02)
        move([(1, 10, 100), (2, 290, 100)], 0.04)
        up([1], 0.06)
        XCTAssertEqual(log[0], .pinch(scale: 1, center: CGPoint(x: 150, y: 100), translation: .zero, stage: .began))
        XCTAssertEqual(log[1], .pinch(scale: 2, center: CGPoint(x: 150, y: 100), translation: .zero, stage: .changed))
        XCTAssertEqual(log[2], .pinch(scale: 2, center: CGPoint(x: 150, y: 100), translation: .zero, stage: .ended))
        up([2], 0.08)
        XCTAssertEqual(log.count, 3)
    }

    func testThreeFingerSwipesInAllDirections() {
        for (delta, swipe) in [(CGPoint(x: 0, y: -80), TouchEngine.Swipe.up), (CGPoint(x: 0, y: 80), .down), (CGPoint(x: -80, y: 5), .left), (CGPoint(x: 80, y: 5), .right)] {
            setUp()
            let fingers: [(Int, CGFloat, CGFloat)] = [(1, 200, 200), (2, 260, 200), (3, 320, 200)]
            down([fingers[0]], 0)
            down([fingers[1], fingers[2]], 0.04)
            let end = slide(fingers, by: delta, from: 0.05)
            up([1, 2, 3], end)
            XCTAssertEqual(log, [.swipe(swipe)])
        }
    }

    func testThirdFingerLandingJustAfterAScrollBeganStillSwipes() {
        down([(1, 200, 300), (2, 260, 300)], 0)
        move([(1, 200, 290), (2, 260, 290)], 0.02)
        down([(3, 320, 290)], 0.05)
        _ = slide([(1, 200, 290), (2, 260, 290), (3, 320, 290)], by: CGPoint(x: 0, y: -90), from: 0.06)
        XCTAssertEqual(log.last, .swipe(.up))
        XCTAssertEqual(log.dropLast().last, .scroll(by: .zero, at: CGPoint(x: 230, y: 290), fingers: 2, stage: .ended))
    }

    func testALateFingerDoesNotJerkAScroll() {
        down([(1, 200, 300), (2, 260, 300)], 0)
        let end = slide([(1, 200, 300), (2, 260, 300)], by: CGPoint(x: 0, y: 60), from: 0)
        down([(3, 600, 900)], end + 0.3)
        move([(1, 200, 362), (2, 260, 362), (3, 601, 900)], end + 0.31)
        XCTAssertEqual(log.last, .scroll(by: CGPoint(x: 0, y: 2), at: CGPoint(x: 230, y: 362), fingers: 2, stage: .changed))
    }

    func testCancelLetsGoAndNeverClicks() {
        down([(1, 100, 100)], 0)
        up([1], 0.05)
        down([(1, 100, 100)], 0.1)
        move([(1, 130, 100)], 0.12)
        log = engine.cancelled()
        XCTAssertEqual(log, [.release])
        down([(2, 100, 100)], 0.2)
        XCTAssertEqual(engine.cancelled(), [])
        XCTAssertNil(engine.deadline)
    }

    func testStoppingAGlideIsNotATap() {
        down([(1, 100, 100)], 0, caught: true)
        up([1], 0.05)
        XCTAssertEqual(log, [])
    }

    // MARK: Direct

    func testDirectDoubleTapHitsTheSameSpotTwice() {
        engine.style = .direct
        down([(1, 100, 100)], 0)
        up([1], 0.06)
        down([(1, 109, 95)], 0.2)
        up([1], 0.26)
        XCTAssertEqual(log, Array(repeating: .click(.left, at: CGPoint(x: 100, y: 100)), count: 2))
    }

    func testDirectLongPressRightClicksOnLift() throws {
        engine.style = .direct
        down([(1, 100, 100)], 0)
        tick(try XCTUnwrap(engine.deadline))
        XCTAssertEqual(log, [.hold(at: CGPoint(x: 100, y: 100))])
        up([1], 0.9)
        XCTAssertEqual(log.suffix(2), [.holdEnded, .click(.right, at: CGPoint(x: 100, y: 100))])
    }

    func testDirectHoldThenDrag() throws {
        engine.style = .direct
        down([(1, 100, 100)], 0)
        tick(try XCTUnwrap(engine.deadline))
        move([(1, 130, 100)], 0.6)
        move([(1, 160, 110)], 0.62)
        up([1], 0.8)
        XCTAssertEqual(log.dropFirst(), [
            .holdEnded, .press(at: CGPoint(x: 100, y: 100), clicks: 1), .drag(to: CGPoint(x: 130, y: 100)), .drag(to: CGPoint(x: 160, y: 110)), .release,
        ])
    }

    func testDirectDragScrollsWhereItLanded() {
        engine.style = .direct
        down([(1, 100, 400)], 0)
        let end = slide([(1, 100, 400)], by: CGPoint(x: 0, y: -120), from: 0)
        up([1], end)
        XCTAssertEqual(log.first, .scroll(by: .zero, at: CGPoint(x: 100, y: 400), fingers: 1, stage: .began))
        guard case .fling(let velocity, _, 1) = log.last else { return XCTFail("\(log)") }
        XCTAssertLessThan(velocity.y, -1000)
    }
}
