import AVFoundation
import XCTest
@testable import CommandoControlKit

final class AudioTests: XCTestCase {
    func testDecodesTheHostsPackets() throws {
        let tone = try XCTUnwrap(ToneEncoder()), decoder = try XCTUnwrap(AudioDecoder())
        var samples: [Float] = []
        for _ in 0..<40 {
            guard let packet = tone.next(), let sound = decoder.decode(packet), let left = sound.floatChannelData?[0] else { continue }
            XCTAssertEqual(sound.format.channelCount, 2)
            samples += (0..<Int(sound.frameLength)).map { left[$0] }
        }
        XCTAssertGreaterThan(samples.count, 30 * 1024)
        let steady = samples.dropFirst(8 * 1024).prefix(24_000)
        let loudness = sqrt(steady.reduce(0) { $0 + $1 * $1 } / Float(steady.count))
        XCTAssertEqual(loudness, ToneEncoder.amplitude / Float(2).squareRoot(), accuracy: ToneEncoder.amplitude * 0.15)
        let crossings = zip(steady, steady.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
        XCTAssertEqual(crossings, 220, accuracy: 6, "440 Hz for half a second")
        XCTAssertNil(decoder.decode(Data()))
    }

    @MainActor
    func testPlaysWhileOnAndGivesTheAudioSessionBack() async throws {
        let audioSession = AVAudioSession.sharedInstance()
        let before = audioSession.category
        let host = SyntheticHost(.init(framesPerSecond: 30, audio: true))
        let port = try await host.start()
        defer { host.stop() }
        let session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:\(port)")!, headers: [:]), settings: StreamSettings(audio: true))
        session.setViewport(Viewport(width: 480, height: 320, scale: 3))
        session.connect()
        defer { session.disconnect() }
        func waitForPackets(_ count: Int) async throws {
            let end = Date().addingTimeInterval(10)
            while session.audio.packetsPlayed < count, Date() < end { try await Task.sleep(nanoseconds: 20_000_000) }
            XCTAssertGreaterThanOrEqual(session.audio.packetsPlayed, count)
        }
        try await waitForPackets(40)
        XCTAssertEqual(audioSession.category, .playback)
        XCTAssertTrue(audioSession.categoryOptions.contains(.mixWithOthers))

        session.settings.audio = false
        try await Task.sleep(nanoseconds: 300_000_000)
        let stopped = session.audio.packetsPlayed
        XCTAssertEqual(audioSession.category, before)
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(session.audio.packetsPlayed, stopped)

        session.settings.audio = true
        try await waitForPackets(stopped + 10)
    }
}
