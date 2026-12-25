import CoreGraphics
import XCTest
@testable import CommandoControlKit

final class DisplayTransformTests: XCTestCase {
    private func duoLaptop() -> DisplayTransform {
        // The top half of an iPhone Duo at 90 degrees, and the display the Mac makes for it.
        var transform = DisplayTransform(display: CGSize(width: 1426, height: 714), view: CGSize(width: 951, height: 475.5))
        transform.displayPixelWidth = 2852
        transform.screenScale = 3
        return transform
    }

    private func assertEqual(_ a: CGPoint, _ b: CGPoint, accuracy: CGFloat = 0.0001, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(a.x, b.x, accuracy: accuracy, file: file, line: line)
        XCTAssertEqual(a.y, b.y, accuracy: accuracy, file: file, line: line)
    }

    func testOneToOnePixelsStaySharp() {
        let transform = duoLaptop()
        XCTAssertEqual(transform.scale, 2.0 / 3, accuracy: 1e-9)
        XCTAssertEqual((transform.frame.minX * 3).rounded(), transform.frame.minX * 3, accuracy: 1e-9)
        XCTAssertEqual((transform.frame.minY * 3).rounded(), transform.frame.minY * 3, accuracy: 1e-9)
    }

    func testAspectFitCentres() {
        var transform = DisplayTransform(display: CGSize(width: 2560, height: 1440), view: CGSize(width: 400, height: 800))
        transform.screenScale = 2
        XCTAssertEqual(transform.frame, CGRect(x: 0, y: 287.5, width: 400, height: 225))
        assertEqual(transform.macPoint(CGPoint(x: 200, y: 400)), CGPoint(x: 1280, y: 720))
    }

    func testMappingIsExactBothWaysAtAnyZoom() {
        var transform = duoLaptop()
        for zoom in [1.0, 1.7, 3.3, 5] {
            transform.setZoom(zoom, around: CGPoint(x: 700, y: 100))
            for point in [CGPoint(x: 0, y: 0), CGPoint(x: 713.25, y: 300), CGPoint(x: 1425, y: 713)] {
                assertEqual(transform.macPoint(transform.viewPoint(point)), point)
            }
        }
    }

    func testZoomKeepsTheAnchorUnderTheFingers() {
        var transform = duoLaptop()
        let anchor = CGPoint(x: 500, y: 250), before = transform.macPoint(anchor)
        transform.setZoom(2.5, around: anchor)
        assertEqual(transform.macPoint(anchor), before, accuracy: 0.5)
        XCTAssertEqual(transform.zoom, 2.5)
        transform.setZoom(40, around: anchor)
        XCTAssertEqual(transform.zoom, 5)
        transform.setZoom(0.2, around: anchor)
        XCTAssertEqual(transform.zoom, 1)
    }

    func testPanningStopsAtTheEdges() {
        var transform = DisplayTransform(display: CGSize(width: 1000, height: 500), view: CGSize(width: 1000, height: 500))
        transform.setZoom(2, around: CGPoint(x: 500, y: 250))
        transform.pan(by: CGPoint(x: 5000, y: 5000))
        assertEqual(transform.frame.origin, .zero)
        transform.pan(by: CGPoint(x: -5000, y: -5000))
        assertEqual(transform.viewPoint(CGPoint(x: 1000, y: 500)), CGPoint(x: 1000, y: 500))
        transform.reset()
        XCTAssertEqual(transform.frame, CGRect(x: 0, y: 0, width: 1000, height: 500))
    }

    func testRevealMovesAsLittleAsNeeded() {
        var transform = DisplayTransform(display: CGSize(width: 1000, height: 500), view: CGSize(width: 1000, height: 500))
        XCTAssertFalse(transform.reveal(CGPoint(x: 5, y: 5), margin: 50), "Everything is visible at zoom 1")
        transform.setZoom(4, around: CGPoint(x: 500, y: 250))
        XCTAssertFalse(transform.reveal(CGPoint(x: 500, y: 250), margin: 50))
        XCTAssertTrue(transform.reveal(CGPoint(x: 700, y: 250), margin: 50))
        assertEqual(transform.viewPoint(CGPoint(x: 700, y: 250)), CGPoint(x: 950, y: 250))
        transform.reveal(CGPoint(x: 0, y: 0), margin: 50)
        assertEqual(transform.viewPoint(.zero), .zero)
    }

    func testEmptySizesAreHarmless() {
        var transform = DisplayTransform(display: .zero, view: .zero)
        transform.setZoom(3, around: .zero)
        transform.pan(by: CGPoint(x: 10, y: 10))
        XCTAssertFalse(transform.isValid)
        XCTAssertEqual(transform.zoom, 1)
        XCTAssertTrue(transform.frame.minX.isFinite)
    }
}
