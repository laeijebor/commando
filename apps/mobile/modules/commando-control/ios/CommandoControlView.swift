import Combine
import CommandoControlKit
import ExpoModulesCore

/// Shows the remote-control screen for as long as React keeps this view mounted.
///
/// The screen is presented full screen rather than added as a child of the React screen, the
/// way React Native's own `Modal` works. UIKit asks only the presented controller about the
/// status bar, the home indicator, which edges defer to the app and pointer lock; as a child it
/// would sit below react-native-screens' controllers, which don't pass those questions on. It
/// also keeps React's touch handler and its back gestures away from the Mac's picture, and lets
/// UIKit resize the screen itself when the device rotates or folds.
///
/// The session belongs to this view, not to a render: only another Mac or other credentials
/// start a new one.
public final class CommandoControlView: ExpoView {
  let onClose = EventDispatcher()
  let onPhase = EventDispatcher()

  var baseURL: URL?
  var headers: [String: String] = [:]
  var hostName: String?
  var accentColor: UIColor?
  var surfaceColor: UIColor?

  private var controller: ControlViewController?
  private var phaseObserver: AnyCancellable?

  func propsChanged() {
    guard let baseURL else { return }
    let endpoint = ControlEndpoint(baseURL: baseURL, headers: headers)
    if let controller, controller.session.endpoint != endpoint {
      close(controller)
    }
    let controller = self.controller ?? open(endpoint)
    controller.title = hostName
    controller.view.tintColor = accentColor
    controller.view.backgroundColor = surfaceColor
    presentIfNeeded()
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    presentIfNeeded()
  }

  /// Presenting takes the React screen out of the window, so only losing the superview means
  /// that React unmounted this view.
  public override func didMoveToSuperview() {
    super.didMoveToSuperview()
    if superview == nil, let controller {
      close(controller)
    }
  }

  private func open(_ endpoint: ControlEndpoint) -> ControlViewController {
    let controller = ControlViewController(session: ControlSession(endpoint: endpoint))
    controller.modalPresentationStyle = .fullScreen
    controller.modalTransitionStyle = .crossDissolve
    controller.overrideUserInterfaceStyle = .dark
    // JavaScript leaves the route, which unmounts this view and dismisses the screen.
    controller.onClose = { [weak self] in self?.onClose() }
    phaseObserver = controller.session.$phase.removeDuplicates().sink { [weak self] phase in
      self?.onPhase(phase.event)
    }
    self.controller = controller
    return controller
  }

  private func presentIfNeeded() {
    guard let controller, controller.presentingViewController == nil, let root = window?.rootViewController else { return }
    var presenter = root
    while let presented = presenter.presentedViewController {
      if presented.isBeingDismissed, let transition = presented.transitionCoordinator {
        // A sheet is on its way out; presenting now would be dropped with it.
        transition.animate(alongsideTransition: nil) { [weak self] _ in self?.presentIfNeeded() }
        return
      }
      presenter = presented
    }
    presenter.present(controller, animated: true)
  }

  private func close(_ controller: ControlViewController) {
    phaseObserver = nil
    self.controller = nil
    controller.session.disconnect()
    controller.presentingViewController?.dismiss(animated: true)
  }
}

private extension ControlPhase {
  /// What `onPhase` hands to JavaScript.
  var event: [String: Any] {
    switch self {
    case .idle: ["phase": "idle"]
    case .connecting: ["phase": "connecting"]
    case .reconnecting(let attempt): ["phase": "reconnecting", "attempt": attempt]
    case .live: ["phase": "live"]
    case .ended: ["phase": "ended"]
    case .failed(let failure): ["phase": "failed", "reason": failure.reason]
    }
  }
}

private extension ControlFailure {
  var reason: String {
    switch self {
    case .disabled: "disabled"
    case .unauthorized: "unauthorized"
    case .hostUnavailable: "hostUnavailable"
    case .takenOver: "takenOver"
    case .endedOnMac: "endedOnMac"
    case .unreachable: "unreachable"
    }
  }
}
