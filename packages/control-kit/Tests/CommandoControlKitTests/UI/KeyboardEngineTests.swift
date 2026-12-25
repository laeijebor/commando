import XCTest
@testable import CommandoControlKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

final class KeyboardEngineTests: XCTestCase {
    private var engine: KeyboardEngine!
    private var time: TimeInterval = 100
    private var timers: [(id: Int, at: TimeInterval, block: () -> Void)] = []
    private var nextTimer = 0
    private var log: [String] = []
    private var moved = CGPoint.zero
    private let keys = KeyboardLayout.keys(style: .full(functionRow: true), layer: .letters, in: CGRect(x: 0, y: 0, width: 669, height: 349))

    override func setUp() {
        time = 100; timers = []; nextTimer = 0; log = []; moved = .zero
        let modifiers = ModifierController()
        engine = KeyboardEngine(modifiers: modifiers)
        let send: (KeyEvent) -> Void = { [unowned self] event in
            let key = MacKey(rawValue: event.code).map { "\($0)" } ?? "?"
            log.append((event.isRepeat ? "repeat " : event.down ? "down " : "up ") + MacKeyMap.legend(.f20, event.modifiers).replacingOccurrences(of: "F20", with: "") + key)
        }
        modifiers.send = send
        engine.send = send
        engine.perform = { [unowned self] in log.append("action \($0.rawValue)") }
        engine.openSystemKeyboard = { [unowned self] in log.append("ios keyboard") }
        engine.movePointer = { [unowned self] delta, _ in moved.x += delta.x; moved.y += delta.y }
        engine.click = { [unowned self] in log.append("click") }
        engine.scroll = { [unowned self] _, phase in if phase != .changed { log.append("scroll \(phase.rawValue)") } }
        engine.now = { [unowned self] in time }
        engine.schedule = { [unowned self] delay, block in
            nextTimer += 1
            let id = nextTimer
            timers.append((id, time + delay, block))
            return { [unowned self] in timers.removeAll { $0.id == id } }
        }
    }

    private func advance(_ interval: TimeInterval) {
        let end = time + interval
        while let next = timers.filter({ $0.at <= end }).min(by: { $0.at < $1.at }) {
            timers.removeAll { $0.id == next.id }
            time = next.at
            next.block()
        }
        time = end
    }

    private func spec(_ id: String) -> PlacedKey { keys.first { $0.id == id }! }
    private func center(_ id: String) -> CGPoint { CGPoint(x: spec(id).frame.midX, y: spec(id).frame.midY) }
    private func press(_ finger: Int, _ id: String) { engine.began(finger, key: spec(id).spec, at: center(id)) }
    private func tap(_ id: String, for duration: TimeInterval = 0.06) { press(1, id); advance(duration); engine.ended(1) }

    // MARK: - Typing

    func testATapTypesWhenTheFingerLifts() {
        press(1, "a")
        XCTAssertEqual(log, [])
        XCTAssertEqual(engine.pressedKeys, ["a"])
        advance(0.06)
        engine.ended(1)
        XCTAssertEqual(log, ["down a", "up a"])
        XCTAssertEqual(engine.pressedKeys, [])
    }

    func testOverlappingThumbsTypeInOrder() {
        press(1, "h"); advance(0.05)
        press(2, "i"); advance(0.03)
        engine.ended(1); advance(0.03)
        engine.ended(2)
        XCTAssertEqual(log, ["down h", "up h", "down i", "up i"])
    }

    func testTheSecondFingerLiftingFirstKeepsTheOrder() {
        press(1, "h"); advance(0.05)
        press(2, "i"); advance(0.03)
        engine.ended(2); advance(0.03)
        engine.ended(1)
        XCTAssertEqual(log, ["down h", "down i", "up i", "up h"])
    }

    func testHoldingRepeats() {
        press(1, "delete")
        advance(0.25)
        XCTAssertEqual(log, ["down delete"])
        advance(0.4)
        XCTAssertGreaterThan(log.filter { $0 == "repeat delete" }.count, 4)
        engine.ended(1)
        XCTAssertEqual(log.last, "up delete")
        let count = log.count
        advance(1)
        XCTAssertEqual(log.count, count)
    }

    func testRepeatsFollowTheModifiersBeingHeld() {
        press(1, "option"); advance(0.1)
        press(2, "delete"); advance(0.6)
        XCTAssertEqual(log.last, "repeat ⌥delete")
        engine.ended(1); advance(0.1)
        XCTAssertEqual(log.last, "repeat delete")
        press(1, "command"); advance(0.1)
        XCTAssertEqual(log.last, "repeat ⌘delete")
        engine.ended(1); advance(0.1)
        XCTAssertEqual(log.last, "repeat delete", "It was used, so letting go does not keep it")
        engine.ended(2)
        XCTAssertEqual(log.last, "up delete")
        XCTAssertEqual(engine.modifiers.active, [])
    }

    func testAModifierTappedForAKeyLastsAsLongAsTheKeyIsHeld() {
        tap("option"); advance(0.1)
        press(1, "delete"); advance(0.6)
        XCTAssertEqual(log.last, "repeat ⌥delete")
        engine.ended(1)
        log = []
        tap("delete")
        XCTAssertEqual(log, ["down delete", "up delete"])
    }

    func testAModifierTappedBeforeTheRepeatsBeginIsNotForThem() {
        press(1, "delete"); advance(0.28)
        press(2, "option"); advance(0.1)
        engine.ended(2); advance(0.3)
        XCTAssertEqual(log.last, "repeat delete")
        XCTAssertFalse(log.contains("repeat ⌥delete"))
    }

    func testAKeyChosenWithFnStaysThatKeyWhileItRepeats() {
        press(1, "function"); advance(0.1)
        press(2, "delete"); advance(0.6)
        XCTAssertEqual(log.last, "repeat forwardDelete")
        engine.ended(1); advance(0.1)
        XCTAssertEqual(log.last, "repeat forwardDelete")
        engine.ended(2)
        XCTAssertEqual(log.last, "up forwardDelete")
    }

    func testCancelledTouchesTypeNothingAndLetGo() {
        press(1, "a")
        engine.cancelAll()
        XCTAssertEqual(log, [])
        press(1, "a"); advance(0.3)
        engine.cancelAll()
        XCTAssertEqual(log, ["down a", "up a"])
        advance(1)
        XCTAssertEqual(log.count, 2)
    }

    // MARK: - Sliding

    private func slide(_ finger: Int, by delta: CGPoint, steps: Int = 10, duration: TimeInterval = 0.2, from start: CGPoint) {
        for step in 1...steps {
            advance(duration / Double(steps))
            let part = CGFloat(step) / CGFloat(steps)
            engine.moved(finger, to: CGPoint(x: start.x + delta.x * part, y: start.y + delta.y * part))
        }
    }

    func testSlidingMovesThePointerAndTypesNothing() {
        press(1, "g")
        slide(1, by: CGPoint(x: 120, y: 0), from: center("g"))
        XCTAssertTrue(engine.isSliding)
        XCTAssertGreaterThan(moved.x, 70)
        engine.ended(1)
        XCTAssertFalse(engine.isSliding)
        XCTAssertEqual(log, [])
        tap("a")
        XCTAssertEqual(log, ["down a", "up a"])
    }

    func testASlowSlideTypesNothing() {
        press(1, "g")
        slide(1, by: CGPoint(x: 40, y: 0), steps: 60, duration: 1, from: center("g"))
        engine.ended(1)
        XCTAssertEqual(log, [])
        XCTAssertGreaterThan(moved.x, 10)
    }

    func testASloppyTapIsNotASlide() {
        press(1, "g")
        slide(1, by: CGPoint(x: 14, y: 12), steps: 4, duration: 0.09, from: center("g"))
        engine.ended(1)
        XCTAssertEqual(log, ["down g", "up g"])
        XCTAssertEqual(moved, .zero)
    }

    func testFastTypingNeverMovesThePointer() {
        for id in ["t", "h", "e", "space", "q", "u", "i"] {
            press(1, id)
            slide(1, by: CGPoint(x: 22, y: 20), steps: 4, duration: 0.08, from: center(id))
            engine.ended(1)
            advance(0.05)
        }
        XCTAssertEqual(moved, .zero)
        XCTAssertEqual(log.filter { $0.hasPrefix("down") }.count, 7)
    }

    func testTwoFingersTypingNeverSlide() {
        press(1, "g"); advance(0.02)
        press(2, "k")
        slide(2, by: CGPoint(x: 60, y: 0), from: center("k"))
        XCTAssertFalse(engine.isSliding)
        XCTAssertEqual(moved, .zero)
    }

    func testASecondFingerClicks() {
        press(1, "g")
        slide(1, by: CGPoint(x: 80, y: 0), from: center("g"))
        press(2, "k"); advance(0.08); engine.ended(2)
        XCTAssertEqual(log, ["click"])
        XCTAssertTrue(engine.isSliding)
    }

    func testASecondFingerScrolls() {
        press(1, "g")
        slide(1, by: CGPoint(x: 80, y: 0), from: center("g"))
        let before = moved
        press(2, "k")
        slide(2, by: CGPoint(x: 0, y: 50), from: center("k"))
        engine.ended(2)
        XCTAssertEqual(log, ["scroll began", "scroll ended"])
        XCTAssertEqual(moved, before)
        engine.ended(1)
        XCTAssertFalse(engine.isSliding)
    }

    func testTwoFingersSlidingTogetherScrollAndTypeNothing() {
        press(1, "g"); advance(0.01)
        press(2, "k")
        for step in 1...10 {
            advance(0.02)
            for (finger, id) in [(1, "g"), (2, "k")] {
                engine.moved(finger, to: CGPoint(x: center(id).x, y: center(id).y + CGFloat(step) * 8))
            }
        }
        XCTAssertEqual(log, ["scroll began"])
        engine.ended(2); engine.ended(1)
        XCTAssertEqual(log, ["scroll began", "scroll ended"])
        XCTAssertEqual(moved, .zero)
        XCTAssertFalse(engine.isSliding)
    }

    func testFingersLandingTogetherTypeInTheOrderTheyLanded() {
        press(1, "h"); advance(0.01)
        press(2, "i"); advance(0.05)
        engine.ended(2); engine.ended(1)
        XCTAssertEqual(log, ["down h", "down i", "up i", "up h"])
        log = []
        press(1, "h"); advance(0.01)
        press(2, "i"); advance(0.3)
        XCTAssertEqual(log.prefix(2), ["down h", "down i"])
        engine.ended(1); engine.ended(2)
    }

    // MARK: - Modifiers

    func testHoldingAModifierWhileTyping() {
        press(1, "command"); advance(0.1)
        press(2, "c"); advance(0.06)
        engine.ended(2); advance(0.05)
        engine.ended(1)
        XCTAssertEqual(log, ["down ⌘command", "down ⌘c", "up ⌘c", "up command"])
        XCTAssertEqual(engine.modifiers.state(of: .command), .off)
    }

    func testATappedModifierAppliesOnce() {
        tap("shift")
        XCTAssertEqual(engine.modifiers.state(of: .shift), .latched)
        advance(1)
        tap("a"); tap("b")
        XCTAssertEqual(log, ["down ⇧shift", "down ⇧a", "up ⇧a", "up shift", "down b", "up b"])
    }

    func testADoubleTappedModifierStays() {
        tap("command"); advance(0.1); tap("command")
        XCTAssertEqual(engine.modifiers.state(of: .command), .locked)
        advance(1)
        tap("tab"); advance(0.5); tap("tab")
        XCTAssertEqual(log, ["down ⌘command", "down ⌘tab", "up ⌘tab", "down ⌘tab", "up ⌘tab"])
        advance(1)
        tap("command")
        XCTAssertEqual(engine.modifiers.state(of: .command), .off)
        XCTAssertEqual(log.last, "up command")
    }

    func testTappingALatchedModifierLaterClearsIt() {
        tap("option"); advance(1); tap("option")
        XCTAssertEqual(engine.modifiers.state(of: .option), .off)
    }

    func testAClickUsesUpALatchedModifier() {
        tap("command")
        XCTAssertEqual(engine.modifiers.held, .command)
        engine.modifiers.consume()
        XCTAssertEqual(engine.modifiers.held, [])
        XCTAssertEqual(log, ["down ⌘command", "up command"])
    }

    func testModifiersCombine() {
        tap("command"); advance(0.1); tap("shift"); advance(0.1)
        tap("4")
        XCTAssertEqual(log.filter { $0.hasSuffix("four") }, ["down ⇧⌘four", "up ⇧⌘four"])
        XCTAssertEqual(engine.modifiers.held, [])
    }

    func testCapsLockStaysOnButDoesNotTouchClicks() {
        tap("capsLock")
        XCTAssertTrue(engine.modifiers.active.contains(.capsLock))
        XCTAssertEqual(engine.modifiers.held, [])
        tap("capsLock")
        XCTAssertEqual(engine.modifiers.active, [])
    }

    func testFnSwitchesTheFunctionRowAndIsNeverSentAlone() {
        tap("f12"); tap("f5")
        XCTAssertEqual(log, ["action volumeUp", "ios keyboard"])
        log = []
        tap("function"); advance(0.5); tap("f12")
        tap("function"); advance(0.5); tap("left")
        XCTAssertEqual(log, ["down fn f12", "up fn f12", "down home", "up home"])
        log = []
        engine.functionKeysFirst = true
        tap("f12")
        XCTAssertEqual(log, ["down fn f12", "up fn f12"])
    }

    func testLeavingLetsGoOfEverything() {
        tap("command"); advance(0.1); tap("shift"); tap("capsLock")
        log = []
        engine.modifiers.releaseAll()
        for key in ["command", "shift", "capsLock"] { XCTAssertTrue(log.contains { $0.hasPrefix("up ") && $0.hasSuffix(key) }, key) }
        XCTAssertEqual(engine.modifiers.active, [])
    }
}
