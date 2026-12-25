import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Why a socket ended, and what that means for the session.
enum SocketClosure: Equatable, Sendable {
    /// The other side sent a close frame.
    case closed(code: Int, reason: String)
    /// The daemon answered the handshake with an HTTP error.
    case refused(status: Int)
    /// The network went away, or the peer stopped answering.
    case lost(String)

    enum Outcome: Equatable {
        case fail(ControlFailure)
        /// Worth another try. `ifGivingUp` is the failure to show when the tries run out.
        case retry(ifGivingUp: ControlFailure)
    }

    var outcome: Outcome {
        switch self {
        case .closed(let code, let reason):
            switch code {
            case ControlProtocol.CloseCode.disabled: return .fail(.disabled)
            case ControlProtocol.CloseCode.takenOver: return .fail(.takenOver)
            case ControlProtocol.CloseCode.endedOnMac: return .fail(.endedOnMac)
            case ControlProtocol.CloseCode.hostUnavailable:
                return .fail(.hostUnavailable(reason.isEmpty ? "The Commando Control helper on the Mac did not start." : reason))
            case ControlProtocol.CloseCode.hostFailed:
                return .retry(ifGivingUp: .hostUnavailable(reason.isEmpty ? "The Commando Control helper on the Mac stopped." : reason))
            default:
                return .retry(ifGivingUp: .unreachable(reason.isEmpty ? "The Mac closed the connection." : reason))
            }
        case .refused(let status):
            switch status {
            case 401, 403: return .fail(.unauthorized)
            case 404, 426: return .fail(.unreachable("Commando on this Mac is too old for remote control. Update it and try again."))
            default: return .retry(ifGivingUp: .unreachable("The Mac answered with an error (\(status))."))
            }
        case .lost(let message):
            return .retry(ifGivingUp: .unreachable(message))
        }
    }
}

/// How long to wait before each new try, and when to stop trying.
struct ReconnectPolicy: Equatable, Sendable {
    /// Tries in a row before a connection that never worked is reported as failed.
    var firstConnectionTries = 4
    /// How long a session that was live keeps trying. The Mac restores itself after 20 s, but a new
    /// session on the same screen is still what someone walking out of a tunnel wants.
    var resumeWindow: TimeInterval = 120

    func delay(attempt: Int) -> TimeInterval {
        min(5, 0.4 * pow(1.8, Double(max(0, attempt - 1))))
    }

    /// `attempt` counts from 1; `elapsed` is the time since the connection was last live.
    func shouldRetry(attempt: Int, wasLive: Bool, elapsed: TimeInterval) -> Bool {
        wasLive ? elapsed < resumeWindow : attempt < firstConnectionTries
    }
}
