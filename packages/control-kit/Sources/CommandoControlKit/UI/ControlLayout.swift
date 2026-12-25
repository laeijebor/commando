import CoreGraphics

/// What fills the space under the Mac's picture.
enum ControlPanel: String, Codable, Equatable {
    case hidden, keyboard, trackpad
}

/// Where everything on the control screen goes, as a pure function of the space around it, so
/// every posture can be tested with measured numbers and no device.
struct ControlLayout: Equatable {
    struct Insets: Equatable {
        var top: CGFloat = 0
        var left: CGFloat = 0
        var bottom: CGFloat = 0
        var right: CGFloat = 0
    }

    /// The hinge, while the device is bent enough that content should not run across it.
    struct Division: Equatable {
        /// Including the margins where touches are awkward.
        var frame: CGRect
        /// Just the crease.
        var crease: CGRect
        var isHorizontal: Bool { frame.width > frame.height }
    }

    struct Environment: Equatable {
        var size: CGSize
        var safeArea = Insets()
        /// Only an active division; nil when the device is flat or has no hinge.
        var division: Division?
        /// Camera cut-outs.
        var occlusions: [CGRect] = []
        var panel: ControlPanel = .hidden
        /// Height the iOS keyboard covers from the bottom; 0 while it is away.
        var systemKeyboardHeight: CGFloat = 0
    }

    enum Posture: Equatable {
        /// One pane.
        case flat
        /// Folded like a laptop: the Mac above the hinge, controls below.
        case laptop
        /// Folded like a book: the Mac on one page, controls on the other.
        case book
    }

    enum KeyboardStyle: Equatable {
        /// The Mac's own layout, 14.5 keys wide.
        case full(functionRow: Bool)
        /// Ten keys wide with a symbol layer, for phones held upright.
        case compact
    }

    var posture: Posture
    var display: CGRect
    /// The free strip beside the camera, when there is one worth using. On its side the camera has
    /// a column of its own, and the strip runs down it.
    var sessionBar: CGRect?
    var dock: CGRect
    /// The dock lies over the picture and hides itself, instead of having its own space.
    var dockFloats: Bool
    /// Tapping here brings a hidden dock back.
    var handle: CGRect?
    var shortcuts: CGRect?
    /// Escape, modifiers and arrows, above the trackpad and the iOS keyboard.
    var keyRow: CGRect?
    var panel: CGRect?
    /// Where a page is taller than a keyboard should be, a trackpad fills the rest above it.
    var trackpadAbove: CGRect?
    /// The keyboard in `panel`. The trackpad gets the same space, so switching never resizes the Mac.
    var keyboard: KeyboardStyle
    /// Menus open here.
    var sheet: CGRect
    var hinge: CGRect?

    static let dockHeight: CGFloat = 48
    static let shortcutsHeight: CGFloat = 38
    static let keyRowHeight: CGFloat = 42
    static let functionRowHeight: CGFloat = 32
    static let keyGap: CGFloat = 6
    static let fullKeyboardWidth: CGFloat = 580

    init(_ environment: Environment) {
        let size = environment.size
        let bounds = CGRect(origin: .zero, size: size)
        let safe = environment.safeArea
        let content = CGRect(
            x: safe.left, y: safe.top,
            width: max(0, size.width - safe.left - safe.right),
            height: max(0, size.height - safe.top - safe.bottom)
        )
        // The home indicator is hidden, so keys may use part of its space.
        let controlsBottom = size.height - max(6, safe.bottom - 14)
        let strip = Self.strip(in: environment)
        sessionBar = strip
        hinge = nil
        handle = nil

        if let division = environment.division, division.isHorizontal {
            posture = .laptop
            // The picture may touch the crease; controls stay out of its margins.
            display = CGRect(x: content.minX, y: safe.top, width: content.width, height: max(1, division.crease.minY - safe.top))
            hinge = CGRect(x: 0, y: division.crease.maxY, width: size.width, height: division.frame.maxY - division.crease.maxY)
            let area = CGRect(x: content.minX, y: division.frame.maxY, width: content.width, height: max(0, controlsBottom - division.frame.maxY))
            let stack = Self.controls(in: area, environment: environment, wantsShortcuts: true)
            (dock, shortcuts, keyRow, panel, trackpadAbove, keyboard) = (stack.dock, stack.shortcuts, stack.keyRow, stack.panel, stack.trackpadAbove, stack.keyboard)
            dockFloats = false
            sheet = CGRect(x: 0, y: dock.maxY, width: size.width, height: size.height - dock.maxY)
            return
        }

        if let division = environment.division {
            posture = .book
            hinge = division.frame
            let left = CGRect(x: content.minX, y: content.minY, width: max(0, division.frame.minX - content.minX), height: content.height)
            let right = CGRect(x: division.frame.maxX, y: safe.top, width: max(0, content.maxX - division.frame.maxX), height: max(0, controlsBottom - safe.top))
            // Only where it fits on one page.
            sessionBar = strip.flatMap { $0.maxX <= division.frame.minX || $0.minX >= division.frame.maxX ? $0 : nil }
            display = left
            let stack = Self.controls(in: right, environment: environment, wantsShortcuts: true)
            (dock, shortcuts, keyRow, panel, trackpadAbove, keyboard) = (stack.dock, stack.shortcuts, stack.keyRow, stack.panel, stack.trackpadAbove, stack.keyboard)
            dockFloats = false
            sheet = CGRect(x: right.minX, y: dock.maxY, width: right.width, height: size.height - dock.maxY)
            return
        }

        posture = .flat
        let sheetWidth = min(content.width, 600)
        let sheetHeight = min(size.height - safe.top - 24, max(430, size.height * 0.6), 560)
        sheet = CGRect(x: content.midX - sheetWidth / 2, y: size.height - sheetHeight, width: sheetWidth, height: sheetHeight)

        if environment.panel == .hidden, environment.systemKeyboardHeight == 0 {
            let handleHeight = max(safe.bottom, 16)
            display = CGRect(x: content.minX, y: content.minY, width: content.width, height: max(1, size.height - handleHeight - content.minY))
            let dockWidth = min(content.width - 16, 620)
            dock = CGRect(x: content.midX - dockWidth / 2, y: display.maxY - Self.dockHeight - 8, width: dockWidth, height: Self.dockHeight)
            dockFloats = true
            handle = CGRect(x: bounds.midX - 60, y: size.height - handleHeight, width: 120, height: handleHeight)
            (shortcuts, keyRow, panel, trackpadAbove) = (nil, nil, nil, nil)
            keyboard = Self.keyboardStyle(width: content.width, height: size.height)
            return
        }

        let roomy = size.height >= 640
        let style = Self.keyboardStyle(width: content.width, height: size.height)
        let area: CGRect
        if environment.systemKeyboardHeight > 0 {
            let height = Self.dockHeight + Self.keyRowHeight + (roomy ? Self.shortcutsHeight : 0)
            let bottom = size.height - environment.systemKeyboardHeight
            area = CGRect(x: content.minX, y: bottom - height, width: content.width, height: height + environment.systemKeyboardHeight - (size.height - controlsBottom))
        } else {
            let height = Self.dockHeight + (roomy ? Self.shortcutsHeight : 0) + Self.keyboardHeight(style, width: content.width, screenHeight: size.height)
            area = CGRect(x: content.minX, y: controlsBottom - height, width: content.width, height: height)
        }
        let stack = Self.controls(in: area, environment: environment, wantsShortcuts: roomy)
        (dock, shortcuts, keyRow, panel, trackpadAbove, keyboard) = (stack.dock, stack.shortcuts, stack.keyRow, stack.panel, stack.trackpadAbove, stack.keyboard)
        dockFloats = false
        display = CGRect(x: content.minX, y: content.minY, width: content.width, height: max(1, dock.minY - content.minY))
        if sheet.minY > bounds.maxY { sheet.origin.y = bounds.maxY }
    }

    // MARK: - Parts

    private struct Stack {
        var dock: CGRect
        var shortcuts: CGRect?
        var keyRow: CGRect?
        var panel: CGRect?
        var trackpadAbove: CGRect?
        var keyboard: KeyboardStyle
    }

    /// Dock on top, then the shortcuts, then the keyboard or trackpad down to the bottom.
    private static func controls(in area: CGRect, environment: Environment, wantsShortcuts: Bool) -> Stack {
        let style = keyboardStyle(width: area.width, height: environment.size.height)
        var y = area.minY
        func take(_ height: CGFloat) -> CGRect {
            defer { y += height }
            return CGRect(x: area.minX, y: y, width: area.width, height: height)
        }
        let dock = take(dockHeight)
        if environment.systemKeyboardHeight > 0 {
            // Between the dock and the iOS keyboard: the keys iOS lacks, then shortcuts if they fit.
            let bottom = environment.size.height - environment.systemKeyboardHeight
            let shortcuts = wantsShortcuts && bottom - y >= shortcutsHeight + keyRowHeight ? take(shortcutsHeight) : nil
            let keyRow = bottom - y >= keyRowHeight - 4 ? CGRect(x: area.minX, y: bottom - keyRowHeight, width: area.width, height: keyRowHeight) : nil
            return Stack(dock: dock, shortcuts: shortcuts, keyRow: keyRow, panel: nil, keyboard: style)
        }
        let shortcuts = wantsShortcuts ? take(shortcutsHeight) : nil
        let keyRow = environment.panel == .trackpad ? CGRect(x: area.minX, y: y, width: area.width, height: keyRowHeight) : nil
        var panel = CGRect(x: area.minX, y: y, width: area.width, height: max(0, area.maxY - y))
        var trackpadAbove: CGRect?
        let spare = panel.height - comfortableHeight(style, width: panel.width)
        if environment.panel == .keyboard, spare >= 150 {
            trackpadAbove = CGRect(x: panel.minX, y: panel.minY, width: panel.width, height: spare)
            panel = CGRect(x: panel.minX, y: panel.minY + spare, width: panel.width, height: panel.height - spare)
        }
        return Stack(dock: dock, shortcuts: shortcuts, keyRow: keyRow, panel: panel, trackpadAbove: trackpadAbove, keyboard: style)
    }

    static func keyboardStyle(width: CGFloat, height: CGFloat) -> KeyboardStyle {
        // A phone on its side has no height to spare for the function row; fn turns the numbers into it.
        width >= fullKeyboardWidth ? .full(functionRow: height >= 480) : .compact
    }

    /// Keys about as tall as they are wide.
    private static func comfortableHeight(_ style: KeyboardStyle, width: CGFloat) -> CGFloat {
        switch style {
        case let .full(functionRow):
            let row = min(max(width / 14.5 * 1.08, 36), 64)
            return 5 * row + 5 * keyGap + (functionRow ? functionRowHeight + keyGap : 0)
        case .compact:
            return 4 * 48 + 38 + 6 * keyGap
        }
    }

    /// Never more than the Mac's picture can spare.
    static func keyboardHeight(_ style: KeyboardStyle, width: CGFloat, screenHeight: CGFloat) -> CGFloat {
        let least = style == .compact ? 0 : 5 * 36 + 5 * keyGap
        return min(comfortableHeight(style, width: width), max(screenHeight * 0.44, least))
    }

    /// The longest part of the camera's side of the safe area that the camera leaves free. Beside a
    /// centred camera the two ears are too short to be useful, and without a camera there is
    /// nothing to work around.
    private static func strip(in environment: Environment) -> CGRect? {
        let size = environment.size, safe = environment.safeArea
        let sides = [
            CGRect(x: 0, y: 0, width: size.width, height: safe.top),
            CGRect(x: 0, y: 0, width: safe.left, height: size.height),
            CGRect(x: size.width - safe.right, y: 0, width: safe.right, height: size.height),
        ]
        return sides.lazy.compactMap { free(in: $0, beside: environment.occlusions) }.first
    }

    private static func free(in side: CGRect, beside occlusions: [CGRect]) -> CGRect? {
        let lies = side.width > side.height
        let covered = occlusions.filter { $0.intersects(side) }
            .map { lies ? ($0.minX, $0.maxX) : ($0.minY, $0.maxY) }.sorted { $0.0 < $1.0 }
        guard min(side.width, side.height) >= 40, !covered.isEmpty else { return nil }
        let end = lies ? side.maxX : side.maxY
        var best = (from: CGFloat(0), to: CGFloat(0))
        var position: CGFloat = 0
        for (from, to) in covered + [(end, end)] {
            if from - position > best.to - best.from { best = (position, from) }
            position = max(position, to)
        }
        guard best.to - best.from >= 260 else { return nil }
        return lies
            ? CGRect(x: best.from, y: side.minY, width: best.to - best.from, height: side.height)
            : CGRect(x: side.minX, y: best.from, width: side.width, height: best.to - best.from)
    }
}
