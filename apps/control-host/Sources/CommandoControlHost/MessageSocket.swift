import Foundation
import Network

/// A WebSocket, dialled or accepted. Callbacks run on `queue`; everything else may be called from
/// any thread. What is sent first arrives first, text and binary alike.
final class MessageSocket: @unchecked Sendable {
    /// Set all of these before `start`.
    var onOpen: (() -> Void)?
    var onText: ((String) -> Void)?
    /// Once, with the peer's close code, or nil when the connection failed or just ended.
    var onClose: ((Int?) -> Void)?

    private let connection: NWConnection
    private let queue: DispatchQueue
    private var isClosed = false

    /// The options shared with `LoopbackServer`.
    static func parameters(headers: [String: String] = [:]) -> NWParameters {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        tcp.connectionTimeout = 5
        let parameters = NWParameters(tls: nil, tcp: tcp)
        let webSocket = NWProtocolWebSocket.Options()
        webSocket.autoReplyPing = true
        webSocket.setAdditionalHeaders(headers.map { ($0.key, $0.value) })
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        return parameters
    }

    convenience init(url: URL, headers: [String: String]) {
        self.init(NWConnection(to: .url(url), using: Self.parameters(headers: headers)))
    }

    init(_ connection: NWConnection) {
        self.connection = connection
        queue = DispatchQueue(label: "dev.commando.control-host.socket", qos: .userInteractive)
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready: onOpen?(); receive()
            // Waiting means refused or unreachable. The owner decides when to try again.
            case .failed, .waiting, .cancelled: finish(nil)
            default: break
            }
        }
        connection.start(queue: queue)
    }

    /// `completion` runs once the bytes are handed to the network stack.
    func send(_ text: String, completion: (() -> Void)? = nil) {
        send(Data(text.utf8), opcode: .text, completion: completion)
    }

    func send(_ data: Data, completion: (() -> Void)? = nil) {
        send(data, opcode: .binary, completion: completion)
    }

    private func send(_ data: Data, opcode: NWProtocolWebSocket.Opcode, completion: (() -> Void)?) {
        let context = NWConnection.ContentContext(identifier: "message", metadata: [NWProtocolWebSocket.Metadata(opcode: opcode)])
        connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in completion?() })
    }

    /// Says goodbye, then hangs up. `onClose` still runs.
    func close(_ code: Int, reason: String = "") {
        let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
        metadata.closeCode = code >= 4000 ? .privateCode(UInt16(code)) : .protocolCode(.normalClosure)
        let context = NWConnection.ContentContext(identifier: "close", metadata: [metadata])
        connection.send(content: Data(reason.utf8), contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] _ in
            // Gives the close frame time to leave; cancelling at once may drop it.
            guard let self else { return }
            queue.asyncAfter(deadline: .now() + 0.2) { self.finish(nil) }
        })
    }

    private func receive() {
        connection.receiveMessage { [weak self] content, context, _, error in
            guard let self, !isClosed else { return }
            if error != nil { return finish(nil) }
            let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            switch metadata?.opcode {
            case .text: if let content { onText?(String(decoding: content, as: UTF8.self)) }
            case .close: return finish(metadata.map { Self.number($0.closeCode) })
            case nil: return finish(nil)
            default: break
            }
            receive()
        }
    }

    private func finish(_ code: Int?) {
        guard !isClosed else { return }
        isClosed = true
        connection.cancel()
        onClose?(code)
        onOpen = nil; onText = nil; onClose = nil
    }

    private static func number(_ code: NWProtocolWebSocket.CloseCode) -> Int {
        switch code {
        case .protocolCode(let defined): Int(defined.rawValue)
        case .applicationCode(let code), .privateCode(let code): Int(code)
        @unknown default: 1000
        }
    }
}
