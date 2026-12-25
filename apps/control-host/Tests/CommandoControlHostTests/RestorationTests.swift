import XCTest
@testable import CommandoControlHost

@MainActor
final class RestorationTests: XCTestCase {
    private enum Step: String, CaseIterable { case letGo, lock, openCurtain, unmute, settle, stopStreams, putWindowsBack, removeDisplay, putStraysBack }

    /// A Mac on which some steps never return.
    private final class FakeMac {
        var hangs: Set<Step> = []
        var log: [Step] = []
        private var hanging: [CheckedContinuation<Void, Never>] = []

        func run(locks: Bool = true) async {
            await Restoration(
                letGo: { self.log.append(.letGo) }, lock: locks ? { await self.wait(.lock) } : nil,
                openCurtain: { self.log.append(.openCurtain) }, unmute: { self.log.append(.unmute) },
                settle: { await self.wait(.settle) }, stopStreams: { await self.wait(.stopStreams) },
                putWindowsBack: { await self.wait(.putWindowsBack) }, removeDisplay: { self.log.append(.removeDisplay) },
                putStraysBack: { await self.wait(.putStraysBack) }
            ).run()
        }

        private func wait(_ step: Step) async {
            log.append(step)
            if hangs.contains(step) { await withCheckedContinuation { hanging.append($0) } }
        }
        func letAllReturn() { hanging.forEach { $0.resume() }; hanging = [] }
        func isBefore(_ first: Step, _ second: Step) -> Bool {
            guard let one = log.firstIndex(of: first), let other = log.firstIndex(of: second) else { return false }
            return one < other
        }
    }

    func testTheOrder() async {
        let mac = FakeMac()
        await mac.run()
        XCTAssertEqual(mac.log.count, Step.allCases.count)
        XCTAssertEqual(Array(mac.log.prefix(4)), [.letGo, .lock, .openCurtain, .unmute])
        XCTAssertTrue(mac.isBefore(.settle, .putWindowsBack))
        XCTAssertTrue(mac.isBefore(.putWindowsBack, .removeDisplay))
        XCTAssertTrue(mac.isBefore(.removeDisplay, .putStraysBack), "macOS moves windows once more when it goes")
    }

    func testLocksOnlyWhenAsked() async {
        let mac = FakeMac()
        await mac.run(locks: false)
        XCTAssertFalse(mac.log.contains(.lock))
        XCTAssertTrue(mac.log.contains(.removeDisplay))
    }

    func testAStreamThatNeverStopsHoldsNothingBack() async {
        let mac = FakeMac()
        mac.hangs = [.stopStreams]
        let started = Date()
        let run = Task { await mac.run() }
        while !mac.log.contains(.removeDisplay), Date().timeIntervalSince(started) < 10 { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertLessThan(Date().timeIntervalSince(started), 1, "everything else is back before anyone waits for it")
        await run.value
        XCTAssertLessThan(Date().timeIntervalSince(started), 6)
        mac.letAllReturn()
    }

    /// The helper is forced to exit 10 seconds after it was asked to: only windows may be left then.
    func testWhatMattersMostIsDoneInTimeWhateverHangs() async {
        let mac = FakeMac()
        mac.hangs = [.lock, .settle, .stopStreams, .putWindowsBack]
        let started = Date()
        let run = Task { await mac.run() }
        while !mac.log.contains(.putWindowsBack), Date().timeIntervalSince(started) < 15 { try? await Task.sleep(for: .milliseconds(20)) }
        XCTAssertLessThan(Date().timeIntervalSince(started), 9)
        for step in [Step.letGo, .lock, .openCurtain, .unmute] { XCTAssertTrue(mac.isBefore(step, .putWindowsBack), step.rawValue) }
        XCTAssertTrue(mac.isBefore(.lock, .openCurtain))
        mac.letAllReturn()
        await run.value
        XCTAssertEqual(mac.log.suffix(2), [.removeDisplay, .putStraysBack])
    }

    func testStraysThatNeverComeBackDoNotKeepTheSessionOpen() async {
        let mac = FakeMac()
        mac.hangs = [.putStraysBack]
        let started = Date()
        await mac.run()
        XCTAssertLessThan(Date().timeIntervalSince(started), 8)
        mac.letAllReturn()
    }

    func testLimitedReturnsOnceAndSaysWhetherItWasInTime() async {
        let inTime = await Restoration.limited(to: 5, "quick") {}
        XCTAssertTrue(inTime)
        var late: CheckedContinuation<Void, Never>?
        let tooLate = await Restoration.limited(to: 0.05, "slow") { await withCheckedContinuation { late = $0 } }
        XCTAssertFalse(tooLate)
        // Finishing after all must not resume the caller a second time, which would crash.
        late?.resume()
        try? await Task.sleep(for: .milliseconds(20))
    }
}
