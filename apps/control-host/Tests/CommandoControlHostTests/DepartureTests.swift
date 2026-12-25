import XCTest
@testable import CommandoControlHost

@MainActor
final class DepartureTests: XCTestCase {
    /// Exit codes, also from the queue that enforces the limit.
    private final class Exits: @unchecked Sendable {
        private let lock = NSLock()
        private var codes: [Int32] = []
        var all: [Int32] { lock.withLock { codes } }
        func add(_ code: Int32) { lock.withLock { codes.append(code) } }
    }
    private let exits = Exits()
    private var isOwed = false
    /// What the daemon was told: whether windows were owed at that moment.
    private var reports: [Bool] = []

    private func departure(patience: TimeInterval = 0.2, putBack: @escaping () async -> Void = {}) -> Departure {
        Departure(
            putBack: putBack, owesWindows: { self.isOwed }, report: { self.reports.append(self.isOwed) },
            exit: { [exits] in exits.add($0) }, patience: patience, pause: 0.01
        )
    }

    func testLeavesOnceTheMacIsBack() async {
        var isBack = false
        await departure { isBack = true }.run(waitsForWindows: true)
        XCTAssertTrue(isBack)
        XCTAssertEqual(exits.all, [0])
        XCTAssertEqual(reports, [false])
    }

    /// Locked at the end of the session: the windows can only be put back after the unlock.
    func testWaitsForWindowsBeyondTheLimitAndTellsTheDaemonBothTimes() async {
        let run = Task { await self.departure { self.isOwed = true }.run(waitsForWindows: true) }
        try? await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(exits.all, [])
        XCTAssertEqual(reports, [true], "whoever ends the helper now has to start another one")
        isOwed = false
        await run.value
        XCTAssertEqual(exits.all, [0])
        XCTAssertEqual(reports, [true, false])
    }

    /// A logout, a signal, or a new helper that waits for this one's place.
    func testLeavesOwedWindowsToTheNextHelperWhenAskedToGoNow() async {
        isOwed = true
        await departure().run(waitsForWindows: false)
        XCTAssertEqual(exits.all, [0])
        XCTAssertEqual(reports, [true], "so that the daemon starts the next one")
    }

    func testAnAppThatHangsDoesNotKeepIt() async {
        var hanging: CheckedContinuation<Void, Never>?
        let run = Task { await self.departure { await withCheckedContinuation { hanging = $0 } }.run(waitsForWindows: true) }
        for _ in 0..<300 where exits.all.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(exits.all, [1])
        hanging?.resume()
        await run.value
    }
}
