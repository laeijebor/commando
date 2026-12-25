import CommandoControlProtocol
import XCTest
@testable import CommandoControlHost

/// The end of a session, in sandbox mode with no process to touch.
@MainActor
final class EndingTests: XCTestCase {
    private let options = HostOptions(port: 44_779, tokenFile: "", sandboxPIDs: [])
    private var url: URL { SessionJournal.url(port: options.port) }
    private let display = StreamedDisplay(id: 0, mode: .mirror, bounds: CGRect(x: 0, y: 0, width: 800, height: 600))

    override func tearDown() async throws { try? FileManager.default.removeItem(at: url) }

    func testStopCanBeCalledAnyTimeAndTwice() async {
        let early = DesktopController(options: options)
        early.prepareToStop()
        early.prepareToStop()
        await early.stop()
        XCTAssertFalse(JournalKeeper.isKept(url), "the journal is free for the next session")

        let desktop = DesktopController(options: options)
        desktop.start(display: display, settings: StreamSettings())
        XCTAssertTrue(JournalKeeper.isKept(url))
        async let first: Void = desktop.stop()
        async let second: Void = desktop.stop()
        _ = await (first, second)
        XCTAssertFalse(JournalKeeper.isKept(url))
    }

    func testNothingStartsOnceTheSessionIsEnding() async {
        let desktop = DesktopController(options: options)
        var messages = 0
        desktop.onMessage = { _ in messages += 1 }
        desktop.prepareToStop()
        desktop.start(display: display, settings: StreamSettings())
        desktop.update(display: StreamedDisplay(id: 0, mode: .fit, bounds: display.bounds))
        desktop.resume()
        try? await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(messages, 0)
        await desktop.stop()
    }

    func testAStagerThatStoppedStagingStaysThatWay() {
        let stager = WindowStager(options: options)
        stager.start(display: StreamedDisplay(id: 0, mode: .fit, bounds: display.bounds), fillWindows: true, hideDock: false)
        XCTAssertTrue(stager.isStaging)
        stager.stopStaging()
        XCTAssertFalse(stager.isStaging)
    }

    /// A process without windows stands for an app that does not answer.
    private func recoverFromAHangingApp() async throws -> Process {
        try XCTSkipIf(ScreenLock.isLocked)
        let app = Process()
        app.executableURL = URL(fileURLWithPath: "/bin/sleep")
        app.arguments = ["20"]
        try app.run()
        let started = try XCTUnwrap(ProcessInfoReader.startTime(of: app.processIdentifier))
        let origin = WindowOrigin(display: "builtIn", frame: CGRect(x: 1, y: 2, width: 3, height: 4))
        SessionJournal(windows: [.init(id: 7, pid: app.processIdentifier, started: started, origin: origin)]).save(to: url)
        XCTAssertFalse(DesktopController.owesWindows)
        await DesktopController.recover(options: HostOptions(port: options.port, tokenFile: "", sandboxPIDs: [app.processIdentifier]))
        return app
    }

    private func owes(for seconds: Double) async -> Bool {
        let end = Date(timeIntervalSinceNow: seconds)
        while Date() < end {
            guard DesktopController.owesWindows else { return false }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return true
    }

    func testWindowsAreOwedUntilTheAttemptsAreUsedUp() async throws {
        DesktopController.pauses = [0.1, 0.2]
        defer { DesktopController.pauses = [3, 10, 30] }
        let app = try await recoverFromAHangingApp()
        defer { app.terminate() }
        let isOwedAllAlong = await owes(for: 0.28)
        XCTAssertTrue(isOwedAllAlong, "also while an attempt has the journal")
        let isOwedForGood = await owes(for: 5)
        XCTAssertFalse(isOwedForGood)
        XCTAssertTrue(DesktopController.needsRecovery(options: options), "for the next launch")
    }

    func testNothingIsOwedOnceTheAppIsGone() async throws {
        DesktopController.pauses = [0.1, 60]
        defer { DesktopController.pauses = [3, 10, 30] }
        let app = try await recoverFromAHangingApp()
        XCTAssertTrue(DesktopController.owesWindows)
        app.terminate()
        app.waitUntilExit()
        let isOwedForGood = await owes(for: 5)
        XCTAssertFalse(isOwedForGood, "without waiting for the next attempt")
        XCTAssertFalse(DesktopController.needsRecovery(options: options))
    }
}
