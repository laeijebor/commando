import UIKit
import XCTest
@testable import CommandoControlKit

@MainActor
final class HardwareKeyboardTests: XCTestCase {
    private final class Key: UIKey {
        private let usage: UIKeyboardHIDUsage
        init(_ usage: UIKeyboardHIDUsage) { self.usage = usage; super.init() }
        required init?(coder: NSCoder) { nil }
        override var keyCode: UIKeyboardHIDUsage { usage }
        override var modifierFlags: UIKeyModifierFlags { [] }
    }

    private final class Press: UIPress {
        private let pressed: Key
        init(_ usage: UIKeyboardHIDUsage) { pressed = Key(usage); super.init() }
        override var key: UIKey? { pressed }
        override var timestamp: TimeInterval { 0 }
    }

    /// Shift joins a held arrow to select, and leaves it again, without the arrow stopping.
    func testAHeldKeyGoesOnRepeatingWhenAModifierJoinsAndLeaves() async throws {
        var sent: [KeyEvent] = []
        let session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:1")!, headers: [:]))
        session.debugSink = { if case let .key(event) = $0 { sent.append(event) } }
        let keyboard = HardwareKeyboard(session: session)
        let right = Press(.keyboardRightArrow), shift = Press(.keyboardLeftShift)
        func repeats() async throws -> Set<Modifiers> {
            sent = []
            try await Task.sleep(for: .milliseconds(300))
            return Set(sent.filter(\.isRepeat).map(\.modifiers))
        }

        XCTAssertEqual(keyboard.began([right]), [])
        try await Task.sleep(for: .milliseconds(500))
        let plain = try await repeats()
        XCTAssertEqual(plain, [[]])
        _ = keyboard.began([shift])
        let shifted = try await repeats()
        XCTAssertEqual(shifted, [.shift])
        _ = keyboard.ended([shift])
        let plainAgain = try await repeats()
        XCTAssertEqual(plainAgain, [[]])
        _ = keyboard.ended([right])
        let none = try await repeats()
        XCTAssertEqual(none, [])
    }
}
