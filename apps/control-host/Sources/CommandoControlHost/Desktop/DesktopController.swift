import CommandoControlProtocol
import CoreGraphics
import Foundation

/// Input, windows, apps, focus and clipboard for one Mac session.
@MainActor
final class DesktopController: DesktopControlling {
    var onMessage: ((HostMessage) -> Void)?
    private let options: HostOptions

    init(options: HostOptions) { self.options = options }

    /// Puts back whatever a helper that crashed mid-session left moved. Call once at launch,
    /// before the first session.
    static func recover(options: HostOptions) async {}

    func start(display: StreamedDisplay, settings: StreamSettings) {}
    func update(display: StreamedDisplay) {}
    func update(settings: StreamSettings) {}
    func handle(_ message: ClientMessage) {}
    func suspend() {}
    func resume() {}
    func stop() async {}
}
