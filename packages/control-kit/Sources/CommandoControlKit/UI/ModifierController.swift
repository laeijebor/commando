import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// The on-screen modifier keys. Hold one while pressing something else, tap it to keep it for the
/// next key or click, or double-tap to keep it until it is tapped again. To the Mac a kept
/// modifier is simply held down, so ⌘ then Tab opens the app switcher like on a real keyboard.
final class ModifierController {
    enum State: Equatable {
        case off
        /// A finger is on it.
        case held
        /// Applies to the next key or click.
        case latched
        case locked
    }

    /// Sends a key to the Mac.
    var send: (KeyEvent) -> Void = { _ in }
    var onChange: () -> Void = {}

    static let doubleTap: TimeInterval = 0.35
    /// Longer than this without using it is a change of mind, not a tap.
    static let longestTap: TimeInterval = 0.6

    private struct Entry {
        var state: State = .off
        /// The physical key the Mac saw, left or right.
        var key: MacKey
        var pressedAt: TimeInterval = 0
        var tappedAt: TimeInterval = -.infinity
        /// What releasing leads to when nothing else was pressed meanwhile.
        var afterTap: State = .latched
        var used = false
        /// A finger is on it, whatever `state` it returns to.
        var isDown = false
    }

    private var entries: [Int: Entry] = [:]
    private(set) var capsLock = false

    /// Everything in effect, caps lock included: what key events carry.
    var active: Modifiers {
        capsLock ? held.union(.capsLock) : held
    }

    /// Everything in effect except caps lock, which does not change clicks.
    var held: Modifiers {
        entries.reduce(into: Modifiers()) { if $1.value.state != .off { $0.insert(Modifiers(rawValue: $1.key)) } }
    }

    /// Kept for just the next key or click.
    var latched: Modifiers {
        entries.reduce(into: Modifiers()) { if $1.value.state == .latched { $0.insert(Modifiers(rawValue: $1.key)) } }
    }

    func state(of modifier: Modifiers) -> State {
        if modifier == .capsLock { return capsLock ? .locked : .off }
        return entries[modifier.rawValue]?.state ?? .off
    }

    func press(_ key: MacKey, at time: TimeInterval) {
        guard let modifier = key.modifier else { return }
        if modifier == .capsLock {
            capsLock.toggle()
            send(KeyEvent(code: key.rawValue, down: capsLock, modifiers: active))
            onChange()
            return
        }
        var entry = entries[modifier.rawValue] ?? Entry(key: key)
        switch entry.state {
        case .off, .held: entry.afterTap = .latched
        case .latched: entry.afterTap = time - entry.tappedAt < Self.doubleTap ? .locked : .off
        case .locked: entry.afterTap = .off
        }
        let wasOff = entry.state == .off
        if wasOff { entry.key = key }
        entry.state = .held
        entry.pressedAt = time
        entry.used = false
        entry.isDown = true
        entries[modifier.rawValue] = entry
        if wasOff { report(entry.key, down: true) }
        onChange()
    }

    func release(_ key: MacKey, at time: TimeInterval) {
        guard let modifier = key.modifier, modifier != .capsLock, var entry = entries[modifier.rawValue], entry.isDown else { return }
        entry.isDown = false
        let tapped = !entry.used && time - entry.pressedAt < Self.longestTap
        entry.state = tapped ? entry.afterTap : .off
        entry.tappedAt = time
        entries[modifier.rawValue] = entry
        if entry.state == .off { report(entry.key, down: false) }
        onChange()
    }

    /// A key or click is using the modifiers now: fingers holding one no longer count as tapping it.
    func use() {
        for index in entries.keys where entries[index]?.isDown == true { entries[index]?.used = true }
    }

    /// The key or click is over: modifiers kept for just one of them go.
    func consume() {
        var changed = false
        for (index, entry) in entries where entry.state == .latched {
            entries[index]?.state = .off
            report(entry.key, down: false)
            changed = true
        }
        if changed { onChange() }
    }

    /// Lets go of everything, e.g. when the keyboard leaves the screen.
    func releaseAll() {
        let wasActive = !active.isEmpty
        for (index, entry) in entries where entry.state != .off {
            entries[index]?.state = .off
            entries[index]?.isDown = false
            report(entry.key, down: false)
        }
        if capsLock {
            capsLock = false
            send(KeyEvent(code: MacKey.capsLock.rawValue, down: false, modifiers: active))
        }
        if wasActive { onChange() }
    }

    private func report(_ key: MacKey, down: Bool) {
        // Pressing and releasing the globe key alone opens the emoji picker or switches languages,
        // so fn only travels as a flag on other keys.
        guard key != .function else { return }
        send(KeyEvent(code: key.rawValue, down: down, modifiers: active))
    }
}
