import CommandoControlKit
import UIKit

/// Puts the kit's screen over the app. UIKit presents it directly because SwiftUI's covers keep
/// status bar, home indicator and edge-gesture preferences of an embedded controller to themselves.
@MainActor
enum ControlPresenter {
    static func connect(to mac: Mac) {
        connect(to: mac.endpoint, name: mac.name)
    }

    static func connect(to endpoint: ControlEndpoint, name: String) {
        let controller = ControlViewController(session: ControlSession(endpoint: endpoint))
        controller.title = name
        present(controller) { controller.session.disconnect() }
    }

    static func present(_ controller: ControlViewController, onClose: @escaping () -> Void = {}) {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let root = scenes.compactMap(\.keyWindow).first?.rootViewController else { return }
        controller.modalPresentationStyle = .fullScreen
        controller.modalTransitionStyle = .crossDissolve
        controller.onClose = { [weak root] in
            onClose()
            root?.dismiss(animated: true)
        }
        root.present(controller, animated: true)
    }
}
