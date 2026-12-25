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

    func testAnOriginOnlyCountsWhileTheWindowIsWhereItWasLeft() {
        let display = DisplayPlace(uuid: "virtual", bounds: CGRect(x: 0, y: 0, width: 1000, height: 700), usable: CGRect(x: 0, y: 30, width: 1000, height: 670))
        let frame = CGRect(x: 0, y: 30, width: 1000, height: 670)
        var journal = SessionJournal(windows: [window])
        journal.left(7, at: [RestingPlace(CGRect(x: 200, y: 200, width: 300, height: 300), on: display)])
        journal.left(7, at: [RestingPlace(frame, on: display)], isOnItsWay: true)
        XCTAssertEqual(journal.windows[0].left.count, 2, "either, until it has arrived")
        journal.left(7, at: [RestingPlace(frame, on: display)])
        XCTAssertEqual(journal.windows[0].left.count, 1)
        XCTAssertEqual(journal.origin(of: 7, pid: 42, started: 100.5, now: frame, displays: [display]), window.origin)
        XCTAssertNil(journal.origin(of: 7, pid: 42, started: 200, now: frame, displays: [display]), "another process got the same id")
        XCTAssertNil(journal.origin(of: 7, pid: 42, started: 100.5, now: frame.offsetBy(dx: 90, dy: 0), displays: [display]), "moved since")
    }

    func testAnOlderJournalStillLoads() throws {
        let old = #"{"home":"builtIn","showDock":true,"windows":[{"id":7,"pid":42,"started":100.5,"origin":{"display":"builtIn","frame":[[1,2],[3,4]],"fullScreen":false,"minimized":false}}]}"#
        try Data(old.utf8).write(to: url)
        XCTAssertEqual(SessionJournal.load(from: url), SessionJournal(home: "builtIn", showDock: true, windows: [window]))
    }

    func testAPermitEndsWithTheJournalItNeeds() {
        let turn = Permit(), session = JournalKeeper(url)
        let both = Permit(needing: turn, session.permit)
        XCTAssertTrue(both.isValid)
        let next = JournalKeeper(url)
        XCTAssertFalse(both.isValid, "a new session took the journal over")
        XCTAssertTrue(JournalKeeper.current(url) === next)
        let again = Permit(needing: turn, next.permit)
        XCTAssertTrue(again.isValid)
        turn.revoke()
        XCTAssertFalse(again.isValid)
        XCTAssertTrue(next.permit.isValid)
    }

    func testNothingMovesOnceThePermitRanOut() {
        let permit = Permit()
        permit.revoke()
        // No such process; reaching for it would report the window as gone, which counts as done.
        let gone = AXNode(element: AXUIElementCreateApplication(99_999_999))
        let placement = Placement(rule: .exact(.zero), canResize: true)
        XCTAssertFalse(WindowMover.restore(gone, to: placement, origin: window.origin, app: gone, permit: permit))
    }

    func testNothingCountsAsPutBackBehindTheLockScreen() {
        XCTAssertTrue(WindowMover.counts(true, isLocked: false))
        XCTAssertFalse(WindowMover.counts(true, isLocked: true), "tried again after unlocking")
        XCTAssertFalse(WindowMover.counts(false, isLocked: false))

        // If it did move, it still counts as untouched, and is only told to go where it is.
        let mac = DisplayPlace(uuid: "builtIn", bounds: CGRect(x: 0, y: 0, width: 1512, height: 982), usable: CGRect(x: 0, y: 40, width: 1512, height: 942))
        var owed = window
        owed.left = [RestingPlace(CGRect(x: 1, y: 2, width: 3, height: 4), on: mac)]
        XCTAssertEqual(owed.next(now: CGRect(x: 1, y: 2, width: 3, height: 4), canResize: true, displays: [mac], home: "builtIn"), .putBack(Placement(rule: .exact(CGRect(x: 1, y: 2, width: 3, height: 4)), canResize: true)))
    }
}
