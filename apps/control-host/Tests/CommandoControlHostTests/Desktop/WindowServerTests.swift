import CoreGraphics
import XCTest
@testable import CommandoControlHost

/// There is no public way to ask this, so a macOS that changed it shows up here.
final class WindowServerTests: XCTestCase {
    func testItKnowsWhereAWindowReallyIs() throws {
        // Stage Manager leaves the menu bar alone, so the public list is right about that one.
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        let bars = list.filter { $0[kCGWindowLayer as String] as? Int32 == CGWindowLevelForKey(.mainMenuWindow) }.compactMap { window -> (CGWindowID, CGRect)? in
            guard let id = window[kCGWindowNumber as String] as? CGWindowID, let bounds = window[kCGWindowBounds as String] as? NSDictionary else { return nil }
            return CGRect(dictionaryRepresentation: bounds).map { (id, $0) }
        }
        guard let (id, bounds) = bars.first(where: { !$0.1.isEmpty }) else { throw XCTSkip("no menu bar") }
        XCTAssertEqual(WindowServer.frame(of: id), bounds)
        XCTAssertNil(WindowServer.frame(of: .max), "no such window")
    }
}
