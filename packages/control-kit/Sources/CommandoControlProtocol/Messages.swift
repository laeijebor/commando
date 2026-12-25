import Foundation

/// Wire contract between a viewer (iPhone/iPad) and the Mac helper. Text WebSocket messages are
/// JSON objects discriminated by `t`; media travels in binary messages (see `MediaPacket`).
/// The daemon only pipes these, so it never needs to understand them.
public enum ControlProtocol {
    public static let version = 1
    /// Close codes the daemon and the helper use on the viewer's socket.
    public enum CloseCode {
        public static let disabled = 4403
        public static let takenOver = 4409
        public static let hostFailed = 4500
        public static let hostUnavailable = 4503
        public static let endedOnMac = 4410
    }
}

// MARK: - Shared values

public struct Modifiers: OptionSet, Codable, Hashable, Sendable {
    public let rawValue: Int
    public init(rawValue: Int) { self.rawValue = rawValue }
    public static let shift = Modifiers(rawValue: 1 << 0)
    public static let control = Modifiers(rawValue: 1 << 1)
    public static let option = Modifiers(rawValue: 1 << 2)
    public static let command = Modifiers(rawValue: 1 << 3)
    public static let function = Modifiers(rawValue: 1 << 4)
    public static let capsLock = Modifiers(rawValue: 1 << 5)
    public init(from decoder: Decoder) throws { rawValue = try decoder.singleValueContainer().decode(Int.self) }
    public func encode(to encoder: Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
}

public enum VideoCodec: String, Codable, Sendable { case hevc, h264 }

/// How large Mac text looks on the phone. `standard` maps one Mac pixel to one phone pixel.
public enum TextSize: String, Codable, CaseIterable, Sendable {
    case larger, standard, more, most
    public var factor: Double {
        switch self {
        case .larger: 0.8
        case .standard: 1
        case .more: 1.25
        case .most: 1.5
        }
    }
}

public enum DisplayMode: String, Codable, Sendable {
    /// A virtual display shaped like the viewer; windows are resized onto it and put back after.
    case fit
    /// One of the Mac's own displays, unchanged; the viewer zooms and pans.
    case mirror
}

/// The part of the viewer's screen that shows the Mac, in viewer points.
public struct Viewport: Codable, Equatable, Sendable {
    public var width: Double
    public var height: Double
    /// Device pixels per point.
    public var scale: Double
    public init(width: Double, height: Double, scale: Double) { self.width = width; self.height = height; self.scale = scale }
}

// MARK: - Viewer → Mac

public struct ClientHello: Codable, Equatable, Sendable {
    public var version: Int
    public var deviceName: String
    public var deviceModel: String
    public var codecs: [VideoCodec]
    public var viewport: Viewport
    public var settings: StreamSettings
    public init(version: Int = ControlProtocol.version, deviceName: String, deviceModel: String, codecs: [VideoCodec], viewport: Viewport, settings: StreamSettings) {
        self.version = version; self.deviceName = deviceName; self.deviceModel = deviceModel
        self.codecs = codecs; self.viewport = viewport; self.settings = settings
    }
}

/// Sent whole on every change; the helper diffs it against the last one.
public struct StreamSettings: Codable, Equatable, Sendable {
    public var mode: DisplayMode
    /// CGDirectDisplayID to mirror; nil is the Mac's main display. Ignored in `fit`.
    public var mirrorDisplay: UInt32?
    public var textSize: TextSize
    public var maxFps: Int
    /// Upper bound in bits per second; the helper adapts below it.
    public var maxBitrate: Int
    public var audio: Bool
    /// Silence the Mac's own speakers while audio streams to the viewer.
    public var muteMac: Bool
    /// Black out the Mac's physical displays while connected.
    public var curtain: Bool
    /// Resize each window to fill the display when it comes to the front (`fit` only).
    public var fillWindows: Bool
    /// Push Mac clipboard changes to the viewer as they happen.
    public var syncClipboard: Bool
    /// Lock the Mac when the session ends.
    public var lockOnEnd: Bool
    /// Stop sending media, e.g. while the app is in the background.
    public var paused: Bool
    public init(mode: DisplayMode = .fit, mirrorDisplay: UInt32? = nil, textSize: TextSize = .standard, maxFps: Int = 60, maxBitrate: Int = 20_000_000, audio: Bool = false, muteMac: Bool = true, curtain: Bool = false, fillWindows: Bool = true, syncClipboard: Bool = true, lockOnEnd: Bool = false, paused: Bool = false) {
        self.mode = mode; self.mirrorDisplay = mirrorDisplay; self.textSize = textSize; self.maxFps = maxFps
        self.maxBitrate = maxBitrate; self.audio = audio; self.muteMac = muteMac; self.curtain = curtain
        self.fillWindows = fillWindows; self.syncClipboard = syncClipboard; self.lockOnEnd = lockOnEnd; self.paused = paused
    }
}

/// Coordinates are Mac points from the top-left of the streamed display.
public struct PointerEvent: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case move, down, up }
    public enum Button: String, Codable, Sendable { case left, right, middle }
    public var kind: Kind
    public var x: Double
    public var y: Double
    /// The button pressed or released; for `move`, the button held during a drag.
    public var button: Button?
    /// 1 for a click, 2 for a double click, 3 for a triple click.
    public var clicks: Int
    public var modifiers: Modifiers
    public init(kind: Kind, x: Double, y: Double, button: Button? = nil, clicks: Int = 1, modifiers: Modifiers = []) {
        self.kind = kind; self.x = x; self.y = y; self.button = button; self.clicks = clicks; self.modifiers = modifiers
    }
}

/// Pixel-precise scrolling. Positive `dy` moves content down, like dragging it with a finger.
public struct ScrollEvent: Codable, Equatable, Sendable {
    public enum Phase: String, Codable, Sendable { case began, changed, ended, momentumBegan, momentumChanged, momentumEnded }
    public var x: Double
    public var y: Double
    public var dx: Double
    public var dy: Double
    public var phase: Phase
    public var modifiers: Modifiers
    public init(x: Double, y: Double, dx: Double, dy: Double, phase: Phase, modifiers: Modifiers = []) {
        self.x = x; self.y = y; self.dx = dx; self.dy = dy; self.phase = phase; self.modifiers = modifiers
    }
}

public struct KeyEvent: Codable, Equatable, Sendable {
    /// macOS virtual key code (`MacKey`).
    public var code: UInt16
    public var down: Bool
    /// Every modifier held at this moment, including this key when it is a modifier.
    public var modifiers: Modifiers
    public var isRepeat: Bool
    public init(code: UInt16, down: Bool, modifiers: Modifiers = [], isRepeat: Bool = false) {
        self.code = code; self.down = down; self.modifiers = modifiers; self.isRepeat = isRepeat
    }
}

public struct FrameAck: Codable, Equatable, Sendable {
    /// Highest `MediaPacket.sequence` of a video packet received.
    public var sequence: UInt32
    /// Frames waiting to be shown on the viewer.
    public var queued: Int
    public init(sequence: UInt32, queued: Int = 0) { self.sequence = sequence; self.queued = queued }
}

public enum SystemAction: String, Codable, CaseIterable, Sendable {
    case missionControl, appExpose, showDesktop, spotlight, launchpad, notificationCenter, controlCenter
    case spaceLeft, spaceRight, nextWindow, forceQuit
    case screenshot, screenshotRegion
    case volumeUp, volumeDown, mute, playPause, nextTrack, previousTrack, brightnessUp, brightnessDown
    case lock, sleepDisplay
}

public struct AppRequest: Codable, Equatable, Sendable {
    public enum Verb: String, Codable, Sendable { case activate, launch, hide, quit, refresh }
    public var verb: Verb
    public var bundleId: String?
    public init(verb: Verb, bundleId: String? = nil) { self.verb = verb; self.bundleId = bundleId }
}

public struct WindowRequest: Codable, Equatable, Sendable {
    public enum Verb: String, Codable, Sendable {
        case activate
        /// Resize the window to fill the streamed display.
        case fill
        /// Put the window back where it was before the session.
        case restore
        case minimize, close
    }
    public var verb: Verb
    /// CGWindowID; nil is the focused window.
    public var windowId: UInt32?
    public init(verb: Verb, windowId: UInt32? = nil) { self.verb = verb; self.windowId = windowId }
}

public struct ClipboardContent: Codable, Equatable, Sendable {
    public var text: String?
    /// PNG bytes, base64 in JSON.
    public var image: Data?
    public init(text: String? = nil, image: Data? = nil) { self.text = text; self.image = image }
}

public enum ClientMessage: Equatable, Sendable {
    case hello(ClientHello)
    case viewport(Viewport)
    case settings(StreamSettings)
    case pointer(PointerEvent)
    case scroll(ScrollEvent)
    case key(KeyEvent)
    /// Text typed as characters: dictation, emoji, the iOS keyboard, paste-as-typing.
    case text(String)
    /// Let go of every key and button, e.g. when the app loses focus.
    case releaseAll
    case ack(FrameAck)
    case keyframe
    case action(SystemAction)
    case app(AppRequest)
    case window(WindowRequest)
    case setClipboard(ClipboardContent)
    case getClipboard
    /// The Mac login password, typed into the lock screen. Never logged or stored by the helper.
    case unlock(String)
    case ping(Double)
    /// The viewer is leaving on purpose: restore the Mac now instead of after the grace period.
    case bye
}

// MARK: - Mac → viewer

public struct Permissions: Codable, Equatable, Sendable {
    public var screenRecording: Bool
    public var accessibility: Bool
    public init(screenRecording: Bool, accessibility: Bool) { self.screenRecording = screenRecording; self.accessibility = accessibility }
}

public struct DisplayInfo: Codable, Equatable, Sendable {
    public var id: UInt32
    public var name: String
    public var width: Double
    public var height: Double
    public var isMain: Bool
    public init(id: UInt32, name: String, width: Double, height: Double, isMain: Bool) {
        self.id = id; self.name = name; self.width = width; self.height = height; self.isMain = isMain
    }
}

public struct HostHello: Codable, Equatable, Sendable {
    public var version: Int
    public var hostName: String
    public var systemVersion: String
    public var permissions: Permissions
    /// The Mac's own displays, for `mirror`.
    public var displays: [DisplayInfo]
    public init(version: Int = ControlProtocol.version, hostName: String, systemVersion: String, permissions: Permissions, displays: [DisplayInfo]) {
        self.version = version; self.hostName = hostName; self.systemVersion = systemVersion
        self.permissions = permissions; self.displays = displays
    }
}

/// What is being streamed. Pointer coordinates use `width` × `height`.
public struct DisplayState: Codable, Equatable, Sendable {
    public var mode: DisplayMode
    public var width: Double
    public var height: Double
    public var pixelWidth: Int
    public var pixelHeight: Int
    public var codec: VideoCodec
    /// Matches `MediaPacket.epoch`; packets from another epoch are stale.
    public var epoch: UInt16
    public init(mode: DisplayMode, width: Double, height: Double, pixelWidth: Int, pixelHeight: Int, codec: VideoCodec, epoch: UInt16) {
        self.mode = mode; self.width = width; self.height = height
        self.pixelWidth = pixelWidth; self.pixelHeight = pixelHeight; self.codec = codec; self.epoch = epoch
    }
}

public struct CursorImage: Codable, Equatable, Sendable {
    public var id: String
    public var png: Data
    /// Size and hotspot in Mac points.
    public var width: Double
    public var height: Double
    public var hotX: Double
    public var hotY: Double
    public init(id: String, png: Data, width: Double, height: Double, hotX: Double, hotY: Double) {
        self.id = id; self.png = png; self.width = width; self.height = height; self.hotX = hotX; self.hotY = hotY
    }
}

/// The pointer is not drawn into the video: the viewer draws it, so it moves without a round trip.
public struct CursorState: Codable, Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var visible: Bool
    public var imageId: String?
    /// Present the first time an image is used in a session.
    public var image: CursorImage?
    public init(x: Double, y: Double, visible: Bool, imageId: String? = nil, image: CursorImage? = nil) {
        self.x = x; self.y = y; self.visible = visible; self.imageId = imageId; self.image = image
    }
}

public struct WindowInfo: Codable, Equatable, Sendable, Identifiable {
    public var id: UInt32
    public var title: String
    public var focused: Bool
    public var minimized: Bool
    /// Larger than the streamed display, so part of it is off screen.
    public var oversized: Bool
    public init(id: UInt32, title: String, focused: Bool, minimized: Bool, oversized: Bool) {
        self.id = id; self.title = title; self.focused = focused; self.minimized = minimized; self.oversized = oversized
    }
}

public struct AppInfo: Codable, Equatable, Sendable, Identifiable {
    public var id: String { bundleId }
    public var bundleId: String
    public var name: String
    public var running: Bool
    public var active: Bool
    public var windows: [WindowInfo]
    /// Icon PNG, present the first time an app is listed in a session.
    public var icon: Data?
    public init(bundleId: String, name: String, running: Bool, active: Bool, windows: [WindowInfo], icon: Data? = nil) {
        self.bundleId = bundleId; self.name = name; self.running = running; self.active = active
        self.windows = windows; self.icon = icon
    }
}

/// Where typing goes, so the viewer can raise its keyboard and keep the caret in sight.
public struct FocusState: Codable, Equatable, Sendable {
    public var bundleId: String?
    public var windowTitle: String?
    public var isTextInput: Bool
    /// The focused element in display points, when Accessibility reports one.
    public var caretX: Double?
    public var caretY: Double?
    public init(bundleId: String?, windowTitle: String?, isTextInput: Bool, caretX: Double? = nil, caretY: Double? = nil) {
        self.bundleId = bundleId; self.windowTitle = windowTitle; self.isTextInput = isTextInput
        self.caretX = caretX; self.caretY = caretY
    }
}

public struct HostState: Codable, Equatable, Sendable {
    public var locked: Bool
    /// A password field has secure input on; injected keys may be ignored by some apps.
    public var secureInput: Bool
    public var curtain: Bool
    public var macMuted: Bool
    public var permissions: Permissions
    public init(locked: Bool, secureInput: Bool, curtain: Bool, macMuted: Bool, permissions: Permissions) {
        self.locked = locked; self.secureInput = secureInput; self.curtain = curtain
        self.macMuted = macMuted; self.permissions = permissions
    }
}

public struct Notice: Codable, Equatable, Sendable {
    public enum Level: String, Codable, Sendable { case info, warning, error }
    public var level: Level
    /// Stable machine-readable reason, e.g. `permission.screen`.
    public var code: String
    public var message: String
    public init(level: Level, code: String, message: String) { self.level = level; self.code = code; self.message = message }
}

public enum HostMessage: Equatable, Sendable {
    case hello(HostHello)
    case display(DisplayState)
    case cursor(CursorState)
    case apps([AppInfo])
    case focus(FocusState)
    case state(HostState)
    case clipboard(ClipboardContent)
    case notice(Notice)
    case pong(Double)
}
