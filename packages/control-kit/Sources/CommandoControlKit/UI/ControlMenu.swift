#if canImport(UIKit)
import PhotosUI
import SwiftUI
import UIKit

enum ControlMenuPage: String, CaseIterable {
    case picture, actions, transfer, shortcuts

    var title: String {
        switch self {
        case .picture: "Picture"
        case .actions: "Actions"
        case .transfer: "Clipboard and files"
        case .shortcuts: "Shortcuts"
        }
    }

    /// For phones held upright, where four full titles do not fit.
    var shortTitle: String { self == .transfer ? "Transfer" : title }
}

/// What the menu shows and what it asks the view controller for.
@MainActor
final class ControlMenuModel: ObservableObject {
    @Published var page = ControlMenuPage.picture
    /// No session bar on this screen, so the menu says which Mac this is and offers the way out.
    @Published var showsStatus = false
    @Published var fallbackName = ""
    var close: () -> Void = {}
    var endSession: () -> Void = {}
    var pickPhotos: () -> Void = {}
    var pickFiles: () -> Void = {}
    var share: (ControlSession.RemoteFile) -> Void = { _ in }
}

/// Hosted from here because the view controller cannot import SwiftUI: both it and the protocol
/// have a `FocusState`.
@MainActor
func makeControlMenu(model: ControlMenuModel, session: ControlSession, preferences: ControlPreferences, transfers: TransferModel, theme: ControlTheme) -> UIViewController {
    UIHostingController(rootView: ControlMenu(model: model, session: session, preferences: preferences, transfers: transfers, theme: theme))
}

/// The theme as SwiftUI colours.
private struct Palette {
    let theme: ControlTheme
    var background: Color { Color(uiColor: theme.background) }
    var deck: Color { Color(uiColor: theme.deck) }
    var key: Color { Color(uiColor: theme.key) }
    var quiet: Color { Color(uiColor: theme.keyQuiet) }
    var border: Color { Color(uiColor: theme.border) }
    var text: Color { Color(uiColor: theme.text) }
    var soft: Color { Color(uiColor: theme.textSoft) }
    var muted: Color { Color(uiColor: theme.muted) }
    var accent: Color { Color(uiColor: theme.accent) }
    var ink: Color { Color(uiColor: theme.accentInk) }
    var bad: Color { Color(uiColor: theme.bad) }
    var good: Color { Color(uiColor: theme.good) }
}

private struct PaletteKey: EnvironmentKey { static let defaultValue = Palette(theme: .commando) }
private extension EnvironmentValues {
    var palette: Palette {
        get { self[PaletteKey.self] }
        set { self[PaletteKey.self] = newValue }
    }
}

private struct ControlMenu: View {
    @ObservedObject var model: ControlMenuModel
    // Observed by the pages that show them: the session changes every second.
    let session: ControlSession
    let preferences: ControlPreferences
    let transfers: TransferModel
    let theme: ControlTheme

    var body: some View {
        GeometryReader { space in
            let wide = space.size.width >= 560
            VStack(spacing: 0) {
                if model.showsStatus { StatusRow(model: model, session: session) }
                tabs(wide: wide)
                Rectangle().fill(Color(uiColor: theme.border).opacity(0.7)).frame(height: 1)
                switch model.page {
                case .picture: PicturePage(session: session, preferences: preferences, wide: wide)
                case .actions: ActionsPage(session: session, wide: wide, close: model.close)
                case .transfer: TransferPage(model: model, session: session, transfers: transfers, wide: wide)
                case .shortcuts: ShortcutsPage(session: session, preferences: preferences, wide: wide)
                }
            }
        }
        .background(Color(uiColor: theme.deck))
        .environment(\.palette, Palette(theme: theme))
        .tint(Color(uiColor: theme.accent))
        .preferredColorScheme(.dark)
    }

    private func tabs(wide: Bool) -> some View {
        HStack(spacing: 0) {
            ForEach(ControlMenuPage.allCases, id: \.self) { page in
                let on = model.page == page
                Button { model.page = page } label: {
                    Text(wide ? page.title : page.shortTitle)
                        .font(.system(size: wide ? 15 : 14, weight: on ? .semibold : .regular))
                        .foregroundColor(Color(uiColor: on ? theme.text : theme.muted))
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, wide ? 14 : 9)
                        .frame(height: 46)
                        .overlay(alignment: .bottom) {
                            Rectangle().fill(Color(uiColor: theme.accent)).frame(height: 2).opacity(on ? 1 : 0)
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityIdentifier("control.menu.\(page.rawValue)")
            }
            Spacer(minLength: 0)
            Button(action: model.close) {
                Image(systemName: "chevron.down").font(.system(size: 16, weight: .medium)).foregroundColor(Color(uiColor: theme.textSoft))
                    .frame(width: 44, height: 46).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close menu")
            .accessibilityIdentifier("control.menu.close")
        }
        .padding(.leading, wide ? 8 : 6)
        .padding(.trailing, 4)
    }
}

// MARK: - Parts

private struct StatusRow: View {
    @ObservedObject var model: ControlMenuModel
    @ObservedObject var session: ControlSession
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 1) {
                Text(session.host?.hostName ?? (model.fallbackName.isEmpty ? "Mac" : model.fallbackName))
                    .font(.system(size: 17, weight: .semibold)).foregroundColor(palette.text)
                Text(detail).font(.system(size: 13).monospacedDigit()).foregroundColor(palette.muted)
            }
            .lineLimit(1)
            Spacer(minLength: 8)
            Button(action: model.endSession) {
                Text("End session").font(.system(size: 15, weight: .medium)).foregroundColor(palette.bad)
                    .padding(.horizontal, 14).frame(height: 36)
                    .background(palette.bad.opacity(0.13), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("control.menu.end")
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 2)
    }

    private var detail: String {
        guard session.phase == .live else { return "Not connected" }
        let latency = session.latency.map { "\(Int(($0 * 1000).rounded())) ms" }
        let rate = session.statistics.framesPerSecond > 0 ? "\(Int(session.statistics.framesPerSecond.rounded())) fps" : nil
        return ([latency, rate].compactMap { $0 }).joined(separator: ", ")
    }
}

/// Two columns side by side where there is width, one after the other where there is not.
private struct Columns<Leading: View, Trailing: View>: View {
    let wide: Bool
    @ViewBuilder let leading: Leading
    @ViewBuilder let trailing: Trailing

    var body: some View {
        ScrollView {
            if wide {
                HStack(alignment: .top, spacing: 28) {
                    VStack(alignment: .leading, spacing: 18) { leading }.frame(maxWidth: .infinity, alignment: .leading)
                    VStack(alignment: .leading, spacing: 0) { trailing }.frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 20).padding(.vertical, 16)
            } else {
                VStack(alignment: .leading, spacing: 18) {
                    leading
                    VStack(alignment: .leading, spacing: 0) { trailing }
                }
                .padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 34)
            }
        }
    }
}

private struct Heading: View {
    let text: String
    @Environment(\.palette) private var palette
    var body: some View {
        Text(text).font(.system(size: 13, weight: .medium)).foregroundColor(palette.muted).accessibilityAddTraits(.isHeader)
    }
}

/// One of a few, all visible.
private struct Choice<Value: Hashable, Label: View>: View {
    let title: String
    let values: [Value]
    @Binding var selection: Value
    let name: (Value) -> String
    @ViewBuilder let label: (Value) -> Label
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Heading(text: title)
            HStack(spacing: 3) {
                ForEach(values, id: \.self) { value in
                    let on = value == selection
                    Button { selection = value } label: {
                        label(value)
                            .foregroundColor(on ? palette.accent : palette.soft)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .frame(maxWidth: .infinity, minHeight: 38)
                            .background(on ? palette.accent.opacity(0.17) : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(name(value))
                    .accessibilityAddTraits(on ? .isSelected : [])
                    .accessibilityIdentifier("control.\(title).\(name(value))")
                }
            }
            .padding(3)
            .background(palette.background, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
    }
}

private extension Choice where Label == Text {
    init(title: String, values: [Value], selection: Binding<Value>, name: @escaping (Value) -> String) {
        self.init(title: title, values: values, selection: selection, name: name) { Text(name($0)).font(.system(size: 14, weight: .medium)) }
    }
}

private struct Setting: View {
    let title: String
    var note: String?
    @Binding var isOn: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        Toggle(isOn: $isOn) {
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.system(size: 15)).foregroundColor(palette.text)
                if let note { Text(note).font(.system(size: 12)).foregroundColor(palette.muted).fixedSize(horizontal: false, vertical: true) }
            }
        }
        .toggleStyle(.switch)
        .padding(.vertical, 6)
        .padding(.trailing, 2)
        .overlay(alignment: .bottom) { Rectangle().fill(palette.border.opacity(0.45)).frame(height: 1) }
        .accessibilityIdentifier("control.setting.\(title)")
    }
}

// MARK: - Picture

private struct PicturePage: View {
    @ObservedObject var session: ControlSession
    @ObservedObject var preferences: ControlPreferences
    let wide: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        Columns(wide: wide) {
            Choice(title: "Text size", values: TextSize.allCases, selection: $session.settings.textSize, name: Self.name) { size in
                VStack(spacing: 0) {
                    Text("Aa").font(.system(size: 18 / size.factor, weight: .medium)).frame(height: 25)
                    Text(Self.name(size)).font(.system(size: 11))
                }
                .padding(.vertical, 4)
            }
            VStack(alignment: .leading, spacing: 8) {
                Choice(title: "Show", values: [DisplayMode.fit, .mirror], selection: $session.settings.mode) { $0 == .fit ? "Fitted to this screen" : "The Mac's display" }
                if session.settings.mode == .mirror, let displays = session.host?.displays, displays.count > 1 {
                    displayList(displays)
                }
            }
            Choice(title: "Quality", values: ControlQuality.allCases, selection: quality) { $0.title }
            Choice(title: "Touching the picture", values: [ControlTouchMode.trackpad, .direct], selection: $preferences.touchMode) { $0 == .trackpad ? "Moves the pointer" : "Touches there" }
            VStack(alignment: .leading, spacing: 2) {
                Heading(text: "Pointer speed")
                HStack(spacing: 12) {
                    Image(systemName: "tortoise").foregroundColor(palette.muted)
                    // Doubling and halving should feel like equal steps.
                    Slider(value: Binding(get: { log2(preferences.pointerSpeed) }, set: { preferences.pointerSpeed = pow(2, $0) }), in: -2...2)
                        .accessibilityLabel("Pointer speed")
                        .accessibilityIdentifier("control.pointerSpeed")
                    Image(systemName: "hare").foregroundColor(palette.muted)
                }
                .font(.system(size: 15))
            }
        } trailing: {
            Setting(title: "Play the Mac's sound here", isOn: $session.settings.audio)
            if session.settings.audio { Setting(title: "Silence the Mac meanwhile", isOn: $session.settings.muteMac) }
            Setting(title: "Privacy curtain", note: "The Mac's own displays go black while you are connected.", isOn: $session.settings.curtain)
            if session.settings.mode == .fit {
                Setting(title: "Fill the screen with each window", note: "Windows go back to their size when you leave.", isOn: $session.settings.fillWindows)
            }
            Setting(title: "Share the clipboard", note: "What you copy on the Mac is ready to paste here.", isOn: $session.settings.syncClipboard)
            Setting(title: "Lock the Mac when I leave", isOn: $session.settings.lockOnEnd)
            Setting(title: "Vibrate on key press", isOn: $preferences.haptics)
            Setting(title: "Use F1 to F12 as function keys", isOn: $preferences.functionKeysFirst)
        }
    }

    private static func name(_ size: TextSize) -> String {
        switch size {
        case .larger: "Larger"
        case .standard: "Standard"
        case .more: "More space"
        case .most: "Most space"
        }
    }

    private var quality: Binding<ControlQuality> {
        Binding(get: { ControlQuality(session.settings) }, set: { next in
            var settings = session.settings
            settings.maxFps = next.maxFps
            settings.maxBitrate = next.maxBitrate
            session.settings = settings
        })
    }

    private func displayList(_ displays: [DisplayInfo]) -> some View {
        VStack(spacing: 0) {
            ForEach(displays, id: \.id) { display in
                let on = session.settings.mirrorDisplay == display.id || session.settings.mirrorDisplay == nil && display.isMain
                Button { session.settings.mirrorDisplay = display.id } label: {
                    HStack {
                        Image(systemName: "display").foregroundColor(on ? palette.accent : palette.muted)
                        Text(display.name).foregroundColor(palette.text)
                        Spacer()
                        Text("\(Int(display.width)) × \(Int(display.height))").foregroundColor(palette.muted).monospacedDigit()
                        Image(systemName: "checkmark").foregroundColor(palette.accent).opacity(on ? 1 : 0)
                    }
                    .font(.system(size: 14)).padding(.horizontal, 6).frame(height: 40).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
    }
}

// MARK: - Actions

private struct ActionsPage: View {
    @ObservedObject var session: ControlSession
    let wide: Bool
    let close: () -> Void
    @Environment(\.palette) private var palette

    private var focusedWindow: WindowInfo? { session.apps.first(where: \.active)?.windows.first(where: \.focused) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                transport
                group("Windows", [.missionControl, .appExpose, .showDesktop, .nextWindow, .spaceLeft, .spaceRight]) {
                    if let window = focusedWindow {
                        if session.settings.mode == .fit {
                            row(window.oversized ? "Fit window to this screen" : "Fill the screen", "arrow.up.left.and.arrow.down.right", on: window.oversized) { send(.fill, window) }
                            row("Put window back", "arrow.uturn.backward") { send(.restore, window) }
                        }
                        row("Minimise window", "minus.rectangle") { send(.minimize, window) }
                        row("Close window", "xmark.rectangle") { send(.close, window) }
                    }
                }
                group("Mac", [.spotlight, .launchpad, .notificationCenter, .controlCenter, .screenshot, .screenshotRegion, .forceQuit, .sleepDisplay, .lock]) {}
            }
            .padding(.horizontal, wide ? 20 : 16).padding(.top, 16).padding(.bottom, wide ? 16 : 34)
        }
    }

    /// Sound, playback and brightness, laid out like the keys they stand for.
    private var transport: some View {
        let groups: [[SystemAction]] = [[.previousTrack, .playPause, .nextTrack], [.mute, .volumeDown, .volumeUp], [.brightnessDown, .brightnessUp]]
        // One row of equal keys; only the corners and gaps tell the groups apart.
        return HStack(spacing: 1) {
            ForEach(groups, id: \.self) { group in
                ForEach(group, id: \.self) { action in
                    let left: CGFloat = action == group.first ? 10 : 0, right: CGFloat = action == group.last ? 10 : 0
                    Button { session.send(.action(action)) } label: {
                        Image(systemName: action.symbol).font(.system(size: 16)).foregroundColor(palette.text)
                            .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(PressStyle())
                    .background(palette.quiet, in: UnevenRoundedRectangle(topLeadingRadius: left, bottomLeadingRadius: left, bottomTrailingRadius: right, topTrailingRadius: right, style: .continuous))
                    .accessibilityLabel(action.title)
                    .accessibilityIdentifier("control.action.\(action.rawValue)")
                }
                if group != groups.last { Color.clear.frame(width: wide ? 12 : 6, height: 1) }
            }
        }
    }

    private func group<Extra: View>(_ title: String, _ actions: [SystemAction], @ViewBuilder extra: () -> Extra) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Heading(text: title)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: wide ? 190 : 160), spacing: 8)], alignment: .leading, spacing: 0) {
                ForEach(actions, id: \.self) { action in
                    row(action.title, action.symbol, identifier: action.rawValue) {
                        session.send(.action(action))
                        // These take over the Mac's screen, so the menu makes way.
                        if [.missionControl, .appExpose, .spotlight, .launchpad, .screenshotRegion].contains(action) { close() }
                    }
                }
                extra()
            }
        }
    }

    private func row(_ title: String, _ symbol: String, identifier: String? = nil, on: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 11) {
                Image(systemName: symbol).font(.system(size: 16)).foregroundColor(on ? palette.accent : palette.soft).frame(width: 24)
                Text(title).font(.system(size: 15)).foregroundColor(on ? palette.accent : palette.text).lineLimit(1).minimumScaleFactor(0.85)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6).frame(height: 42).contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityIdentifier("control.action.\(identifier ?? title)")
    }

    private func send(_ verb: WindowRequest.Verb, _ window: WindowInfo) {
        session.send(.window(WindowRequest(verb: verb, windowId: window.id)))
    }
}

private extension View {
    /// Symbols side by side in the menu, where iOS can.
    @ViewBuilder func symbolPicker() -> some View {
        if #available(iOS 17, *) { pickerStyle(.palette) } else { pickerStyle(.inline) }
    }
}

private struct PressStyle: ButtonStyle {
    @Environment(\.palette) private var palette
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background(configuration.isPressed ? palette.accent.opacity(0.22) : .clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
}

private struct BigButton: View {
    let title: String
    let symbol: String
    let identifier: String
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            Label(title, systemImage: symbol).font(.system(size: 15, weight: .medium)).foregroundColor(palette.text)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(palette.key, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

// MARK: - Clipboard and files

private struct TransferPage: View {
    let model: ControlMenuModel
    @ObservedObject var session: ControlSession
    @ObservedObject var transfers: TransferModel
    let wide: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        Columns(wide: wide) {
            VStack(alignment: .leading, spacing: 8) {
                Heading(text: "Clipboard")
                Text("Paste puts what you copied on this device on the Mac's clipboard.")
                    .font(.system(size: 13)).foregroundColor(palette.muted).fixedSize(horizontal: false, vertical: true)
                PasteToMac(theme: palette.theme) { transfers.sendClipboard($0) }.frame(height: 44)
                BigButton(title: "Copy from the Mac", symbol: "arrow.down.doc", identifier: "control.clipboard.fetch", action: transfers.copyMacClipboard)
                if let text = session.macClipboard?.text, !text.isEmpty {
                    Text(text).font(.system(size: 13)).foregroundColor(palette.muted).lineLimit(2).padding(.horizontal, 2)
                } else if session.macClipboard?.image != nil {
                    Text("The Mac's clipboard holds a picture.").font(.system(size: 13)).foregroundColor(palette.muted)
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                Heading(text: "Send to the Mac's Downloads")
                HStack(spacing: 8) {
                    BigButton(title: "Photos", symbol: "photo", identifier: "control.files.photos", action: model.pickPhotos)
                    BigButton(title: "Files", symbol: "folder", identifier: "control.files.files", action: model.pickFiles)
                }
                ForEach(transfers.uploads.prefix(5)) { UploadRow(upload: $0) }
            }
        } trailing: {
            HStack {
                Heading(text: "Newest in Downloads")
                Spacer()
                Button { Task { await transfers.loadRecent() } } label: {
                    Image(systemName: "arrow.clockwise").font(.system(size: 14)).foregroundColor(palette.soft).frame(width: 40, height: 28)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Refresh")
            }
            if let problem = transfers.problem {
                Text(problem).font(.system(size: 14)).foregroundColor(palette.bad).padding(.vertical, 8)
            } else if transfers.recent.isEmpty {
                Text(transfers.isLoading ? "Looking in Downloads" : "Files you download on the Mac show up here.")
                    .font(.system(size: 14)).foregroundColor(palette.muted).padding(.vertical, 8)
            }
            ForEach(transfers.recent.prefix(30)) { file in fileRow(file) }
        }
        .task { await transfers.loadRecent() }
    }

    private func fileRow(_ file: ControlSession.RemoteFile) -> some View {
        Button { model.share(file) } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(file.name).font(.system(size: 15)).foregroundColor(palette.text).lineLimit(1).truncationMode(.middle)
                    Text(detail(file)).font(.system(size: 12)).foregroundColor(palette.muted)
                }
                Spacer(minLength: 0)
                if transfers.fetching == file.id {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "square.and.arrow.up").font(.system(size: 15)).foregroundColor(palette.soft)
                }
            }
            .padding(.vertical, 7).contentShape(Rectangle())
            .overlay(alignment: .bottom) { Rectangle().fill(palette.border.opacity(0.45)).frame(height: 1) }
        }
        .buttonStyle(.plain)
        .disabled(transfers.fetching != nil)
        .accessibilityHint("Shares the file from this device")
    }

    private func detail(_ file: ControlSession.RemoteFile) -> String {
        let size = ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)
        let date = Date(timeIntervalSince1970: file.modifiedAt / 1000)
        return "\(size), \(date.formatted(.relative(presentation: .named)))"
    }
}

private struct UploadRow: View {
    let upload: TransferModel.Upload
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 8) {
            switch upload.state {
            case let .sending(progress):
                ProgressView(value: progress).frame(width: 60)
            case .done:
                Image(systemName: "checkmark").foregroundColor(palette.good)
            case .failed:
                Image(systemName: "exclamationmark.triangle").foregroundColor(palette.bad)
            }
            Text(upload.name).foregroundColor(palette.soft).lineLimit(1).truncationMode(.middle)
            if case let .failed(message) = upload.state { Text(message).foregroundColor(palette.bad).lineLimit(1) }
            Spacer(minLength: 0)
        }
        .font(.system(size: 13)).frame(height: 24)
    }
}

/// iOS shows its own paste button instead of asking for permission each time.
private struct PasteToMac: UIViewRepresentable {
    let theme: ControlTheme
    let onPaste: ([NSItemProvider]) -> Void

    final class Target: UIView {
        var onPaste: ([NSItemProvider]) -> Void = { _ in }
        private let button: UIPasteControl
        init(theme: ControlTheme) {
            let configuration = UIPasteControl.Configuration()
            configuration.baseBackgroundColor = theme.accent
            configuration.baseForegroundColor = theme.accentInk
            configuration.cornerStyle = .fixed
            configuration.cornerRadius = 10
            configuration.displayMode = .iconAndLabel
            button = UIPasteControl(configuration: configuration)
            super.init(frame: .zero)
            pasteConfiguration = UIPasteConfiguration(acceptableTypeIdentifiers: ["public.text", "public.image", "public.url"])
            button.target = self
            button.accessibilityIdentifier = "control.clipboard.send"
            addSubview(button)
        }
        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
        override func layoutSubviews() {
            super.layoutSubviews()
            button.frame = bounds
        }
        override func paste(itemProviders: [NSItemProvider]) { onPaste(itemProviders) }
    }

    func makeUIView(context: Context) -> Target { Target(theme: theme) }
    func updateUIView(_ view: Target, context: Context) { view.onPaste = onPaste }
}

// MARK: - Shortcuts

private struct ShortcutsPage: View {
    @ObservedObject var session: ControlSession
    @ObservedObject var preferences: ControlPreferences
    let wide: Bool
    @State private var draft = Draft()
    @Environment(\.palette) private var palette

    struct Draft: Equatable {
        var title = ""
        var symbol = "bolt"
        var key = MacKey.k
        var modifiers = Modifiers.command
        var onlyHere = false
    }

    private static let symbols = [
        "bolt", "star", "play", "stop", "hammer", "terminal", "magnifyingglass", "doc", "folder", "trash", "plus", "minus",
        "arrow.uturn.backward", "arrow.uturn.forward", "arrow.clockwise", "square.and.arrow.down", "square.split.2x1", "sidebar.left",
        "macwindow", "globe", "bookmark", "paintbrush", "text.cursor", "command",
    ]

    var body: some View {
        if wide {
            HStack(spacing: 0) {
                list
                Rectangle().fill(palette.border.opacity(0.5)).frame(width: 1)
                ScrollView { form.padding(16) }.frame(width: 290)
            }
        } else {
            list
        }
    }

    private var list: some View {
        List {
            // One scrolling page where there is no room for the form beside the list.
            if !wide {
                form
                    .listRowInsets(EdgeInsets(top: 16, leading: 16, bottom: 14, trailing: 16))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden, edges: .top)
                    .listRowSeparatorTint(palette.border.opacity(0.45))
            }
            ForEach(preferences.shortcuts) { shortcut in
                HStack(spacing: 12) {
                    Image(systemName: shortcut.symbol).font(.system(size: 15)).foregroundColor(palette.soft).frame(width: 22).accessibilityHidden(true)
                    Text(shortcut.title).foregroundColor(palette.text).lineLimit(1)
                    if let app = shortcut.bundleId {
                        Text(session.apps.first { $0.bundleId == app }?.name ?? app).font(.system(size: 12)).foregroundColor(palette.muted).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if let legend = shortcut.legend { Text(legend).foregroundColor(palette.muted) }
                }
                .font(.system(size: 15))
                .listRowBackground(Color.clear)
                .listRowSeparatorTint(palette.border.opacity(0.45))
            }
            .onMove { preferences.shortcuts.move(fromOffsets: $0, toOffset: $1) }
            .onDelete { preferences.shortcuts.remove(atOffsets: $0) }
            Button("Restore the original shortcuts") { preferences.shortcuts = ControlShortcut.defaults }
                .font(.system(size: 14)).foregroundColor(palette.accent)
                .listRowBackground(Color.clear).listRowSeparator(.hidden)
                .disabled(preferences.shortcuts.map(\.title) == ControlShortcut.defaults.map(\.title))
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .environment(\.editMode, .constant(.active))
        .environment(\.defaultMinListRowHeight, 42)
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 12) {
            Heading(text: "New shortcut")
            HStack(spacing: 6) {
                ForEach([Modifiers.control, .option, .shift, .command], id: \.rawValue) { modifier in
                    let on = draft.modifiers.contains(modifier)
                    Button { draft.modifiers.formSymmetricDifference(modifier) } label: {
                        Text(Self.sign(modifier)).font(.system(size: 17)).foregroundColor(on ? palette.ink : palette.soft)
                            .frame(maxWidth: .infinity, minHeight: 40)
                            .background(on ? palette.accent : palette.quiet, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Self.name(modifier))
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
                Menu {
                    Picker("Key", selection: $draft.key) {
                        ForEach(MacKeyMap.shortcutKeys, id: \.self) { Text(MacKeyMap.name($0)).tag($0) }
                    }
                } label: {
                    Text(MacKeyMap.name(draft.key)).font(.system(size: 17, weight: .medium)).foregroundColor(palette.text).lineLimit(1).minimumScaleFactor(0.6)
                        .frame(maxWidth: .infinity, minHeight: 40)
                        .background(palette.key, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .accessibilityLabel("Key")
                .accessibilityIdentifier("control.shortcut.key")
            }
            HStack(spacing: 8) {
                Menu {
                    Picker("Symbol", selection: $draft.symbol) {
                        ForEach(Self.symbols, id: \.self) { Image(systemName: $0).tag($0) }
                    }
                    .symbolPicker()
                } label: {
                    Image(systemName: draft.symbol).font(.system(size: 16)).foregroundColor(palette.text).frame(width: 44, height: 40)
                        .background(palette.key, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .accessibilityLabel("Symbol")
                TextField("Name", text: $draft.title)
                    .font(.system(size: 15)).foregroundColor(palette.text)
                    .padding(.horizontal, 12).frame(height: 40)
                    .background(palette.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .submitLabel(.done)
                    .accessibilityIdentifier("control.shortcut.name")
            }
            if let app = session.apps.first(where: \.active) {
                Setting(title: "Only in \(app.name)", isOn: $draft.onlyHere)
            }
            BigButton(title: "Add shortcut", symbol: "plus", identifier: "control.shortcut.add", action: add)
        }
    }

    private func add() {
        let title = draft.title.trimmingCharacters(in: .whitespaces)
        var shortcut = ControlShortcut.keys(title.isEmpty ? MacKeyMap.legend(draft.key, draft.modifiers) : title, draft.symbol, draft.key, draft.modifiers)
        if draft.onlyHere { shortcut.bundleId = session.apps.first(where: \.active)?.bundleId }
        withAnimation { preferences.shortcuts.append(shortcut) }
        draft = Draft()
    }

    private static func sign(_ modifier: Modifiers) -> String {
        switch modifier {
        case .control: "⌃"
        case .option: "⌥"
        case .shift: "⇧"
        default: "⌘"
        }
    }

    private static func name(_ modifier: Modifiers) -> String {
        switch modifier {
        case .control: "Control"
        case .option: "Option"
        case .shift: "Shift"
        default: "Command"
        }
    }
}
#endif
