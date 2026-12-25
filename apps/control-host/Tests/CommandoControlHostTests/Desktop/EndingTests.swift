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
}
