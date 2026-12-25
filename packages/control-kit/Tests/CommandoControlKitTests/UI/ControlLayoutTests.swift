import XCTest
@testable import CommandoControlKit

final class ControlLayoutTests: XCTestCase {
    /// Measured on the iPhone Duo in the portrait UI, iOS 27.2.
    private let camera = CGRect(x: 525, y: 0, width: 144, height: 82)
    private let laptopFold = ControlLayout.Division(frame: CGRect(x: 0, y: 455.5, width: 669, height: 40), crease: CGRect(x: 0, y: 475.5, width: 669, height: 0))
    private let bookFold = ControlLayout.Division(frame: CGRect(x: 455.5, y: 0, width: 40, height: 669), crease: CGRect(x: 475.5, y: 0, width: 0, height: 669))

    private func duo(_ panel: ControlPanel = .keyboard, folded: Bool = true, systemKeyboard: CGFloat = 0) -> ControlLayout {
        ControlLayout(.init(
            size: CGSize(width: 669, height: 951), safeArea: .init(top: 82, bottom: 34), division: folded ? laptopFold : nil,
            occlusions: [camera], panel: panel, systemKeyboardHeight: systemKeyboard
        ))
    }

    private func phone(_ panel: ControlPanel, size: CGSize = CGSize(width: 393, height: 852), safeArea: ControlLayout.Insets = .init(top: 59, bottom: 34), systemKeyboard: CGFloat = 0) -> ControlLayout {
        let island = CGRect(x: (size.width - 125) / 2, y: 11, width: 125, height: 37)
        return ControlLayout(.init(size: size, safeArea: safeArea, occlusions: [island], panel: panel, systemKeyboardHeight: systemKeyboard))
    }

    func testLaptopPutsTheMacAboveTheCreaseAndControlsBelow() throws {
        let layout = duo()
        XCTAssertEqual(layout.posture, .laptop)
        XCTAssertEqual(layout.sessionBar, CGRect(x: 0, y: 0, width: 525, height: 82))
        XCTAssertEqual(layout.display, CGRect(x: 0, y: 82, width: 669, height: 393.5))
        XCTAssertFalse(layout.display.intersects(camera))
        XCTAssertEqual(layout.dock.minY, 495.5)
        XCTAssertFalse(layout.dockFloats)
        let panel = try XCTUnwrap(layout.panel)
        XCTAssertEqual(panel.width, 669)
        XCTAssertGreaterThan(panel.height, 340)
        XCTAssertNil(layout.trackpadAbove)
        XCTAssertLessThanOrEqual(panel.maxY, 951 - 20)
        for control in [layout.dock, layout.shortcuts, layout.panel].compactMap({ $0 }) {
            XCTAssertFalse(control.intersects(laptopFold.frame), "\(control) is on the fold")
        }
    }

    func testLaptopAlwaysHasAPanelAndKeepsThePictureWhenItChanges() {
        let keyboard = duo(.keyboard)
        for other in [duo(.trackpad), duo(.hidden), duo(.keyboard, systemKeyboard: 330)] {
            XCTAssertEqual(other.display, keyboard.display)
            XCTAssertEqual(other.dock, keyboard.dock)
        }
        XCTAssertEqual(duo(.trackpad).panel, keyboard.panel)
        XCTAssertNotNil(duo(.trackpad).keyRow)
    }

    func testLaptopWithTheSystemKeyboardKeepsMissingKeysAboveIt() throws {
        let layout = duo(.keyboard, systemKeyboard: 330)
        XCTAssertNil(layout.panel)
        let keyRow = try XCTUnwrap(layout.keyRow)
        XCTAssertEqual(keyRow.maxY, 951 - 330)
        XCTAssertGreaterThanOrEqual(keyRow.minY, layout.dock.maxY)
    }

    func testFlatDuoGivesTheMacEverythingButTheCameraStrip() {
        let layout = duo(.hidden, folded: false)
        XCTAssertEqual(layout.posture, .flat)
        XCTAssertEqual(layout.display, CGRect(x: 0, y: 82, width: 669, height: 835))
        XCTAssertEqual(layout.sessionBar?.width, 525)
        XCTAssertTrue(layout.dockFloats)
        XCTAssertTrue(layout.display.contains(layout.dock))
        XCTAssertNotNil(layout.handle)
        XCTAssertNil(layout.panel)
    }

    func testFlatPanelsShrinkThePictureByTheSameAmount() throws {
        let keyboard = duo(.keyboard, folded: false)
        let trackpad = duo(.trackpad, folded: false)
        XCTAssertEqual(keyboard.display, trackpad.display)
        XCTAssertEqual(keyboard.display.maxY, keyboard.dock.minY)
        XCTAssertGreaterThan(keyboard.display.height, 380)
        XCTAssertEqual(keyboard.keyboard, .full(functionRow: true))
    }

    func testBookKeepsBothPagesClearOfTheFold() throws {
        let layout = ControlLayout(.init(size: CGSize(width: 951, height: 669), safeArea: .init(top: 24, left: 82, bottom: 24), division: bookFold, panel: .keyboard))
        XCTAssertEqual(layout.posture, .book)
        for frame in [layout.display, layout.dock, layout.shortcuts, layout.panel, layout.sheet].compactMap({ $0 }) {
            XCTAssertFalse(frame.intersects(bookFold.frame), "\(frame) is on the fold")
        }
        XCTAssertGreaterThanOrEqual(layout.display.minX, 82)
        XCTAssertEqual(layout.keyboard, .compact)
        // A page is much taller than ten keys across want to be.
        let trackpad = try XCTUnwrap(layout.trackpadAbove), panel = try XCTUnwrap(layout.panel)
        XCTAssertEqual(trackpad.maxY, panel.minY)
        XCTAssertGreaterThanOrEqual(trackpad.height, 150)
        XCTAssertLessThan(panel.height, 300)
    }

    /// Measured on the iPhone Duo in the landscape UI, iOS 27.2.
    func testDuoOnItsSideRunsTheSessionBarDownTheCameraColumn() {
        let column = CGRect(x: 867, y: 0, width: 84, height: 124)
        for division in [nil, bookFold] {
            let layout = ControlLayout(.init(
                size: CGSize(width: 951, height: 669), safeArea: .init(bottom: 34, right: 84), division: division,
                occlusions: [column], panel: division == nil ? .hidden : .keyboard
            ))
            XCTAssertEqual(layout.sessionBar, CGRect(x: 867, y: 124, width: 84, height: 545))
            XCTAssertEqual(layout.display, CGRect(x: 0, y: 0, width: division == nil ? 867 : 455.5, height: 635))
            XCTAssertLessThanOrEqual(layout.dock.maxX, 867)
        }
    }

    func testOrdinaryPhoneHasNoCameraStripAndACompactKeyboard() throws {
        let hidden = phone(.hidden)
        XCTAssertNil(hidden.sessionBar)
        XCTAssertEqual(hidden.display, CGRect(x: 0, y: 59, width: 393, height: 759))
        let open = phone(.keyboard)
        XCTAssertEqual(open.keyboard, .compact)
        XCTAssertGreaterThan(open.display.height, 350)
        XCTAssertLessThanOrEqual(try XCTUnwrap(open.panel).maxY, 852 - 6)
        XCTAssertEqual(open.dock.width, 393)
    }

    func testPhoneOnItsSideStillSeesTheMac() throws {
        let layout = phone(.keyboard, size: CGSize(width: 852, height: 393), safeArea: .init(left: 59, bottom: 21, right: 59))
        XCTAssertEqual(layout.keyboard, .full(functionRow: false))
        XCTAssertNil(layout.shortcuts)
        XCTAssertGreaterThan(layout.display.height, 120)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(layout.panel).minX, 59)
    }

    func testSystemKeyboardPushesTheDockUp() {
        let layout = phone(.hidden, systemKeyboard: 336)
        XCTAssertEqual(layout.keyRow?.maxY, 852 - 336)
        XCTAssertEqual(layout.display.maxY, layout.dock.minY)
        XCTAssertFalse(layout.dockFloats)
    }

    func testEveryFrameStaysOnScreen() {
        let sizes = [CGSize(width: 320, height: 568), CGSize(width: 393, height: 852), CGSize(width: 852, height: 393), CGSize(width: 669, height: 951), CGSize(width: 951, height: 669), CGSize(width: 1032, height: 1376), CGSize(width: 1376, height: 1032)]
        for size in sizes {
            for panel in [ControlPanel.hidden, .keyboard, .trackpad] {
                for systemKeyboard in [CGFloat(0), size.height * 0.4] {
                    let layout = ControlLayout(.init(size: size, safeArea: .init(top: 20, bottom: 20), panel: panel, systemKeyboardHeight: systemKeyboard))
                    let bounds = CGRect(origin: .zero, size: size)
                    for frame in [layout.display, layout.dock, layout.shortcuts, layout.keyRow, layout.panel, layout.sheet].compactMap({ $0 }) {
                        XCTAssertTrue(bounds.insetBy(dx: -0.01, dy: -0.01).contains(frame), "\(frame) leaves \(size) with \(panel), iOS keyboard \(systemKeyboard)")
                    }
                    XCTAssertGreaterThan(layout.display.height, 90)
                }
            }
        }
    }
}
