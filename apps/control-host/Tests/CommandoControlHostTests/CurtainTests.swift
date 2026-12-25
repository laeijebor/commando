import AppKit
import XCTest
@testable import CommandoControlHost

final class CurtainTests: XCTestCase {
    private func escape(sender: Int64 = 0, isRepeat: Bool = false) -> EscapePresses.Key { .init(code: 53, sender: sender, isRepeat: isRepeat) }

    func testThreePressesWithinTwoSeconds() {
        var presses = EscapePresses()
        XCTAssertFalse(presses.isThird(escape(), at: 10))
        XCTAssertFalse(presses.isThird(escape(), at: 10.8))
        XCTAssertTrue(presses.isThird(escape(), at: 11.9))
        XCTAssertFalse(presses.isThird(escape(), at: 12), "starts over")
    }

    func testSlowPressesDoNotCount() {
        var presses = EscapePresses()
        for time in stride(from: 0.0, to: 20, by: 1.1) { XCTAssertFalse(presses.isThird(escape(), at: time)) }
    }

    func testAnotherKeyStartsOver() {
        var presses = EscapePresses()
        _ = presses.isThird(escape(), at: 0)
        _ = presses.isThird(escape(), at: 0.1)
        XCTAssertFalse(presses.isThird(.init(code: 0, sender: 0, isRepeat: false), at: 0.2))
        XCTAssertFalse(presses.isThird(escape(), at: 0.3))
    }

    func testTheViewersKeysAndAHeldKeyAreIgnored() {
        var presses = EscapePresses()
        for tick in 0..<10 {
            XCTAssertFalse(presses.isThird(escape(sender: 4242), at: Double(tick) / 10))
            XCTAssertFalse(presses.isThird(escape(isRepeat: true), at: Double(tick) / 10))
        }
        _ = presses.isThird(escape(), at: 1)
        _ = presses.isThird(escape(), at: 1.1)
        // The viewer types something else in between.
        XCTAssertFalse(presses.isThird(.init(code: 0, sender: 4242, isRepeat: false), at: 1.2))
        XCTAssertTrue(presses.isThird(escape(), at: 1.3))
    }

    func testEveryDisplayIsBlackButTheViewersPictureIsNot() {
        let displays: [CurtainPlan.Display] = [.init(id: 1), .init(id: 2), .init(id: 3, mirrors: 1), .init(id: 4, mirrors: 2)]
        let fit = CurtainPlan(displays: displays, streamed: 99)
        XCTAssertEqual(fit.covered, [1, 2])
        XCTAssertEqual(fit.darkened, [])
        let mirror = CurtainPlan(displays: displays, streamed: 1)
        XCTAssertEqual(mirror.covered, [2])
        XCTAssertEqual(mirror.darkened, [1, 3])
    }

    @MainActor
    func testTheWindowTakesClicksButNeverFocus() {
        let window = CurtainWindow()
        XCTAssertFalse(window.canBecomeKey)
        XCTAssertFalse(window.canBecomeMain)
        XCTAssertFalse(window.ignoresMouseEvents)
        XCTAssertFalse(window.hidesOnDeactivate)
        XCTAssertEqual(window.level.rawValue, Int(CGShieldingWindowLevel()))
    }
}
