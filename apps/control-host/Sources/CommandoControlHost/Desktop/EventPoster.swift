import AppKit
import CommandoControlProtocol
import CoreGraphics

/// Hands input to macOS: to the whole Mac as if it came from hardware, or in sandbox mode only to
/// the allowed processes.
@MainActor
final class EventPoster {
    private let sandbox: Set<pid_t>?
    private let source: CGEventSource?
    private var clickNumber: Int64 = 0
    /// Sandbox only: the window under the pointer. It keeps the rest of a drag, and its process
    /// gets what is typed.
    private var target: (pid: pid_t, window: Int64, origin: CGPoint)?
    private var dragging = false

    init(sandbox: Set<pid_t>?) {
        self.sandbox = sandbox
        source = CGEventSource(stateID: .hidSystemState)
        // By default macOS ignores the Mac's own keyboard and mouse for a quarter of a second
        // after every injected event, which would lock out somebody sitting at it.
        source?.localEventsSuppressionInterval = 0
    }

    func post(_ events: [InputEvent]) { for event in events { post(event) } }

    private func post(_ event: InputEvent) {
        switch event {
        case .mouse(let kind, let point, let button, let clicks, let delta, let flags):
            postMouse(kind, at: point, button: button, clicks: clicks, delta: delta, flags: flags)
        case .scroll(let dx, let dy, let phase, let point, let flags):
            postScroll(dx: dx, dy: dy, phase, at: point, flags: flags)
        case .key(let code, let down, let flags, let isRepeat):
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
            event.flags = flags
            event.setIntegerValueField(.keyboardEventAutorepeat, value: isRepeat ? 1 : 0)
            send(event)
        case .modifier(let code, let flags):
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) else { return }
            event.type = .flagsChanged
            event.flags = flags
            send(event)
        case .text(let text):
            typeCharacters(text)
        case .media(let key, let down, let isRepeat):
            postMedia(key, down: down, isRepeat: isRepeat)
        }
    }

    // MARK: Mouse

    private func postMouse(_ kind: InputEvent.MouseKind, at point: CGPoint, button: PointerEvent.Button, clicks: Int, delta: CGVector, flags: CGEventFlags) {
        let type: CGEventType
        let mouseButton: CGMouseButton
        switch button {
        case .left:
            mouseButton = .left
            type = switch kind { case .move: .mouseMoved; case .drag: .leftMouseDragged; case .down: .leftMouseDown; case .up: .leftMouseUp }
        case .right:
            mouseButton = .right
            type = switch kind { case .move: .mouseMoved; case .drag: .rightMouseDragged; case .down: .rightMouseDown; case .up: .rightMouseUp }
        case .middle:
            mouseButton = .center
            type = switch kind { case .move: .mouseMoved; case .drag: .otherMouseDragged; case .down: .otherMouseDown; case .up: .otherMouseUp }
        }
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: mouseButton) else { return }
        if kind == .down { clickNumber += 1 }
        event.flags = flags
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        event.setIntegerValueField(.mouseEventNumber, value: clickNumber)
        event.setDoubleValueField(.mouseEventPressure, value: kind == .down || kind == .drag ? 1 : 0)
        // Games and 3D views read movement, not position.
        event.setIntegerValueField(.mouseEventDeltaX, value: Int64(delta.dx.rounded()))
        event.setIntegerValueField(.mouseEventDeltaY, value: Int64(delta.dy.rounded()))
        if sandbox != nil {
            aim(event, at: point, again: !dragging)
            dragging = kind == .down || kind == .drag
        }
        send(event)
    }

    private func postScroll(dx: Int32, dy: Int32, _ phase: InputEvent.ScrollPhase, at point: CGPoint, flags: CGEventFlags) {
        guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { return }
        event.location = point
        event.flags = flags
        event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        // NSEvent.Phase values for the gesture, CGMomentumScrollPhase values for the momentum:
        // with these, scroll views rubber-band and pages swipe as they do under a trackpad.
        let (gesture, momentum): (Int64, Int64) = switch phase {
        case .began: (1, 0)
        case .changed: (2, 0)
        case .ended: (4, 0)
        case .momentumBegan: (0, 1)
        case .momentumChanged: (0, 2)
        case .momentumEnded: (0, 3)
        }
        event.setIntegerValueField(.scrollWheelEventScrollPhase, value: gesture)
        event.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentum)
        if sandbox != nil { aim(event, at: point, again: true) }
        send(event)
    }

    // MARK: Keyboard

    /// Characters go out on a key event that carries them. The code is Space, which no app gives
    /// another meaning.
    func typeCharacters(_ text: String) {
        let units = Array(text.utf16)
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: 49, keyDown: down) else { continue }
            event.flags = KeyMapping.base
            event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            send(event)
        }
    }

    func press(_ code: UInt16, flags: CGEventFlags) {
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
            event.flags = flags
            send(event)
        }
    }

    private func postMedia(_ key: MediaKey, down: Bool, isRepeat: Bool) {
        // Volume, brightness and playback belong to the whole Mac.
        guard sandbox == nil else { return }
        let state = down ? 0xa : 0xb
        let event = NSEvent.otherEvent(
            with: .systemDefined, location: .zero, modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(state) << 8),
            timestamp: 0, windowNumber: 0, context: nil, subtype: 8,
            data1: Int(key.rawValue) << 16 | state << 8 | (isRepeat ? 1 : 0), data2: -1
        )
        event?.cgEvent?.post(tap: .cghidEventTap)
    }

    // MARK: Sending

    private func send(_ event: CGEvent) {
        guard let sandbox else { event.post(tap: .cghidEventTap); return }
        guard let pid = target?.pid ?? sandbox.sorted().first else { return }
        event.postToPid(pid)
    }

    /// The number of the event's window, which AppKit goes by.
    private static let windowNumber = CGEventField(rawValue: 51)!
    private static let setWindowLocation = PrivateSymbols.find("CGEventSetWindowLocation", as: (@convention(c) (CGEvent, CGPoint) -> Void).self)

    /// An event for a single process skips the WindowServer, which normally adds the window it is
    /// for and where in that window it is, so that is done here.
    private func aim(_ event: CGEvent, at point: CGPoint, again: Bool) {
        if again, let found = window(at: point) { target = found }
        guard let target else { return }
        for field in [Self.windowNumber, .mouseEventWindowUnderMousePointer, .mouseEventWindowUnderMousePointerThatCanHandleThisEvent] {
            event.setIntegerValueField(field, value: target.window)
        }
        Self.setWindowLocation?(event, CGPoint(x: point.x - target.origin.x, y: point.y - target.origin.y))
    }

    private func window(at point: CGPoint) -> (pid: pid_t, window: Int64, origin: CGPoint)? {
        guard let sandbox, let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
        for window in windows {
            guard let pid = window[kCGWindowOwnerPID as String] as? pid_t, sandbox.contains(pid),
                  let bounds = (window[kCGWindowBounds as String] as? NSDictionary).flatMap({ CGRect(dictionaryRepresentation: $0) }),
                  bounds.contains(point), let number = window[kCGWindowNumber as String] as? Int64 else { continue }
            return (pid, number, bounds.origin)
        }
        return nil
    }
}
