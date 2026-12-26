import XCTest
@testable import CommandoControlHost

@MainActor
final class DisplayPlacementTests: XCTestCase {
    private var isWanted = true
    private var looks = 0
    private var arranged: [String] = []

    private func placement(mode: @escaping () -> String?, isAccepted: Bool = true, isInPlace: @escaping () -> Bool) -> DisplayPlacement<String> {
        DisplayPlacement(
            isWanted: { self.isWanted }, mode: mode,
            arrange: { self.arranged.append($0); return isAccepted }, isInPlace: isInPlace
        )
    }

    func testWaitsForTheRetinaMode() async {
        let outcome = await placement(mode: { self.looks += 1; return self.looks > 2 ? "2x" : nil }, isInPlace: { true }).run()
        XCTAssertEqual(outcome, .arranged)
        XCTAssertEqual(arranged, ["2x"])
    }

    func testTriesThreeTimes() async {
        let outcome = await placement(mode: { "2x" }, isAccepted: false, isInPlace: { false }).run()
        XCTAssertEqual(outcome, .arranged)
        XCTAssertEqual(arranged.count, 3)
    }

    /// Its displays are off: it blocks for ten seconds, and would again.
    func testDoesNotTryAgainWhenMacOSIsStuck() async {
        var stuck = placement(mode: { "2x" }, isAccepted: false, isInPlace: { false })
        stuck.patience = 0.01
        stuck.arrange = { self.arranged.append($0); Thread.sleep(forTimeInterval: 0.02); return false }
        let outcome = await stuck.run()
        XCTAssertEqual(outcome, .arranged)
        XCTAssertEqual(arranged, ["2x"])
    }

    /// The Mac is being put back while macOS is still making the display.
    func testNeverTakesAPlaceOnceUnwanted() async {
        let start = Date()
        let outcome = await placement(mode: {
            self.looks += 1
            if self.looks == 3 { self.isWanted = false }
            return nil
        }, isInPlace: { false }).run()
        XCTAssertEqual(outcome, .unwanted)
        XCTAssertEqual(arranged, [])
        XCTAssertLessThan(Date().timeIntervalSince(start), 1, "the restoration waits for this")
    }

    func testUnwantedJustAsTheModeAppears() async {
        let outcome = await placement(mode: { self.isWanted = false; return "2x" }, isInPlace: { true }).run()
        XCTAssertEqual(outcome, .unwanted)
        XCTAssertEqual(arranged, [])
    }

    /// Otherwise it would take the main display's place back from the restoration.
    func testDoesNotTryAgainOnceUnwanted() async {
        let start = Date()
        let outcome = await placement(mode: { "2x" }, isInPlace: { self.isWanted = false; return false }).run()
        XCTAssertEqual(outcome, .unwanted)
        XCTAssertEqual(arranged, ["2x"])
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.9)
    }
}
