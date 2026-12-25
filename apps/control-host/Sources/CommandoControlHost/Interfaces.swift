import CommandoControlProtocol
import CoreGraphics
import Foundation

/// The display being streamed, in macOS global coordinates (origin at the main display's top left).
struct StreamedDisplay: Equatable, Sendable {
    var id: CGDirectDisplayID
    var mode: DisplayMode
    var bounds: CGRect
}

struct HostOptions: Equatable, Sendable {
    var port = 4310
    var tokenFile = ""
    /// Development and tests: touch only these processes' windows, send input to them instead of
    /// the whole Mac, and leave the main display, Dock, volume and curtain alone.
    var sandboxPIDs: Set<pid_t>?
    var isSandboxed: Bool { sandboxPIDs != nil }
}

/// Everything a session does to the Mac apart from streaming it: input, windows, apps, focus and
/// clipboard. `HostSession` owns one per viewer session.
@MainActor
protocol DesktopControlling: AnyObject {
    /// Apps, focus, clipboard, state and notices for the viewer.
    var onMessage: ((HostMessage) -> Void)? { get set }
    func start(display: StreamedDisplay, settings: StreamSettings)
    /// The streamed display changed size, position or identity; staged windows follow it.
    func update(display: StreamedDisplay)
    /// After a switch from `fit` to `mirror`: returns once the windows have left the virtual display,
    /// which must exist until then.
    func finishSwitching() async
    func update(settings: StreamSettings)
    /// Input, app, window, action, clipboard and unlock messages. Others are ignored.
    func handle(_ message: ClientMessage)
    /// The viewer dropped: let go of all input, but keep windows where they are for a reconnect.
    func suspend()
    /// A viewer (re)attached: send the full state again, icons included.
    func resume()
    /// Notes where every window is. Call right before a virtual display is made: once it is the main
    /// one, macOS may already have moved them.
    func noteWindows() async
    /// The session is over: let go of all input and show the Dock again, without waiting for
    /// anything. `stop()` follows, maybe seconds later, and nothing starts again in between.
    func prepareToStop()
    /// Put every window and anything else changed back. Safe to call twice.
    func stop() async
    /// Puts back the windows macOS itself moved since `noteWindows()`. Call once the virtual display
    /// is gone for good, whether the session goes on or is over.
    func putBackStrays() async
}
