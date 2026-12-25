import CommandoControlProtocol
import Foundation

/// The life of one Mac session, which may outlive several sockets: a phone that drops and comes
/// back, or another phone taking over. Pure, so every order of events can be tested.
struct SessionMachine: Equatable {
    enum Phase: Equatable {
        /// A socket is there but its viewer has not said hello yet.
        case greeting(until: TimeInterval)
        case live
        /// The viewer dropped. The Mac stays as it is until then.
        case grace(until: TimeInterval)
        case ended
    }
    enum Event: Equatable {
        case attached, hello, bye, endedOnMac, tick
        /// The close code, or nil when the connection just broke.
        case dropped(Int?)
    }
    enum Effect: Equatable {
        /// Close the current socket with this code.
        case close(Int)
        /// First hello: set the Mac up.
        case begin
        /// Hello from a returning or new viewer: send the full state and a keyframe.
        case resume
        /// Stop streaming and let go of input, but leave the Mac as it is.
        case suspend
        /// Put everything back.
        case restore
    }

    static let gracePeriod: TimeInterval = 20
    static let helloTimeout: TimeInterval = 15

    private(set) var phase: Phase = .ended
    private(set) var epoch: UInt16 = 0
    private var hasBegun = false

    /// When `tick` has something to do.
    var deadline: TimeInterval? {
        switch phase {
        case .greeting(let until), .grace(let until): until
        case .live, .ended: nil
        }
    }

    /// Call before announcing a new stream format. 0 is skipped so it can mean "no stream yet".
    mutating func nextEpoch() -> UInt16 {
        epoch = epoch == .max ? 1 : epoch + 1
        return epoch
    }

    mutating func handle(_ event: Event, now: TimeInterval) -> [Effect] {
        switch (event, phase) {
        case (.attached, .live), (.attached, .greeting):
            // The daemon closes the old viewer itself; this covers a helper without one.
            phase = .greeting(until: now + Self.helloTimeout)
            return [.close(ControlProtocol.CloseCode.takenOver), .suspend]
        case (.attached, _):
            phase = .greeting(until: now + Self.helloTimeout)
            return []

        case (.hello, .greeting), (.hello, .live):
            phase = .live
            defer { hasBegun = true }
            return [hasBegun ? .resume : .begin]

        case (.bye, .live), (.bye, .greeting):
            phase = .ended
            return [.restore, .close(1000)]
        case (.endedOnMac, .live), (.endedOnMac, .greeting), (.endedOnMac, .grace):
            phase = .ended
            return [.close(ControlProtocol.CloseCode.endedOnMac), .restore]

        case (.dropped(let code), .live), (.dropped(let code), .greeting):
            let final = code == ControlProtocol.CloseCode.endedOnMac || code == ControlProtocol.CloseCode.disabled
            guard hasBegun, !final else { phase = .ended; return [.restore] }
            phase = .grace(until: now + Self.gracePeriod)
            return [.suspend]

        case (.tick, .greeting(let until)) where now >= until:
            guard hasBegun else { phase = .ended; return [.close(1000), .restore] }
            phase = .grace(until: now + Self.gracePeriod)
            return [.close(1000), .suspend]
        case (.tick, .grace(let until)) where now >= until:
            phase = .ended
            return [.restore]

        default: return []
        }
    }
}
