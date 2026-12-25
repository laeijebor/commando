import CommandoControlProtocol
import Foundation

/// The permanent connection to the daemon: tells it how the helper is doing and hears about
/// viewers. Reconnects by itself for as long as the helper runs.
@MainActor
final class ControlLink {
    enum Command: Equatable {
        case open(session: String, deviceName: String)
        case requestPermission(PermissionMonitor.Kind)
        case quit
    }
    struct Status: Codable, Equatable {
        struct Granted: Codable, Equatable { var screenRecording: Bool; var accessibility: Bool }
        var type = "status"
        var version: String
        var pid: Int32
        var permissions: Granted
        var session: Bool
    }

    var onCommand: ((Command) -> Void)?
    /// When the daemon was last reachable, or the helper started.
    private(set) var lastConnected = Date()
    private(set) var isConnected = false

    private let options: HostOptions
    private var socket: MessageSocket?
    private var failures = 0
    private var status: Status?

    init(options: HostOptions) { self.options = options }

    func connect() {
        guard socket == nil else { return }
        guard let socket = makeSocket(session: nil) else { return retry() }
        self.socket = socket
        socket.onOpen = { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.opened() } }
        }
        socket.onText = { [weak self] text in
            guard let command = Self.parse(text) else { return }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.onCommand?(command) } }
        }
        socket.onClose = { [weak self] _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.closed() } }
        }
        socket.start()
    }

    /// The socket that carries one viewer. It still has to be started.
    func makeSocket(session: String?) -> MessageSocket? {
        // Read every time: the daemon may have been set up anew since the last connection.
        guard let token = try? String(contentsOfFile: options.tokenFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty else { return nil }
        var url = URLComponents()
        url.scheme = "ws"
        url.host = "127.0.0.1"
        url.port = options.port
        url.path = "/control-host/ws"
        if let session { url.queryItems = [URLQueryItem(name: "session", value: session)] }
        return url.url.map { MessageSocket(url: $0, headers: ["Authorization": "Bearer \(token)"]) }
    }

    /// Sent when something changed, and again after every reconnect.
    func report(_ status: Status) {
        guard status != self.status else { return }
        self.status = status
        sendStatus()
    }

    /// Returns once the daemon has been told the last status. It takes a helper that goes away with
    /// a session for one that left the Mac's windows where they were.
    func flush() async {
        await withCheckedContinuation { continuation in sendStatus { continuation.resume() } }
    }

    private func sendStatus(completion: @escaping () -> Void = {}) {
        guard isConnected, let socket, let status, let data = try? JSONEncoder().encode(status) else { return completion() }
        socket.send(String(decoding: data, as: UTF8.self), completion: completion)
    }

    private func opened() {
        isConnected = true
        failures = 0
        lastConnected = Date()
        sendStatus()
    }

    private func closed() {
        if isConnected { lastConnected = Date() }
        isConnected = false
        socket = nil
        retry()
    }

    private func retry() {
        failures += 1
        let delay = min(0.25 * pow(2, Double(failures - 1)), 5)
        Task {
            try? await Task.sleep(for: .seconds(delay))
            connect()
        }
    }

    /// nil for anything this version does not know.
    nonisolated static func parse(_ text: String) -> Command? {
        struct Message: Decodable { var type: String; var session: String?; var deviceName: String?; var kind: String? }
        guard let message = try? JSONDecoder().decode(Message.self, from: Data(text.utf8)) else { return nil }
        switch message.type {
        case "open": return message.session.map { .open(session: $0, deviceName: message.deviceName ?? "A phone") }
        case "request-permission": return message.kind.flatMap(PermissionMonitor.Kind.init).map { .requestPermission($0) }
        case "quit": return .quit
        default: return nil
        }
    }
}
