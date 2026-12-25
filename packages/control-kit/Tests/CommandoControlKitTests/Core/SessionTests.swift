import Combine
import Network
import UIKit
import XCTest
@testable import CommandoControlKit

/// The whole client against `SyntheticHost`, over a real socket and real codecs.
@MainActor
final class SessionTests: XCTestCase {
    private var host: SyntheticHost!
    private var session: ControlSession!
    private let viewport = Viewport(width: 480, height: 320, scale: 3)

    override func tearDown() async throws {
        session?.disconnect()
        session = nil
        host?.stop()
        host = nil
    }

    private func start(_ options: SyntheticHost.Options = .init(), settings: StreamSettings = StreamSettings(), headers: [String: String] = [:]) async throws {
        host = SyntheticHost(options)
        let port = try await host.start()
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)")!, headers: headers), settings: settings)
        session.setViewport(viewport)
        session.connect()
    }

    private func eventually(_ what: String, within seconds: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async throws {
        let end = Date().addingTimeInterval(seconds)
        while !condition() {
            guard Date() < end else { return XCTFail("Timed out: \(what). Phase \(session.phase)", file: file, line: line) }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    private var acks: [FrameAck] { host.received.compactMap { if case .ack(let ack) = $0 { ack } else { nil } } }

    // MARK: Video

    func testStreamsAndAcknowledgesEveryFrame() async throws {
        for codec in [VideoCodec.h264, .hevc] {
            try await start(.init(codec: codec))
            XCTAssertEqual(session.phase, .connecting)
            try await eventually("a picture in \(codec)") { session.hasPicture }
            XCTAssertEqual(session.phase, .live)
            XCTAssertEqual(session.display?.codec, codec)
            try await eventually("two seconds of frames") { acks.count >= 60 }
            let sequences = acks.map(\.sequence)
            XCTAssertEqual(sequences, Array(1...UInt32(sequences.count)), "One acknowledgement per frame, in order")
            try await eventually("statistics") { session.statistics.framesPerSecond > 10 && session.latency != nil }
            print("\(codec): \(session.statistics), latency \(session.latency ?? -1)")
            guard case .hello(let hello)? = host.received.first else { return XCTFail("The first message must be hello") }
            XCTAssertEqual(hello.viewport, viewport)
            XCTAssertEqual(Set(hello.codecs), [.h264, .hevc])
            session.disconnect()
            host.stop()
        }
    }

    func testRecoversFromADamagedFrame() async throws {
        try await start()
        try await eventually("a picture") { session.hasPicture }
        host.corruptNextFrame()
        try await eventually("a request for a keyframe") { host.received.contains(.keyframe) }
        // Well before a second request could help.
        try await Task.sleep(nanoseconds: 150_000_000)
        _ = session.video.takeStatistics(over: 1)
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertGreaterThan(session.video.takeStatistics(over: 0.2).framesPerSecond, 5, "The picture moves again")
        XCTAssertEqual(session.phase, .live)
    }

    func testKeepsTheOldShapeUntilTheNewFormatIsOnScreen() async throws {
        try await start()
        try await eventually("a picture") { session.hasPicture }
        var shown: [Double] = []
        let watching = session.$shownDisplay.sink { if let width = $0?.width { shown.append(width) } }
        defer { watching.cancel() }
        host.resize(width: 640, height: 960)
        try await eventually("the new display") { session.display?.width == 320 }
        try await eventually("the new picture") { session.shownDisplay?.width == 320 }
        XCTAssertEqual(shown, [480, 320])
        // A straggler from the old format is acknowledged and otherwise ignored.
        host.send(MediaPacket(kind: .video, keyframe: true, epoch: 1, sequence: 900_000, timestamp: 0, payload: Data([1, 2, 3])))
        try await eventually("the straggler's acknowledgement") { acks.contains { $0.sequence == 900_000 } }
        XCTAssertFalse(host.received.contains(.keyframe))
    }

    // MARK: Messages

    func testPublishesWhatTheMacReportsAndSkipsWhatItDoesNotKnow() async throws {
        try await start(.init(streams: false))
        try await eventually("live") { session.phase == .live }
        var notices: [Notice] = []
        let watching = session.notices.sink { notices.append($0) }
        defer { watching.cancel() }
        let icon = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).pngData { $0.fill(CGRect(x: 0, y: 0, width: 4, height: 4)) }
        host.sendRaw(#"{"t":"hologram","v":1}"#)
        host.sendRaw("not json")
        host.send(.apps([AppInfo(bundleId: "a.b", name: "B", running: true, active: true, windows: [], icon: icon)]))
        host.send(.apps([AppInfo(bundleId: "a.b", name: "B", running: true, active: false, windows: [])]))
        host.send(.clipboard(ClipboardContent(text: "hi")))
        host.send(.notice(Notice(level: .info, code: "x", message: "y")))
        try await eventually("the notice, sent last") { !notices.isEmpty }
        XCTAssertEqual(session.apps.first?.active, false)
        XCTAssertNotNil(session.icons["a.b"], "Icons are sent once and kept")
        XCTAssertEqual(session.macClipboard?.text, "hi")
        XCTAssertEqual(session.phase, .live)
    }

    func testInputArrivesInOrderWithModifiersAndClickCounts() async throws {
        try await start(.init(streams: false))
        try await eventually("the display") { session.display != nil && session.phase == .live }
        session.pointer.move(to: CGPoint(x: 10_000, y: -5))
        XCTAssertEqual(session.pointer.position, CGPoint(x: 479, y: 0), "Clamped to the display")
        var clicks = 0
        session.pointer.onClick = { clicks += 1 }
        session.heldModifiers = .command
        session.pointer.click()
        session.pointer.click()
        session.heldModifiers = []
        session.pointer.scroll(by: CGPoint(x: 0, y: 12), phase: .began)
        session.tap(.v, modifiers: .command)
        session.send(.releaseAll)
        try await eventually("the last message") { host.received.contains(.releaseAll) }
        let input = host.received.filter { if case .hello = $0 { return false }; if case .ping = $0 { return false }; return true }
        func click(_ kind: PointerEvent.Kind, _ clicks: Int) -> ClientMessage { .pointer(PointerEvent(kind: kind, x: 479, y: 0, button: .left, clicks: clicks, modifiers: .command)) }
        XCTAssertEqual(input, [
            .pointer(PointerEvent(kind: .move, x: 479, y: 0)), click(.down, 1), click(.up, 1), click(.down, 2), click(.up, 2),
            .scroll(ScrollEvent(x: 479, y: 0, dx: 0, dy: 12, phase: .began)),
            .key(KeyEvent(code: MacKey.v.rawValue, down: true, modifiers: .command)), .key(KeyEvent(code: MacKey.v.rawValue, down: false, modifiers: .command)),
            .releaseAll,
        ])
        XCTAssertEqual(clicks, 2)
    }

    func testSettingsAndViewportChangesAreSentWhole() async throws {
        try await start(.init(streams: false))
        try await eventually("live") { session.phase == .live }
        session.settings.textSize = .more
        session.settings.textSize = .more
        session.setViewport(viewport)
        session.setViewport(Viewport(width: 320, height: 480, scale: 3))
        try await eventually("the viewport") { host.received.contains(.viewport(Viewport(width: 320, height: 480, scale: 3))) }
        let settings = host.received.compactMap { if case .settings(let value) = $0 { value } else { nil } }
        XCTAssertEqual(settings, [StreamSettings(textSize: .more)])
        XCTAssertEqual(host.received.filter { if case .viewport = $0 { true } else { false } }.count, 1)
    }

    func testTheHelloWaitsForAViewport() async throws {
        host = SyntheticHost(.init(streams: false))
        let port = try await host.start()
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)")!, headers: [:]))
        session.connect()
        try await eventually("the connection") { host.connections == 1 }
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(host.received, [])
        session.setViewport(viewport)
        try await eventually("live") { session.phase == .live }
    }

    func testBackgroundPausesAndForegroundResumes() async throws {
        try await start()
        try await eventually("a picture") { session.hasPicture }
        NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        try await eventually("the pause") { host.received.contains { if case .settings(let value) = $0 { value.paused } else { false } } }
        XCTAssertFalse(session.settings.paused, "The user's own settings stay as they are")
        // iOS lays the app out for its snapshots now; the Mac's display must not follow.
        session.setViewport(Viewport(width: 320, height: 480, scale: 3))
        session.setViewport(viewport)
        let paused = host.lastSequence
        NotificationCenter.default.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        try await eventually("new frames") { host.lastSequence != paused && host.lastSequence > 5 }
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertGreaterThan(session.video.takeStatistics(over: 1).framesPerSecond, 0)
        XCTAssertEqual(session.phase, .live)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertFalse(host.received.contains { if case .viewport = $0 { true } else { false } })
    }

    // MARK: Endings

    func testDisconnectSaysBye() async throws {
        try await start()
        try await eventually("live") { session.phase == .live }
        session.disconnect()
        XCTAssertEqual(session.phase, .ended)
        try await eventually("bye") { host.received.last == .bye }
    }

    func testReconnectsAfterADropAndGreetsAgain() async throws {
        try await start()
        try await eventually("a picture") { session.hasPicture }
        host.drop()
        try await eventually("reconnecting") { if case .reconnecting = session.phase { true } else { false } }
        XCTAssertTrue(session.hasPicture, "The last picture stays up")
        try await eventually("live again") { session.phase == .live }
        XCTAssertEqual(host.connections, 2)
        XCTAssertEqual(host.received.filter { if case .hello = $0 { true } else { false } }.count, 2)
        _ = session.video.takeStatistics(over: 1)
        try await eventually("frames again") { session.video.takeStatistics(over: 1).framesPerSecond > 0 }
    }

    func testReconnectsWhenTheDaemonRestarts() async throws {
        try await start(.init(streams: false))
        try await eventually("live") { session.phase == .live }
        host.close(code: 1012, reason: "Commando is restarting.")
        try await eventually("a second connection") { host.connections == 2 && session.phase == .live }
    }

    func testAMacThatGreetsAndThenFailsIsNotTriedForEver() async throws {
        host = SyntheticHost(.init(streams: false))
        host.closesAfterHello = (4500, "The encoder failed.")
        let port = try await host.start()
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)")!, headers: [:]))
        var phases: [ControlPhase] = []
        let watching = session.$phase.sink { phases.append($0) }
        defer { watching.cancel() }
        session.setViewport(viewport)
        session.connect()
        try await eventually("the failure") { session.phase == .failed(.hostUnavailable("The encoder failed.")) }
        XCTAssertEqual(phases, [.idle] + Array(repeating: [.connecting, .live], count: 4).joined() + [.failed(.hostUnavailable("The encoder failed."))])
        try await Task.sleep(nanoseconds: 1_000_000_000)
        XCTAssertEqual(host.connections, 4)
        // The user's own retry gets all the tries again.
        host.closesAfterHello = nil
        session.connect()
        try await eventually("live") { session.phase == .live }
    }

    func testOnlyAPictureStartsTheTriesOver() async throws {
        try await start()
        var retries: [Int] = []
        let watching = session.$phase.sink { if case .reconnecting(let attempt) = $0 { retries.append(attempt) } }
        defer { watching.cancel() }
        for round in 1...3 {
            try await eventually("a picture in round \(round)") { session.phase == .live && session.isProven }
            host.drop()
            try await eventually("the drop") { retries.count == round }
        }
        XCTAssertEqual(retries, [1, 1, 1])
        try await eventually("a picture") { session.phase == .live && session.isProven }

        // The Mac still answers but fails each time: the time to give up runs from the last picture.
        session.policy.resumeWindow = 3
        host.closesAfterHello = (4500, "The encoder failed.")
        host.drop()
        try await eventually("the failure") { session.phase == .failed(.hostUnavailable("The encoder failed.")) }
        XCTAssertEqual(retries.dropFirst(3), Array(1...(retries.count - 3))[...])
        XCTAssertGreaterThan(retries.count, 5)
    }

    func testAPausedConnectionProvesItselfByLasting() async throws {
        try await start(.init(streams: false), settings: StreamSettings(paused: true))
        session.pausedProof = 0.3
        try await eventually("live") { session.phase == .live }
        XCTAssertFalse(session.isProven)
        try await eventually("proof") { session.isProven }
        session.settings.paused = false
        XCTAssertTrue(session.isProven, "The end of the pause does not undo it")
        session.settings.paused = true
        session.pausedProof = 60
        host.drop()
        try await eventually("reconnecting") { session.phase == .reconnecting(attempt: 1) }
        // Without the pause a picture is due, and time alone proves nothing.
        try await eventually("live again") { session.phase == .live }
        session.settings.paused = false
        session.pausedProof = 0.3
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertFalse(session.isProven)
    }

    func testAReturningPhoneAsksToResumeAndAcceptsARefusal() async throws {
        host = SyntheticHost()
        let recorder = RequestRecorder(target: try await host.start())
        let port = try await recorder.start()
        defer { recorder.stop() }
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)")!, headers: [:]))
        session.setViewport(viewport)
        session.connect()
        try await eventually("a picture") { session.isProven }
        host.drop()
        try await eventually("the return") { host.connections == 2 && session.phase == .live && session.isProven }

        host.refusal = (4409, "Another device took over")
        host.drop()
        try await eventually("the refusal") { session.phase == .failed(.takenOver) }
        try await Task.sleep(nanoseconds: 1_000_000_000)
        XCTAssertEqual(host.connections, 3, "No more tries of its own")

        host.refusal = nil
        session.connect() // "Take over"
        try await eventually("live") { session.phase == .live }
        let queries = recorder.paths.map { URLComponents(string: $0)?.queryItems ?? [] }
        XCTAssertEqual(recorder.paths.count, 4)
        XCTAssertTrue(recorder.paths.allSatisfy { $0.hasPrefix("/ws/control?") })
        XCTAssertEqual(queries.map { $0.first { $0.name == "resume" }?.value }, [nil, "1", "1", nil])
        let clients = Set(queries.map { $0.first { $0.name == "client" }?.value })
        XCTAssertEqual(clients.count, 1)
        XCTAssertNotNil(clients.first.flatMap { $0 }.flatMap(UUID.init))
    }

    func testFinalCloseCodesDoNotReconnect() async throws {
        for (code, failure) in [(4403, ControlFailure.disabled), (4409, .takenOver), (4410, .endedOnMac), (4503, .hostUnavailable("The helper is not installed."))] {
            try await start(.init(streams: false))
            try await eventually("live") { session.phase == .live }
            host.close(code: UInt16(code), reason: "The helper is not installed.")
            try await eventually("failure for \(code)") { session.phase == .failed(failure) }
            try await Task.sleep(nanoseconds: 600_000_000)
            XCTAssertEqual(host.connections, 1)
            XCTAssertEqual(session.phase, .failed(failure))
            // The user tries again.
            session.connect()
            try await eventually("live again") { session.phase == .live }
            session.disconnect()
            host.stop()
        }
    }

    func testHeadersReachTheDaemon() async throws {
        try await start(.init(streams: false, requiredHeaders: ["Authorization": "Bearer secret", "Cookie": "a=b"]), headers: ["Authorization": "Bearer secret", "Cookie": "a=b"])
        try await eventually("live") { session.phase == .live }
    }

    func testRefusedHandshakeIsUnauthorized() async throws {
        let server = TinyHTTPServer { _ in (401, Data(#"{"error":"Sign in."}"#.utf8)) }
        let port = try await server.start()
        defer { server.stop() }
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)")!, headers: [:]))
        session.setViewport(viewport)
        session.connect()
        try await eventually("the failure") { session.phase == .failed(.unauthorized) }
        XCTAssertEqual(server.requests.count, 1)
    }

    func testNothingListeningEndsAsUnreachable() async throws {
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:9")!, headers: [:]))
        session.setViewport(viewport)
        session.connect()
        try await eventually("the failure") { if case .failed(.unreachable) = session.phase { true } else { false } }
    }

    // MARK: Files

    func testFiles() async throws {
        let content = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0) })
        let server = TinyHTTPServer { request in
            switch (request.method, request.path) {
            case ("GET", "/api/control/files"): return (200, Data(#"{"files":[{"name":"a.pdf","size":123,"modifiedAt":1766669745000.25}]}"#.utf8))
            case ("POST", "/api/control/files?name=caf%C3%A9%20%26%20b%2Bc.bin"): return (201, Data(#"{"name":"café 2.bin","size":\#(request.body.count)}"#.utf8))
            case ("GET", "/api/control/files/a%2Fb%20c.txt"): return (200, Data("hello".utf8))
            default: return (403, Data(#"{"error":"Remote control is turned off."}"#.utf8))
            }
        }
        let port = try await server.start()
        defer { server.stop() }
        session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)")!, headers: ["Authorization": "Bearer x"]))

        let files = try await session.recentFiles()
        XCTAssertEqual(files, [.init(name: "a.pdf", size: 123, modifiedAt: 1766669745000.25)])

        let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try content.write(to: source)
        defer { try? FileManager.default.removeItem(at: source) }
        var progress: [Double] = []
        let name = try await session.upload(source, name: "café & b+c.bin") { progress.append($0) }
        XCTAssertEqual(name, "café 2.bin")
        XCTAssertEqual(server.requests.last?.body, content)
        XCTAssertEqual(progress.last, 1)
        XCTAssertEqual(progress, progress.sorted())

        let file = try await session.download("a/b c.txt")
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "hello")
        XCTAssertEqual(file.lastPathComponent, "b c.txt")
        try FileManager.default.removeItem(at: file.deletingLastPathComponent())

        do {
            _ = try await session.download("missing")
            XCTFail("The download should have failed")
        } catch { XCTAssertEqual(error.localizedDescription, "Remote control is turned off.") }
        XCTAssertTrue(server.requests.allSatisfy { $0.headers["authorization"] == "Bearer x" && $0.headers["origin"] == nil })
    }
}

/// Sits between the client and the host and notes the path each connection asks for, which
/// Network's WebSocket server does not tell.
final class RequestRecorder: @unchecked Sendable {
    private let target: NWEndpoint.Port
    private let queue = DispatchQueue(label: "request-recorder")
    private var listener: NWListener?
    private var _paths: [String] = []
    var paths: [String] { queue.sync { _paths } }

    init(target: UInt16) { self.target = NWEndpoint.Port(rawValue: target)! }

    func start() async throws -> UInt16 {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] client in
            guard let self else { return }
            let host = NWConnection(host: "127.0.0.1", port: self.target, using: .tcp)
            for connection in [client, host] { connection.start(queue: self.queue) }
            self.pipe(client, to: host, isRequest: true)
            self.pipe(host, to: client, isRequest: false)
        }
        return await withCheckedContinuation { continuation in
            listener.stateUpdateHandler = { state in
                guard case .ready = state else { return }
                listener.stateUpdateHandler = nil
                continuation.resume(returning: listener.port!.rawValue)
            }
            listener.start(queue: queue)
        }
    }

    func stop() { listener?.cancel() }

    private func pipe(_ source: NWConnection, to target: NWConnection, isRequest: Bool) {
        source.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            if isRequest, let line = data.map({ String(decoding: $0, as: UTF8.self) })?.split(separator: " "), line.count > 1 { self?._paths.append(String(line[1])) }
            let ended = done || error != nil
            target.send(content: data, completion: .contentProcessed { _ in if ended { source.cancel(); target.cancel() } })
            if !ended { self?.pipe(source, to: target, isRequest: false) }
        }
    }
}

/// Just enough HTTP/1.1 to answer one request per connection.
final class TinyHTTPServer: @unchecked Sendable {
    struct Request { var method = "", path = "", headers: [String: String] = [:], body = Data() }
    private let respond: (Request) -> (Int, Data)
    private let queue = DispatchQueue(label: "tiny-http")
    private var listener: NWListener?
    private var _requests: [Request] = []
    var requests: [Request] { queue.sync { _requests } }

    init(_ respond: @escaping (Request) -> (Int, Data)) { self.respond = respond }

    func start() async throws -> UInt16 {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            self.read(connection, Data())
        }
        return await withCheckedContinuation { continuation in
            listener.stateUpdateHandler = { state in
                guard case .ready = state else { return }
                listener.stateUpdateHandler = nil
                continuation.resume(returning: listener.port!.rawValue)
            }
            listener.start(queue: queue)
        }
    }

    func stop() { listener?.cancel() }

    private func read(_ connection: NWConnection, _ buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            guard let self, error == nil else { return }
            let buffer = buffer + (data ?? Data())
            guard let request = Self.parse(buffer) else { if !done { self.read(connection, buffer) }; return }
            self._requests.append(request)
            let (status, body) = self.respond(request)
            let head = "HTTP/1.1 \(status) X\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
            connection.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
        }
    }

    private static func parse(_ data: Data) -> Request? {
        guard let end = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let lines = String(decoding: data[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let first = lines[0].split(separator: " ")
        var request = Request(method: String(first[0]), path: String(first[1]))
        for line in lines.dropFirst() {
            let parts = line.split(separator: ":", maxSplits: 1)
            request.headers[parts[0].lowercased()] = parts[1].trimmingCharacters(in: .whitespaces)
        }
        request.body = Data(data[end.upperBound...])
        return request.body.count >= Int(request.headers["content-length"] ?? "0")! ? request : nil
    }
}
