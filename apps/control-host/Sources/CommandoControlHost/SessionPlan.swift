import CommandoControlProtocol
import Foundation

/// What the Mac should be doing for a viewer, worked out from its viewport and settings. The
/// session compares plans, so a settings message only touches what really changed.
struct SessionPlan: Equatable, Sendable {
    enum Display: Equatable, Sendable {
        /// A virtual display of this size.
        case fit(DisplayGeometry, refreshRate: Int)
        /// A physical display; nil is the main one.
        case mirror(UInt32?)
    }
    struct Video: Equatable, Sendable {
        var codecs: [VideoCodec]
        var maxFps: Int
        var maxBitrate: Int
    }

    var display: Display
    var video: Video
    /// Send audio and video. Everything else stays as it is while this is false.
    var streams: Bool
    var audio: Bool
    var muteMac: Bool
    var curtain: Bool

    struct Changes: OptionSet, Equatable, Sendable {
        let rawValue: Int
        static let display = Changes(rawValue: 1 << 0)
        /// A codec or frame rate change needs a new encoder; the bitrate alone does not.
        static let format = Changes(rawValue: 1 << 1)
        static let bitrate = Changes(rawValue: 1 << 2)
        static let streams = Changes(rawValue: 1 << 3)
        static let audio = Changes(rawValue: 1 << 4)
        static let mute = Changes(rawValue: 1 << 5)
        static let curtain = Changes(rawValue: 1 << 6)
        static let all: Changes = [.display, .format, .bitrate, .streams, .audio, .mute, .curtain]
    }

    init(viewport: Viewport, settings: StreamSettings, codecs: [VideoCodec], sandboxed: Bool) {
        let fps = min(max(settings.maxFps, 10), 120)
        display = switch settings.mode {
        case .fit: .fit(DisplayGeometry.fit(viewport, textSize: settings.textSize), refreshRate: fps > 60 ? 120 : 60)
        case .mirror: .mirror(settings.mirrorDisplay)
        }
        // A viewer that names no codec we know still gets H.264, which every device decodes.
        video = Video(codecs: codecs.isEmpty ? [.h264] : codecs, maxFps: fps, maxBitrate: min(max(settings.maxBitrate, 500_000), 100_000_000))
        streams = !settings.paused
        audio = settings.audio && !settings.paused
        // Stays muted while paused, so the Mac does not start playing out loud when the viewer
        // looks at another app for a moment.
        muteMac = settings.audio && settings.muteMac && !sandboxed
        curtain = settings.curtain && !sandboxed
    }

    func changes(from old: SessionPlan?) -> Changes {
        guard let old else { return .all }
        var changes: Changes = []
        if display != old.display { changes.insert(.display) }
        if video.codecs != old.video.codecs || video.maxFps != old.video.maxFps { changes.insert(.format) }
        if video.maxBitrate != old.video.maxBitrate { changes.insert(.bitrate) }
        if streams != old.streams { changes.insert(.streams) }
        if audio != old.audio { changes.insert(.audio) }
        if muteMac != old.muteMac { changes.insert(.mute) }
        if curtain != old.curtain { changes.insert(.curtain) }
        return changes
    }
}
