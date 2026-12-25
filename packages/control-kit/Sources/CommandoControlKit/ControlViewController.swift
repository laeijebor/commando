#if canImport(UIKit)
import UIKit

/// The whole remote-control screen. Hosts present it full screen, or embed it as a child.
@MainActor
public final class ControlViewController: UIViewController {
    public let session: ControlSession
    /// The user closed the session; the owner removes the screen.
    public var onClose: (() -> Void)?

    public init(session: ControlSession) { self.session = session; super.init(nibName: nil, bundle: nil) }
    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }
}
#endif
