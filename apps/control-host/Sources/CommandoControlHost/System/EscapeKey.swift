import AppKit

/// Esc, pressed three times on the Mac's own keyboard: the way out for someone who sits down at a
/// Mac with blacked-out displays. It only listens, so the app in front gets the keys as always.
@MainActor
final class EscapeKey {
    private let onThree: () -> Void
    private var presses = EscapePresses()
    private var tap: CFMachPort?

    init(onThree: @escaping () -> Void) { self.onThree = onThree }

    /// Returns whether the key will be heard. Also call it again now and then: macOS turns off a
    /// listener that was slow to answer once.
    func listen() -> Bool {
        if let tap {
            if !CGEvent.tapIsEnabled(tap: tap) { CGEvent.tapEnable(tap: tap, enable: true) }
            if CGEvent.tapIsEnabled(tap: tap) { return true }
            stop()
        }
        guard AXIsProcessTrusted(), let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
            eventsOfInterest: CGEventMask(1 << CGEventType.keyDown.rawValue),
            callback: { _, type, event, context in
                if type == .keyDown, let context {
                    let key = Unmanaged<EscapeKey>.fromOpaque(context).takeUnretainedValue()
                    MainActor.assumeIsolated { key.pressed(event) }
                }
                return Unmanaged.passUnretained(event)
            },
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else { return false }
        presses = EscapePresses()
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

    private func pressed(_ event: CGEvent) {
        if presses.isThird(EscapePresses.Key(event), at: ProcessInfo.processInfo.systemUptime) { onThree() }
    }
}

/// Counts Esc presses in a row.
struct EscapePresses {
    struct Key {
        var code: Int64
        /// The process that made the event; 0 when it came from a keyboard.
        var sender: Int64
        var isRepeat: Bool
    }
    static let interval: TimeInterval = 2
    private static let escape: Int64 = 53

    private var times: [TimeInterval] = []

    /// Whether this completes three presses within two seconds.
    mutating func isThird(_ key: Key, at now: TimeInterval) -> Bool {
        // What the viewer types arrives here too, and must neither count nor get in between.
        guard key.sender == 0, !key.isRepeat else { return false }
        guard key.code == Self.escape else { times = []; return false }
        times = times.filter { now - $0 <= Self.interval } + [now]
        guard times.count >= 3 else { return false }
        times = []
        return true
    }
}

extension EscapePresses.Key {
    init(_ event: CGEvent) {
        self.init(
            code: event.getIntegerValueField(.keyboardEventKeycode),
            sender: event.getIntegerValueField(.eventSourceUnixProcessID),
            isRepeat: event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        )
    }
}
