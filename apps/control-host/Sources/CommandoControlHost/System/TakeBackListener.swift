import AppKit

/// Someone sits down at a Mac with blacked-out displays and wants it back: Esc or a click, three
/// times in a row, on the Mac's own keyboard, mouse or trackpad. Clicks count wherever the pointer
/// is, and are what remains while an app keeps the keyboard to itself for a password (secure
/// input). This only listens, so whatever is in front gets the events as always.
@MainActor
final class TakeBackListener {
    private let onThree: () -> Void
    private var presses = TakeBackPresses()
    private var tap: CFMachPort?

    init(onThree: @escaping () -> Void) { self.onThree = onThree }

    /// Returns whether they will be noticed. Also call it again now and then: macOS turns off a
    /// listener that was slow to answer once.
    func listen() -> Bool {
        if let tap {
            if !CGEvent.tapIsEnabled(tap: tap) { CGEvent.tapEnable(tap: tap, enable: true) }
            if CGEvent.tapIsEnabled(tap: tap) { return true }
            stop()
        }
        guard AXIsProcessTrusted(), let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
            eventsOfInterest: CGEventMask(1 << CGEventType.keyDown.rawValue | 1 << CGEventType.leftMouseDown.rawValue),
            callback: { _, type, event, context in
                if let context, let press = TakeBackPresses.Press(type, event) {
                    let listener = Unmanaged<TakeBackListener>.fromOpaque(context).takeUnretainedValue()
                    MainActor.assumeIsolated { listener.received(press) }
                }
                return Unmanaged.passUnretained(event)
            },
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else { return false }
        presses = TakeBackPresses()
        CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
        self.tap = tap
        return CGEvent.tapIsEnabled(tap: tap)
    }

    func stop() {
        guard let tap else { return }
        CGEvent.tapEnable(tap: tap, enable: false)
        CFMachPortInvalidate(tap)
        self.tap = nil
    }

    private func received(_ press: TakeBackPresses.Press) {
        if presses.isThird(press, at: ProcessInfo.processInfo.systemUptime) { onThree() }
    }
}

/// Counts presses of Esc and clicks in a row.
struct TakeBackPresses {
    struct Press {
        enum Kind { case escape, click, otherKey }
        var kind: Kind
        /// The process that made the event; 0 when it came from a keyboard, mouse or trackpad.
        var sender: Int64 = 0
        var isRepeat = false
    }
    static let interval: TimeInterval = 2

    private var times: [TimeInterval] = []

    /// Whether this completes three within two seconds.
    mutating func isThird(_ press: Press, at now: TimeInterval) -> Bool {
        // What the viewer types and clicks arrives here too, and must neither count nor get in between.
        guard press.sender == 0, !press.isRepeat else { return false }
        guard press.kind != .otherKey else { times = []; return false }
        times = times.filter { now - $0 <= Self.interval } + [now]
        guard times.count >= 3 else { return false }
        times = []
        return true
    }
}

extension TakeBackPresses.Press {
    /// Nil for events of other types, such as the word that the listener was turned off.
    init?(_ type: CGEventType, _ event: CGEvent) {
        let kind: Kind
        switch type {
        case .keyDown: kind = event.getIntegerValueField(.keyboardEventKeycode) == 53 ? .escape : .otherKey
        case .leftMouseDown: kind = .click
        default: return nil
        }
        self.init(
            kind: kind, sender: event.getIntegerValueField(.eventSourceUnixProcessID),
            isRepeat: type == .keyDown && event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        )
    }
}
