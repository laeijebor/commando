import CommandoControlProtocol
import CoreGraphics
import XCTest
@testable import CommandoControlHost

final class InputPlannerTests: XCTestCase {
    private func planner() -> InputPlanner {
        var planner = InputPlanner()
        planner.bounds = CGRect(x: -1000, y: 200, width: 800, height: 600)
        return planner
    }

    private func kinds(_ events: [InputEvent]) -> [InputEvent.MouseKind] {
        events.compactMap { if case .mouse(let kind, _, _, _, _, _) = $0 { kind } else { nil } }
    }

    private func codes(_ events: [InputEvent]) -> [String] {
        events.map {
            switch $0 {
            case .key(let code, let down, _, _): "\(down ? "+" : "-")\(code)"
            case .modifier(let code, _): "m\(code)"
            case .text(let text): "t\(text)"
            case .media(let key, let down, _): "\(down ? "+" : "-")\(key)"
            case .mouse(let kind, _, let button, _, _, _): "\(kind) \(button)"
            case .scroll(_, _, let phase, _, _): "\(phase)"
            }
        }
    }

    // MARK: Pointer

    func testPointerIsConvertedAndClampedToTheDisplay() {
        var planner = planner()
        _ = planner.pointer(PointerEvent(kind: .move, x: 10, y: 20))
        XCTAssertEqual(planner.pointer, CGPoint(x: -990, y: 220))
        _ = planner.pointer(PointerEvent(kind: .move, x: 5000, y: -40))
        XCTAssertEqual(planner.pointer!.x, -200, accuracy: 0.01)
        XCTAssertLessThan(planner.pointer!.x, -200)
        XCTAssertEqual(planner.pointer!.y, 200)
    }

    func testTapSomewhereElseMovesThereFirst() {
        var planner = planner()
        XCTAssertEqual(kinds(planner.pointer(PointerEvent(kind: .down, x: 5, y: 5, button: .left))), [.move, .down])
        XCTAssertEqual(kinds(planner.pointer(PointerEvent(kind: .up, x: 5, y: 5, button: .left))), [.up])
        XCTAssertEqual(kinds(planner.pointer(PointerEvent(kind: .down, x: 5, y: 5, button: .left, clicks: 2))), [.down])
    }

    func testMovingWithAButtonHeldDragsAndCarriesTheDelta() {
        var planner = planner()
        _ = planner.pointer(PointerEvent(kind: .down, x: 100, y: 100, button: .right))
        let events = planner.pointer(PointerEvent(kind: .move, x: 130, y: 90, button: .right))
        XCTAssertEqual(events, [.mouse(.drag, at: CGPoint(x: -870, y: 290), button: .right, clicks: 1, delta: CGVector(dx: 30, dy: -10), flags: KeyMapping.base)])
    }

    func testUpWithoutDownIsIgnoredAndDoubleDownReleasesFirst() {
        var planner = planner()
        XCTAssertEqual(planner.pointer(PointerEvent(kind: .up, x: 5, y: 5, button: .left)), [])
        _ = planner.pointer(PointerEvent(kind: .down, x: 5, y: 5, button: .left))
        XCTAssertEqual(kinds(planner.pointer(PointerEvent(kind: .down, x: 5, y: 5, button: .left))), [.up, .down])
    }

    // MARK: Scrolling

    func testScrollKeepsFractionsAndPhases() {
        var planner = planner()
        _ = planner.pointer(PointerEvent(kind: .move, x: 50, y: 50))
        var total: Int32 = 0
        var phases: [InputEvent.ScrollPhase] = []
        for phase in [ScrollEvent.Phase.began, .changed, .changed, .changed, .ended] {
            for event in planner.scroll(ScrollEvent(x: 50, y: 50, dx: 0, dy: phase == .ended ? 0 : -0.75, phase: phase)) {
                if case .scroll(_, let dy, let phase, _, _) = event { total += dy; phases.append(phase) }
            }
        }
        XCTAssertEqual(total, -3)
        XCTAssertEqual(phases, [.began, .changed, .changed, .changed, .ended])
        XCTAssertTrue(planner.isIdle)
    }

    func testTouchingDuringMomentumEndsIt() {
        var planner = planner()
        _ = planner.scroll(ScrollEvent(x: 1, y: 1, dx: 0, dy: 9, phase: .momentumBegan))
        XCTAssertEqual(codes(planner.scroll(ScrollEvent(x: 1, y: 1, dx: 0, dy: 1, phase: .began))), ["momentumEnded", "began"])
    }

    func testScrollWithoutABeginningGetsOne() {
        var planner = planner()
        _ = planner.pointer(PointerEvent(kind: .move, x: 1, y: 1))
        XCTAssertEqual(codes(planner.scroll(ScrollEvent(x: 1, y: 1, dx: 0, dy: 1, phase: .changed))), ["began"])
        XCTAssertEqual(codes(planner.scroll(ScrollEvent(x: 1, y: 1, dx: 0, dy: 0, phase: .momentumEnded))), [])
        XCTAssertEqual(codes(planner.releaseAll()), ["ended"])
    }

    // MARK: Keys

    func testShortcutWithoutItsModifierKeyPressesAndReleasesIt() {
        var planner = planner()
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 48, down: true, modifiers: [.command, .shift]))), ["m56", "m55", "+48"])
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 48, down: false, modifiers: [.command, .shift]))), ["-48", "m55", "m56"])
        XCTAssertTrue(planner.isIdle)
    }

    func testHeldModifierKeyIsNotPressedTwice() {
        var planner = planner()
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 54, down: true, modifiers: .command))), ["m54"])
        let down = planner.key(KeyEvent(code: 8, down: true, modifiers: .command))
        // Right ⌘ keeps its own bit.
        XCTAssertEqual(down, [.key(8, down: true, flags: [KeyMapping.base, .maskCommand, CGEventFlags(rawValue: 0x10)], isRepeat: false)])
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 8, down: false, modifiers: .command))), ["-8"])
        XCTAssertFalse(planner.isIdle)
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 54, down: false))), ["m54"])
        XCTAssertTrue(planner.isIdle)
    }

    func testKeyWithoutModifierLetsGoOfAStuckOne() {
        var planner = planner()
        _ = planner.key(KeyEvent(code: 56, down: true, modifiers: .shift))
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 0, down: true))), ["m56", "+0"])
    }

    func testFunctionKeyTranslatesAndReleasesTheSameKey() {
        var planner = planner()
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 123, down: true, modifiers: .function))), ["+115"])
        // Fn came up first: the key that went down is still the one that has to come up.
        XCTAssertEqual(codes(planner.key(KeyEvent(code: 123, down: false))), ["-115"])
    }

    func testVolumeKeysBecomeMediaKeys() {
        var planner = planner()
        XCTAssertEqual(planner.key(KeyEvent(code: MacKey.volumeUp.rawValue, down: true)), [.media(.volumeUp, down: true, isRepeat: false)])
    }

    func testReleaseAllLetsGoOfEverythingPlainKeysFirst() {
        var planner = planner()
        _ = planner.pointer(PointerEvent(kind: .down, x: 5, y: 5, button: .left))
        _ = planner.key(KeyEvent(code: 55, down: true, modifiers: .command))
        _ = planner.key(KeyEvent(code: 12, down: true, modifiers: .command))
        XCTAssertEqual(codes(planner.releaseAll()), ["up left", "-12", "m55"])
        XCTAssertTrue(planner.isIdle)
        XCTAssertEqual(planner.releaseAll(), [])
    }

    // MARK: Flags

    func testFlagsMatchARealKeyboard() {
        XCTAssertEqual(KeyMapping.flags(forKey: 123, .control).rawValue, 0x100 | 0x40001 | 0x800000 | 0x200000)
        XCTAssertEqual(KeyMapping.flags(forKey: 122, []).rawValue, 0x800100)
        XCTAssertEqual(KeyMapping.flags(forKey: 83, []).rawValue, 0x200100)
        XCTAssertEqual(KeyMapping.flags(forKey: 0, [.shift, .capsLock]).rawValue, 0x100 | 0x20002 | 0x10000)
        XCTAssertEqual(KeyMapping.flags(.option, held: [61]).rawValue, 0x100 | 0x80040)
        XCTAssertEqual(KeyMapping.modifiers(CGEventFlags(rawValue: 0x840000)), [.control, .function])
    }

    func testSystemShortcutsHoldTheRightModifiers() {
        // "Move left a space" as macOS lists it: ⌃← with the Fn flag every arrow key has.
        var planner = planner()
        let keys = SystemShortcut.Keys(code: 123, flags: 0x840000)
        XCTAssertEqual(keys.modifiers, .control)
        XCTAssertEqual(codes(planner.key(KeyEvent(code: keys.code, down: true, modifiers: keys.modifiers))), ["m59", "+123"])
        XCTAssertEqual(SystemShortcut.Keys(code: 12, flags: 0x800000).modifiers, .function)
    }

    // MARK: Text

    func testTextIsSplitWithoutBreakingEmoji() {
        let family = "👨‍👩‍👧‍👦" // 11 UTF-16 units
        XCTAssertEqual(TextChunker.pieces(family + family), [.characters(family), .characters(family)])
        let long = String(repeating: "ab", count: 25)
        let pieces = TextChunker.pieces(long)
        XCTAssertEqual(pieces.count, 3)
        XCTAssertEqual(pieces.map { if case .characters(let text) = $0 { text } else { "" } }.joined(), long)
    }

    func testHugeGraphemeIsSplitBetweenScalars() {
        let zalgo = "a" + String(repeating: "\u{301}", count: 50)
        let pieces = TextChunker.pieces(zalgo)
        XCTAssertTrue(pieces.allSatisfy { if case .characters(let text) = $0 { text.utf16.count <= TextChunker.limit } else { false } })
        XCTAssertEqual(pieces.map { if case .characters(let text) = $0 { text } else { "" } }.joined(), zalgo)
    }

    func testReturnAndTabInTextAreKeys() {
        XCTAssertEqual(TextChunker.pieces("a\r\nb\tc"), [.characters("a"), .key(36), .characters("b"), .key(48), .characters("c")])
    }
}
