import UIKit
import XCTest
@testable import CommandoControlKit

final class StreamLogicTests: XCTestCase {
    func testGateWaitsForAKeyframeAndDropsOldEpochs() {
        var gate = EpochGate()
        XCTAssertEqual(gate.admit(epoch: 1, keyframe: false), .waitForKeyframe)
        XCTAssertEqual(gate.admit(epoch: 1, keyframe: true), .decode)
        XCTAssertEqual(gate.admit(epoch: 1, keyframe: false), .decode)
        gate.announce(2)
        XCTAssertEqual(gate.admit(epoch: 1, keyframe: true), .stale)
        XCTAssertEqual(gate.admit(epoch: 2, keyframe: false), .waitForKeyframe)
        XCTAssertEqual(gate.admit(epoch: 2, keyframe: true), .decode)
        gate.announce(2)
        XCTAssertEqual(gate.admit(epoch: 2, keyframe: false), .decode, "Repeating the display message changes nothing")
        gate.needKeyframe()
        XCTAssertEqual(gate.admit(epoch: 2, keyframe: false), .waitForKeyframe)
        XCTAssertEqual(gate.admit(epoch: 3, keyframe: true), .decode, "A newer epoch may overtake its announcement")
    }

    func testEpochsWrapAround() {
        var gate = EpochGate()
        XCTAssertEqual(gate.admit(epoch: 65_535, keyframe: true), .decode)
        XCTAssertEqual(gate.admit(epoch: 0, keyframe: true), .decode)
        XCTAssertEqual(gate.admit(epoch: 65_535, keyframe: true), .stale)
    }

    func testJitterBufferFillsBeforePlayingAndRefillsAfterAGap() {
        var buffer = AudioJitterBuffer()
        XCTAssertEqual([buffer.arrived(), buffer.arrived(), buffer.arrived()], [.schedule, .schedule, .scheduleAndPlay])
        XCTAssertEqual([buffer.played(), buffer.played(), buffer.played()], [false, false, true])
        XCTAssertFalse(buffer.isPlaying)
        XCTAssertEqual(buffer.target, 4, "A gap was heard, so hold back more")
        XCTAssertEqual((0..<4).map { _ in buffer.arrived() }, [.schedule, .schedule, .schedule, .scheduleAndPlay])
    }

    func testJitterBufferDropsWhenTooFarBehindAndRelaxesAgain() {
        var buffer = AudioJitterBuffer()
        let steps = (0..<20).map { _ in buffer.arrived() }
        XCTAssertEqual(steps.filter { $0 == .drop }.count, 20 - AudioJitterBuffer.minimumTarget - AudioJitterBuffer.slack)
        while !buffer.played() {}
        XCTAssertEqual(buffer.target, 4)
        for _ in 0..<4 { _ = buffer.arrived() }
        for _ in 0..<AudioJitterBuffer.calmPackets { _ = buffer.arrived(); _ = buffer.played() }
        XCTAssertEqual(buffer.target, 3)
    }

    func testCloseCodes() {
        XCTAssertEqual(SocketClosure.closed(code: 4403, reason: "").outcome, .fail(.disabled))
        XCTAssertEqual(SocketClosure.closed(code: 4409, reason: "").outcome, .fail(.takenOver))
        XCTAssertEqual(SocketClosure.closed(code: 4410, reason: "").outcome, .fail(.endedOnMac))
        XCTAssertEqual(SocketClosure.closed(code: 4503, reason: "Not installed.").outcome, .fail(.hostUnavailable("Not installed.")))
        XCTAssertEqual(SocketClosure.closed(code: 4500, reason: "It crashed.").outcome, .retry(ifGivingUp: .hostUnavailable("It crashed.")))
        XCTAssertEqual(SocketClosure.refused(status: 401).outcome, .fail(.unauthorized))
        XCTAssertEqual(SocketClosure.refused(status: 403).outcome, .fail(.unauthorized))
        for code in [1000, 1001, 1006, 1012] {
            guard case .retry = SocketClosure.closed(code: code, reason: "").outcome else { return XCTFail("\(code)") }
        }
        XCTAssertEqual(SocketClosure.lost("Offline.").outcome, .retry(ifGivingUp: .unreachable("Offline.")))
    }

    func testReconnectPolicy() {
        let policy = ReconnectPolicy()
        let delays = (1...8).map(policy.delay)
        XCTAssertEqual(delays, delays.sorted())
        XCTAssertEqual(delays[0], 0.4, accuracy: 0.001)
        XCTAssertEqual(delays.last, 5)
        XCTAssertTrue(policy.shouldRetry(attempt: 3, wasLive: false, elapsed: 0))
        XCTAssertFalse(policy.shouldRetry(attempt: 4, wasLive: false, elapsed: 0))
        XCTAssertTrue(policy.shouldRetry(attempt: 20, wasLive: true, elapsed: 100))
        XCTAssertFalse(policy.shouldRetry(attempt: 20, wasLive: true, elapsed: 130))
    }

    func testRequests() {
        let endpoint = ControlEndpoint(baseURL: URL(string: "https://mac.example.ts.net:4310/")!, headers: ["Authorization": "Bearer x"])
        let socket = endpoint.request(path: "/ws/control", socket: true)
        XCTAssertEqual(socket.url?.absoluteString, "wss://mac.example.ts.net:4310/ws/control")
        XCTAssertEqual(socket.value(forHTTPHeaderField: "Authorization"), "Bearer x")
        let plain = ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:4310")!, headers: [:])
        XCTAssertEqual(plain.request(path: "/ws/control", socket: true).url?.absoluteString, "ws://127.0.0.1:4310/ws/control")
        XCTAssertEqual(
            plain.request(path: "/api/control/files", query: [URLQueryItem(name: "name", value: "a+b & c?.txt")]).url?.absoluteString,
            "http://127.0.0.1:4310/api/control/files?name=a%2Bb%20%26%20c?.txt")
    }

    func testKeyMapCoversTheKeyboard() {
        XCTAssertEqual(MacKey(.keyboardA), .a)
        XCTAssertEqual(MacKey(.keyboardZ), .z)
        XCTAssertEqual(MacKey(.keyboard1), .one)
        XCTAssertEqual(MacKey(.keyboard0), .zero)
        XCTAssertEqual(MacKey(.keyboardF1), .f1)
        XCTAssertEqual(MacKey(.keyboardF12), .f12)
        XCTAssertEqual(MacKey(.keyboardF20), .f20)
        XCTAssertEqual(MacKey(.keypadPlus), .keypadPlus)
        XCTAssertEqual(MacKey(.keypad9), .keypad9)
        XCTAssertEqual(MacKey(.keypadPeriod), .keypadDecimal)
        XCTAssertEqual(MacKey(.keyboardLeftGUI), .command)
        XCTAssertEqual(MacKey(.keyboardRightAlt), .rightOption)
        XCTAssertNil(MacKey(.keyboardPrintScreen))
        // Every key but fn, which iOS keeps to itself, can be reached.
        let reachable = Set((0...0xFF).compactMap { UIKeyboardHIDUsage(rawValue: $0).flatMap { MacKey($0) } })
        XCTAssertEqual(Set(MacKey.allCases).subtracting(reachable), [.function])
    }

    func testKeyboardStateReportsModifiersIncludingTheKeyItself() {
        var state = KeyboardState()
        XCTAssertEqual(state.press(.command), KeyEvent(code: 55, down: true, modifiers: .command))
        XCTAssertEqual(state.press(.c), KeyEvent(code: 8, down: true, modifiers: .command))
        XCTAssertNil(state.press(.c))
        XCTAssertEqual(state.repeated(.c), KeyEvent(code: 8, down: true, modifiers: .command, isRepeat: true))
        XCTAssertEqual(state.releaseAll(), [KeyEvent(code: 8, down: false, modifiers: .command), KeyEvent(code: 55, down: false, modifiers: [])])
        XCTAssertNil(state.repeated(.c))
        XCTAssertNil(state.release(.c))
        XCTAssertEqual(state.press(.a, capsLock: true)?.modifiers, .capsLock)
    }
}
