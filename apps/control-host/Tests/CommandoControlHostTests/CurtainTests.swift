import AppKit
import XCTest
@testable import CommandoControlHost

final class CurtainTests: XCTestCase {
    private typealias Press = TakeBackPresses.Press

    func testThreePressesWithinTwoSeconds() {
        for kind in [Press.Kind.escape, .click] {
            var presses = TakeBackPresses()
            XCTAssertFalse(presses.isThird(Press(kind: kind), at: 10))
            XCTAssertFalse(presses.isThird(Press(kind: kind), at: 10.8))
            XCTAssertTrue(presses.isThird(Press(kind: kind), at: 11.9))
            XCTAssertFalse(presses.isThird(Press(kind: kind), at: 12), "starts over")
        }
    }

    func testSlowPressesDoNotCount() {
        var presses = TakeBackPresses()
        for time in stride(from: 0.0, to: 20, by: 1.1) { XCTAssertFalse(presses.isThird(Press(kind: .click), at: time)) }
    }

    func testAnotherKeyStartsOver() {
        var presses = TakeBackPresses()
        _ = presses.isThird(Press(kind: .escape), at: 0)
        _ = presses.isThird(Press(kind: .escape), at: 0.1)
        XCTAssertFalse(presses.isThird(Press(kind: .otherKey), at: 0.2))
        XCTAssertFalse(presses.isThird(Press(kind: .escape), at: 0.3))
    }

    func testTheViewersInputAndAHeldKeyAreIgnored() {
        var presses = TakeBackPresses()
        for tick in 0..<10 {
            XCTAssertFalse(presses.isThird(Press(kind: .escape, sender: 4242), at: Double(tick) / 10))
            XCTAssertFalse(presses.isThird(Press(kind: .click, sender: 4242), at: Double(tick) / 10))
            XCTAssertFalse(presses.isThird(Press(kind: .escape, isRepeat: true), at: Double(tick) / 10))
        }
        _ = presses.isThird(Press(kind: .escape), at: 1)
        _ = presses.isThird(Press(kind: .escape), at: 1.1)
        // The viewer types something else in between.
        XCTAssertFalse(presses.isThird(Press(kind: .otherKey, sender: 4242), at: 1.2))
        XCTAssertTrue(presses.isThird(Press(kind: .escape), at: 1.3))
    }

    /// Made here and never posted, so they carry no sender, like those of a keyboard.
    func testReadsEvents() throws {
        let escape = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: true))
        XCTAssertEqual(Press(.keyDown, escape)?.kind, .escape)
        escape.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        XCTAssertEqual(Press(.keyDown, escape)?.isRepeat, true)
        let letter = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true))
        XCTAssertEqual(Press(.keyDown, letter)?.kind, .otherKey)
        let click = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: .zero, mouseButton: .left))
        XCTAssertEqual(Press(.leftMouseDown, click)?.kind, .click)
        XCTAssertNil(Press(.tapDisabledByTimeout, click))
        click.setIntegerValueField(.eventSourceUnixProcessID, value: 4242)
        XCTAssertEqual(Press(.leftMouseDown, click)?.sender, 4242)
    }

    func testOnlyTheRestorationOpensItWhileTheMacIsPutBack() {
        for isWanted in [true, false] {
            for isLocked in [true, false] { XCTAssertEqual(Curtain.move(isWanted: isWanted, isLocked: isLocked, isRestoring: true), .stay) }
        }
        XCTAssertEqual(Curtain.move(isWanted: true, isLocked: false, isRestoring: false), .close)
        XCTAssertEqual(Curtain.move(isWanted: true, isLocked: true, isRestoring: false), .open)
        XCTAssertEqual(Curtain.move(isWanted: false, isLocked: false, isRestoring: false), .open)
    }

    func testTheTextOnlyPromisesWhatWorks() {
        XCTAssertTrue(CurtainWindow.hint(isKeyboardTaken: false).contains("Esc"))
        XCTAssertFalse(CurtainWindow.hint(isKeyboardTaken: true).contains("Esc"))
        XCTAssertTrue(CurtainWindow.hint(isKeyboardTaken: true).hasPrefix("Click three times"))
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
