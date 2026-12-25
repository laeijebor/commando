import XCTest
@testable import CommandoControlKit

final class TypingMirrorTests: XCTestCase {
    private var mirror = TypingMirror()

    override func setUp() { mirror = TypingMirror() }

    /// What a Mac text field holds after the edits.
    private func replay(_ edits: [TypingMirror.Edit], on text: inout [Character], caret: inout Int) {
        for edit in edits {
            switch edit {
            case let .move(count): caret += count
            case let .delete(count): text.removeSubrange((caret - count)..<caret); caret -= count
            case let .insert(string): text.insert(contentsOf: string, at: caret); caret += string.count
            }
        }
    }

    func testTyping() {
        XCTAssertEqual(mirror.update(text: "h", caret: 1), [.insert("h")])
        XCTAssertEqual(mirror.update(text: "hi", caret: 2), [.insert("i")])
        XCTAssertEqual(mirror.update(text: "h", caret: 1), [.delete(1)])
        XCTAssertEqual(mirror.update(text: "h", caret: 1), [])
    }

    func testAutocorrectAtTheEndNeedsNoArrowKeys() {
        _ = mirror.update(text: "teh", caret: 3)
        XCTAssertEqual(mirror.update(text: "the ", caret: 4), [.delete(2), .insert("he ")])
    }

    func testEmojiCountAsOneCharacter() {
        _ = mirror.update(text: "👩‍👩‍👧", caret: 1)
        XCTAssertEqual(mirror.update(text: "", caret: 0), [.delete(1)])
    }

    func testMovingTheCaretSendsArrows() {
        _ = mirror.update(text: "hello", caret: 5)
        XCTAssertEqual(mirror.update(text: "hello", caret: 2), [.move(-3)])
        XCTAssertEqual(mirror.update(text: "heXllo", caret: 3), [.insert("X")])
    }

    func testAnySequenceLeavesTheMacWithTheSameText() {
        var text: [Character] = [], caret = 0
        let steps: [(String, Int)] = [("Helo", 4), ("Hello wrld", 10), ("Hello world", 11), ("Hello world", 5), ("Hello, world", 6), ("ello, world", 0), ("ello, wide world", 11), ("", 0), ("aaa", 3), ("aa", 1), ("aaaa", 2)]
        for (new, newCaret) in steps {
            replay(mirror.update(text: new, caret: newCaret), on: &text, caret: &caret)
            XCTAssertEqual(String(text), new)
            XCTAssertEqual(caret, newCaret)
        }
    }

    func testResetForgetsOldText() {
        _ = mirror.update(text: "ls", caret: 2)
        mirror.reset()
        XCTAssertEqual(mirror.update(text: "c", caret: 1), [.insert("c")])
    }
}
