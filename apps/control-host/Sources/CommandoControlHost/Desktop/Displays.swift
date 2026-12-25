import AppKit

/// The displays as they are right now.
@MainActor
enum Displays {
    /// Survives reconnecting and reboots, unlike the display id.
    static func uuid(of id: CGDirectDisplayID) -> String? {
        CGDisplayCreateUUIDFromDisplayID(id).map { CFUUIDCreateString(nil, $0.takeRetainedValue()) as String }
    }

    static var mainUUID: String? { uuid(of: CGMainDisplayID()) }

    static func usableArea(of id: CGDirectDisplayID, bounds: CGRect) -> CGRect {
        let screen = NSScreen.screens.first { $0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID == id }
        return DesktopGeometry.usableArea(bounds: bounds, screenFrame: screen?.frame, visibleFrame: screen?.visibleFrame)
    }

    /// Every connected display, asleep or not: one that sleeps keeps its place and its windows.
    /// One that mirrors another has no place of its own.
    static var all: [DisplayPlace] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(UInt32(ids.count), &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).filter { CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }.compactMap { id in
            let bounds = CGDisplayBounds(id)
            return uuid(of: id).map { DisplayPlace(uuid: $0, bounds: bounds, usable: usableArea(of: id, bounds: bounds)) }
        }
    }
}
