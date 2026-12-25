import ApplicationServices
import CoreGraphics
import XCTest
@testable import CommandoControlHost

final class WindowPolicyTests: XCTestCase {
    private let area = CGRect(x: 100, y: 30, width: 800, height: 600)

    // MARK: Kinds

    func testKinds() {
        let size = CGSize(width: 500, height: 400)
        XCTAssertEqual(WindowKind.of(role: "AXWindow", subrole: "AXStandardWindow", isModal: false, size: size), .standard)
        XCTAssertEqual(WindowKind.of(role: "AXWindow", subrole: "AXStandardWindow", isModal: true, size: size), .dialog)
        XCTAssertEqual(WindowKind.of(role: "AXWindow", subrole: "AXFloatingWindow", isModal: false, size: size), .dialog)
        XCTAssertEqual(WindowKind.of(role: "AXWindow", subrole: "AXUnknown", isModal: false, size: size), .dialog)
        XCTAssertEqual(WindowKind.of(role: "AXWindow", subrole: "AXUnknown", isModal: false, size: CGSize(width: 90, height: 20)), .ignored)
        XCTAssertEqual(WindowKind.of(role: "AXScrollArea", subrole: nil, isModal: false, size: size), .ignored)
    }

    // MARK: Placement

    func testStandardWindowFills() {
        let placement = Placement.staged(kind: .standard, canResize: true, fill: true, in: area)
        XCTAssertEqual(placement.size(natural: CGSize(width: 300, height: 200)), area.size)
        XCTAssertEqual(placement.origin(actual: area.size), area.origin)
        // System Settings has a fixed width.
        XCTAssertEqual(placement.origin(actual: CGSize(width: 700, height: 600)), CGPoint(x: 150, y: 30))
    }

    func testMinimumSizeLargerThanTheDisplayKeepsTheTitleBarInSight() {
        let placement = Placement.staged(kind: .standard, canResize: true, fill: true, in: area)
        XCTAssertEqual(placement.origin(actual: CGSize(width: 1200, height: 900)), area.origin)
        XCTAssertTrue(StagingRules.isOversized(CGSize(width: 1200, height: 500), in: area))
        XCTAssertFalse(StagingRules.isOversized(area.size, in: area))
    }

    func testDialogsAndFixedWindowsAreCentred() {
        let dialog = Placement.staged(kind: .dialog, canResize: true, fill: true, in: area)
        XCTAssertEqual(dialog.size(natural: CGSize(width: 400, height: 900)), CGSize(width: 400, height: 600))
        XCTAssertEqual(dialog.origin(actual: CGSize(width: 400, height: 200)), CGPoint(x: 300, y: 230))
        let fixed = Placement.staged(kind: .standard, canResize: false, fill: true, in: area)
        XCTAssertEqual(fixed.size(natural: CGSize(width: 1000, height: 200)), CGSize(width: 1000, height: 200))
        XCTAssertEqual(fixed.origin(actual: CGSize(width: 1000, height: 200)), CGPoint(x: 100, y: 230))
    }

    func testWithoutFillTheSizeStays() {
        let placement = Placement.staged(kind: .standard, canResize: true, fill: false, in: area)
        XCTAssertEqual(placement.size(natural: CGSize(width: 300, height: 200)), CGSize(width: 300, height: 200))
    }

    // MARK: Going back

    private func places(mainMoved: Bool) -> [DisplayPlace] {
        // The virtual display becomes the main one, which shifts the built-in display.
        let builtIn = mainMoved ? CGRect(x: -1512, y: 0, width: 1512, height: 982) : CGRect(x: 0, y: 0, width: 1512, height: 982)
        let virtual = mainMoved ? CGRect(x: 0, y: 0, width: 1002, height: 712) : CGRect(x: 1512, y: 0, width: 1002, height: 712)
        return [
            DisplayPlace(uuid: "virtual", bounds: virtual, usable: virtual.insetBy(dx: 0, dy: 30)),
            DisplayPlace(uuid: "builtIn", bounds: builtIn, usable: builtIn.insetBy(dx: 0, dy: 40)),
        ]
    }

    func testFrameSurvivesTheMainDisplaySwitching() {
        let origin = WindowOrigin.of(frame: CGRect(x: -1412, y: 50, width: 600, height: 400), fullScreen: false, minimized: false, displays: places(mainMoved: true), streamed: "virtual", home: "builtIn")
        XCTAssertEqual(origin.display, "builtIn")
        XCTAssertEqual(origin.frame.origin, CGPoint(x: 100, y: 50))
        let back = origin.wayBack(displays: places(mainMoved: false), home: "builtIn", streamed: "virtual", canResize: true)
        XCTAssertEqual(back, .home(Placement(rule: .exact(CGRect(x: 100, y: 50, width: 600, height: 400)), canResize: true)))
    }

    func testWindowOpenedDuringTheSessionGoesToTheMainDisplay() {
        let displays = places(mainMoved: true)
        let origin = WindowOrigin.of(frame: CGRect(x: 20, y: 40, width: 500, height: 300), fullScreen: false, minimized: false, displays: displays, streamed: "virtual", home: "builtIn")
        XCTAssertNil(origin.display)
        XCTAssertEqual(origin.wayBack(displays: displays, home: "builtIn", streamed: "virtual", canResize: true), .home(Placement(rule: .centre(displays[1].usable), canResize: true)))
    }

    func testWindowOfADisplayThatIsAwayWaitsForIt() {
        let origin = WindowOrigin(display: "gone", frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        let displays = places(mainMoved: true)
        XCTAssertEqual(origin.wayBack(displays: displays, home: "gone", streamed: "virtual", canResize: true), .meanwhile(Placement(rule: .centre(displays[1].usable), canResize: true)))
        // Lid shut: only the virtual display is left.
        XCTAssertEqual(origin.wayBack(displays: [displays[0]], home: "gone", streamed: "virtual", canResize: true), .nowhere)
        XCTAssertEqual(WindowOrigin(display: nil, frame: .zero).wayBack(displays: [displays[0]], home: "gone", streamed: "virtual", canResize: true), .nowhere)
    }

    func testWindowOnADisplayThatIsStillWakingIsNotTakenForANewOne() {
        // On an external display to the right, which has not come back yet.
        let frame = CGRect(x: 1700, y: 100, width: 600, height: 400)
        let builtIn = places(mainMoved: false)[1]
        let origin = WindowOrigin.of(frame: frame, fullScreen: false, minimized: false, displays: [builtIn], streamed: "virtual", home: "builtIn")
        XCTAssertEqual(origin, WindowOrigin(display: "builtIn", frame: frame))
        let external = DisplayPlace(uuid: "external", bounds: CGRect(x: 1512, y: 0, width: 1920, height: 1080), usable: CGRect(x: 1512, y: 30, width: 1920, height: 1050))
        XCTAssertEqual(origin.wayBack(displays: [builtIn, external], home: "builtIn", streamed: nil, canResize: true), .home(Placement(rule: .exact(frame), canResize: true)))
        // Without that display it would be out of sight there.
        XCTAssertEqual(origin.wayBack(displays: [builtIn], home: "builtIn", streamed: nil, canResize: true), .meanwhile(Placement(rule: .centre(builtIn.usable), canResize: true)))
        // No display is awake yet: it belongs to the main one.
        let early = WindowOrigin.of(frame: CGRect(x: 10, y: 40, width: 600, height: 400), fullScreen: false, minimized: false, displays: [], streamed: nil, home: "builtIn")
        XCTAssertEqual(early, WindowOrigin(display: "builtIn", frame: CGRect(x: 10, y: 40, width: 600, height: 400)))
    }

    func testNotesTakenBeforeTheDisplayAppearedDecide() {
        let before = [places(mainMoved: false)[1]]
        let real = WindowOrigin.of(frame: CGRect(x: 100, y: 50, width: 600, height: 400), fullScreen: false, minimized: true, displays: before, streamed: nil, home: "builtIn")
        var notes = WindowNotes()
        notes.add(1, pid: 9, origin: real)
        // By now the virtual display is the main one, and macOS moved the window onto it.
        XCTAssertEqual(notes.origin(of: 1, pid: 9, fullScreen: false), WindowOrigin(display: "builtIn", frame: CGRect(x: 100, y: 50, width: 600, height: 400), minimized: true))
        XCTAssertEqual(
            notes.origin(of: 1, pid: 9, fullScreen: false)?.wayBack(displays: places(mainMoved: true), home: "builtIn", streamed: "virtual", canResize: true),
            .home(Placement(rule: .exact(CGRect(x: -1412, y: 50, width: 600, height: 400)), canResize: true))
        )
        XCTAssertNil(notes.origin(of: 1, pid: 8, fullScreen: false), "another process got the same id")
        XCTAssertNil(notes.origin(of: 2, pid: 9, fullScreen: false), "it opened later")
        XCTAssertNil(notes.origin(of: 1, pid: 9, fullScreen: true), "it went full screen since")

        // It was staged already when the viewer switched back to a virtual display.
        let owed = WindowOrigin(display: "builtIn", frame: CGRect(x: 7, y: 60, width: 300, height: 200), fullScreen: true)
        notes.correct(1, pid: 9, to: owed)
        XCTAssertEqual(notes.origin(of: 1, pid: 9, fullScreen: false), owed)
        notes.forget(1)
        XCTAssertNil(notes.origin(of: 1, pid: 9, fullScreen: false))
    }

    private func snapshot(_ id: CGWindowID, _ frame: CGRect, canResize: Bool = true, minimized: Bool = false, fullScreen: Bool = false) -> WindowSnapshot {
        WindowSnapshot(
            id: id, node: AXNode(element: AXUIElementCreateSystemWide()), title: "", frame: frame, kind: .standard,
            canResize: canResize, minimized: minimized, fullScreen: fullScreen
        )
    }

    func testWindowsMacOSMovedAreFound() {
        let displays = [places(mainMoved: false)[1]]
        let frame = CGRect(x: 100, y: 50, width: 600, height: 400), origin = WindowOrigin(display: "builtIn", frame: frame)
        var notes = WindowNotes()
        for id in 1...5 { notes.add(CGWindowID(id), pid: 9, origin: origin) }
        notes.add(6, pid: 9, origin: WindowOrigin(display: "external", frame: frame))
        notes.add(7, pid: 9, origin: WindowOrigin(display: "builtIn", frame: frame, fullScreen: true))

        XCTAssertNil(notes.stray(snapshot(1, frame.offsetBy(dx: 2, dy: 0)), pid: 9, displays: displays), "in its place")
        XCTAssertEqual(notes.stray(snapshot(2, frame.offsetBy(dx: 80, dy: 0)), pid: 9, displays: displays), origin)
        XCTAssertEqual(notes.stray(snapshot(2, CGRect(x: 100, y: 50, width: 600, height: 300)), pid: 9, displays: displays), origin, "made smaller to fit")
        XCTAssertNil(notes.stray(snapshot(2, CGRect(x: 100, y: 50, width: 600, height: 300), canResize: false), pid: 9, displays: displays))
        XCTAssertNil(notes.stray(snapshot(3, .zero, fullScreen: true), pid: 9, displays: displays))
        XCTAssertNil(notes.stray(snapshot(6, frame.offsetBy(dx: 80, dy: 0)), pid: 9, displays: displays), "its display is away")
        XCTAssertNil(notes.stray(snapshot(7, frame), pid: 9, displays: displays), "it was full screen")
        XCTAssertNil(notes.stray(snapshot(8, frame), pid: 9, displays: displays), "it opened later")
        XCTAssertNil(notes.stray(snapshot(2, .zero), pid: 8, displays: displays), "another process got the same id")
        // Minimizing it was the user's decision, not macOS's.
        XCTAssertEqual(notes.stray(snapshot(4, frame.offsetBy(dx: 80, dy: 0), minimized: true), pid: 9, displays: displays)?.minimized, true)

        // The second look, when nobody follows moves any more.
        let moved = frame.offsetBy(dx: 80, dy: 0)
        XCTAssertEqual(notes.stray(snapshot(2, moved), pid: 9, displays: displays, seen: moved.offsetBy(dx: 1, dy: 0)), origin)
        XCTAssertNil(notes.stray(snapshot(2, moved), pid: 9, displays: displays, seen: frame), "dragged since the first look")

        // The user dragged it elsewhere during the session.
        notes.forget(5)
        XCTAssertNil(notes.stray(snapshot(5, frame.offsetBy(dx: 80, dy: 0)), pid: 9, displays: displays))
        // The display was lost and made anew: by then macOS had moved the window.
        notes.add(2, pid: 9, origin: WindowOrigin(display: "builtIn", frame: .zero))
        XCTAssertEqual(notes.origin(of: 2, pid: 9, fullScreen: false), origin)
        XCTAssertEqual(notes.pids, [9])
    }

    func testRestoreOrder() {
        let plain = WindowOrigin(display: nil, frame: .zero)
        let minimized = WindowOrigin(display: nil, frame: .zero, minimized: true)
        let fullScreen = WindowOrigin(display: nil, frame: .zero, fullScreen: true)
        XCTAssertEqual([fullScreen, minimized, plain].sorted { $0.restoreStage < $1.restoreStage }, [plain, minimized, fullScreen])
    }

    func testTabOfAStagedWindowSharesItsOrigin() {
        let frame = CGRect(x: 0, y: 30, width: 800, height: 600)
        let first = StagedSummary(id: 1, pid: 9, frame: frame, origin: WindowOrigin(display: "builtIn", frame: CGRect(x: 5, y: 5, width: 300, height: 300)))
        XCTAssertEqual(StagingRules.tabSibling(pid: 9, frame: frame, listed: [2], staged: [first])?.id, 1)
        // Still listed: a second window that also fills the display.
        XCTAssertNil(StagingRules.tabSibling(pid: 9, frame: frame, listed: [1, 2], staged: [first]))
        XCTAssertNil(StagingRules.tabSibling(pid: 8, frame: frame, listed: [2], staged: [first]))
    }

    // MARK: Split View

    private func space(_ windows: [CGWindowID], type: Int = 4) -> [String: Any] {
        ["id64": 295, "type": type, "TileLayoutManager": ["TileSpaces": windows.map { ["TileWindowID": NSNumber(value: $0), "fs_wid": NSNumber(value: $0), "TileType": "Primary"] }]]
    }

    func testOnlyWindowsThatShareASpaceAreInSplitView() {
        let displays: [[String: Any]] = [
            ["Display Identifier": "A", "Spaces": [["id64": 1, "type": 0], space([32096])]],
            ["Display Identifier": "B", "Spaces": [space([10, 11])]],
        ]
        XCTAssertEqual(SplitView.pairs(in: displays), [[10, 11]])
        XCTAssertEqual(SplitView.pairs(in: []), [])
        XCTAssertEqual(SplitView.pairs(in: [["Spaces": "something else"]]), [], "a macOS that says it differently")
    }

    func testSplitViewIsMentionedOncePerWindowUnlessTheViewerAsks() {
        let now = Date()
        XCTAssertTrue(SplitView.shouldTell(wasAsked: false, lastTold: nil, now: now))
        XCTAssertFalse(SplitView.shouldTell(wasAsked: false, lastTold: now.addingTimeInterval(-600), now: now))
        XCTAssertTrue(SplitView.shouldTell(wasAsked: true, lastTold: now.addingTimeInterval(-600), now: now))
        XCTAssertFalse(SplitView.shouldTell(wasAsked: true, lastTold: now.addingTimeInterval(-0.3), now: now), "raising it said so already")
        XCTAssertEqual(SplitView.notice(app: "Notes").message, "Notes is in Split View on your Mac, so it stays there. To see it, set Show to “The Mac's display” in the menu.")
    }

    func testAWindowThatCannotBeReachedIsMentioned() {
        XCTAssertEqual(HiddenWindow.notice(app: "Notes").message, "Notes has a window on your Mac that cannot be brought here, so it stays where it is. To see it, set Show to “The Mac's display” in the menu.")
        XCTAssertEqual(HiddenWindow.notice(app: nil).message.prefix(8), "This app")
    }

    // MARK: Areas

    func testUsableAreaTakesInsetsFromTheScreen() {
        // NSScreen still has the old size; y is up there.
        let area = DesktopGeometry.usableArea(
            bounds: CGRect(x: 1512, y: 100, width: 1000, height: 700),
            screenFrame: CGRect(x: 1512, y: 50, width: 900, height: 600), visibleFrame: CGRect(x: 1512, y: 110, width: 900, height: 510)
        )
        XCTAssertEqual(area, CGRect(x: 1512, y: 130, width: 1000, height: 610))
        XCTAssertEqual(DesktopGeometry.usableArea(bounds: area, screenFrame: nil, visibleFrame: nil), area)
    }

    // MARK: Left alone or not

    private let mac = DisplayPlace(uuid: "builtIn", bounds: CGRect(x: 0, y: 0, width: 3024, height: 1964), usable: CGRect(x: 0, y: 65, width: 3024, height: 1899))
    private let phone = DisplayPlace(uuid: "virtual", bounds: CGRect(x: 3024, y: 0, width: 1000, height: 700), usable: CGRect(x: 3024, y: 30, width: 1000, height: 670))

    func testAWindowIsUntouchedWhereItWasLeft() throws {
        let left = CGRect(x: 3224, y: 150, width: 420, height: 300)
        let place = try XCTUnwrap(RestingPlace(left, among: [mac, phone]))
        XCTAssertTrue(place.isUntouched(now: left.offsetBy(dx: 2, dy: -3), displays: [mac, phone]))
        XCTAssertFalse(place.isUntouched(now: left.offsetBy(dx: 40, dy: 0), displays: [mac, phone]))
        XCTAssertFalse(place.isUntouched(now: CGRect(x: 3224, y: 150, width: 500, height: 300), displays: [mac, phone]))
        // The display is in another place after a new session began.
        let moved = DisplayPlace(uuid: "virtual", bounds: CGRect(x: 0, y: 0, width: 1000, height: 700), usable: CGRect(x: 0, y: 30, width: 1000, height: 670))
        XCTAssertTrue(place.isUntouched(now: CGRect(x: 200, y: 150, width: 420, height: 300), displays: [moved]))
        XCTAssertNil(RestingPlace(CGRect(x: 9000, y: 0, width: 10, height: 10), among: [mac, phone]))
    }

    /// What macOS 26 did with three windows when the display they were on went away.
    func testAWindowMacOSMovedToAnotherDisplayIsUntouched() throws {
        for (left, now) in [
            (CGRect(x: 3175, y: 30, width: 849, height: 670), CGRect(x: 2175, y: 679, width: 849, height: 670)),
            (CGRect(x: 3664, y: 480, width: 360, height: 220), CGRect(x: 640, y: 515, width: 360, height: 220)),
            (CGRect(x: 3224, y: 150, width: 420, height: 300), CGRect(x: 898, y: 584, width: 420, height: 300)),
        ] {
            let place = try XCTUnwrap(RestingPlace(left, among: [mac, phone]))
            XCTAssertTrue(place.isUntouched(now: now, displays: [mac]), "\(now)")
            XCTAssertFalse(place.isUntouched(now: now.offsetBy(dx: 30, dy: 0), displays: [mac]), "dragged since")
            // Its app was hanging and has not moved it yet.
            XCTAssertTrue(place.isUntouched(now: left, displays: [mac]))
        }
        // The Dock was hidden then and shows now.
        let withDock = DisplayPlace(uuid: "builtIn", bounds: mac.bounds, usable: CGRect(x: 0, y: 65, width: 3024, height: 1800))
        let filled = RestingPlace(CGRect(x: 3024, y: 30, width: 1000, height: 670), on: phone)
        XCTAssertTrue(filled.isUntouched(now: CGRect(x: 1012, y: 679, width: 1000, height: 670), displays: [withDock]))
    }

    func testOnlyUntouchedWindowsGoBackLater() {
        let origin = WindowOrigin(display: "builtIn", frame: CGRect(x: 300, y: 200, width: 800, height: 600))
        var window = SessionJournal.Window(id: 7, pid: 42, started: 1, origin: origin)
        let now = CGRect(x: 1012, y: 679, width: 1000, height: 670)
        XCTAssertEqual(window.next(now: now, canResize: true, displays: [mac], home: "builtIn"), .leaveAlone, "it was never moved")
        window.left = [RestingPlace(CGRect(x: 3024, y: 30, width: 1000, height: 670), on: phone)]
        XCTAssertEqual(window.next(now: now, canResize: true, displays: [mac], home: "builtIn"), .putBack(Placement(rule: .exact(origin.frame), canResize: true)))
        XCTAssertEqual(window.next(now: CGRect(x: 400, y: 300, width: 1000, height: 670), canResize: true, displays: [mac], home: "builtIn"), .leaveAlone, "dragged since")
        // After a real crash macOS 26 took windows back to where they came from, in the phone's size.
        XCTAssertEqual(window.next(now: CGRect(x: 300, y: 200, width: 1000, height: 670), canResize: true, displays: [mac], home: "builtIn"), .putBack(Placement(rule: .exact(origin.frame), canResize: true)))
        // What the WindowServer says about a window in Stage Manager's strip.
        XCTAssertEqual(window.next(now: CGRect(x: -144, y: 906, width: 128, height: 97), canResize: true, displays: [mac], home: "builtIn"), .leaveAlone)
        XCTAssertEqual(window.next(now: CGRect(x: 340, y: 200, width: 1000, height: 670), canResize: true, displays: [mac], home: "builtIn"), .leaveAlone)
        XCTAssertEqual(window.next(now: origin.frame, canResize: true, displays: [mac], home: "builtIn"), .leaveAlone, "it already is back")
        window.origin.display = "external"
        XCTAssertEqual(window.next(now: now, canResize: true, displays: [mac], home: "builtIn"), .wait)
    }

    /// Seen after a helper was killed: back at its old corner, but cut off at the edge of the display.
    func testAWindowCutOffAtTheBottomGoesBack() {
        let origin = WindowOrigin(display: "builtIn", frame: CGRect(x: 40, y: 1456, width: 620, height: 468))
        let streamed = DisplayPlace(uuid: "virtual", bounds: CGRect(x: 3024, y: 0, width: 1004, height: 682), usable: CGRect(x: 3024, y: 30, width: 1004, height: 652))
        var window = SessionJournal.Window(id: 59097, pid: 42, started: 1, origin: origin)
        window.left = [RestingPlace(streamed.usable, on: streamed)]
        func next(_ height: Double, x: Double = 40, on display: DisplayPlace) -> SessionJournal.Window.Next {
            window.next(now: CGRect(x: x, y: 1456, width: 1004, height: height), canResize: true, displays: [display], home: "builtIn")
        }
        let back = SessionJournal.Window.Next.putBack(Placement(rule: .exact(origin.frame), canResize: true))
        XCTAssertEqual(next(508, on: mac), back)
        XCTAssertEqual(next(560, on: mac), back, "its app does not make it any smaller")
        XCTAssertEqual(next(400, on: mac), .leaveAlone, "made smaller since")
        XCTAssertEqual(next(508, x: 90, on: mac), .leaveAlone, "dragged since")
        let withDock = DisplayPlace(uuid: "builtIn", bounds: mac.bounds, usable: CGRect(x: 0, y: 65, width: 3024, height: 1800))
        XCTAssertEqual(next(409, on: withDock), back, "cut off at the Dock")
    }

    // MARK: Journal

    func testJournalRoundTripAndIdentity() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("journal-\(UUID()).json")
        defer { try? FileManager.default.removeItem(at: url) }
        var journal = SessionJournal(home: "builtIn", showDock: true)
        let origin = WindowOrigin(display: "builtIn", frame: CGRect(x: 1, y: 2, width: 3, height: 4), fullScreen: true)
        journal.record(.init(id: 7, pid: 42, started: 100.5, origin: origin))
        journal.record(.init(id: 7, pid: 42, started: 100.5, origin: origin))
        journal.save(to: url)
        let loaded = SessionJournal.load(from: url)
        XCTAssertEqual(loaded, journal)
        XCTAssertEqual(loaded.windows.count, 1)
        XCTAssertEqual(loaded.windows.first?.origin, origin)
        SessionJournal(home: "builtIn").save(to: url)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        XCTAssertTrue(SessionJournal.load(from: url).isEmpty)
    }
}
