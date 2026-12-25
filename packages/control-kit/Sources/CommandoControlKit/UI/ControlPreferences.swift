#if canImport(UIKit)
import Combine
import UIKit

/// How sharp and smooth the picture is allowed to be.
enum ControlQuality: String, CaseIterable, Codable {
    case saver, balanced, best

    var title: String {
        switch self {
        case .saver: "Data saver"
        case .balanced: "Balanced"
        case .best: "Best"
        }
    }

    var maxFps: Int { self == .saver ? 30 : 60 }

    var maxBitrate: Int {
        switch self {
        case .saver: 4_000_000
        case .balanced: 20_000_000
        case .best: 50_000_000
        }
    }

    /// The closest match, for settings the app was given.
    init(_ settings: StreamSettings) {
        self = settings.maxBitrate <= 8_000_000 ? .saver : settings.maxBitrate <= 30_000_000 ? .balanced : .best
    }
}

/// What the user chose, kept across sessions on this device.
@MainActor
final class ControlPreferences: ObservableObject {
    private struct Stored: Codable {
        var lowerPanel = ControlPanel.keyboard
        var directTouch = false
        var pointerSpeed = 1.0
        var haptics = true
        var functionKeysFirst = false
        var shortcuts = ControlShortcut.defaults
        var stream: StreamSettings?

        init() {}

        /// Field by field, so a value another version wrote never costs the user the rest.
        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            func read<T: Decodable>(_ key: CodingKeys, _ fallback: T) -> T { (try? values.decode(T.self, forKey: key)) ?? fallback }
            lowerPanel = read(.lowerPanel, lowerPanel)
            directTouch = read(.directTouch, directTouch)
            pointerSpeed = read(.pointerSpeed, pointerSpeed)
            haptics = read(.haptics, haptics)
            functionKeysFirst = read(.functionKeysFirst, functionKeysFirst)
            shortcuts = read(.shortcuts, shortcuts)
            stream = try? values.decode(StreamSettings.self, forKey: .stream)
        }
    }

    private static let key = "CommandoControl.preferences"
    private let defaults: UserDefaults
    @Published private var stored: Stored { didSet { save() } }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let data = defaults.data(forKey: Self.key)
        stored = data.flatMap { try? JSONDecoder().decode(Stored.self, from: $0) } ?? Stored()
    }

    private func save() {
        if let data = try? JSONEncoder().encode(stored) { defaults.set(data, forKey: Self.key) }
    }

    /// Keyboard or trackpad, whichever was used last.
    var lowerPanel: ControlPanel {
        get { stored.lowerPanel }
        set { if newValue != .hidden { stored.lowerPanel = newValue } }
    }
    var touchMode: ControlTouchMode {
        get { stored.directTouch ? .direct : .trackpad }
        set { stored.directTouch = newValue == .direct }
    }
    var pointerSpeed: Double {
        get { stored.pointerSpeed }
        set { stored.pointerSpeed = min(max(newValue, 0.25), 4) }
    }
    var haptics: Bool {
        get { stored.haptics }
        set { stored.haptics = newValue }
    }
    var functionKeysFirst: Bool {
        get { stored.functionKeysFirst }
        set { stored.functionKeysFirst = newValue }
    }
    var shortcuts: [ControlShortcut] {
        get { stored.shortcuts }
        set { stored.shortcuts = newValue }
    }
    /// The last stream settings. The curtain and the mirrored display are left out: blacking out a
    /// Mac or picking one of its displays is a decision for that session and that Mac.
    var stream: StreamSettings? {
        get { stored.stream }
        set {
            var value = newValue
            value?.curtain = false
            value?.mirrorDisplay = nil
            value?.paused = false
            if value != stored.stream { stored.stream = value }
        }
    }

    func shortcuts(for bundleId: String?) -> [ControlShortcut] {
        shortcuts.filter { $0.bundleId == nil || $0.bundleId == bundleId }
    }
}
#endif
