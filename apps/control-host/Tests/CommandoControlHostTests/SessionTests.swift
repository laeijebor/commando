import CommandoControlProtocol
import XCTest
@testable import CommandoControlHost

final class SessionPlanTests: XCTestCase {
    private let duo = Viewport(width: 669, height: 455, scale: 3)

    private func plan(_ settings: StreamSettings = StreamSettings(), viewport: Viewport? = nil, sandboxed: Bool = false) -> SessionPlan {
        SessionPlan(viewport: viewport ?? duo, settings: settings, codecs: [.hevc, .h264], sandboxed: sandboxed)
    }

    func testFirstPlanChangesEverything() {
        XCTAssertEqual(plan().changes(from: nil), .all)
        XCTAssertEqual(plan().changes(from: plan()), [])
    }

    func testEachSettingTouchesOnlyItsPart() {
        func changes(_ edit: (inout StreamSettings) -> Void) -> SessionPlan.Changes {
            var settings = StreamSettings()
            edit(&settings)
            return plan(settings).changes(from: plan())
        }
        XCTAssertEqual(changes { $0.textSize = .larger }, .display)
        XCTAssertEqual(changes { $0.mode = .mirror }, .display)
        XCTAssertEqual(changes { $0.maxBitrate = 5_000_000 }, .bitrate)
        XCTAssertEqual(changes { $0.maxFps = 30 }, .format)
        XCTAssertEqual(changes { $0.maxFps = 120 }, [.format, .display])
        XCTAssertEqual(changes { $0.curtain = true }, .curtain)
        XCTAssertEqual(changes { $0.audio = true }, [.audio, .mute])
        XCTAssertEqual(changes { $0.audio = true; $0.muteMac = false }, .audio)
        XCTAssertEqual(changes { $0.paused = true }, .streams)
        // These belong to the desktop controller.
        XCTAssertEqual(changes { $0.fillWindows = false; $0.syncClipboard = false; $0.lockOnEnd = true }, [])
    }

    func testPausingKeepsTheMacMuted() {
        let playing = plan(StreamSettings(audio: true)), paused = plan(StreamSettings(audio: true, paused: true))
        XCTAssertEqual(paused.changes(from: playing), [.streams, .audio])
        XCTAssertTrue(paused.muteMac)
    }

    func testViewportOnlyMattersWhenFitting() {
        let wide = Viewport(width: 951, height: 669, scale: 3)
        XCTAssertEqual(plan(viewport: wide).changes(from: plan()), .display)
        let mirror = StreamSettings(mode: .mirror, mirrorDisplay: 3)
        XCTAssertEqual(plan(mirror, viewport: wide).changes(from: plan(mirror)), [])
    }

    func testSandboxNeverMutesOrBlacksOut() {
        let settings = StreamSettings(audio: true, muteMac: true, curtain: true)
        XCTAssertFalse(plan(settings, sandboxed: true).muteMac)
        XCTAssertFalse(plan(settings, sandboxed: true).curtain)
        XCTAssertTrue(plan(settings).curtain)
    }

    func testClampsWhatTheViewerAsksFor() {
        let wild = plan(StreamSettings(maxFps: 1000, maxBitrate: 1))
        XCTAssertEqual(wild.video.maxFps, 120)
        XCTAssertEqual(wild.video.maxBitrate, 500_000)
        XCTAssertEqual(SessionPlan(viewport: duo, settings: StreamSettings(), codecs: [], sandboxed: false).video.codecs, [.h264])
    }
}

final class SessionMachineTests: XCTestCase {
    private var machine = SessionMachine()

    override func setUp() {
        machine = SessionMachine()
        XCTAssertEqual(machine.handle(.attached, now: 0), [])
        XCTAssertEqual(machine.handle(.hello, now: 1), [.begin])
        XCTAssertEqual(machine.phase, .live)
    }

    func testADroppedViewerCanComeBack() {
        XCTAssertEqual(machine.handle(.dropped(nil), now: 10), [.suspend])
        XCTAssertEqual(machine.deadline, 30)
        XCTAssertEqual(machine.handle(.tick, now: 29.9), [])
        XCTAssertEqual(machine.handle(.attached, now: 29.95), [])
        XCTAssertEqual(machine.handle(.tick, now: 31), [])
        XCTAssertEqual(machine.handle(.hello, now: 31), [.resume])
    }

    func testGraceEndsInRestore() {
        XCTAssertEqual(machine.handle(.dropped(1001), now: 10), [.suspend])
        XCTAssertEqual(machine.handle(.tick, now: 30), [.restore])
        XCTAssertEqual(machine.phase, .ended)
        XCTAssertEqual(machine.handle(.tick, now: 40), [])
    }

    func testByeRestoresAtOnce() {
        XCTAssertEqual(machine.handle(.bye, now: 5), [.restore, .close(1000)])
        XCTAssertEqual(machine.handle(.dropped(1000), now: 6), [], "the close that follows must not restore twice")
    }

    func testTakeoverKeepsTheMac() {
        XCTAssertEqual(machine.handle(.dropped(4409), now: 5), [.suspend])
        XCTAssertEqual(machine.handle(.attached, now: 5.1), [])
        XCTAssertEqual(machine.handle(.hello, now: 5.2), [.resume])
        // Without a daemon in between, the new viewer arrives while the old one is still there.
        XCTAssertEqual(machine.handle(.attached, now: 6), [.close(4409), .suspend])
        XCTAssertEqual(machine.handle(.hello, now: 6.1), [.resume])
    }

    func testDisconnectingOnEitherSideOfTheDaemonIsFinal() {
        var other = machine
        XCTAssertEqual(machine.handle(.dropped(4410), now: 5), [.restore])
        XCTAssertEqual(other.handle(.dropped(4403), now: 5), [.restore])
    }

    func testDisconnectOnTheMac() {
        var waiting = machine
        XCTAssertEqual(machine.handle(.endedOnMac, now: 5), [.close(4410), .restore])
        _ = waiting.handle(.dropped(nil), now: 5)
        XCTAssertEqual(waiting.handle(.endedOnMac, now: 6), [.close(4410), .restore])
        XCTAssertEqual(waiting.handle(.endedOnMac, now: 7), [])
    }

    func testAViewerThatNeverSaysHello() {
        var fresh = SessionMachine()
        _ = fresh.handle(.attached, now: 0)
        XCTAssertEqual(fresh.handle(.tick, now: 14), [])
        XCTAssertEqual(fresh.handle(.tick, now: 15), [.close(1000), .restore])

        // A returning one gets the usual grace on top, because the Mac is already set up.
        _ = machine.handle(.dropped(nil), now: 10)
        _ = machine.handle(.attached, now: 11)
        XCTAssertEqual(machine.handle(.tick, now: 26), [.close(1000), .suspend])
        XCTAssertEqual(machine.handle(.tick, now: 46), [.restore])
    }

    func testEpochsWrapWithoutZero() {
        var seen: [UInt16] = []
        for _ in 0..<65_536 { seen.append(machine.nextEpoch()) }
        XCTAssertEqual(seen.first, 1)
        XCTAssertEqual(seen.last, 1)
        XCTAssertFalse(seen.contains(0))
    }
}
