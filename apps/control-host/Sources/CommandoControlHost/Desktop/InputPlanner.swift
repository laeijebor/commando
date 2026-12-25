import CommandoControlProtocol
import CoreGraphics
import Foundation

/// One event for macOS, before it becomes a CGEvent.
enum InputEvent: Equatable {
    enum MouseKind: Equatable { case move, drag, down, up }
    enum ScrollPhase: Equatable { case began, changed, ended, momentumBegan, momentumChanged, momentumEnded }
    case mouse(MouseKind, at: CGPoint, button: PointerEvent.Button, clicks: Int, delta: CGVector, flags: CGEventFlags)
    case scroll(dx: Int32, dy: Int32, ScrollPhase, at: CGPoint, flags: CGEventFlags)
    case key(UInt16, down: Bool, flags: CGEventFlags, isRepeat: Bool)
    /// A modifier key going down or up; `flags` holds what is held afterwards.
    case modifier(UInt16, flags: CGEventFlags)
    case text(String)
    case media(MediaKey, down: Bool, isRepeat: Bool)
}

/// Turns viewer input into the events a real mouse, trackpad and keyboard would send, and knows
/// everything that is held, so it can all be let go when the viewer disappears.
struct InputPlanner {
    /// The streamed display in global coordinates.
    var bounds: CGRect = .zero

    private(set) var pointer: CGPoint?
    private var buttons: [(button: PointerEvent.Button, clicks: Int)] = []
    /// Pressed keys: the viewer's code and the one it became.
    private var keys: [(code: UInt16, posted: UInt16)] = []
    private var modifierKeys: Set<UInt16> = []
    /// Modifiers pressed here because a shortcut named them without their key going down first.
    private var borrowed: [UInt16] = []
    private var capsLock = false
    private enum Scrolling { case idle, finger, momentum }
    private var scrolling = Scrolling.idle
    private var scrollRest = CGVector.zero
    private var scrollPoint = CGPoint.zero

    var isIdle: Bool { buttons.isEmpty && keys.isEmpty && modifierKeys.isEmpty && scrolling == .idle }

    // MARK: Pointer

    mutating func pointer(_ event: PointerEvent) -> [InputEvent] {
        let point = DesktopGeometry.globalPoint(x: event.x, y: event.y, in: bounds)
        let flags = KeyMapping.flags(event.modifiers, held: modifierKeys)
        let clicks = max(1, event.clicks)
        switch event.kind {
        case .move:
            return [move(to: point, flags: flags)]
        case .down:
            let button = event.button ?? .left
            // Tapping somewhere new: hover effects, menus and tracking areas expect the pointer to
            // arrive before it presses.
            var events = pointer == point ? [] : [move(to: point, flags: flags)]
            if let index = buttons.firstIndex(where: { $0.button == button }) {
                events.append(release(index, at: point, flags: flags))
            }
            buttons.append((button, clicks))
            events.append(.mouse(.down, at: point, button: button, clicks: clicks, delta: .zero, flags: flags))
            return events
        case .up:
            guard let index = buttons.firstIndex(where: { $0.button == event.button ?? .left }) else { return [] }
            var events = pointer == point ? [] : [move(to: point, flags: flags)]
            events.append(release(index, at: point, flags: flags))
            return events
        }
    }

    private mutating func move(to point: CGPoint, flags: CGEventFlags) -> InputEvent {
        let from = pointer ?? point
        pointer = point
        let held = buttons.first
        return .mouse(
            held == nil ? .move : .drag, at: point, button: held?.button ?? .left, clicks: held?.clicks ?? 0,
            delta: CGVector(dx: point.x - from.x, dy: point.y - from.y), flags: flags
        )
    }

    private mutating func release(_ index: Int, at point: CGPoint, flags: CGEventFlags) -> InputEvent {
        let held = buttons.remove(at: index)
        return .mouse(.up, at: point, button: held.button, clicks: held.clicks, delta: .zero, flags: flags)
    }

    // MARK: Scrolling

    mutating func scroll(_ event: ScrollEvent) -> [InputEvent] {
        let point = DesktopGeometry.globalPoint(x: event.x, y: event.y, in: bounds)
        let flags = KeyMapping.flags(event.modifiers, held: modifierKeys)
        var events: [InputEvent] = []
        // A viewer that joined mid-gesture, or a message lost to a reconnect, must not leave a
        // scroll view waiting for a beginning or an end.
        func isMomentum(_ phase: ScrollEvent.Phase) -> Bool { [.momentumBegan, .momentumChanged, .momentumEnded].contains(phase) }
        var phase = event.phase
        switch phase {
        case .began:
            events += endScroll(flags: flags)
        case .changed:
            if scrolling != .finger { events += endScroll(flags: flags); phase = .began }
        case .ended:
            guard scrolling == .finger else { return [] }
        case .momentumBegan:
            events += endScroll(flags: flags)
        case .momentumChanged:
            if scrolling != .momentum { events += endScroll(flags: flags); phase = .momentumBegan }
        case .momentumEnded:
            guard scrolling == .momentum else { return [] }
        }
        // Scrolling goes to the window under the pointer.
        if phase == .began || phase == .momentumBegan, pointer != point { events.append(move(to: point, flags: flags)) }
        if phase == .began { scrollRest = .zero }
        // Whole pixels only; the rest is kept, so slow scrolling is not lost to rounding.
        let total = CGVector(dx: scrollRest.dx + event.dx, dy: scrollRest.dy + event.dy)
        let dx = whole(total.dx), dy = whole(total.dy)
        scrollRest = CGVector(dx: total.dx - Double(dx), dy: total.dy - Double(dy))
        scrollPoint = point
        scrolling = phase == .ended || phase == .momentumEnded ? .idle : isMomentum(phase) ? .momentum : .finger
        let mapped: InputEvent.ScrollPhase = switch phase {
        case .began: .began
        case .changed: .changed
        case .ended: .ended
        case .momentumBegan: .momentumBegan
        case .momentumChanged: .momentumChanged
        case .momentumEnded: .momentumEnded
        }
        events.append(.scroll(dx: dx, dy: dy, mapped, at: point, flags: flags))
        return events
    }

    private func whole(_ value: Double) -> Int32 { Int32(min(max(value, -100_000), 100_000).rounded(.towardZero)) }

    private mutating func endScroll(flags: CGEventFlags) -> [InputEvent] {
        guard scrolling != .idle else { return [] }
        let phase: InputEvent.ScrollPhase = scrolling == .finger ? .ended : .momentumEnded
        scrolling = .idle
        return [.scroll(dx: 0, dy: 0, phase, at: scrollPoint, flags: flags)]
    }

    // MARK: Keys

    mutating func key(_ event: KeyEvent) -> [InputEvent] {
        capsLock = event.modifiers.contains(.capsLock)
        if KeyMapping.modifier(event.code) != nil { return modifierKey(event) }
        if let media = KeyMapping.mediaKey(event.code) { return [.media(media, down: event.down, isRepeat: event.isRepeat)] }
        if event.down {
            var events = matchModifiers(event.modifiers)
            let known = keys.first { $0.code == event.code }
            let posted = known?.posted ?? (event.modifiers.contains(.function) ? KeyMapping.withFunction(event.code) : event.code)
            if known == nil { keys.append((event.code, posted)) }
            events.append(.key(posted, down: true, flags: KeyMapping.flags(forKey: posted, event.modifiers, held: modifierKeys), isRepeat: event.isRepeat))
            return events
        }
        guard let index = keys.firstIndex(where: { $0.code == event.code }) else { return [] }
        let posted = keys.remove(at: index).posted
        let modifiers = event.modifiers.union(heldModifiers)
        var events: [InputEvent] = [.key(posted, down: false, flags: KeyMapping.flags(forKey: posted, modifiers, held: modifierKeys), isRepeat: false)]
        if keys.isEmpty { events += returnBorrowed() }
        return events
    }

    private mutating func modifierKey(_ event: KeyEvent) -> [InputEvent] {
        guard event.down != modifierKeys.contains(event.code) || event.code == MacKey.capsLock.rawValue else {
            // Already down because a shortcut borrowed it; now the viewer really holds it.
            if event.down { borrowed.removeAll { $0 == event.code } }
            return []
        }
        if event.down { modifierKeys.insert(event.code) } else { modifierKeys.remove(event.code) }
        borrowed.removeAll { $0 == event.code }
        return [.modifier(event.code, flags: KeyMapping.flags(heldModifiers.union(event.modifiers.intersection(.capsLock)), held: modifierKeys))]
    }

    private var heldModifiers: Modifiers {
        var held: Modifiers = capsLock ? .capsLock : []
        for code in modifierKeys where code != MacKey.capsLock.rawValue { held.formUnion(KeyMapping.modifier(code) ?? []) }
        return held
    }

    /// Presses the modifiers a shortcut names and lets go of those it does not. On-screen
    /// keyboards latch a modifier without ever sending its key, and the app switcher, for one,
    /// only closes when it sees ⌘ come up.
    private mutating func matchModifiers(_ wanted: Modifiers) -> [InputEvent] {
        var events: [InputEvent] = []
        for (modifier, code) in KeyMapping.pressable {
            let down = modifierKeys.filter { KeyMapping.modifier($0) == modifier }
            if wanted.contains(modifier), down.isEmpty {
                modifierKeys.insert(code)
                borrowed.append(code)
                events.append(.modifier(code, flags: KeyMapping.flags(heldModifiers, held: modifierKeys)))
            } else if !wanted.contains(modifier) {
                for code in down.sorted() { events += letGo(ofModifier: code) }
            }
        }
        return events
    }

    private mutating func returnBorrowed() -> [InputEvent] {
        borrowed.reversed().flatMap { letGo(ofModifier: $0) }
    }

    private mutating func letGo(ofModifier code: UInt16) -> [InputEvent] {
        modifierKeys.remove(code)
        borrowed.removeAll { $0 == code }
        return [.modifier(code, flags: KeyMapping.flags(heldModifiers, held: modifierKeys))]
    }

    // MARK: Text

    /// Text becomes characters rather than keys, so it does not depend on the Mac's keyboard
    /// layout. Return and Tab stay keys: apps act on the key, not on the character.
    mutating func text(_ text: String) -> [InputEvent] {
        var events: [InputEvent] = []
        for piece in TextChunker.pieces(text) {
            switch piece {
            case .characters(let characters): events.append(.text(characters))
            case .key(let code):
                events.append(.key(code, down: true, flags: KeyMapping.flags(forKey: code, []), isRepeat: false))
                events.append(.key(code, down: false, flags: KeyMapping.flags(forKey: code, []), isRepeat: false))
            }
        }
        return events
    }

    // MARK: Letting go

    mutating func releaseAll() -> [InputEvent] {
        var events: [InputEvent] = []
        let flags = KeyMapping.flags(heldModifiers, held: modifierKeys)
        while !buttons.isEmpty { events.append(release(0, at: pointer ?? bounds.origin, flags: flags)) }
        events += endScroll(flags: flags)
        for key in keys.reversed() {
            events.append(.key(key.posted, down: false, flags: KeyMapping.flags(forKey: key.posted, heldModifiers, held: modifierKeys), isRepeat: false))
        }
        keys = []
        capsLock = false
        // Plain modifiers last, so releasing a key never turns ⌘Q into Q.
        for code in modifierKeys.sorted() { events += letGo(ofModifier: code) }
        return events
    }
}

enum TextChunker {
    enum Piece: Equatable { case characters(String), key(UInt16) }

    /// CGEvent silently drops everything past this many UTF-16 units.
    static let limit = 20

    static func pieces(_ text: String) -> [Piece] {
        var pieces: [Piece] = [], chunk = "", size = 0
        func flush() {
            if !chunk.isEmpty { pieces.append(.characters(chunk)) }
            chunk = ""; size = 0
        }
        for character in text {
            switch character {
            case "\n", "\r", "\r\n": flush(); pieces.append(.key(MacKey.return.rawValue)); continue
            case "\t": flush(); pieces.append(.key(MacKey.tab.rawValue)); continue
            case "\u{8}", "\u{7f}": flush(); pieces.append(.key(MacKey.delete.rawValue)); continue
            default: break
            }
            // Never split an emoji: its halves would arrive as separate characters.
            let units = String(character).utf16.count
            if size + units > limit { flush() }
            if units <= limit { chunk.append(character); size += units; continue }
            for scalar in character.unicodeScalars {
                let width = UTF16.width(scalar)
                if size + width > limit { flush() }
                chunk.unicodeScalars.append(scalar); size += width
            }
        }
        flush()
        return pieces
    }
}
