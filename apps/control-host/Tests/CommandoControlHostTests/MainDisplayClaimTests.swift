import XCTest
@testable import CommandoControlHost

final class MainDisplayClaimTests: XCTestCase {
    func testARefusalIsAcceptedUntilOtherDisplaysAreThere() {
        var claim = MainDisplayClaim()
        XCTAssertFalse(claim.isSettled(hasPlace: false, among: [1]), "not tried yet")
        claim.tried(succeeded: false, among: [1, 2])
        XCTAssertTrue(claim.isRefused)
        XCTAssertTrue(claim.isSettled(hasPlace: false, among: [2, 1]))
        XCTAssertFalse(claim.isSettled(hasPlace: false, among: [1]))
        claim.tried(succeeded: false, among: [1])
        XCTAssertTrue(claim.isSettled(hasPlace: false, among: [1]))
    }

    func testLosingThePlaceLaterIsWorthAnotherAttempt() {
        var claim = MainDisplayClaim()
        claim.tried(succeeded: true, among: [1])
        XCTAssertFalse(claim.isRefused)
        XCTAssertTrue(claim.isSettled(hasPlace: true, among: [1]))
        XCTAssertFalse(claim.isSettled(hasPlace: false, among: [1]))
    }
}
