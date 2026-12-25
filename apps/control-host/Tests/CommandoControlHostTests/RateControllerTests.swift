import XCTest
@testable import CommandoControlHost

final class RateControllerTests: XCTestCase {
    /// A first-in-first-out link with a fixed speed and a fixed round trip.
    private struct Link {
        var bitsPerSecond: Double
        var roundTrip: Double
        var freeAt = 0.0
        mutating func arrival(of bytes: Int, sentAt now: Double) -> Double {
            freeAt = max(freeAt, now) + Double(bytes * 8) / bitsPerSecond
            return freeAt + roundTrip
        }
    }

    private struct Run {
        var controller: RateController
        var link: Link
        var now = 0.0
        var sequence: UInt32 = 0
        var acks: [(at: Double, sequence: UInt32)] = []
        var delays: [Double] = []
        var sentFrames = 0

        /// 60 pictures per second, each as large as the bitrate allows times `load`.
        /// `burst` makes every so many pictures ten times as large, as when a window opens.
        mutating func play(seconds: Double, load: Double = 1, burst: Int = .max, jitter: (Int) -> Double = { _ in 0 }) {
            delays = []
            sentFrames = 0
            for tick in 0..<Int(seconds * 60) {
                now += 1.0 / 60
                while let ack = acks.first, ack.at <= now {
                    controller.acknowledged(sequence: ack.sequence, queued: 0, at: ack.at)
                    acks.removeFirst()
                }
                guard controller.canSend(at: now) else { continue }
                sequence &+= 1
                let wobble = 0.8 + 0.4 * Double((tick * 7919) % 100) / 100
                let bytes = Int(Double(controller.bitrate) / 8 / 60 * load * wobble) * (tick % burst == burst - 1 ? 10 : 1)
                controller.sent(sequence: sequence, bytes: bytes, at: now)
                let arrival = max(link.arrival(of: bytes, sentAt: now) + jitter(tick), acks.last?.at ?? 0)
                acks.append((arrival, sequence))
                delays.append(arrival - now)
                sentFrames += 1
            }
        }
        var typicalDelay: Double { delays.sorted()[delays.count * 95 / 100] }
    }

    func testFastLinkReachesTheMaximumAndNeverPassesIt() {
        var run = Run(controller: RateController(maxBitrate: 20_000_000, fps: 60), link: Link(bitsPerSecond: 300_000_000, roundTrip: 0.004))
        for _ in 0..<20 {
            run.play(seconds: 0.5)
            XCTAssertLessThanOrEqual(run.controller.bitrate, 20_000_000)
        }
        XCTAssertEqual(run.controller.bitrate, 20_000_000)
        run.play(seconds: 5)
        XCTAssertGreaterThan(run.sentFrames, 295, "a good link must not lose frames")
    }

    func testSettlesUnderASlowLinkWithoutAQueue() {
        for (speed, roundTrip) in [(3_000_000.0, 0.05), (6_000_000, 0.02), (1_500_000, 0.12)] {
            var run = Run(controller: RateController(maxBitrate: 20_000_000, fps: 60), link: Link(bitsPerSecond: speed, roundTrip: roundTrip))
            run.play(seconds: 8)
            run.play(seconds: 20)
            XCTAssertLessThan(Double(run.controller.bitrate), speed * 1.2, "\(speed)")
            XCTAssertGreaterThan(Double(run.controller.bitrate), speed * 0.55, "\(speed)")
            XCTAssertLessThan(run.typicalDelay, roundTrip + 0.12, "\(speed)")
        }
    }

    func testBurstsDoNotSinkTheBitrateFarBelowTheLink() {
        var run = Run(controller: RateController(maxBitrate: 20_000_000, fps: 60), link: Link(bitsPerSecond: 1_500_000, roundTrip: 0.06))
        run.play(seconds: 10, load: 0.6, burst: 45)
        for _ in 0..<10 {
            run.play(seconds: 2, load: 0.6, burst: 45)
            XCTAssertGreaterThan(run.controller.bitrate, 600_000)
            XCTAssertLessThan(run.controller.bitrate, 3_000_000)
        }
    }

    func testTheFirstLargeFrameSetsTheStartingBitrate() {
        var controller = RateController(maxBitrate: 20_000_000, fps: 60)
        controller.sent(sequence: 1, bytes: 120_000, at: 0)
        controller.acknowledged(sequence: 1, queued: 0, at: 0.7)
        XCTAssertLessThan(controller.bitrate, 1_500_000)
        XCTAssertGreaterThan(controller.bitrate, 1_200_000)
    }

    func testCutsQuicklyWhenTheLinkSlowsAndRecoversSlowly() {
        var run = Run(controller: RateController(maxBitrate: 20_000_000, fps: 60), link: Link(bitsPerSecond: 100_000_000, roundTrip: 0.01))
        run.play(seconds: 10)
        XCTAssertEqual(run.controller.bitrate, 20_000_000)
        run.link.bitsPerSecond = 5_000_000
        run.play(seconds: 1.5)
        XCTAssertLessThan(run.controller.bitrate, 7_000_000)
        run.link.bitsPerSecond = 100_000_000
        run.play(seconds: 2)
        XCTAssertLessThan(run.controller.bitrate, 10_000_000)
        run.play(seconds: 25)
        XCTAssertGreaterThan(run.controller.bitrate, 18_000_000)
    }

    func testRadioHiccupsDoNotCollapseTheBitrate() {
        var run = Run(controller: RateController(maxBitrate: 12_000_000, fps: 60), link: Link(bitsPerSecond: 80_000_000, roundTrip: 0.01))
        run.play(seconds: 6)
        // Every second or so one frame is held up by 60 ms.
        run.play(seconds: 20, jitter: { $0 % 64 == 0 ? 0.06 : 0 })
        XCTAssertGreaterThan(run.controller.bitrate, 9_000_000)
    }

    func testALongerRouteIsNotMistakenForAQueue() {
        var run = Run(controller: RateController(maxBitrate: 12_000_000, fps: 60), link: Link(bitsPerSecond: 80_000_000, roundTrip: 0.005))
        run.play(seconds: 6, load: 0.5)
        run.link.roundTrip = 0.09
        run.play(seconds: 8, load: 0.5)
        XCTAssertGreaterThan(run.controller.bitrate, 6_000_000)
    }

    func testAnIdleScreenKeepsTheBitrate() {
        var run = Run(controller: RateController(maxBitrate: 20_000_000, fps: 60), link: Link(bitsPerSecond: 80_000_000, roundTrip: 0.01))
        run.play(seconds: 10, load: 0.01)
        XCTAssertEqual(run.controller.bitrate, RateController.startBitrate)
    }

    func testBoundsWhatIsInFlight() {
        var controller = RateController(maxBitrate: 8_000_000, fps: 60)
        var sent = 0
        while controller.canSend(at: 0), sent < 100 {
            sent += 1
            controller.sent(sequence: UInt32(sent), bytes: 1000, at: 0)
        }
        XCTAssertLessThanOrEqual(sent, 7)

        controller.restart()
        XCTAssertTrue(controller.canSend(at: 0))
        controller.sent(sequence: 200, bytes: 400_000, at: 0)
        XCTAssertFalse(controller.canSend(at: 0.1), "a huge frame has to arrive first")
        controller.acknowledged(sequence: 200, queued: 0, at: 0.2)
        XCTAssertTrue(controller.canSend(at: 0.2))
        XCTAssertEqual(controller.bytesInFlight, 0)
    }

    func testWaitsForAViewerThatFallsBehindButNeverHangs() {
        var controller = RateController(maxBitrate: 8_000_000, fps: 60)
        controller.sent(sequence: 1, bytes: 1000, at: 0)
        controller.sent(sequence: 2, bytes: 1000, at: 0.01)
        controller.acknowledged(sequence: 1, queued: 6, at: 0.02)
        XCTAssertFalse(controller.canSend(at: 0.02))
        controller.acknowledged(sequence: 2, queued: 6, at: 0.03)
        XCTAssertTrue(controller.canSend(at: 0.03), "no further ack will come, so waiting would freeze the picture")
    }

    func testAStallHalvesTheBitrateOnce() {
        var controller = RateController(maxBitrate: 8_000_000, fps: 60)
        controller.sent(sequence: 1, bytes: 200_000, at: 0)
        for tick in 0..<300 { _ = controller.canSend(at: Double(tick) / 60) }
        XCTAssertEqual(controller.bitrate, 4_000_000)
    }

    func testSequenceNumbersMayWrap() {
        var controller = RateController(maxBitrate: 8_000_000, fps: 60)
        controller.sent(sequence: .max, bytes: 10, at: 0)
        controller.sent(sequence: 0, bytes: 10, at: 0)
        controller.acknowledged(sequence: .max, queued: 0, at: 0.01)
        XCTAssertEqual(controller.framesInFlight, 1)
        controller.acknowledged(sequence: 0, queued: 0, at: 0.01)
        XCTAssertEqual(controller.framesInFlight, 0)
        controller.acknowledged(sequence: 7, queued: 0, at: 0.02)
        XCTAssertEqual(controller.bytesInFlight, 0)
    }
}

extension RateControllerTests {
    /// The viewer's decoder takes a moment to start, which looks like a slow link.
    func testALargeFrameThatArrivesQuicklyUndoesAMistakenCut() {
        var controller = RateController(maxBitrate: 20_000_000, fps: 60)
        controller.sent(sequence: 1, bytes: 100_000, at: 0)
        controller.acknowledged(sequence: 1, queued: 0, at: 0.005)
        controller.sent(sequence: 2, bytes: 90_000, at: 0.02)
        controller.acknowledged(sequence: 2, queued: 0, at: 0.32)
        XCTAssertLessThan(controller.bitrate, 4_000_000)
        // Nearly nothing moves after that, apart from one sharpened picture.
        controller.sent(sequence: 3, bytes: 80_000, at: 0.5)
        controller.acknowledged(sequence: 3, queued: 0, at: 0.51)
        for tick in 0..<240 {
            let at = 1 + Double(tick) / 60, sequence = UInt32(4 + tick)
            controller.sent(sequence: sequence, bytes: 500, at: at)
            controller.acknowledged(sequence: sequence, queued: 0, at: at + 0.005)
        }
        XCTAssertGreaterThan(controller.bitrate, 12_000_000)
    }
}
