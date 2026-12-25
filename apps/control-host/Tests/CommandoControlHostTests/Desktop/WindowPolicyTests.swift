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
        let origin = WindowOrigin.of(frame: CGRect(x: -1412, y: 50, width: 600, height: 400), fullScreen: false, minimized: false, displays: places(mainMoved: true), streamed: "virtual")
        XCTAssertEqual(origin.display, "builtIn")
        XCTAssertEqual(origin.frame.origin, CGPoint(x: 100, y: 50))
        let back = origin.placement(displays: places(mainMoved: false), home: "builtIn", streamed: "virtual", canResize: true)
        XCTAssertEqual(back?.rule, .exact(CGRect(x: 100, y: 50, width: 600, height: 400)))
    }

    func testWindowOpenedDuringTheSessionGoesToTheMainDisplay() {
        let displays = places(mainMoved: true)
        let origin = WindowOrigin.of(frame: CGRect(x: 20, y: 40, width: 500, height: 300), fullScreen: false, minimized: false, displays: displays, streamed: "virtual")
        XCTAssertNil(origin.display)
        XCTAssertEqual(origin.placement(displays: displays, home: "builtIn", streamed: "virtual", canResize: true)?.rule, .centre(displays[1].usable))
    }

    func testUnpluggedDisplayFallsBack() {
        let origin = WindowOrigin(display: "gone", frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        let displays = places(mainMoved: true)
        XCTAssertEqual(origin.placement(displays: displays, home: "gone", streamed: "virtual", canResize: true)?.rule, .centre(displays[1].usable))
        XCTAssertNil(origin.placement(displays: [displays[0]], home: "gone", streamed: "virtual", canResize: true))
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
        XCTAssertEqual(loaded.origin(of: 7, pid: 42, started: 100.5), origin)
        XCTAssertNil(loaded.origin(of: 7, pid: 42, started: 200), "another process got the same id")
        SessionJournal(home: "builtIn").save(to: url)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        XCTAssertTrue(SessionJournal.load(from: url).isEmpty)
    }
}
