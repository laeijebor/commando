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
    /// The free strip beside the camera, when there is one worth using.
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
        let strip = Self.strip(beside: environment.occlusions, width: size.width, height: safe.top)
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
            (dock, shortcuts, keyRow, panel, keyboard) = (stack.dock, stack.shortcuts, stack.keyRow, stack.panel, stack.keyboard)
            dockFloats = false
            sheet = CGRect(x: 0, y: dock.maxY, width: size.width, height: size.height - dock.maxY)
            return
        }

        if let division = environment.division {
            posture = .book
            hinge = division.frame
            let left = CGRect(x: content.minX, y: content.minY, width: max(0, division.frame.minX - content.minX), height: content.height)
            let right = CGRect(x: division.frame.maxX, y: safe.top, width: max(0, content.maxX - division.frame.maxX), height: max(0, controlsBottom - safe.top))
            // The strip beside the camera only fits its own page.
            sessionBar = strip.flatMap { $0.maxX <= division.frame.minX || $0.minX >= division.frame.maxX ? $0 : nil }
            display = left
            let stack = Self.controls(in: right, environment: environment, wantsShortcuts: true)
            (dock, shortcuts, keyRow, panel, keyboard) = (stack.dock, stack.shortcuts, stack.keyRow, stack.panel, stack.keyboard)
            dockFloats = false
            sheet = CGRect(x: right.minX, y: dock.maxY, width: right.width, height: size.height - dock.maxY)
            return
        }

        posture = .flat
        let sheetWidth = min(size.width, 600)
        let sheetHeight = min(size.height - safe.top - 24, max(430, size.height * 0.6), 560)
        sheet = CGRect(x: (size.width - sheetWidth) / 2, y: size.height - sheetHeight, width: sheetWidth, height: sheetHeight)

        if environment.panel == .hidden, environment.systemKeyboardHeight == 0 {
            let handleHeight = max(safe.bottom, 16)
            display = CGRect(x: content.minX, y: content.minY, width: content.width, height: max(1, size.height - handleHeight - content.minY))
            let dockWidth = min(content.width - 16, 620)
            dock = CGRect(x: content.midX - dockWidth / 2, y: display.maxY - Self.dockHeight - 8, width: dockWidth, height: Self.dockHeight)
            dockFloats = true
            handle = CGRect(x: content.midX - 60, y: size.height - handleHeight, width: 120, height: handleHeight)
            (shortcuts, keyRow, panel) = (nil, nil, nil)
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
        (dock, shortcuts, keyRow, panel, keyboard) = (stack.dock, stack.shortcuts, stack.keyRow, stack.panel, stack.keyboard)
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
        let panel = CGRect(x: area.minX, y: y, width: area.width, height: max(0, area.maxY - y))
        return Stack(dock: dock, shortcuts: shortcuts, keyRow: keyRow, panel: panel, keyboard: style)
    }

    static func keyboardStyle(width: CGFloat, height: CGFloat) -> KeyboardStyle {
        // A phone on its side has no height to spare for the function row; fn turns the numbers into it.
        width >= fullKeyboardWidth ? .full(functionRow: height >= 480) : .compact
    }

    /// Keys about as tall as they are wide, but never more than the Mac's picture can spare.
    static func keyboardHeight(_ style: KeyboardStyle, width: CGFloat, screenHeight: CGFloat) -> CGFloat {
        switch style {
        case let .full(functionRow):
            let row = min(max(width / 14.5 * 1.08, 36), 64)
            let height = 5 * row + 5 * keyGap + (functionRow ? functionRowHeight + keyGap : 0)
            return min(height, max(screenHeight * 0.44, 5 * 36 + 5 * keyGap))
        case .compact:
            return min(4 * 48 + 38 + 6 * keyGap, screenHeight * 0.44)
        }
    }

    /// The widest part of the top safe area that no cut-out covers. Beside a centred camera the
    /// two ears are too narrow to be useful, and without a camera there is nothing to work around.
    private static func strip(beside occlusions: [CGRect], width: CGFloat, height: CGFloat) -> CGRect? {
        let covered = occlusions.filter { $0.minY < height && $0.maxY > 0 }.sorted { $0.minX < $1.minX }
        guard height >= 40, !covered.isEmpty else { return nil }
        var best: ClosedRange<CGFloat> = 0...0
        var x: CGFloat = 0
        for rect in covered + [CGRect(x: width, y: 0, width: 0, height: 0)] {
            if rect.minX - x > best.upperBound - best.lowerBound { best = x...rect.minX }
            x = max(x, rect.maxX)
        }
        let free = best.upperBound - best.lowerBound
        return free >= 260 ? CGRect(x: best.lowerBound, y: 0, width: free, height: height) : nil
    }
}
