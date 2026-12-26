import IOKit.pwr_mgt
import XCTest
@testable import CommandoControlHost

final class DisplayPowerTests: XCTestCase {
    func testPowerdSaysWhenTheDisplaysAreOn() {
        let session = [kIOPMAssertionNameKey: "Commando Control session"]
        XCTAssertFalse(DisplayPower.holdsDisplayAssertion([[String: Any]]()))
        XCTAssertFalse(DisplayPower.holdsDisplayAssertion([session, [:]]))
        XCTAssertTrue(DisplayPower.holdsDisplayAssertion([session, [kIOPMAssertionNameKey: "Powerd - Prevent sleep while display is on"]]))
    }

    func testTheExplanationFitsInACloseReason() {
        XCTAssertLessThanOrEqual(DisplayPower.explanation.utf8.count, 123)
    }
}
