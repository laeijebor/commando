#if canImport(UIKit)
import UIKit
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// Bluetooth and USB keyboards. The view controller forwards its presses here.
@MainActor
public final class HardwareKeyboard {
    private let session: ControlSession
    private var state = KeyboardState()
    private var repeater: Timer?

    /// The Mac's defaults, in seconds.
    static let repeatDelay: TimeInterval = 0.5
    static let repeatInterval: TimeInterval = 1.0 / 30

    private var observer: NSObjectProtocol?

    public init(session: ControlSession) {
        self.session = session
        // Releases that happen while another app has the keyboard never arrive here.
        observer = NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.cancel() }
        }
    }

    deinit {
        observer.map(NotificationCenter.default.removeObserver)
        repeater?.invalidate()
    }

    /// Returns the presses it did not use, for `super`.
    public func began(_ presses: Set<UIPress>) -> Set<UIPress> {
        handle(presses) { key, capsLock in
            guard let event = state.press(key, capsLock: capsLock) else { return }
            send(event)
            // A modifier joins the repeats of the key already held.
            if key.modifier == nil { startRepeating(key) }
        }
    }

    public func ended(_ presses: Set<UIPress>) -> Set<UIPress> {
        handle(presses) { key, capsLock in
            guard let event = state.release(key, capsLock: capsLock) else { return }
            send(event)
            if repeating == key { stopRepeating() }
        }
    }

    /// Lets go of every key, e.g. when iOS takes over for one of its own shortcuts.
    public func cancel() {
        stopRepeating()
        for event in state.releaseAll() { send(event) }
    }

    private var repeating: MacKey?

    private func handle(_ presses: Set<UIPress>, _ body: (MacKey, Bool) -> Void) -> Set<UIPress> {
        var unused: Set<UIPress> = []
        for press in presses.sorted(by: { $0.timestamp < $1.timestamp }) {
            guard let key = press.key, let macKey = MacKey(key.keyCode) else { unused.insert(press); continue }
            body(macKey, key.modifierFlags.contains(.alphaShift))
        }
        return unused
    }

    private func send(_ event: KeyEvent) {
        session.hardwareModifiers = state.modifiers
        // Modifiers latched on the on-screen keyboard also apply to a hardware key.
        var event = event
        event.modifiers.formUnion(session.heldModifiers)
        session.send(.key(event))
    }

    /// iOS reports a held key once; the Mac expects repeats from whoever owns the keyboard.
    private func startRepeating(_ key: MacKey) {
        stopRepeating()
        repeating = key
        let timer = Timer(fire: Date().addingTimeInterval(Self.repeatDelay), interval: Self.repeatInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                guard self.session.acceptsInput, let event = self.state.repeated(key) else { return self.stopRepeating() }
                self.send(event)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        repeater = timer
    }

    private func stopRepeating() {
        repeater?.invalidate()
        repeater = nil
        repeating = nil
    }
}

/// Which keys are down, and the events that keep the Mac in step.
struct KeyboardState {
    private var down: [MacKey] = []
    private var capsLock = false

    var modifiers: Modifiers {
        var value = down.reduce(into: Modifiers()) { if let modifier = $1.modifier, modifier != .capsLock { $0.insert(modifier) } }
        if capsLock { value.insert(.capsLock) }
        return value
    }

    /// Nil when the key is already down.
    mutating func press(_ key: MacKey, capsLock: Bool = false) -> KeyEvent? {
        guard !down.contains(key) else { return nil }
        self.capsLock = capsLock
        down.append(key)
        return KeyEvent(code: key.rawValue, down: true, modifiers: modifiers)
    }

    mutating func release(_ key: MacKey, capsLock: Bool = false) -> KeyEvent? {
        guard let index = down.firstIndex(of: key) else { return nil }
        self.capsLock = capsLock
        down.remove(at: index)
        return KeyEvent(code: key.rawValue, down: false, modifiers: modifiers)
    }

    func repeated(_ key: MacKey) -> KeyEvent? {
        down.contains(key) ? KeyEvent(code: key.rawValue, down: true, modifiers: modifiers, isRepeat: true) : nil
    }

    /// Ordinary keys first, so a shortcut does not turn into plain typing.
    mutating func releaseAll() -> [KeyEvent] {
        let keys = down.filter { $0.modifier == nil } + down.filter { $0.modifier != nil }
        let caps = capsLock
        return keys.compactMap { release($0, capsLock: caps) }
    }
}
#endif
