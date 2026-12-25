import Foundation
import Network

/// Development only: viewers connect straight to the helper, without a daemon. Every connection is
/// a new viewer. Listens on this Mac's loopback address and only runs in a sandbox (`Arguments`).
final class LoopbackServer {
    private let listener: NWListener

    init(port: Int, onViewer: @escaping @MainActor (MessageSocket) -> Void) throws {
        let parameters = MessageSocket.parameters()
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(integerLiteral: UInt16(port)))
        parameters.allowLocalEndpointReuse = true
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { connection in
            MainActor.assumeIsolated { onViewer(MessageSocket(connection)) }
        }
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready: FileHandle.standardError.write(Data("Serving ws://127.0.0.1:\(port)/\n".utf8))
            case .failed(let error):
                FileHandle.standardError.write(Data("Cannot listen on port \(port): \(error)\n".utf8))
                exit(1)
            default: break
            }
        }
        listener.start(queue: .main)
    }
}
