import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// One WebSocket to the daemon. Callbacks arrive in order on `queue`, never on the main thread, so
/// video keeps flowing while the interface is busy. A closed socket is thrown away, not reused.
final class ControlSocket: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    let queue = DispatchQueue(label: "commando.control.socket", qos: .userInteractive)
    /// Encoding and sending; separate from `queue` so a large incoming frame never delays input.
    private let outbox = DispatchQueue(label: "commando.control.outbox", qos: .userInteractive)

    private let onOpen: @Sendable () -> Void
    private let onText: @Sendable (String) -> Void
    private let onData: @Sendable (Data) -> Void
    private let onClose: @Sendable (SocketClosure) -> Void

    private var session: URLSession!
    private var task: URLSessionWebSocketTask!
    private var isClosed = false // on `queue`
    // On `outbox`.
    private var unsent = 0
    private var waitingMove: PointerEvent?

    /// A 5K keyframe is a few megabytes; a clipboard image can be more.
    private static let maximumMessageSize = 64 << 20
    /// With this many messages still in the socket, only the newest pointer position matters.
    private static let busyThreshold = 6

    init(
        endpoint: ControlEndpoint,
        onOpen: @escaping @Sendable () -> Void,
        onText: @escaping @Sendable (String) -> Void,
        onData: @escaping @Sendable (Data) -> Void,
        onClose: @escaping @Sendable (SocketClosure) -> Void
    ) {
        self.onOpen = onOpen; self.onText = onText; self.onData = onData; self.onClose = onClose
        super.init()
        let configuration = URLSessionConfiguration.ephemeral
        // The endpoint's Cookie header must win over anything a cookie jar would add.
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.timeoutIntervalForRequest = 30
        configuration.networkServiceType = .responsiveData
        let callbacks = OperationQueue()
        callbacks.underlyingQueue = queue
        callbacks.maxConcurrentOperationCount = 1
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: callbacks)
        task = session.webSocketTask(with: endpoint.request(path: "/ws/control", socket: true))
        task.maximumMessageSize = Self.maximumMessageSize
    }

    func open() {
        task.resume()
        receive()
    }

    func send(_ message: ClientMessage) {
        outbox.async { [self] in
            if case .pointer(let event) = message, event.kind == .move, unsent >= Self.busyThreshold {
                waitingMove = event
                return
            }
            flushWaitingMove()
            write(message)
        }
    }

    /// Closes for good, after `last` has been written if there is one.
    func close(sending last: ClientMessage? = nil, done: (@Sendable () -> Void)? = nil) {
        queue.async { [self] in
            isClosed = true
            var finished = false // on `queue`
            let finish: @Sendable () -> Void = { [self] in
                queue.async { [self] in
                    guard !finished else { return }
                    finished = true
                    task.cancel(with: .normalClosure, reason: nil)
                    session.finishTasksAndInvalidate()
                    done?()
                }
            }
            guard let last, let text = try? ControlCodec.encode(last) else { return finish() }
            outbox.async { [self] in task.send(.string(text)) { _ in finish() } }
            // On a dead network the message is never written.
            queue.asyncAfter(deadline: .now() + 2, execute: finish)
        }
    }

    private func write(_ message: ClientMessage) {
        guard let text = try? ControlCodec.encode(message) else { return }
        unsent += 1
        task.send(.string(text)) { [weak self] _ in
            // A failed send also ends the receive loop, which reports it.
            guard let self else { return }
            self.outbox.async {
                self.unsent -= 1
                if self.unsent < Self.busyThreshold { self.flushWaitingMove() }
            }
        }
    }

    private func flushWaitingMove() {
        guard let move = waitingMove else { return }
        waitingMove = nil
        write(.pointer(move))
    }

    private func receive() {
        task.receive { [weak self] result in
            guard let self, !self.isClosed else { return }
            switch result {
            case .success(.data(let data)): self.onData(data)
            case .success(.string(let text)): self.onText(text)
            case .success: break
            case .failure:
                // The delegate follows with the close code or the error behind it.
                return
            }
            self.receive()
        }
    }

    private func ended(_ closure: SocketClosure) {
        guard !isClosed else { return }
        isClosed = true
        session.invalidateAndCancel()
        onClose(closure)
    }

    /// The peer stopped answering; report it as lost without waiting for TCP to notice.
    func abandon(_ message: String) {
        queue.async { [self] in ended(.lost(message)) }
    }

    // MARK: URLSessionWebSocketDelegate, on `queue`

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        if !isClosed { onOpen() }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        ended(.closed(code: closeCode.rawValue, reason: reason.map { String(decoding: $0, as: UTF8.self) } ?? ""))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let response = task.response as? HTTPURLResponse, response.statusCode != 101 {
            ended(.refused(status: response.statusCode))
        } else {
            ended(.lost(error?.localizedDescription ?? "The connection to the Mac ended."))
        }
    }
}

extension ControlEndpoint {
    /// A request to the daemon with the endpoint's credentials. `query` values are escaped here.
    func request(path: String, query: [URLQueryItem] = [], socket: Bool = false) -> URLRequest {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        let prefix = components.percentEncodedPath
        components.percentEncodedPath = (prefix.hasSuffix("/") ? String(prefix.dropLast()) : prefix) + path
        components.queryItems = query.isEmpty ? nil : query
        // URLComponents leaves "+" alone, and servers read it as a space.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        if socket { components.scheme = components.scheme == "https" || components.scheme == "wss" ? "wss" : "ws" }
        var request = URLRequest(url: components.url ?? baseURL)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        return request
    }
}
