import Foundation
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// A button in the shortcuts strip: a key combination or something the Mac does.
struct ControlShortcut: Codable, Equatable, Identifiable {
    enum Kind: Codable, Equatable {
        case keys(code: UInt16, modifiers: Modifiers)
        case action(SystemAction)
    }

    var id = UUID()
    var title: String
    /// SF Symbol name.
    var symbol: String
    var kind: Kind
    /// The app it belongs to; nil shows it everywhere.
    var bundleId: String?

    /// "⇧⌘4", or nothing for actions, which their symbol explains.
    var legend: String? {
        guard case let .keys(code, modifiers) = kind, let key = MacKey(rawValue: code) else { return nil }
        return MacKeyMap.legend(key, modifiers)
    }

    static func keys(_ title: String, _ symbol: String, _ key: MacKey, _ modifiers: Modifiers) -> ControlShortcut {
        ControlShortcut(title: title, symbol: symbol, kind: .keys(code: key.rawValue, modifiers: modifiers))
    }

    static func action(_ title: String, _ symbol: String, _ action: SystemAction) -> ControlShortcut {
        ControlShortcut(title: title, symbol: symbol, kind: .action(action))
    }

    static let defaults: [ControlShortcut] = [
        .keys("Copy", "doc.on.doc", .c, .command),
        .keys("Paste", "doc.on.clipboard", .v, .command),
        .keys("Undo", "arrow.uturn.backward", .z, .command),
        .keys("Last app", "arrow.left.arrow.right", .tab, .command),
        .action("Next window", "macwindow.on.rectangle", .nextWindow),
        .keys("Spotlight", "magnifyingglass", .space, .command),
        .keys("Close window", "xmark.square", .w, .command),
        .action("Screenshot an area", "camera.viewfinder", .screenshotRegion),
    ]
}

extension SystemAction {
    var title: String {
        switch self {
        case .missionControl: "Mission Control"
        case .appExpose: "App windows"
        case .showDesktop: "Show desktop"
        case .spotlight: "Spotlight"
        case .launchpad: "Apps"
        case .notificationCenter: "Notifications"
        case .controlCenter: "Control Center"
        case .spaceLeft: "Space to the left"
        case .spaceRight: "Space to the right"
        case .nextWindow: "Next window"
        case .forceQuit: "Force quit"
        case .screenshot: "Screenshot"
        case .screenshotRegion: "Screenshot an area"
        case .volumeUp: "Volume up"
        case .volumeDown: "Volume down"
        case .mute: "Mute"
        case .playPause: "Play or pause"
        case .nextTrack: "Next track"
        case .previousTrack: "Previous track"
        case .brightnessUp: "Brightness up"
        case .brightnessDown: "Brightness down"
        case .lock: "Lock Mac"
        case .sleepDisplay: "Sleep display"
        }
    }

    var symbol: String {
        switch self {
        case .missionControl: "rectangle.3.group"
        case .appExpose: "macwindow.on.rectangle"
        case .showDesktop: "menubar.dock.rectangle"
        case .spotlight: "magnifyingglass"
        case .launchpad: "square.grid.3x3"
        case .notificationCenter: "bell"
        case .controlCenter: "switch.2"
        case .spaceLeft: "rectangle.lefthalf.inset.filled.arrow.left"
        case .spaceRight: "rectangle.righthalf.inset.filled.arrow.right"
        case .nextWindow: "macwindow.on.rectangle"
        case .forceQuit: "xmark.octagon"
        case .screenshot: "camera"
        case .screenshotRegion: "camera.viewfinder"
        case .volumeUp: "speaker.wave.3"
        case .volumeDown: "speaker.wave.1"
        case .mute: "speaker.slash"
        case .playPause: "playpause.fill"
        case .nextTrack: "forward.fill"
        case .previousTrack: "backward.fill"
        case .brightnessUp: "sun.max"
        case .brightnessDown: "sun.min"
        case .lock: "lock"
        case .sleepDisplay: "moon"
        }
    }
}
