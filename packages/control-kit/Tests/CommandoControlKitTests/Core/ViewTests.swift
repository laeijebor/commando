import UIKit
import XCTest
@testable import CommandoControlKit

@MainActor
final class ViewTests: XCTestCase {
    private var sent: [ClientMessage] = []

    private func makeSession() -> ControlSession {
        let session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://127.0.0.1:1")!, headers: [:]))
        session.debugSink = { [weak self] in self?.sent.append($0) }
        let display = DisplayState(mode: .fit, width: 1000, height: 500, pixelWidth: 2000, pixelHeight: 1000, codec: .hevc, epoch: 1)
        session.display = display
        session.shownDisplay = display
        return session
    }

    func testDebugSinkReplacesTheConnection() {
        let session = makeSession()
        session.connect()
        XCTAssertEqual(session.phase, .idle)
        session.setViewport(Viewport(width: 10, height: 10, scale: 2))
        session.settings.audio = true
        session.tap(.escape)
        XCTAssertEqual(sent.count, 4)
        XCTAssertEqual(sent[0], .viewport(Viewport(width: 10, height: 10, scale: 2)))
    }

    func testPinchFollowsThePointerAndReportsZoom() {
        let session = makeSession()
        let view = ControlDisplayView(session: session)
        view.frame = CGRect(x: 0, y: 0, width: 1000, height: 500)
        view.layoutIfNeeded()
        var zooms: [CGFloat] = []
        view.onZoomChange = { zooms.append($0) }
        session.pointer.move(to: CGPoint(x: 900, y: 450))
        view.pinch(scale: 1, state: .began)
        view.pinch(scale: 3, state: .changed)
        view.pinch(scale: 3, state: .ended)
        XCTAssertEqual(view.zoom, 3)
        XCTAssertEqual(zooms, [3])
        let point = view.viewPoint(for: session.pointer.position)
        XCTAssertTrue(view.bounds.contains(point))
        XCTAssertEqual(view.macPoint(for: point).x, 900, accuracy: 0.001)

        // Moving far away brings the picture along.
        session.pointer.move(to: CGPoint(x: 10, y: 10))
        XCTAssertTrue(view.bounds.contains(view.viewPoint(for: CGPoint(x: 10, y: 10))))
        view.resetZoom(animated: false)
        XCTAssertEqual(view.zoom, 1)
        XCTAssertEqual(view.viewPoint(for: .zero), .zero)
    }

    func testCursorReportsMoveThePointerWithoutSendingAnything() {
        let session = makeSession()
        session.pointer.report(CursorState(x: 40, y: 50, visible: true))
        XCTAssertEqual(session.pointer.position, CGPoint(x: 40, y: 50))
        session.pointer.report(CursorState(x: 41, y: 50, visible: false))
        XCTAssertFalse(session.pointer.isVisible)
        XCTAssertTrue(sent.isEmpty)
        session.pointer.move(to: CGPoint(x: 42, y: 50))
        XCTAssertTrue(session.pointer.isVisible, "Moving brings the pointer back, as on a Mac")
        XCTAssertEqual(sent.count, 1)
    }

    func testDragReleasesTheButtonItPressed() {
        let session = makeSession()
        session.pointer.press()
        session.pointer.move(by: CGPoint(x: 10, y: 0), velocity: CGPoint(x: 100, y: 0))
        session.pointer.release(.right)
        session.pointer.release()
        session.pointer.release()
        let kinds = sent.compactMap { if case .pointer(let event) = $0 { "\(event.kind)-\(event.button?.rawValue ?? "none")" } else { nil } }
        XCTAssertEqual(kinds, ["down-left", "move-left", "up-left"])
    }
}
