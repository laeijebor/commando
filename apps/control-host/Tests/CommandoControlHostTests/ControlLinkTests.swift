import XCTest
@testable import CommandoControlHost

@MainActor
final class ControlLinkTests: XCTestCase {
    /// The daemon's side of the link.
    private final class Daemon {
        var heard: [ControlLink.Status] = []
        private var sockets: [MessageSocket] = []

        func accept(_ socket: MessageSocket) {
            sockets.append(socket)
            socket.onText = { [weak self] text in
                guard let status = try? JSONDecoder().decode(ControlLink.Status.self, from: Data(text.utf8)) else { return }
                DispatchQueue.main.async { self?.heard.append(status) }
            }
            socket.start()
        }
    }

    private func status(session: Bool) -> ControlLink.Status {
        .init(version: "1", pid: 2, permissions: .init(screenRecording: true, accessibility: true), session: session)
    }

    private func wait(for isDone: () -> Bool) async {
        for _ in 0..<500 where !isDone() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    func testTheDaemonHearsThatTheSessionIsOverBeforeTheHelperGoes() async throws {
        let port = 4493, daemon = Daemon()
        let server = try LoopbackServer(port: port) { daemon.accept($0) }
        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try "token".write(to: token, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: token) }

        let link = ControlLink(options: HostOptions(port: port, tokenFile: token.path))
        link.report(status(session: true))
        link.connect()
        await wait { !daemon.heard.isEmpty }
        XCTAssertEqual(daemon.heard.last?.session, true)

        link.report(status(session: false))
        await link.flush()
        await wait { daemon.heard.last?.session == false }
        XCTAssertEqual(daemon.heard.last?.session, false)
        withExtendedLifetime(server) {}
    }

    func testLeavesAtOnceWithoutADaemon() async {
        let link = ControlLink(options: HostOptions(port: 4494, tokenFile: "/nonexistent"))
        link.report(status(session: false))
        let isDone = await Restoration.limited(to: 1, "flush") { await link.flush() }
        XCTAssertTrue(isDone)
    }
}
