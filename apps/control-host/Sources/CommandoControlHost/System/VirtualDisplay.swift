import AppKit
import CommandoControlProtocol
import VirtualDisplayBridge

/// A Retina display that only exists for the viewer. It goes away with this object, and with the
/// process if that dies first.
@MainActor
final class VirtualDisplay {
    enum Failure: Error { case refused, noRetinaMode }

    nonisolated static let vendor: UInt32 = 0x434D

    let id: CGDirectDisplayID
    /// Make it the Mac's main display, so new windows, alerts and Spotlight open on it.
    private let isMain: Bool
    private var claim = MainDisplayClaim()
    private let isWanted: @MainActor () -> Bool
    private let display: CGVirtualDisplay
    /// Where the other displays were, to put them back before this one goes.
    private let originalOrigins: [CGDirectDisplayID: CGPoint]

    /// - Parameter serial: macOS remembers arrangement and wallpaper per serial number, so it has
    ///   to be the same every time, but different for two helpers running side by side.
    /// - Parameter isWanted: Once this says no, the display no longer takes any place, also while it
    ///   is still being made: it would become the main one of a Mac that has just been put back.
    init(
        geometry: DisplayGeometry, refreshRate: Int, serial: UInt32, isMain: Bool,
        isWanted: @escaping @MainActor () -> Bool, onLost: @escaping @MainActor () -> Void
    ) async throws {
        self.isMain = isMain
        self.isWanted = isWanted
        let descriptor = CGVirtualDisplayDescriptor()
        descriptor.queue = .main
        descriptor.name = "Commando Control"
        descriptor.vendorID = Self.vendor
        descriptor.productID = 0x4343
        descriptor.serialNum = serial
        // Fixed for the life of the display, so leave room for every size it may be resized to.
        descriptor.maxPixelsWide = UInt32(DisplayGeometry.maximumPixels)
        descriptor.maxPixelsHigh = UInt32(DisplayGeometry.maximumPixels)
        // About 220 pixels per inch, like Apple's own Retina displays.
        descriptor.sizeInMillimeters = CGSize(width: Double(geometry.pixelWidth) / 8.7, height: Double(geometry.pixelHeight) / 8.7)
        descriptor.terminationHandler = { _, _ in MainActor.assumeIsolated { onLost() } }
        (display, originalOrigins) = try await Self.create(descriptor, isWanted: isWanted)
        id = display.displayID
        try await resize(to: geometry, refreshRate: refreshRate)
    }

    /// macOS refuses a second display with the same serial number, and may take a moment to remove
    /// the one of an earlier session: it does so only once the Mac's displays are on again. Until
    /// then that one may be the main display, so where the others were is looked up every time.
    private static func create(
        _ descriptor: CGVirtualDisplayDescriptor, isWanted: @MainActor () -> Bool
    ) async throws -> (CGVirtualDisplay, [CGDirectDisplayID: CGPoint]) {
        for attempt in 0..<10 {
            if attempt > 0 { try await Task.sleep(for: .milliseconds(300)) }
            guard isWanted() else { break }
            let origins = others(than: kCGNullDirectDisplay).reduce(into: [:]) { $0[$1] = CGDisplayBounds($1).origin }
            if let display = CGVirtualDisplay(descriptor: descriptor), display.displayID != kCGNullDirectDisplay { return (display, origins) }
        }
        throw Failure.refused
    }

    /// Changes the size in place: windows and the display's identity survive. Returns early when the
    /// display is no longer wanted.
    func resize(to geometry: DisplayGeometry, refreshRate: Int) async throws {
        let settings = CGVirtualDisplaySettings()
        settings.hiDPI = 1
        settings.modes = [CGVirtualDisplayMode(width: UInt32(geometry.width), height: UInt32(geometry.height), refreshRate: Double(refreshRate))]
        guard display.apply(settings) else { throw Failure.refused }
        let placement = DisplayPlacement(
            isWanted: isWanted,
            mode: { Self.retinaMode(of: self.id, geometry) },
            arrange: arrange,
            isInPlace: { self.isShowing(geometry) && self.hasPlace }
        )
        switch await placement.run() {
        case .unwanted: return
        case .noMode: throw Failure.noRetinaMode
        case .arranged: break
        }
        claim.tried(succeeded: hasPlace, among: Self.others(than: id))
        // Usable even when macOS insists on another main display.
        guard isShowing(geometry) else { throw Failure.noRetinaMode }
    }

    private var hasPlace: Bool { !isMain || CGMainDisplayID() == id }
    /// macOS insists on another main display.
    var isRefusedMain: Bool { claim.isRefused }
    /// Whether it is the main display, if it should be, or there is no use in trying again.
    var isInPlace: Bool { claim.isSettled(hasPlace: hasPlace, among: Self.others(than: id)) }

    /// Puts the other displays back where they were. Call before letting go of this object.
    func restoreArrangement() {
        // While the displays are held off this would only block for ten seconds. macOS arranges
        // them anew by itself when it removes this one.
        guard isMain, !DisplayPower.isHeldOff,
              let main = originalOrigins.first(where: { $0.value == .zero })?.key, CGDisplayIsOnline(main) != 0 else { return }
        var config: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&config) == .success else { return }
        let online = Set(Self.others(than: id))
        for (other, origin) in originalOrigins where online.contains(other) {
            CGConfigureDisplayOrigin(config, other, Int32(origin.x), Int32(origin.y))
        }
        let right = online.map { CGDisplayBounds($0).width + (originalOrigins[$0]?.x ?? 0) }.max() ?? 0
        CGConfigureDisplayOrigin(config, id, Int32(right), 0)
        CGCompleteDisplayConfiguration(config, .forAppOnly)
    }

    private func isShowing(_ geometry: DisplayGeometry) -> Bool {
        guard let mode = CGDisplayCopyDisplayMode(id) else { return false }
        return mode.pixelWidth == geometry.pixelWidth && mode.pixelHeight == geometry.pixelHeight
            && CGDisplayBounds(id).size == CGSize(width: geometry.width, height: geometry.height)
    }

    /// `.forAppOnly` makes macOS undo all of this by itself when the helper dies.
    private func arrange(_ mode: CGDisplayMode) -> Bool {
        var config: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&config) == .success else { return false }
        CGConfigureDisplayWithDisplayMode(config, id, mode, nil)
        // macOS may decide to mirror a display it has not seen before.
        CGConfigureDisplayMirrorOfDisplay(config, id, kCGNullDirectDisplay)
        let others = Self.others(than: id).map { ($0, CGDisplayBounds($0)) }
        if isMain {
            // The main display is the one at the origin. The others keep their arrangement, to its right.
            CGConfigureDisplayOrigin(config, id, 0, 0)
            let left = others.map(\.1.minX).min() ?? 0
            for (other, bounds) in others {
                CGConfigureDisplayOrigin(config, other, Int32(bounds.minX - left) + Int32(mode.width), Int32(bounds.minY))
            }
        } else {
            CGConfigureDisplayOrigin(config, id, Int32(others.map(\.1.maxX).max() ?? 0), 0)
        }
        return CGCompleteDisplayConfiguration(config, .forAppOnly) == .success
    }

    /// Displays that take part in the arrangement; hardware mirrors follow the one they mirror.
    static func others(than id: CGDirectDisplayID) -> [CGDirectDisplayID] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32), count: UInt32 = 0
        guard CGGetOnlineDisplayList(UInt32(ids.count), &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).filter { $0 != id && CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }
    }

    private static func retinaMode(of id: CGDirectDisplayID, _ geometry: DisplayGeometry) -> CGDisplayMode? {
        let options = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
        let modes = CGDisplayCopyAllDisplayModes(id, options) as? [CGDisplayMode] ?? []
        return modes.first { $0.width == geometry.width && $0.height == geometry.height && $0.pixelWidth == geometry.pixelWidth }
    }
}

/// How a virtual display gets its size and its place. Both take macOS a moment, and it may refuse.
@MainActor
struct DisplayPlacement<Mode> {
    enum Outcome {
        /// Tried at least; macOS may have decided otherwise.
        case arranged
        case noMode, unwanted
    }

    /// Asked before every change, because the session may end during any wait.
    var isWanted: () -> Bool
    /// It comes up at 1x; the Retina mode of the same size appears a moment later.
    var mode: () -> Mode?
    var arrange: (Mode) -> Bool
    var isInPlace: () -> Bool
    /// macOS answers at once, or gives up after ten seconds because its displays are off. Then it
    /// would do the same again, and nothing else happens here meanwhile.
    var patience: TimeInterval = 5

    func run() async -> Outcome {
        let mode = await wait(upTo: 3, for: mode)
        for _ in 0..<3 {
            guard isWanted() else { return .unwanted }
            guard let mode else { return .noMode }
            let start = Date()
            guard arrange(mode) else {
                if Date().timeIntervalSince(start) > patience { break }
                continue
            }
            if await wait(upTo: 1, for: { isInPlace() ? true : nil }) != nil { break }
        }
        return isWanted() ? .arranged : .unwanted
    }

    private func wait<Value>(upTo seconds: Double, for value: () -> Value?) async -> Value? {
        let deadline = Date(timeIntervalSinceNow: seconds)
        while isWanted(), Date() < deadline {
            if let value = value() { return value }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return nil
    }
}

/// Keeps count of whether macOS let the virtual display be the main one. When it does not, asking
/// again only makes sense once other displays are there: every attempt interrupts the stream.
struct MainDisplayClaim: Equatable {
    private var refusedAmong: Set<CGDirectDisplayID>?

    var isRefused: Bool { refusedAmong != nil }

    mutating func tried(succeeded: Bool, among others: [CGDirectDisplayID]) {
        refusedAmong = succeeded ? nil : Set(others)
    }

    func isSettled(hasPlace: Bool, among others: [CGDirectDisplayID]) -> Bool {
        hasPlace || refusedAmong == Set(others)
    }
}
