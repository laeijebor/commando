import UIKit
import XCTest
@testable import CommandoControlKit

@MainActor
final class SystemKeyboardTests: XCTestCase {
    private var sent: [ClientMessage] = []
    private var session: ControlSession!
    private var keyboard: SystemKeyboard!

    override func setUp() async throws {
        sent = []
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:1")!, headers: [:]))
        session.debugSink = { [weak self] in self?.sent.append($0) }
        keyboard = SystemKeyboard(session: session, modifiers: ModifierController())
        keyboard.focusMoved(to: focus(caretX: 0))
    }

    private func focus(caretX: Double, title: String = "Shopping") -> FocusState {
        FocusState(bundleId: "com.apple.Notes", windowTitle: title, isTextInput: true, caretX: caretX, caretY: 20)
    }

    /// As in a real session: the Mac answers every character with its new caret.
    private func type(_ text: String) {
        for character in text {
            keyboard.insertText(String(character))
            keyboard.focusMoved(to: focus(caretX: Double(sent.count) * 7))
        }
    }

    func testAutocorrectReplacesAWordTheMacEchoedLetterByLetter() throws {
        type("teh")
        XCTAssertEqual(sent, [.text("t"), .text("e"), .text("h")])
        sent = []
        let word = try XCTUnwrap(keyboard.textRange(from: keyboard.beginningOfDocument, to: keyboard.endOfDocument))
        keyboard.replace(word, withText: "the")
        let deletes = sent.filter { if case .key(let event) = $0 { event.down && event.code == MacKey.delete.rawValue } else { false } }
        XCTAssertEqual(deletes.count, 2)
        XCTAssertEqual(sent.last, .text("he"))
        XCTAssertEqual(keyboard.text, "the")
    }

    func testForgetsTheTextWhenTypingGoesOnSomewhereElse() {
        let hello = ClientHello(deviceName: "Duo", deviceModel: "iPhone19,4", codecs: [.hevc], viewport: Viewport(width: 669, height: 373, scale: 3), settings: StreamSettings())
        let moves: [(String, () -> Void)] = [
            ("another window", { self.keyboard.focusMoved(to: self.focus(caretX: 0, title: "Recipes")) }),
            ("no focus", { self.keyboard.focusMoved(to: nil) }),
            ("a click", { self.session.pointer.click(.left) }),
            ("an arrow key", { self.session.tap(.left) }),
            ("a new connection", { self.session.send(.hello(hello)) }),
            ("another app", { self.session.send(.app(AppRequest(verb: .activate, bundleId: "com.apple.Safari"))) }),
        ]
        for (name, move) in moves {
            keyboard.focusMoved(to: focus(caretX: 0))
            type("milk")
            XCTAssertEqual(keyboard.text, "milk", name)
            move()
            XCTAssertEqual(keyboard.text, "", name)
        }
    }

    func testForgetsTheTextOnceTheWordBeingComposedIsChosen() async throws {
        type("ab")
        keyboard.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0))
        keyboard.focusMoved(to: focus(caretX: 0, title: "Recipes"))
        XCTAssertEqual(keyboard.text, "abnihao")
        sent = []
        keyboard.insertText("你好")
        XCTAssertEqual(sent, [.text("你好")])
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(keyboard.text, "")
    }

    func testNothingTypedIntoAPasswordFieldIsSuggestedOrCorrected() {
        type("milk")
        keyboard.isSecure = true
        XCTAssertEqual(keyboard.text, "")
        XCTAssertTrue(keyboard.isSecureTextEntry)
        XCTAssertEqual(keyboard.autocorrectionType, .no)
        XCTAssertEqual(keyboard.spellCheckingType, .no)
        sent = []
        type("teh1")
        keyboard.deleteBackward()
        let delete = [true, false].map { ClientMessage.key(KeyEvent(code: MacKey.delete.rawValue, down: $0)) }
        XCTAssertEqual(sent, [.text("t"), .text("e"), .text("h"), .text("1")] + delete)
        keyboard.isSecure = false
        XCTAssertEqual(keyboard.text, "", "A password is not left for the next field")
        XCTAssertFalse(keyboard.isSecureTextEntry)
        XCTAssertEqual(keyboard.autocorrectionType, .default)
        XCTAssertEqual(keyboard.spellCheckingType, .default)
    }

    func testAWordBeingComposedDoesNotEndUpInAPasswordField() async throws {
        keyboard.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0))
        keyboard.isSecure = true
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(sent, [])
        XCTAssertEqual(keyboard.text, "")
        XCTAssertNil(keyboard.markedTextRange)
        type("a")
        XCTAssertEqual(sent, [.text("a")])
    }

    func testThePasswordStateOfTheMacReachesTheKeyboard() async throws {
        let controller = ControlViewController(session: session)
        controller.loadViewIfNeeded()
        let keyboard = try XCTUnwrap(controller.view.subviews.compactMap { $0 as? SystemKeyboard }.first)
        let permissions = Permissions(screenRecording: true, accessibility: true)
        for secure in [true, false] {
            session.hostState = HostState(locked: false, secureInput: secure, curtain: false, macMuted: false, permissions: permissions)
            try await Task.sleep(for: .milliseconds(100))
            XCTAssertEqual(keyboard.isSecureTextEntry, secure)
        }
    }

    func testMovingThePointerKeepsTheText() {
        type("milk")
        session.pointer.move(to: CGPoint(x: 30, y: 40))
        XCTAssertEqual(keyboard.text, "milk")
    }
}
