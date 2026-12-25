import XCTest
@testable import CommandoControl

final class PairingTests: XCTestCase {
    private let code = String(repeating: "aB3_", count: 8)

    func testReadsTheLinkTheMacShows() throws {
        let link = try XCTUnwrap(PairingLink("commando://pair?v=1&c=\(code)&n=Leo%27s+Studio&u=http%3A%2F%2Fstudio.tail-1a2b.ts.net%3A4310&u=http%3A%2F%2F100.64.0.7%3A4310"))
        XCTAssertEqual(link.code, code)
        XCTAssertEqual(link.name, "Leo's Studio")
        XCTAssertEqual(link.origins.map(\.absoluteString), ["http://studio.tail-1a2b.ts.net:4310", "http://100.64.0.7:4310"])
    }

    func testRefusesOtherLinks() {
        let origin = "http%3A%2F%2F100.64.0.7%3A4310"
        XCTAssertNil(PairingLink("https://example.com"))
        XCTAssertNil(PairingLink("commando://open?v=1&c=\(code)&u=\(origin)"))
        XCTAssertNil(PairingLink("commando://pair?v=2&c=\(code)&u=\(origin)"), "unknown version")
        XCTAssertNil(PairingLink("commando://pair?v=1&c=short&u=\(origin)"), "malformed code")
        XCTAssertNil(PairingLink("commando://pair?v=1&c=\(code)"), "no address")
        XCTAssertNil(PairingLink("commando://pair?v=1&c=\(code)&u=http%3A%2F%2Fevil.example%2Fsteal"), "not a bare origin")
        XCTAssertNil(PairingLink("commando://pair?v=1&c=\(code)&u=file%3A%2F%2F%2Fetc"), "not http")
    }

    func testCompletesTypedAddresses() {
        XCTAssertEqual(daemonOrigin(" studio.tail-1a2b.ts.net ")?.absoluteString, "http://studio.tail-1a2b.ts.net:4310")
        XCTAssertEqual(daemonOrigin("100.64.0.7:5000/path")?.absoluteString, "http://100.64.0.7:5000")
        XCTAssertEqual(daemonOrigin("https://mac.example")?.absoluteString, "https://mac.example")
        XCTAssertNil(daemonOrigin("ftp://mac"))
        XCTAssertNil(daemonOrigin(""))
    }
}
