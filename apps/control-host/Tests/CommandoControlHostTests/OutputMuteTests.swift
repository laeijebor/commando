import XCTest
@testable import CommandoControlHost

@MainActor
final class OutputMuteTests: XCTestCase {
    /// Outputs with one channel each. A device that is away keeps its values, as headphones do.
    private final class FakeOutputs: SoundOutputs {
        var onChange: (() -> Void)?
        var connected: Set<String> = ["speakers"] { didSet { onChange?() } }
        var current: String? = "speakers" { didSet { onChange?() } }
        var values: [String: Float] = [:]
        var controls: [String: OutputMute.Change.Control] = [:]

        func silencer(of device: String) -> OutputMute.Change? {
            guard let control = controls[device], let value = values[device] else { return nil }
            return .init(device: device, control: control, before: [0: value])
        }
        func value(of control: OutputMute.Change.Control, on device: String, channel: UInt32) -> Float? {
            connected.contains(device) ? values[device] : nil
        }
        func set(_ control: OutputMute.Change.Control, on device: String, channel: UInt32, to value: Float) {
            if connected.contains(device) { values[device] = value }
        }
    }

    private let journal = FileManager.default.temporaryDirectory.appendingPathComponent("control-host-mute-\(UUID().uuidString).json")
    private let outputs = FakeOutputs()
    private var hasJournal: Bool { FileManager.default.fileExists(atPath: journal.path) }

    override func setUp() async throws {
        outputs.controls = ["speakers": .mute, "headphones": .volume]
        outputs.values = ["speakers": 0, "headphones": 0.7, "hdmi": 1]
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: journal) }

    func testMutesAndRestores() {
        let mute = OutputMute(journal: journal, outputs: outputs)
        XCTAssertTrue(mute.mute())
        XCTAssertTrue(mute.isMuted)
        XCTAssertEqual(outputs.values["speakers"], 1)
        XCTAssertTrue(hasJournal)
        mute.restore()
        XCTAssertFalse(mute.isMuted)
        XCTAssertEqual(outputs.values["speakers"], 0)
        XCTAssertFalse(hasJournal)
    }

    func testAnOutputThatIsAwayAtTheEndIsUnmutedWhenItReturns() {
        let mute = OutputMute(journal: journal, outputs: outputs)
        mute.mute()
        outputs.connected.insert("headphones")
        outputs.current = "headphones"
        XCTAssertEqual(outputs.values["headphones"], 0)
        outputs.connected.remove("headphones")
        outputs.current = "speakers"
        mute.restore()
        XCTAssertEqual(outputs.values["speakers"], 0)
        XCTAssertEqual(outputs.values["headphones"], 0)
        XCTAssertTrue(hasJournal, "still owed")
        outputs.connected.insert("headphones")
        XCTAssertEqual(outputs.values["headphones"], 0.7)
        XCTAssertFalse(hasJournal)
    }

    func testTheNextHelperUnmutesWhatWasLeftBehind() {
        var crashed: OutputMute? = OutputMute(journal: journal, outputs: outputs)
        crashed?.mute()
        crashed = nil
        outputs.connected = []
        let next = OutputMute(journal: journal, outputs: outputs)
        next.restore()
        XCTAssertTrue(hasJournal)
        XCTAssertFalse(next.isMuted)
        outputs.connected = ["speakers"]
        XCTAssertEqual(outputs.values["speakers"], 0)
        XCTAssertFalse(hasJournal)
    }

    func testAnOwedOutputThatReturnsDuringTheNextSessionStaysSilentUntilItsEnd() {
        let mute = OutputMute(journal: journal, outputs: outputs)
        mute.mute()
        outputs.connected = []
        mute.restore()
        mute.mute()
        outputs.connected = ["speakers"]
        XCTAssertEqual(outputs.values["speakers"], 1)
        mute.restore()
        XCTAssertEqual(outputs.values["speakers"], 0, "what was there before the first session, not the second")
    }

    func testSoundTurnedBackOnAtTheMacIsLeftAlone() {
        let mute = OutputMute(journal: journal, outputs: outputs)
        outputs.connected.insert("headphones")
        outputs.current = "headphones"
        mute.mute()
        outputs.values["headphones"] = 0.2
        mute.restore()
        XCTAssertEqual(outputs.values["headphones"], 0.2)
        XCTAssertFalse(hasJournal)
    }

    func testAnOutputWithoutAControlIsReportedAndTheNextOneStillMuted() {
        outputs.connected.insert("hdmi")
        outputs.current = "hdmi"
        let mute = OutputMute(journal: journal, outputs: outputs)
        XCTAssertFalse(mute.mute())
        XCTAssertTrue(mute.isWanted)
        XCTAssertFalse(mute.isMuted)
        outputs.current = "speakers"
        XCTAssertTrue(mute.isMuted)
    }
}
