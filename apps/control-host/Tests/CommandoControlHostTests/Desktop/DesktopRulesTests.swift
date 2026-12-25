import CommandoControlProtocol
import CoreGraphics
import XCTest
@testable import CommandoControlHost

final class DesktopRulesTests: XCTestCase {
    // MARK: Clipboard

    func testClipboardDoesNotEcho() {
        var gate = ClipboardGate(changeCount: 5)
        XCTAssertFalse(gate.isNews(5))
        gate.wrote(6)
        XCTAssertFalse(gate.isNews(6))
        XCTAssertTrue(gate.isNews(7))
        XCTAssertFalse(gate.isNews(7))
    }

    func testPasswordsAreRecognised() {
        XCTAssertTrue(ClipboardRules.isSecret(["public.utf8-plain-text", "org.nspasteboard.ConcealedType"]))
        XCTAssertFalse(ClipboardRules.isSecret(["public.utf8-plain-text", "public.png"]))
    }

    func testTooLargeImageLeavesTheText() {
        let content = ClipboardContent(text: "hello", image: Data(count: 100))
        XCTAssertEqual(ClipboardRules.trimmed(content, limit: 200).content, content)
        let trimmed = ClipboardRules.trimmed(content, limit: 50)
        XCTAssertTrue(trimmed.isTrimmed)
        XCTAssertEqual(trimmed.content, ClipboardContent(text: "hello"))
        XCTAssertEqual(ClipboardRules.trimmed(content, limit: 2).content, ClipboardContent())
    }

    /// Something slow to deliver keeps the reader busy, and a password is copied meanwhile.
    @MainActor
    func testPasswordCopiedWhileWaitingToReadStaysOnTheMac() async throws {
        final class Slow: NSObject, NSPasteboardItemDataProvider {
            let isAsked = DispatchSemaphore(value: 0), mayDeliver = DispatchSemaphore(value: 0)
            func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {
                isAsked.signal()
                mayDeliver.wait()
                item.setString("slow", forType: type)
            }
        }
        let options = HostOptions(port: .random(in: 100_000...999_999), sandboxPIDs: [])
        let pasteboard = ClipboardSync.pasteboard(options), sync = ClipboardSync(options: options), slow = Slow()
        defer { pasteboard.releaseGlobally() }
        var sent: [ClipboardContent] = [], notices: [String] = []
        sync.onMessage = { message in
            if case .clipboard(let content) = message { sent.append(content) }
            if case .notice(let notice) = message { notices.append(notice.code) }
        }
        func copy(_ text: String, marker: String? = nil) {
            pasteboard.clearContents()
            let item = NSPasteboardItem()
            item.setString(text, forType: .string)
            if let marker { item.setString("", forType: .init(marker)) }
            pasteboard.writeObjects([item])
        }
        func settle() async { for _ in 0..<40 { try? await Task.sleep(for: .milliseconds(10)) } }

        sync.isEnabled = true
        pasteboard.clearContents()
        let promise = NSPasteboardItem()
        promise.setDataProvider(slow, forTypes: [.string])
        pasteboard.writeObjects([promise])
        sync.poll()
        XCTAssertEqual(slow.isAsked.wait(timeout: .now() + 5), .success)
        copy("harmless")
        sync.poll()
        sync.send()
        copy("hunter2", marker: "org.nspasteboard.ConcealedType")
        slow.mayDeliver.signal()
        await settle()
        XCTAssertFalse(sent.contains { $0.text == "hunter2" })
        XCTAssertEqual(notices, ["clipboard.secret"])

        copy("after")
        sync.poll()
        await settle()
        XCTAssertEqual(sent.last?.text, "after")
    }

    /// The same item gets its text and then its marker, which leaves the change count as it was.
    @MainActor
    func testPasswordMarkedJustAfterItWasCopiedStaysOnTheMac() async throws {
        let options = HostOptions(port: .random(in: 100_000...999_999), sandboxPIDs: [])
        let pasteboard = ClipboardSync.pasteboard(options), sync = ClipboardSync(options: options, markerDelay: 0.4)
        defer { pasteboard.releaseGlobally() }
        var sent: [HostMessage] = []
        sync.onMessage = { sent.append($0) }
        sync.isEnabled = true
        pasteboard.clearContents()
        pasteboard.setString("hunter2", forType: .string)
        sync.poll()
        try await Task.sleep(for: .milliseconds(50))
        pasteboard.setString("", forType: .init("org.nspasteboard.ConcealedType"))
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(sent, [])
    }

    // MARK: Apps

    func testDockOrder() {
        let app = { (id: String) in DockApp(bundleId: id, name: id, path: nil) }
        let running = [app("notes"), app(DockApps.finder), app("safari"), DockApp(bundleId: "mail", name: "Mail", path: "/Applications/Mail.app")]
        let ordered = DockApps.ordered(pinned: [app("safari"), app("mail"), app("music")], running: running)
        XCTAssertEqual(ordered.map(\.bundleId), [DockApps.finder, "safari", "mail", "music", "notes"])
        XCTAssertEqual(ordered[2].name, "Mail")
    }

    func testPinnedAppsFromDockPreferences() {
        let entries: [Any] = [
            ["tile-data": ["bundle-identifier": "com.apple.Safari", "file-label": "Safari", "file-data": ["_CFURLString": "file:///Applications/My%20Safari.app/"]]],
            ["tile-type": "spacer-tile"],
            "nonsense",
        ]
        XCTAssertEqual(DockApps.pinned(entries), [DockApp(bundleId: "com.apple.Safari", name: "Safari", path: "/Applications/My Safari.app")])
    }

    // MARK: Focus

    func testTextInputs() {
        XCTAssertTrue(FocusRules.takesText(FocusedElement(role: "AXTextArea"), bundleId: nil))
        XCTAssertTrue(FocusRules.takesText(FocusedElement(role: "AXGroup", isInEditable: true), bundleId: nil))
        XCTAssertFalse(FocusRules.takesText(FocusedElement(role: "AXButton"), bundleId: "com.apple.finder"))
        XCTAssertTrue(FocusRules.takesText(FocusedElement(role: "AXWindow"), bundleId: "com.github.wez.wezterm"))
    }

    func testCaretIsInDisplayPoints() {
        let display = CGRect(x: 1000, y: 0, width: 800, height: 600)
        let caret = CGRect(x: 1100, y: 50, width: 2, height: 20)
        var state = FocusRules.state(FocusedElement(role: "AXTextArea", frame: display, caret: caret), bundleId: "a", display: display)
        XCTAssertEqual(state.caretX, 101)
        XCTAssertEqual(state.caretY, 60)
        // A whole document without a caret, and a field on another display, have no useful point.
        state = FocusRules.state(FocusedElement(role: "AXTextArea", frame: display), bundleId: "a", display: display)
        XCTAssertNil(state.caretX)
        state = FocusRules.state(FocusedElement(role: "AXTextField", frame: CGRect(x: 10, y: 10, width: 100, height: 20)), bundleId: "a", display: display)
        XCTAssertNil(state.caretX)
        XCTAssertTrue(state.isTextInput)
    }

    // MARK: Screenshots

    func testScreenshotNamesDoNotCollide() {
        let folder = URL(fileURLWithPath: "/tmp/shots", isDirectory: true)
        let date = Date(timeIntervalSince1970: 0)
        let first = Screenshots.newFile(in: folder, date: date) { _ in false }
        let second = Screenshots.newFile(in: folder, date: date) { $0 == first }
        XCTAssertTrue(first.lastPathComponent.hasPrefix("Screenshot 19"))
        XCTAssertEqual(second.lastPathComponent, first.deletingPathExtension().lastPathComponent + " (2).png")
    }
}
