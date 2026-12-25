import ApplicationServices
import XCTest
@testable import CommandoControlHost

@MainActor
final class SessionJournalTests: XCTestCase {
    private var url: URL!
    private let window = SessionJournal.Window(id: 7, pid: 42, started: 100.5, origin: WindowOrigin(display: "builtIn", frame: CGRect(x: 1, y: 2, width: 3, height: 4)))

    override func setUp() async throws { url = FileManager.default.temporaryDirectory.appendingPathComponent("journal-\(UUID()).json") }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: url) }

    func testKeeperSavesWhatChanges() {
        let keeper = JournalKeeper(url)
        XCTAssertTrue(JournalKeeper.isKept(url))
        keeper.update { $0.record(window) }
        XCTAssertEqual(SessionJournal.load(from: url).windows, [window])
        keeper.update { $0.windows = [] }
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testTheNextSessionSilencesTheOneBefore() {
        let old = JournalKeeper(url)
        old.update { $0.record(window) }
        let new = JournalKeeper(url)
        XCTAssertEqual(new.journal.windows, [window], "it inherits what is still owed")
        XCTAssertFalse(old.permit.isValid)

        var theirs = window
        theirs.id = 8
        new.update { $0.record(theirs) }
        // A slow app of the old session answers at last.
        old.update { $0.windows = [] }
        XCTAssertEqual(SessionJournal.load(from: url).windows, [window, theirs])
        old.close()
        XCTAssertTrue(JournalKeeper.isKept(url), "the old one closing says nothing about the new one")
    }

    func testAJournalIsFreeOnceItsKeeperClosedOrWentAway() {
        let closed = JournalKeeper(url)
        closed.close()
        XCTAssertFalse(JournalKeeper.isKept(url))
        closed.update { $0.record(window) }
        XCTAssertTrue(SessionJournal.load(from: url).isEmpty)

        // A session that ended before it started never closes it.
        var dropped: JournalKeeper? = JournalKeeper(url)
        XCTAssertTrue(JournalKeeper.isKept(url))
        withExtendedLifetime(dropped) {}
        dropped = nil
        XCTAssertFalse(JournalKeeper.isKept(url))
    }

    func testNothingMovesOnceThePermitRanOut() {
        let permit = Permit()
        permit.revoke()
        // No such process; reaching for it would report the window as gone, which counts as done.
        let gone = AXNode(element: AXUIElementCreateApplication(99_999_999))
        let placement = Placement(rule: .exact(.zero), canResize: true)
        XCTAssertFalse(WindowMover.restore(gone, to: placement, origin: window.origin, app: gone, permit: permit))
    }
}
