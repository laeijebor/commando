import AppKit
import Carbon.HIToolbox

/// Blacks out the Mac's own displays while the viewer works.
///
/// A black window covers each display, and says how to end this. The one display it cannot cover is
/// a physical one that is being streamed, because the viewer would see the window too; that one
/// only goes dark, which changes what the panel shows and not what is captured.
///
/// The way out is `TakeBackListener`, so without it nothing is blacked out.
/// macOS undoes all of this when the process ends.
@MainActor
final class Curtain {
    enum Obstacle { case cannotListen, displayRefused }
    enum Move { case close, open, stay }

    /// What the curtain should do in these circumstances.
    nonisolated static func move(isWanted: Bool, isLocked: Bool, isRestoring: Bool) -> Move {
        // Whatever else happens then, it only opens when `Restoration` says so: once the Mac is
        // locked, if it is to be locked.
        if isRestoring { return .stay }
        // The lock screen gives nothing away, and macOS lets nobody else hear the keyboard there.
        return isWanted && !isLocked ? .close : .open
    }

    private(set) var isClosed = false
    private let listener: TakeBackListener
    private var covers: [CGDirectDisplayID: CurtainWindow] = [:]
    private var darkened: Set<CGDirectDisplayID> = []

    /// `onTakeBack`: someone at the Mac wants it back.
    init(onTakeBack: @escaping () -> Void) { listener = TakeBackListener(onThree: onTakeBack) }

    /// Returns what kept it from closing. Also call it again now and then, and when displays change:
    /// macOS resets the panels when they wake or are plugged in.
    @discardableResult
    func close(streamed: CGDirectDisplayID?, virtual: CGDirectDisplayID?, deviceName: String) -> Obstacle? {
        guard listener.listen() else { open(); return .cannotListen }
        let plan = CurtainPlan(displays: Self.physicalDisplays(except: virtual), streamed: streamed)
        guard darken(plan.darkened) else { open(); return .displayRefused }
        for (id, cover) in covers where !plan.covered.contains(id) {
            cover.close()
            covers[id] = nil
        }
        for id in plan.covered {
            let cover = covers[id] ?? CurtainWindow()
            covers[id] = cover
            cover.show(on: CGDisplayBounds(id), deviceName: deviceName, isKeyboardTaken: IsSecureEventInputEnabled())
        }
        isClosed = true
        return nil
    }

    func open() {
        isClosed = false
        listener.stop()
        for cover in covers.values { cover.close() }
        covers = [:]
        _ = darken([])
    }

    private func darken(_ ids: Set<CGDirectDisplayID>) -> Bool {
        // There is no way to give back a single one.
        if !darkened.isSubset(of: ids) { CGDisplayRestoreColorSyncSettings() }
        darkened = ids
        return ids.allSatisfy { CGSetDisplayTransferByFormula($0, 0, 0, 1, 0, 0, 1, 0, 0, 1) == .success }
    }

    private static func physicalDisplays(except virtual: CGDirectDisplayID?) -> [CurtainPlan.Display] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32), count: UInt32 = 0
        CGGetOnlineDisplayList(UInt32(ids.count), &ids, &count)
        return ids.prefix(Int(count)).filter { $0 != virtual }.map { .init(id: $0, mirrors: CGDisplayMirrorsDisplay($0)) }
    }
}

/// Which displays get a window and which are darkened.
struct CurtainPlan: Equatable {
    struct Display {
        var id: CGDirectDisplayID
        /// The display it shows a copy of, or 0.
        var mirrors: CGDirectDisplayID = kCGNullDirectDisplay
    }
    private(set) var covered: Set<CGDirectDisplayID> = []
    private(set) var darkened: Set<CGDirectDisplayID> = []

    init(displays: [Display], streamed: CGDirectDisplayID?) {
        for display in displays {
            if display.id == streamed || (display.mirrors != kCGNullDirectDisplay && display.mirrors == streamed) {
                darkened.insert(display.id)
            } else if display.mirrors == kCGNullDirectDisplay {
                // A copy shows the window of the display it copies.
                covered.insert(display.id)
            }
        }
    }
}

/// The black window. It takes clicks, so nobody works blindly on what is behind it, but never focus.
final class CurtainWindow: NSPanel {
    private let heading = NSTextField(labelWithString: "")
    private let hint = NSTextField(labelWithString: "")

    init() {
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        animationBehavior = .none
        backgroundColor = .black
        // Above everything, the menu bar and Mission Control included.
        level = NSWindow.Level(Int(CGShieldingWindowLevel()))
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]

        heading.font = .systemFont(ofSize: 24, weight: .semibold)
        heading.textColor = NSColor(white: 0.75, alpha: 1)
        hint.font = .systemFont(ofSize: 16)
        hint.textColor = NSColor(white: 0.55, alpha: 1)
        let text = NSStackView(views: [heading, hint])
        text.orientation = .vertical
        text.spacing = 10
        text.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView()
        content.addSubview(text)
        NSLayoutConstraint.activate([
            text.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            text.centerYAnchor.constraint(equalTo: content.centerYAnchor),
        ])
        contentView = content
    }

    /// Esc does not get through while an app keeps the keyboard to itself.
    nonisolated static func hint(isKeyboardTaken: Bool) -> String {
        "\(isKeyboardTaken ? "Click" : "Press Esc or click") three times to end this and use the Mac yourself."
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    /// AppKit would keep it below the menu bar.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    /// `bounds` count from the top left of the main display, as CoreGraphics does.
    func show(on bounds: CGRect, deviceName: String, isKeyboardTaken: Bool) {
        heading.stringValue = "\(deviceName) is controlling this Mac"
        hint.stringValue = Self.hint(isKeyboardTaken: isKeyboardTaken)
        let height = CGDisplayBounds(CGMainDisplayID()).height
        setFrame(NSRect(x: bounds.minX, y: height - bounds.maxY, width: bounds.width, height: bounds.height), display: true)
        orderFrontRegardless()
    }
}
