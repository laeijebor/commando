import AppKit
import Foundation
import WebKit

enum DesktopWindowRole: Equatable, Sendable {
    case workspace
    case webPane(id: String)
    /// The pane tiles panel, popped out of the workspace into its own window.
    case tiles

    var webPaneId: String? {
        guard case let .webPane(id) = self else { return nil }
        return id
    }

    func applicationURL(baseURL: URL) -> URL {
        let windowItems: [URLQueryItem]
        switch self {
        case .workspace:
            return baseURL
        case let .webPane(id):
            windowItems = [
                URLQueryItem(name: "commandoWindow", value: "web-pane"),
                URLQueryItem(name: "webPaneId", value: id),
            ]
        case .tiles:
            windowItems = [URLQueryItem(name: "commandoWindow", value: "tiles")]
        }
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            return baseURL
        }
        var items = components.queryItems ?? []
        items.removeAll { $0.name == "commandoWindow" || $0.name == "webPaneId" }
        items.append(contentsOf: windowItems)
        components.queryItems = items
        return components.url ?? baseURL
    }
}

enum NativeWindowProtocol {
    static let protocolName = "commando.native-window"
    static let handlerName = "commandoNativeWindow"
    static let clipboardHandlerName = "commandoNativeClipboard"
    static let version = 1
    static let maxClipboardText = 65_536

    static func isWebPaneId(_ value: String) -> Bool {
        guard value.count == 10, value.hasPrefix("w-") else { return false }
        return value.dropFirst(2).allSatisfy { $0.isHexDigit }
    }
}

@MainActor
protocol DesktopWindowCommandHandling: AnyObject {
    func openWebPaneWindow(webPaneId: String)
    func focusWebPaneWindow(webPaneId: String)
    func reattachWebPaneWindow(webPaneId: String)
    func openTilesWindow()
    func showTilesWindow()
    func reattachTilesWindow()
    func zoomIn()
    func zoomOut()
    func actualSize()
}

@MainActor
final class NativeWindowBridge {
    weak var commandHandler: (any DesktopWindowCommandHandling)?
    private let pasteboard: NSPasteboard
    private var clipboardWriteAuthorizedUntil = Date.distantPast

    init(
        commandHandler: (any DesktopWindowCommandHandling)? = nil,
        pasteboard: NSPasteboard = .general
    ) {
        self.commandHandler = commandHandler
        self.pasteboard = pasteboard
    }

    func authorizeClipboardWrite() {
        clipboardWriteAuthorizedUntil = Date().addingTimeInterval(20)
    }

    func receive(body: Any) {
        guard let dictionary = body as? [String: Any],
              dictionary["protocol"] as? String == NativeWindowProtocol.protocolName,
              (dictionary["version"] as? NSNumber)?.intValue == NativeWindowProtocol.version,
              let type = dictionary["type"] as? String,
              let payload = dictionary["payload"] as? [String: Any]
        else {
            return
        }

        switch type {
        case "clipboard.write-text":
            guard let text = payload["text"] as? String,
                  !text.isEmpty,
                  text.utf16.count <= NativeWindowProtocol.maxClipboardText,
                  Date() <= clipboardWriteAuthorizedUntil
            else {
                return
            }
            clipboardWriteAuthorizedUntil = .distantPast
            pasteboard.clearContents()
            pasteboard.setString(text, forType: .string)
        case "web-pane.open":
            guard let webPaneId = validWebPaneId(payload) else { return }
            commandHandler?.openWebPaneWindow(webPaneId: webPaneId)
        case "web-pane.focus":
            guard let webPaneId = validWebPaneId(payload) else { return }
            commandHandler?.focusWebPaneWindow(webPaneId: webPaneId)
        case "web-pane.reattach":
            guard let webPaneId = validWebPaneId(payload) else { return }
            commandHandler?.reattachWebPaneWindow(webPaneId: webPaneId)
        case "tiles.open":
            commandHandler?.openTilesWindow()
        case "tiles.show":
            commandHandler?.showTilesWindow()
        case "tiles.reattach":
            commandHandler?.reattachTilesWindow()
        default:
            return
        }
    }

    private func validWebPaneId(_ payload: [String: Any]) -> String? {
        guard let webPaneId = payload["webPaneId"] as? String,
              NativeWindowProtocol.isWebPaneId(webPaneId)
        else {
            return nil
        }
        return webPaneId
    }
}

@MainActor
final class NativeWindowScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var bridge: NativeWindowBridge?
    private let admission: WebContentAdmission

    init(bridge: NativeWindowBridge, admission: WebContentAdmission) {
        self.bridge = bridge
        self.admission = admission
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let origin = message.frameInfo.securityOrigin
        guard admission.allowsBridgeMessage(
            isMainFrame: message.frameInfo.isMainFrame,
            scheme: origin.protocol,
            host: origin.host,
            port: origin.port
        ) else {
            return
        }
        bridge?.receive(body: message.body)
    }
}
