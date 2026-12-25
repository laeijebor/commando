#if DEBUG && canImport(UIKit)
import Combine
import UIKit

/// A Mac that isn't there: a drawn desktop, a few apps and answers to what the screen asks for,
/// so the interface can be built, tested and photographed without a connection. Debug builds only.
@MainActor
public final class ControlPreviewHost {
    public enum State: String, CaseIterable, Sendable {
        case live, connecting, reconnecting, locked, needsScreenRecording, needsAccessibility, takenOver, unreachable, disabled
    }

    private unowned let session: ControlSession
    private let log: (ClientMessage) -> Void
    private var viewport = Viewport(width: 669, height: 393, scale: 3)
    private var state: State
    private var heartbeat: AnyCancellable?

    /// `log` sees every message the Mac would have got.
    public static func makeSession(state: State = .live, log: @escaping (ClientMessage) -> Void = { _ in }) -> ControlSession {
        let session = ControlSession(endpoint: ControlEndpoint(baseURL: URL(string: "http://preview.invalid:4310")!, headers: [:]))
        let host = ControlPreviewHost(session: session, state: state, log: log)
        // The session keeps its host alive through this closure.
        session.debugSink = { host.receive($0) }
        host.begin()
        return session
    }

    /// The whole screen. It keeps its own settings, apart from the app's.
    public static func makeViewController(theme: ControlTheme = .commando, state: State = .live, log: @escaping (ClientMessage) -> Void = { _ in }) -> ControlViewController {
        let defaults = UserDefaults(suiteName: "CommandoControl.preview") ?? .standard
        let controller = ControlViewController(session: makeSession(state: state, log: log), preferences: ControlPreferences(defaults: defaults))
        controller.theme = theme
        controller.title = "Studio"
        return controller
    }

    private init(session: ControlSession, state: State, log: @escaping (ClientMessage) -> Void) {
        self.session = session
        self.state = state
        self.log = log
    }

    // MARK: - Pretending

    private func begin() {
        let permissions = Permissions(screenRecording: state != .needsScreenRecording, accessibility: state != .needsAccessibility)
        session.host = HostHello(hostName: "Studio", systemVersion: "26.7.3", permissions: permissions, displays: [
            DisplayInfo(id: 1, name: "Built-in Display", width: 1728, height: 1117, isMain: true),
            DisplayInfo(id: 2, name: "Studio Display", width: 2560, height: 1440, isMain: false),
        ])
        session.hostState = HostState(locked: state == .locked, secureInput: false, curtain: false, macMuted: false, permissions: permissions)
        for (id, symbol, top, bottom) in Self.icons { session.icons[id] = Self.icon(symbol, top, bottom) }
        session.apps = Self.apps(active: "dev.preview.editor")
        session.phase = switch state {
        case .connecting: .connecting
        case .reconnecting: .reconnecting(attempt: 2)
        case .takenOver: .failed(.takenOver)
        case .unreachable: .failed(.unreachable(""))
        case .disabled: .failed(.disabled)
        default: .live
        }
        session.pointer.cursor = Self.cursor
        heartbeat = Timer.publish(every: 1, on: .main, in: .common).autoconnect().sink { [weak self] _ in
            guard let self, session.phase == .live else { return }
            session.latency = Double.random(in: 0.006...0.015) + (Int.random(in: 0..<14) == 0 ? 0.05 : 0)
            session.statistics = StreamStatistics(framesPerSecond: 60, bitsPerSecond: 6_400_000, decodeTime: 0.004)
        }
    }

    private func receive(_ message: ClientMessage) {
        log(message)
        switch message {
        case let .viewport(next):
            viewport = next
            show()
        case .settings:
            show()
        case let .app(request) where request.verb == .activate || request.verb == .launch:
            session.apps = Self.apps(active: request.bundleId ?? "")
        case .getClipboard:
            session.macClipboard = ClipboardContent(text: "ssh studio.tail-1a2b.ts.net")
        case .unlock:
            session.hostState?.locked = false
        case let .window(request) where request.verb == .fill:
            session.apps = Self.apps(active: "dev.preview.editor", oversized: false)
        default:
            break
        }
    }

    private func show() {
        guard ![.connecting, .needsScreenRecording, .takenOver, .unreachable, .disabled].contains(state) else { return }
        let geometry = DisplayGeometry.fit(viewport, textSize: session.settings.textSize)
        let size = CGSize(width: geometry.width, height: geometry.height)
        let first = session.display == nil
        let display = DisplayState(mode: .fit, width: size.width, height: size.height, pixelWidth: geometry.pixelWidth, pixelHeight: geometry.pixelHeight, codec: .hevc, epoch: (session.display?.epoch ?? 0) &+ 1)
        guard let picture = PreviewDesktop.draw(size).cgImage else { return }
        session.showPreview(picture, display: display)
        if first { session.pointer.position = CGPoint(x: size.width * 0.62, y: size.height * 0.44) }
        session.focus = FocusState(bundleId: "dev.preview.editor", windowTitle: "KeyboardEngine.swift", isTextInput: true, caretX: size.width * 0.5, caretY: size.height * 0.5)
    }

    // MARK: - Apps

    private static let icons: [(String, String, UInt32, UInt32)] = [
        ("dev.preview.editor", "chevron.left.forwardslash.chevron.right", 0x6E5BFF, 0x3A2BB5), ("dev.preview.browser", "safari.fill", 0x4FC3FF, 0x1668D9),
        ("dev.preview.terminal", "terminal.fill", 0x4A4A55, 0x17171C), ("dev.preview.messages", "message.fill", 0x7BF08B, 0x1FB53A),
        ("dev.preview.notes", "note.text", 0xFFE27A, 0xE8A820), ("dev.preview.music", "music.note", 0xFF7A8A, 0xE0244C),
        ("dev.preview.mail", "envelope.fill", 0x6FC5FF, 0x1C74F0), ("dev.preview.calendar", "calendar", 0xFF9A7A, 0xE24B32),
    ]

    private static func apps(active: String, oversized: Bool = false) -> [AppInfo] {
        let names = ["Editor", "Browser", "Terminal", "Messages", "Notes", "Music", "Mail", "Calendar"]
        let titles = [["KeyboardEngine.swift", "ControlLayout.swift"], ["Tailscale", "Apple Developer"], ["zsh"], ["Messages"], ["Ideas"], ["Music"], [], []]
        return icons.enumerated().map { index, icon in
            AppInfo(bundleId: icon.0, name: names[index], running: index < 6, active: icon.0 == active, windows: titles[index].enumerated().map { place, title in
                WindowInfo(id: UInt32(index * 10 + place + 1), title: title, focused: place == 0, minimized: false, oversized: oversized && place == 0)
            })
        }
    }

    private static func icon(_ symbol: String, _ top: UInt32, _ bottom: UInt32) -> UIImage {
        let side: CGFloat = 64
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { context in
            let tile = CGRect(x: 0, y: 0, width: side, height: side).insetBy(dx: 4, dy: 4)
            UIBezierPath(roundedRect: tile, cornerRadius: 13).addClip()
            PreviewDesktop.gradient(context.cgContext, [UIColor(controlHex: top), UIColor(controlHex: bottom)], in: tile)
            let glyph = UIImage(systemName: symbol, withConfiguration: ControlFont.symbol(26, .semibold))?.withTintColor(.white, renderingMode: .alwaysOriginal)
            if let glyph { glyph.draw(at: CGPoint(x: tile.midX - glyph.size.width / 2, y: tile.midY - glyph.size.height / 2)) }
        }
    }

    private static let cursor: CursorImage = {
        let size = CGSize(width: 18, height: 24)
        let png = UIGraphicsImageRenderer(size: size).pngData { _ in
            let arrow = UIBezierPath()
            for (index, point) in [(2, 1), (2, 18), (6, 14.4), (8.8, 20.8), (11.6, 19.6), (8.9, 13.4), (14.2, 13.4)].enumerated() {
                let point = CGPoint(x: point.0, y: point.1)
                index == 0 ? arrow.move(to: point) : arrow.addLine(to: point)
            }
            arrow.close()
            UIColor.black.setFill()
            arrow.fill()
            UIColor.white.setStroke()
            arrow.lineWidth = 1.3
            arrow.lineJoinStyle = .round
            arrow.stroke()
        }
        return CursorImage(id: "arrow", png: png, width: size.width, height: size.height, hotX: 2, hotY: 1)
    }()
}

/// A code editor filling the display, as the helper would arrange a real window.
private enum PreviewDesktop {
    static func gradient(_ context: CGContext, _ colours: [UIColor], in rect: CGRect) {
        guard let gradient = CGGradient(colorsSpace: nil, colors: colours.map(\.cgColor) as CFArray, locations: nil) else { return }
        context.drawLinearGradient(gradient, start: CGPoint(x: rect.minX, y: rect.minY), end: CGPoint(x: rect.minX, y: rect.maxY), options: [])
    }

    private static func text(_ string: String, _ point: CGPoint, _ font: UIFont, _ colour: UInt32) {
        NSAttributedString(string: string, attributes: [.font: font, .foregroundColor: UIColor(controlHex: colour)]).draw(at: point)
    }

    private static func fill(_ rect: CGRect, _ colour: UInt32, radius: CGFloat = 0) {
        UIColor(controlHex: colour).setFill()
        UIBezierPath(roundedRect: rect, cornerRadius: radius).fill()
    }

    static func draw(_ size: CGSize) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        format.opaque = true
        return UIGraphicsImageRenderer(size: size, format: format).image { _ in
            let ui = UIFont.systemFont(ofSize: 13), strong = UIFont.systemFont(ofSize: 13, weight: .semibold), code = UIFont.monospacedSystemFont(ofSize: 13, weight: .regular)
            // Menu bar
            fill(CGRect(x: 0, y: 0, width: size.width, height: 26), 0x2B2640)
            var x: CGFloat = 18
            for (index, title) in ["Editor", "File", "Edit", "View", "Navigate", "Window", "Help"].enumerated() {
                let font = index == 0 ? strong : ui
                text(title, CGPoint(x: x, y: 5), font, 0xF3F0FA)
                x += (title as NSString).size(withAttributes: [.font: font]).width + 20
            }
            text("Fri 25 Dec  13:36", CGPoint(x: size.width - 124, y: 5), ui, 0xF3F0FA)

            // Window
            let sidebar: CGFloat = min(230, size.width * 0.24)
            fill(CGRect(x: 0, y: 26, width: size.width, height: size.height - 26), 0x1A1726)
            fill(CGRect(x: 0, y: 26, width: sidebar, height: size.height - 26), 0x231F33)
            for (index, colour) in [UInt32(0xFF5F57), 0xFEBC2E, 0x28C840].enumerated() { fill(CGRect(x: 16 + CGFloat(index) * 20, y: 40, width: 12, height: 12), colour, radius: 6) }
            let files = ["control-kit", "  Sources", "    ControlLayout", "    KeyboardEngine", "    KeyboardLayout", "    TypingMirror", "    TrackpadPanel", "  Tests", "    LayoutTests", "    EngineTests", "  Package"]
            for (index, file) in files.enumerated() {
                let row = CGRect(x: 8, y: 72 + CGFloat(index) * 26, width: sidebar - 16, height: 26)
                if index == 3 { fill(row, 0x5B4AA8, radius: 6) }
                text(file, CGPoint(x: 20, y: row.minY + 5), index == 0 || index == 3 ? strong : ui, index == 3 ? 0xFFFFFF : 0xC9C3DB)
            }

            // Tabs
            fill(CGRect(x: sidebar, y: 26, width: size.width - sidebar, height: 38), 0x1F1B2D)
            fill(CGRect(x: sidebar, y: 26, width: 190, height: 38), 0x1A1726)
            text("KeyboardEngine.swift", CGPoint(x: sidebar + 18, y: 37), strong, 0xF3F0FA)
            text("ControlLayout.swift", CGPoint(x: sidebar + 208, y: 37), ui, 0x8F87A6)

            // Code: pieces of (text, colour)
            let keyword: UInt32 = 0xFF8AC4, type: UInt32 = 0x8FD6FF, name: UInt32 = 0xF3F0FA, note: UInt32 = 0x7D7694, value: UInt32 = 0xFFD28A, call: UInt32 = 0xB9A3FF
            let lines: [[(String, UInt32)]] = [
                [("/// The next finger settles what the previous one was doing.", note)],
                [("func ", keyword), ("began", call), ("(_ id: ", name), ("TouchID", type), (", key: ", name), ("KeySpec", type), ("?) {", name)],
                [("    let ", keyword), ("time = ", name), ("now", call), ("()", name)],
                [("    guard let ", keyword), ("key ", name), ("else ", keyword), ("{ ", name), ("return ", keyword), ("}", name)],
                [("", name)],
                [("    switch ", keyword), ("key.action {", name)],
                [("    case let ", keyword), (".modifier(code):", name)],
                [("        modifiers.", name), ("press", call), ("(code, at: time)", name)],
                [("    default", keyword), (":", name)],
                [("        touch.role = .pending", name)],
                [("        touch.timer = ", name), ("schedule", call), ("(", name), ("0.24", value), (") { ", name), ("held", call), ("(id) }", name)],
                [("    }", name)],
                [("}", name)],
                [("", name)],
                [("/// A slide never types, and typing never slides.", note)],
                [("func ", keyword), ("isSlide", call), ("(_ touch: ", name), ("Touch", type), (") -> ", name), ("Bool", type), (" {", name)],
                [("    let ", keyword), ("age = ", name), ("now", call), ("() - touch.began", name)],
                [("    return ", keyword), ("touch.distance >= ", name), ("48", value)],
                [("        || touch.distance >= ", name), ("26", value), (" && age >= ", name), ("0.1", value)],
                [("}", name)],
            ]
            let height: CGFloat = 23
            let top: CGFloat = 80
            let visible = min(lines.count * 2, Int((size.height - top - 34) / height))
            for index in 0..<max(0, visible) {
                let y = top + CGFloat(index) * height
                if index == 9 { fill(CGRect(x: sidebar, y: y - 3, width: size.width - sidebar, height: height), 0x272238) }
                text("\(index + 84)", CGPoint(x: sidebar + 14, y: y), code, index == 9 ? 0xB9A3FF : 0x5C5672)
                var x = sidebar + 58
                for (piece, colour) in lines[index % lines.count] {
                    text(piece, CGPoint(x: x, y: y), code, colour)
                    x += (piece as NSString).size(withAttributes: [.font: code]).width
                }
                if index == 9 { fill(CGRect(x: x + 1, y: y - 1, width: 2, height: 18), 0xB9A3FF) }
            }
            // Status bar
            fill(CGRect(x: 0, y: size.height - 26, width: size.width, height: 26), 0x2B2640)
            text("taco-claude", CGPoint(x: 16, y: size.height - 21), ui, 0xC9C3DB)
            text("44 tests passed", CGPoint(x: 116, y: size.height - 21), ui, 0x85F4B1)
            text("Line 93, column 31", CGPoint(x: size.width - 134, y: size.height - 21), ui, 0x8F87A6)
        }
    }
}
#endif
