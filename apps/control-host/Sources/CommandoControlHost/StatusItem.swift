import AppKit

/// Shows in the menu bar for as long as the Mac is under remote control or not back to how it was, so whoever sits in front
/// of it can see that and stop it.
@MainActor
final class StatusItem: NSObject {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let title = NSMenuItem()
    private let disconnect = NSMenuItem()
    private let onDisconnect: () -> Void

    init(onDisconnect: @escaping () -> Void) {
        self.onDisconnect = onDisconnect
        super.init()
        item.button?.image = NSImage(systemSymbolName: "iphone.gen3.radiowaves.left.and.right", accessibilityDescription: "Remote control")
        title.isEnabled = false
        disconnect.target = self
        disconnect.action = #selector(choseDisconnect)
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.items = [title, .separator(), disconnect]
        item.menu = menu
    }

    enum State { case controlling, waiting, restoring }

    func update(deviceName: String, state: State) {
        title.title = switch state {
        case .controlling: "\(deviceName) is controlling this Mac"
        case .waiting: "Waiting for \(deviceName) to come back"
        case .restoring: "Putting this Mac back"
        }
        disconnect.title = state == .controlling ? "Disconnect" : "End Now"
        disconnect.isHidden = state == .restoring
        item.button?.toolTip = title.title
    }

    func remove() { NSStatusBar.system.removeStatusItem(item) }

    @objc private func choseDisconnect() { onDisconnect() }
}
