import XCTest
@testable import CommandoControlHost

final class DisplayPowerTests: XCTestCase {
    private func isHeldOff(lidClosed: Bool, onBattery: Bool, displayOn: Bool) -> Bool {
        DisplayPower(isLidClosed: lidClosed, isOnBattery: onBattery, isAnyDisplayOn: displayOn).isHeldOff
    }

    func testMacOSKeepsDisplaysOffWithTheLidClosedOnBattery() {
        XCTAssertTrue(isHeldOff(lidClosed: true, onBattery: true, displayOn: false))
    }

    func testEverythingElseCanBeWoken() {
        XCTAssertFalse(isHeldOff(lidClosed: false, onBattery: true, displayOn: false), "asleep, but the lid is open")
        XCTAssertFalse(isHeldOff(lidClosed: true, onBattery: false, displayOn: false), "closed on the charger")
        XCTAssertFalse(isHeldOff(lidClosed: false, onBattery: false, displayOn: false), "a Mac without a lid")
    }

    func testAMonitorThatIsAlreadyOnStaysOn() {
        XCTAssertFalse(isHeldOff(lidClosed: true, onBattery: true, displayOn: true))
    }

    func testTheExplanationFitsInACloseReason() {
        XCTAssertLessThanOrEqual(DisplayPower.explanation.utf8.count, 123)
    }
}
