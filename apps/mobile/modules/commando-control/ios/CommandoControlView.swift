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
  var theme = ControlTheme.commando
  /// Show the kit's stand-in Mac. Only debug builds have it.
  var preview = false

  private enum Source: Equatable {
    case mac(ControlEndpoint)
    case preview
  }

  private var controller: ControlViewController?
  /// What JavaScript asked for when `controller` was made.
  private var source: Source?
  private var phaseObserver: AnyCancellable?

  func propsChanged() {
    guard let baseURL else { return }
    let wanted = preview ? Source.preview : .mac(ControlEndpoint(baseURL: baseURL, headers: headers))
    if wanted != source {
      close()
      open(wanted)
    }
    controller?.title = hostName
    if let controller, controller.theme != theme { controller.theme = theme }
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
    if superview == nil { close() }
  }

  private func open(_ source: Source) {
    guard let controller = Self.makeController(for: source) else { return }
    controller.modalPresentationStyle = .fullScreen
    controller.modalTransitionStyle = .crossDissolve
    controller.overrideUserInterfaceStyle = .dark
    // JavaScript leaves the route, which unmounts this view and dismisses the screen.
    controller.onClose = { [weak self] in self?.onClose() }
    phaseObserver = controller.session.$phase.removeDuplicates().sink { [weak self] phase in
      self?.onPhase(phase.event)
    }
    self.controller = controller
    self.source = source
  }

  private static func makeController(for source: Source) -> ControlViewController? {
    switch source {
    case .mac(let endpoint):
      return ControlViewController(session: ControlSession(endpoint: endpoint.withSessionCookie()))
    case .preview:
      #if DEBUG
      return ControlPreviewHost.makeViewController()
      #else
      return nil
      #endif
    }
  }

  private func presentIfNeeded() {
    guard let controller, controller.presentingViewController == nil, let root = window?.rootViewController else { return }
    var presenter = root
    while let presented = presenter.presentedViewController {
      if presented.isBeingDismissed, let transition = presented.transitionCoordinator {
        // A sheet is on its way out; anything presented on it now would leave with it.
        transition.animate(alongsideTransition: nil) { [weak self] _ in self?.presentIfNeeded() }
        return
      }
      presenter = presented
    }
    presenter.present(controller, animated: true)
  }

  private func close() {
    guard let controller else { return }
    phaseObserver = nil
    self.controller = nil
    source = nil
    controller.session.disconnect()
    controller.presentingViewController?.dismiss(animated: true)
  }
}

private extension ControlEndpoint {
  /// React Native's fetch keeps the daemon's session cookie in the shared jar and renews it
  /// there. JavaScript only ever sees the one from a sign-in during this launch, and the kit
  /// uses no jar, so without a token the current cookie is added here.
  func withSessionCookie() -> ControlEndpoint {
    guard headers["Authorization"] == nil,
      let cookies = HTTPCookieStorage.shared.cookies(for: baseURL), !cookies.isEmpty
    else { return self }
    var endpoint = self
    endpoint.headers.merge(HTTPCookie.requestHeaderFields(with: cookies)) { _, current in current }
    return endpoint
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
