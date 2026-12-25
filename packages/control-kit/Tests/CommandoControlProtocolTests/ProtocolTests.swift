import XCTest
@testable import CommandoControlProtocol

final class ProtocolTests: XCTestCase {
    private let hello = ClientHello(deviceName: "Duo", deviceModel: "iPhone19,4", codecs: [.hevc, .h264], viewport: Viewport(width: 669, height: 373, scale: 3), settings: StreamSettings())

    func testClientMessagesRoundTrip() throws {
        let messages: [ClientMessage] = [
            .hello(hello), .viewport(Viewport(width: 1, height: 2, scale: 3)), .settings(StreamSettings(mode: .mirror, mirrorDisplay: 7, audio: true)),
            .pointer(PointerEvent(kind: .down, x: 1.5, y: 2, button: .right, clicks: 2, modifiers: [.command, .shift])),
            .scroll(ScrollEvent(x: 1, y: 2, dx: 0, dy: -4.5, phase: .momentumChanged)), .key(KeyEvent(code: 12, down: true, modifiers: .command)),
            .text("héllo 👋"), .releaseAll, .ack(FrameAck(sequence: 9, queued: 1)), .keyframe, .action(.missionControl),
            .app(AppRequest(verb: .activate, bundleId: "com.apple.Safari")), .window(WindowRequest(verb: .fill)),
            .setClipboard(ClipboardContent(text: "x", image: Data([1, 2]))), .getClipboard, .unlock("pw"), .ping(12.25), .bye,
        ]
        for message in messages { XCTAssertEqual(try ControlCodec.decode(ClientMessage.self, from: ControlCodec.encode(message)), message) }
    }

    func testHostMessagesRoundTrip() throws {
        let permissions = Permissions(screenRecording: true, accessibility: false)
        let messages: [HostMessage] = [
            .hello(HostHello(hostName: "Studio", systemVersion: "26.7", permissions: permissions, displays: [DisplayInfo(id: 1, name: "Built-in", width: 1512, height: 982, isMain: true)])),
            .display(DisplayState(mode: .fit, width: 1004, height: 560, pixelWidth: 2008, pixelHeight: 1120, codec: .hevc, epoch: 3)),
            .cursor(CursorState(x: 1, y: 2, visible: true, imageId: "a", image: CursorImage(id: "a", png: Data([9]), width: 16, height: 16, hotX: 4, hotY: 4))),
            .apps([AppInfo(bundleId: "a.b", name: "B", running: true, active: true, windows: [WindowInfo(id: 4, title: "W", focused: true, minimized: false, oversized: true)], icon: Data([3]))]),
            .focus(FocusState(bundleId: nil, windowTitle: "T", isTextInput: true, caretX: 3, caretY: 4)),
            .state(HostState(locked: false, secureInput: true, curtain: false, macMuted: true, permissions: permissions)),
            .clipboard(ClipboardContent(text: "t")), .notice(Notice(level: .error, code: "x", message: "y")), .pong(1),
        ]
        for message in messages { XCTAssertEqual(try ControlCodec.decode(HostMessage.self, from: ControlCodec.encode(message)), message) }
    }

    func testUnknownMessageThrows() {
        XCTAssertThrowsError(try ControlCodec.decode(HostMessage.self, from: #"{"t":"later"}"#))
    }

    func testMediaPacketRoundTripsFromASlice() throws {
        let sets = [Data([1, 2, 3]), Data([4])]
        let packet = MediaPacket(kind: .video, keyframe: true, epoch: 513, sequence: 70_000, timestamp: 1 << 40, config: MediaPacket.packParameterSets(sets), payload: Data([7, 8, 9]))
        let sliced = (Data([0, 0]) + packet.encoded()).dropFirst(2)
        let decoded = try XCTUnwrap(MediaPacket(sliced))
        XCTAssertEqual(decoded, packet)
        XCTAssertEqual(MediaPacket.unpackParameterSets(try XCTUnwrap(decoded.config)), sets)
    }

    func testMediaPacketRejectsBadInput() {
        XCTAssertNil(MediaPacket(Data([1, 0, 0])))
        var tooLong = MediaPacket(kind: .audio, keyframe: false, epoch: 0, sequence: 0, timestamp: 0, payload: Data()).encoded()
        tooLong[19] = 200
        XCTAssertNil(MediaPacket(tooLong))
        XCTAssertNil(MediaPacket.unpackParameterSets(Data([0, 0, 0, 9, 1])))
    }

    func testDuoTopHalfIsPixelExact() {
        let geometry = DisplayGeometry.fit(Viewport(width: 669, height: 373, scale: 3), textSize: .standard)
        XCTAssertEqual(geometry, DisplayGeometry(width: 1004, height: 560))
    }

    func testSmallViewportsGrowToWhatMacOSAccepts() {
        for viewport in [Viewport(width: 393, height: 400, scale: 3), Viewport(width: 951, height: 334, scale: 3), Viewport(width: 320, height: 200, scale: 2)] {
            for size in TextSize.allCases {
                let geometry = DisplayGeometry.fit(viewport, textSize: size)
                XCTAssertGreaterThanOrEqual(geometry.width, 800)
                XCTAssertGreaterThanOrEqual(geometry.height, 540)
                XCTAssertEqual(Double(geometry.width) / Double(geometry.height), viewport.width / viewport.height, accuracy: 0.02)
            }
        }
    }

    func testLargeViewportsAreCapped() {
        let geometry = DisplayGeometry.fit(Viewport(width: 1376, height: 1032, scale: 2), textSize: .most)
        XCTAssertLessThanOrEqual(max(geometry.pixelWidth, geometry.pixelHeight), 5120)
    }
}
