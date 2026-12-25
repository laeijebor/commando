import Foundation

private enum TypeKey: String, CodingKey { case t }
private struct Box<Value: Codable>: Codable { var v: Value }

private func box<Value: Codable>(_ value: Value, _ encoder: Encoder) throws { try Box(v: value).encode(to: encoder) }
private func unbox<Value: Codable>(_ type: Value.Type, _ decoder: Decoder) throws -> Value { try Box<Value>(from: decoder).v }

/// Structs are flattened next to `t`; bare values (strings, numbers, arrays) go under `v`.
extension ClientMessage: Codable {
    private enum Tag: String, Codable {
        case hello, viewport, settings, pointer, scroll, key, text, releaseAll, ack, keyframe
        case action, app, window, setClipboard, getClipboard, unlock, ping, bye
    }

    public init(from decoder: Decoder) throws {
        switch try decoder.container(keyedBy: TypeKey.self).decode(Tag.self, forKey: .t) {
        case .hello: self = .hello(try ClientHello(from: decoder))
        case .viewport: self = .viewport(try Viewport(from: decoder))
        case .settings: self = .settings(try StreamSettings(from: decoder))
        case .pointer: self = .pointer(try PointerEvent(from: decoder))
        case .scroll: self = .scroll(try ScrollEvent(from: decoder))
        case .key: self = .key(try KeyEvent(from: decoder))
        case .text: self = .text(try unbox(String.self, decoder))
        case .releaseAll: self = .releaseAll
        case .ack: self = .ack(try FrameAck(from: decoder))
        case .keyframe: self = .keyframe
        case .action: self = .action(try unbox(SystemAction.self, decoder))
        case .app: self = .app(try AppRequest(from: decoder))
        case .window: self = .window(try WindowRequest(from: decoder))
        case .setClipboard: self = .setClipboard(try ClipboardContent(from: decoder))
        case .getClipboard: self = .getClipboard
        case .unlock: self = .unlock(try unbox(String.self, decoder))
        case .ping: self = .ping(try unbox(Double.self, decoder))
        case .bye: self = .bye
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: TypeKey.self)
        func tag(_ tag: Tag) throws { try container.encode(tag, forKey: .t) }
        switch self {
        case .hello(let value): try tag(.hello); try value.encode(to: encoder)
        case .viewport(let value): try tag(.viewport); try value.encode(to: encoder)
        case .settings(let value): try tag(.settings); try value.encode(to: encoder)
        case .pointer(let value): try tag(.pointer); try value.encode(to: encoder)
        case .scroll(let value): try tag(.scroll); try value.encode(to: encoder)
        case .key(let value): try tag(.key); try value.encode(to: encoder)
        case .text(let value): try tag(.text); try box(value, encoder)
        case .releaseAll: try tag(.releaseAll)
        case .ack(let value): try tag(.ack); try value.encode(to: encoder)
        case .keyframe: try tag(.keyframe)
        case .action(let value): try tag(.action); try box(value, encoder)
        case .app(let value): try tag(.app); try value.encode(to: encoder)
        case .window(let value): try tag(.window); try value.encode(to: encoder)
        case .setClipboard(let value): try tag(.setClipboard); try value.encode(to: encoder)
        case .getClipboard: try tag(.getClipboard)
        case .unlock(let value): try tag(.unlock); try box(value, encoder)
        case .ping(let value): try tag(.ping); try box(value, encoder)
        case .bye: try tag(.bye)
        }
    }
}

extension HostMessage: Codable {
    private enum Tag: String, Codable { case hello, display, cursor, apps, focus, state, clipboard, notice, pong }

    public init(from decoder: Decoder) throws {
        switch try decoder.container(keyedBy: TypeKey.self).decode(Tag.self, forKey: .t) {
        case .hello: self = .hello(try HostHello(from: decoder))
        case .display: self = .display(try DisplayState(from: decoder))
        case .cursor: self = .cursor(try CursorState(from: decoder))
        case .apps: self = .apps(try unbox([AppInfo].self, decoder))
        case .focus: self = .focus(try FocusState(from: decoder))
        case .state: self = .state(try HostState(from: decoder))
        case .clipboard: self = .clipboard(try ClipboardContent(from: decoder))
        case .notice: self = .notice(try Notice(from: decoder))
        case .pong: self = .pong(try unbox(Double.self, decoder))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: TypeKey.self)
        func tag(_ tag: Tag) throws { try container.encode(tag, forKey: .t) }
        switch self {
        case .hello(let value): try tag(.hello); try value.encode(to: encoder)
        case .display(let value): try tag(.display); try value.encode(to: encoder)
        case .cursor(let value): try tag(.cursor); try value.encode(to: encoder)
        case .apps(let value): try tag(.apps); try box(value, encoder)
        case .focus(let value): try tag(.focus); try value.encode(to: encoder)
        case .state(let value): try tag(.state); try value.encode(to: encoder)
        case .clipboard(let value): try tag(.clipboard); try value.encode(to: encoder)
        case .notice(let value): try tag(.notice); try value.encode(to: encoder)
        case .pong(let value): try tag(.pong); try box(value, encoder)
        }
    }
}

/// JSON text for one WebSocket message. Unknown message types throw, and callers skip them, so an
/// older peer keeps working when a newer one adds messages.
public enum ControlCodec {
    public static func encode<Message: Encodable>(_ message: Message) throws -> String {
        String(decoding: try JSONEncoder().encode(message), as: UTF8.self)
    }
    public static func decode<Message: Decodable>(_ type: Message.Type, from text: String) throws -> Message {
        try JSONDecoder().decode(type, from: Data(text.utf8))
    }
}
