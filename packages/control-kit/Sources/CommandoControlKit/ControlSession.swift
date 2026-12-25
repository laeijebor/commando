#if canImport(UIKit)
import Combine
import UIKit
#if canImport(CommandoControlProtocol)
@_exported import CommandoControlProtocol
#endif

/// Where the daemon is and how to prove who we are.
public struct ControlEndpoint: Equatable, Sendable {
    /// The daemon's origin, e.g. `http://studio.tail-1a2b.ts.net:4310`.
    public var baseURL: URL
    /// `Authorization` or `Cookie`, sent on the socket and on file transfers.
    public var headers: [String: String]
    public init(baseURL: URL, headers: [String: String]) { self.baseURL = baseURL; self.headers = headers }
}

public enum ControlFailure: Equatable, Sendable {
    /// Remote control is turned off in Commando's settings on the Mac.
    case disabled
    case unauthorized
    /// The helper app is missing or did not start.
    case hostUnavailable(String)
    case takenOver
    case endedOnMac
    case unreachable(String)
}

public enum ControlPhase: Equatable, Sendable {
    case idle
    case connecting
    /// Dropped, trying again; the last picture stays up.
    case reconnecting(attempt: Int)
    case live
    case failed(ControlFailure)
    case ended
}

/// One remote session: the socket, the stream and everything the Mac reports. The UI observes
/// the published values and calls the methods; it never touches the socket.
@MainActor
public final class ControlSession: ObservableObject {
    public let endpoint: ControlEndpoint
    @Published public internal(set) var phase: ControlPhase = .idle
    @Published public internal(set) var host: HostHello?
    @Published public internal(set) var hostState: HostState?
    @Published public internal(set) var display: DisplayState?
    @Published public internal(set) var apps: [AppInfo] = []
    @Published public internal(set) var focus: FocusState?
    @Published public internal(set) var latency: TimeInterval?
    /// Last clipboard the Mac sent.
    @Published public internal(set) var macClipboard: ClipboardContent?
    public let notices = PassthroughSubject<Notice, Never>()
    /// Icons by bundle id, kept because the Mac sends each once.
    public internal(set) var icons: [String: UIImage] = [:]

    /// Changing any field sends the whole value.
    @Published public var settings: StreamSettings { didSet { if settings != oldValue { settingsChanged() } } }
    /// Modifiers latched on the on-screen keyboard; added to clicks, scrolls and keys.
    @Published public var heldModifiers: Modifiers = []
    public private(set) lazy var pointer = PointerController(session: self)

    public init(endpoint: ControlEndpoint, settings: StreamSettings = StreamSettings()) {
        self.endpoint = endpoint
        self.settings = settings
    }

    public func connect() {}
    /// Leaves on purpose, so the Mac restores itself at once.
    public func disconnect() {}
    public func setViewport(_ viewport: Viewport) {}
    public func send(_ message: ClientMessage) {}
    /// Presses and releases a key with `modifiers` plus the held ones.
    public func tap(_ key: MacKey, modifiers: Modifiers = []) {}
    private func settingsChanged() {}

    // Files go over HTTP to and from the Mac's Downloads folder.
    public struct RemoteFile: Codable, Equatable, Identifiable, Sendable {
        public var id: String { name }
        public var name: String
        public var size: Int
        /// Milliseconds since 1970.
        public var modifiedAt: Double
    }
    /// Returns the name the file got in Downloads.
    public func upload(_ file: URL, name: String, progress: @escaping @MainActor (Double) -> Void) async throws -> String { throw URLError(.unsupportedURL) }
    public func recentFiles() async throws -> [RemoteFile] { [] }
    public func download(_ name: String) async throws -> URL { throw URLError(.unsupportedURL) }
}

/// The pointer, owned by the viewer: it moves at once here and the Mac follows.
@MainActor
public final class PointerController: ObservableObject {
    private unowned let session: ControlSession
    /// Mac points on the streamed display.
    @Published public internal(set) var position: CGPoint = .zero
    @Published public internal(set) var cursor: CursorImage?
    @Published public internal(set) var isVisible = true
    /// 0.25...4; multiplies trackpad movement. Persisted by the UI.
    public var speed: Double = 1

    init(session: ControlSession) { self.session = session }

    /// Relative movement in viewer points; speed and acceleration are applied here.
    public func move(by delta: CGPoint, velocity: CGPoint = .zero) {}
    public func move(to point: CGPoint) {}
    public func click(_ button: PointerEvent.Button = .left, count: Int = 1) {}
    public func press(_ button: PointerEvent.Button = .left) {}
    public func release(_ button: PointerEvent.Button = .left) {}
    public func scroll(by delta: CGPoint, phase: ScrollEvent.Phase) {}
}
#endif
