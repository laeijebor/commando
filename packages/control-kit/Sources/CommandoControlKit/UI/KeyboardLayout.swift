import CoreGraphics
#if canImport(CommandoControlProtocol)
import CommandoControlProtocol
#endif

/// One key on the on-screen Mac keyboard.
struct KeySpec: Equatable, Identifiable {
    enum Action: Equatable {
        case key(MacKey)
        case modifier(MacKey)
        /// What the key does on its own; `key` is what it is with fn (or the other way round).
        case media(SystemAction, key: MacKey)
        /// The iOS keyboard, for dictation and other languages; F5 with fn.
        case systemKeyboard(key: MacKey)
        case layer(KeyboardLayer)
    }

    enum Style: Equatable {
        /// A letter or number: the legend sits in the middle, a shifted one above it.
        case character
        /// A named key with its symbol, like "command ⌘".
        case named
        /// The half-height function row and arrows.
        case small
    }

    var id: String
    var action: Action
    var legend: String
    var shifted: String?
    /// SF Symbol shown instead of, or above, the legend.
    var symbol: String?
    var style: Style
    /// In key units: a letter is 1.
    var width: CGFloat
    /// For VoiceOver.
    var label: String
    /// Names hug the outer edge, as on the real keyboard.
    var alignsRight = false
}

/// The compact keyboard's pages.
enum KeyboardLayer: String, Equatable {
    case letters, symbols, functions
}

/// A key with its place in the keyboard view.
struct PlacedKey: Equatable, Identifiable {
    var spec: KeySpec
    /// The visible cap.
    var frame: CGRect
    /// Everything that counts as this key, gaps included, so no touch falls between keys.
    var cell: CGRect
    var id: String { spec.id }
}

enum KeyboardLayout {
    static func keys(style: ControlLayout.KeyboardStyle, layer: KeyboardLayer, in bounds: CGRect) -> [PlacedKey] {
        guard bounds.width > 0, bounds.height > 0 else { return [] }
        let gap = ControlLayout.keyGap
        switch style {
        case let .full(functionRow):
            // On a wide screen, keys as wide as the space would be too far apart for two thumbs.
            let width = min(bounds.width, 14.5 * 88)
            let area = CGRect(x: bounds.midX - width / 2, y: bounds.minY, width: width, height: bounds.height).insetBy(dx: gap / 2, dy: 0)
            var rows = Self.full
            if !functionRow { rows.removeFirst() }
            return place(rows, units: 14.5, topRow: functionRow ? ControlLayout.functionRowHeight : nil, arrows: true, in: area, gap: gap)
        case .compact:
            return place(compact(layer), units: 10, topRow: 38, arrows: false, in: bounds.insetBy(dx: gap / 2, dy: 0), gap: gap)
        }
    }

    /// The slim row above the trackpad and the iOS keyboard. The iOS keyboard has its own delete
    /// and return, so there only the keys it lacks remain.
    static func row(withEditing: Bool, in bounds: CGRect) -> [PlacedKey] {
        guard bounds.width > 0 else { return [] }
        func modifier(_ key: MacKey, _ symbol: String, _ label: String) -> KeySpec {
            small(symbol, .modifier(key), "", symbol, width: 1.1, label: label)
        }
        var keys = [
            small("escape", .key(.escape), "esc", nil, width: 1.3, label: "Escape"),
            small("tab", .key(.tab), "tab", nil, width: 1.2, label: "Tab"),
            modifier(.shift, "shift", "Shift"), modifier(.control, "control", "Control"),
            modifier(.option, "option", "Option"), modifier(.command, "command", "Command"),
            arrow(.left), arrow(.up), arrow(.down), arrow(.right),
        ]
        if withEditing {
            keys.append(small("delete", .key(.delete), "", "delete.left", width: 1.2, label: "Delete"))
            keys.append(small("return", .key(.return), "", "return", width: 1.2, label: "Return"))
        }
        let area = bounds.insetBy(dx: ControlLayout.keyGap / 2, dy: 0)
        return place([keys], units: keys.reduce(0) { $0 + $1.width }, topRow: nil, arrows: false, in: area, gap: ControlLayout.keyGap)
    }

    // MARK: - Placement

    private static func place(_ rows: [[KeySpec]], units: CGFloat, topRow: CGFloat?, arrows: Bool, in area: CGRect, gap: CGFloat) -> [PlacedKey] {
        let unit = area.width / units
        let tall = CGFloat(rows.count - (topRow == nil ? 0 : 1))
        let small = topRow.map { min($0, area.height * 0.14) } ?? 0
        let rowHeight = (area.height - small - gap * CGFloat(rows.count)) / tall
        var placed: [PlacedKey] = []
        var y = area.minY + gap / 2
        for (index, row) in rows.enumerated() {
            let height = index == 0 && topRow != nil ? small : rowHeight
            let used = row.reduce(0) { $0 + $1.width }
            var x = area.minX + (units - used) * unit / 2
            for spec in row {
                let cell = CGRect(x: x, y: y - gap / 2, width: spec.width * unit, height: height + gap)
                if arrows, spec.id == "up" {
                    // The inverted T: up and down share one column.
                    let half = (height - 2) / 2
                    let down = Self.arrow(.down)
                    let top = CGRect(x: cell.minX + gap / 2, y: y, width: cell.width - gap, height: half)
                    placed.append(PlacedKey(spec: spec, frame: top, cell: CGRect(x: cell.minX, y: cell.minY, width: cell.width, height: cell.height / 2)))
                    placed.append(PlacedKey(spec: down, frame: top.offsetBy(dx: 0, dy: half + 2), cell: CGRect(x: cell.minX, y: cell.midY, width: cell.width, height: cell.height / 2)))
                } else if arrows, spec.id == "left" || spec.id == "right" {
                    let half = (height - 2) / 2
                    placed.append(PlacedKey(spec: spec, frame: CGRect(x: cell.minX + gap / 2, y: y + half + 2, width: cell.width - gap, height: half), cell: cell))
                } else {
                    placed.append(PlacedKey(spec: spec, frame: cell.insetBy(dx: gap / 2, dy: gap / 2), cell: cell))
                }
                x += spec.width * unit
            }
            y += height + gap
        }
        return placed
    }

    /// The key under a touch; just outside the keyboard still counts as the nearest key.
    static func key(at point: CGPoint, in keys: [PlacedKey]) -> PlacedKey? {
        if let exact = keys.first(where: { $0.cell.contains(point) }) { return exact }
        let nearest = keys.min { distance(point, $0.cell) < distance(point, $1.cell) }
        return nearest.flatMap { distance(point, $0.cell) <= 14 ? $0 : nil }
    }

    private static func distance(_ point: CGPoint, _ rect: CGRect) -> CGFloat {
        hypot(max(rect.minX - point.x, 0, point.x - rect.maxX), max(rect.minY - point.y, 0, point.y - rect.maxY))
    }

    // MARK: - Keys

    private static func letter(_ key: MacKey, _ legend: String) -> KeySpec {
        KeySpec(id: legend, action: .key(key), legend: legend.uppercased(), style: .character, width: 1, label: legend)
    }

    private static func symbol(_ key: MacKey, _ legend: String, _ shifted: String, _ label: String) -> KeySpec {
        KeySpec(id: label, action: .key(key), legend: legend, shifted: shifted, style: .character, width: 1, label: label)
    }

    private static func named(_ id: String, _ action: KeySpec.Action, _ legend: String, _ symbol: String?, width: CGFloat, label: String? = nil, right: Bool = false) -> KeySpec {
        KeySpec(id: id, action: action, legend: legend, symbol: symbol, style: .named, width: width, label: label ?? legend, alignsRight: right)
    }

    private static func small(_ id: String, _ action: KeySpec.Action, _ legend: String, _ symbol: String?, width: CGFloat = 1, label: String) -> KeySpec {
        KeySpec(id: id, action: action, legend: legend, symbol: symbol, style: .small, width: width, label: label)
    }

    static func arrow(_ key: MacKey, width: CGFloat = 1) -> KeySpec {
        switch key {
        case .left: small("left", .key(.left), "", "arrowtriangle.left.fill", width: width, label: "Left arrow")
        case .right: small("right", .key(.right), "", "arrowtriangle.right.fill", width: width, label: "Right arrow")
        case .up: small("up", .key(.up), "", "arrowtriangle.up.fill", width: width, label: "Up arrow")
        default: small("down", .key(.down), "", "arrowtriangle.down.fill", width: width, label: "Down arrow")
        }
    }

    private static let numbers: [KeySpec] = [
        symbol(.one, "1", "!", "1"), symbol(.two, "2", "@", "2"), symbol(.three, "3", "#", "3"), symbol(.four, "4", "$", "4"),
        symbol(.five, "5", "%", "5"), symbol(.six, "6", "^", "6"), symbol(.seven, "7", "&", "7"), symbol(.eight, "8", "*", "8"),
        symbol(.nine, "9", "(", "9"), symbol(.zero, "0", ")", "0"),
    ]
    private static let top = [letter(.q, "q"), letter(.w, "w"), letter(.e, "e"), letter(.r, "r"), letter(.t, "t"), letter(.y, "y"), letter(.u, "u"), letter(.i, "i"), letter(.o, "o"), letter(.p, "p")]
    private static let home = [letter(.a, "a"), letter(.s, "s"), letter(.d, "d"), letter(.f, "f"), letter(.g, "g"), letter(.h, "h"), letter(.j, "j"), letter(.k, "k"), letter(.l, "l")]
    private static let bottom = [letter(.z, "z"), letter(.x, "x"), letter(.c, "c"), letter(.v, "v"), letter(.b, "b"), letter(.n, "n"), letter(.m, "m")]
    private static let grave = symbol(.grave, "`", "~", "Backtick")
    private static let minus = symbol(.minus, "-", "_", "Minus")
    private static let equal = symbol(.equal, "=", "+", "Equals")
    private static let leftBracket = symbol(.leftBracket, "[", "{", "Left bracket")
    private static let rightBracket = symbol(.rightBracket, "]", "}", "Right bracket")
    private static let backslash = symbol(.backslash, "\\", "|", "Backslash")
    private static let semicolon = symbol(.semicolon, ";", ":", "Semicolon")
    private static let quote = symbol(.quote, "'", "\"", "Quote")
    private static let comma = symbol(.comma, ",", "<", "Comma")
    private static let period = symbol(.period, ".", ">", "Period")
    private static let slash = symbol(.slash, "/", "?", "Slash")
    private static let forwardDelete = small("forwardDelete", .key(.forwardDelete), "", "delete.right", label: "Forward delete")

    /// F1 to F12 with what a Mac prints on them. F5 opens the iOS keyboard, where dictation is.
    static let functionKeys: [KeySpec] = [
        small("f1", .media(.brightnessDown, key: .f1), "F1", "sun.min", label: "Brightness down"),
        small("f2", .media(.brightnessUp, key: .f2), "F2", "sun.max", label: "Brightness up"),
        small("f3", .media(.missionControl, key: .f3), "F3", "rectangle.3.group", label: "Mission Control"),
        small("f4", .media(.spotlight, key: .f4), "F4", "magnifyingglass", label: "Spotlight"),
        small("f5", .systemKeyboard(key: .f5), "F5", "mic", label: "iOS keyboard and dictation"),
        small("f6", .media(.controlCenter, key: .f6), "F6", "switch.2", label: "Control Center"),
        small("f7", .media(.previousTrack, key: .f7), "F7", "backward.fill", label: "Previous track"),
        small("f8", .media(.playPause, key: .f8), "F8", "playpause.fill", label: "Play or pause"),
        small("f9", .media(.nextTrack, key: .f9), "F9", "forward.fill", label: "Next track"),
        small("f10", .media(.mute, key: .f10), "F10", "speaker.slash.fill", label: "Mute"),
        small("f11", .media(.volumeDown, key: .f11), "F11", "speaker.wave.1.fill", label: "Volume down"),
        small("f12", .media(.volumeUp, key: .f12), "F12", "speaker.wave.3.fill", label: "Volume up"),
    ]

    private static let full: [[KeySpec]] = [
        [small("escape", .key(.escape), "esc", nil, width: 1.5, label: "Escape")] + functionKeys + [forwardDelete],
        [grave] + numbers + [minus, equal, named("delete", .key(.delete), "delete", "delete.left", width: 1.5, label: "Delete", right: true)],
        [named("tab", .key(.tab), "tab", "arrow.right.to.line", width: 1.5, label: "Tab")] + top + [leftBracket, rightBracket, backslash],
        [named("capsLock", .modifier(.capsLock), "caps lock", "capslock", width: 1.75, label: "Caps lock")] + home + [semicolon, quote, named("return", .key(.return), "return", "return", width: 1.75, label: "Return", right: true)],
        [named("shift", .modifier(.shift), "shift", "shift", width: 2.25, label: "Shift")] + bottom + [comma, period, slash, named("rightShift", .modifier(.rightShift), "shift", "shift", width: 2.25, label: "Right shift", right: true)],
        [
            named("function", .modifier(.function), "fn", "globe", width: 1, label: "Function"),
            named("control", .modifier(.control), "control", "control", width: 1, label: "Control"),
            named("option", .modifier(.option), "option", "option", width: 1, label: "Option"),
            named("command", .modifier(.command), "command", "command", width: 1.25, label: "Command"),
            named("space", .key(.space), "", nil, width: 5, label: "Space"),
            named("rightCommand", .modifier(.rightCommand), "command", "command", width: 1.25, label: "Right command", right: true),
            named("rightOption", .modifier(.rightOption), "option", "option", width: 1, label: "Right option", right: true),
            arrow(.left), arrow(.up), arrow(.right),
        ],
    ]

    // MARK: - Compact

    /// Ten letters across, as on the iPhone's own keyboard, with a Mac's keys around them.
    private static func compact(_ layer: KeyboardLayer) -> [[KeySpec]] {
        let shift = named("shift", .modifier(.shift), "", "shift", width: 1.5, label: "Shift")
        let delete = named("delete", .key(.delete), "", "delete.left", width: 1.5, label: "Delete")
        let edge: [KeySpec] = [
            small("escape", .key(.escape), "esc", nil, width: 1.5, label: "Escape"),
            small("tab", .key(.tab), "tab", nil, width: 1.5, label: "Tab"),
            small("function", .modifier(.function), "fn", nil, width: 1.4, label: "Function"),
            arrow(.left, width: 1.4), arrow(.up, width: 1.4), arrow(.down, width: 1.4), arrow(.right, width: 1.4),
        ]
        func base(_ page: KeySpec) -> [KeySpec] {
            [
                page,
                named("control", .modifier(.control), "", "control", width: 1.1, label: "Control"),
                named("option", .modifier(.option), "", "option", width: 1.1, label: "Option"),
                named("command", .modifier(.command), "", "command", width: 1.2, label: "Command"),
                named("space", .key(.space), "", nil, width: 3.5, label: "Space"),
                named("return", .key(.return), "", "return", width: 1.7, label: "Return"),
            ]
        }
        let letters = named("letters", .layer(.letters), "ABC", nil, width: 1.4, label: "Letters")
        switch layer {
        case .letters:
            return [edge, top, home, [shift] + bottom + [delete], base(named("symbols", .layer(.symbols), "123", nil, width: 1.4, label: "Numbers and symbols"))]
        case .symbols:
            return [
                edge, numbers,
                [grave, minus, equal, leftBracket, rightBracket, backslash, semicolon, quote, slash],
                [shift, comma, period] + navigation + [named("functions", .layer(.functions), "F1", nil, width: 1, label: "Function keys"), delete],
                base(letters),
            ]
        case .functions:
            // A page of their own, so they are the plain F keys here and media keys in the row below.
            let plain = functionKeys.map { spec -> KeySpec in
                switch spec.action {
                case let .media(_, key), let .systemKeyboard(key): named(spec.id, .key(key), spec.legend, nil, width: 1, label: spec.legend)
                default: spec
                }
            }
            let media = [functionKeys[6], functionKeys[7], functionKeys[8], functionKeys[9], functionKeys[10], functionKeys[11]].map { spec -> KeySpec in
                var key = spec
                key.id = "media.\(spec.id)"
                key.legend = ""
                return key
            }
            return [
                edge, Array(plain.prefix(10)),
                Array(plain.suffix(2)) + media + [forwardDelete],
                [shift, comma, period] + navigation + [named("symbols", .layer(.symbols), "123", nil, width: 1, label: "Numbers and symbols"), delete],
                base(letters),
            ]
        }
    }

    private static let navigation: [KeySpec] = [
        named("home", .key(.home), "", "arrow.up.left", width: 1, label: "Home"),
        named("end", .key(.end), "", "arrow.down.right", width: 1, label: "End"),
        named("pageUp", .key(.pageUp), "", "arrow.up.doc", width: 1, label: "Page up"),
        named("pageDown", .key(.pageDown), "", "arrow.down.doc", width: 1, label: "Page down"),
    ]
}

/// Which key types a character on a US keyboard, for shortcuts typed on the iOS keyboard.
enum MacKeyMap {
    static func key(for character: Character) -> (key: MacKey, modifiers: Modifiers)? {
        if let key = plain[character] { return (key, []) }
        if let key = shifted[character] { return (key, .shift) }
        if character.isUppercase, let lower = character.lowercased().first, let key = plain[lower] { return (key, .shift) }
        return nil
    }

    /// What a combination looks like in a menu, e.g. "⇧⌘4".
    static func legend(_ key: MacKey, _ modifiers: Modifiers) -> String {
        var text = ""
        if modifiers.contains(.function) { text += "fn " }
        if modifiers.contains(.control) { text += "⌃" }
        if modifiers.contains(.option) { text += "⌥" }
        if modifiers.contains(.shift) { text += "⇧" }
        if modifiers.contains(.command) { text += "⌘" }
        return text + name(key)
    }

    static func name(_ key: MacKey) -> String {
        if let special = names[key] { return special }
        if let character = plain.first(where: { $0.value == key })?.key { return character.uppercased() }
        return "\(key)".uppercased()
    }

    private static let names: [MacKey: String] = [
        .space: "Space", .tab: "Tab", .return: "↩", .delete: "⌫", .forwardDelete: "⌦", .escape: "esc",
        .left: "←", .right: "→", .up: "↑", .down: "↓", .home: "Home", .end: "End", .pageUp: "Page up", .pageDown: "Page down",
    ]

    private static let plain: [Character: MacKey] = [
        "a": .a, "b": .b, "c": .c, "d": .d, "e": .e, "f": .f, "g": .g, "h": .h, "i": .i, "j": .j, "k": .k, "l": .l, "m": .m,
        "n": .n, "o": .o, "p": .p, "q": .q, "r": .r, "s": .s, "t": .t, "u": .u, "v": .v, "w": .w, "x": .x, "y": .y, "z": .z,
        "1": .one, "2": .two, "3": .three, "4": .four, "5": .five, "6": .six, "7": .seven, "8": .eight, "9": .nine, "0": .zero,
        "-": .minus, "=": .equal, "[": .leftBracket, "]": .rightBracket, "\\": .backslash, ";": .semicolon, "'": .quote,
        ",": .comma, ".": .period, "/": .slash, "`": .grave, " ": .space, "\t": .tab, "\n": .return,
    ]
    private static let shifted: [Character: MacKey] = [
        "!": .one, "@": .two, "#": .three, "$": .four, "%": .five, "^": .six, "&": .seven, "*": .eight, "(": .nine, ")": .zero,
        "_": .minus, "+": .equal, "{": .leftBracket, "}": .rightBracket, "|": .backslash, ":": .semicolon, "\"": .quote,
        "<": .comma, ">": .period, "?": .slash, "~": .grave,
    ]

    /// Keys a shortcut can use, in the order the editor lists them.
    static let shortcutKeys: [MacKey] = [
        .a, .b, .c, .d, .e, .f, .g, .h, .i, .j, .k, .l, .m, .n, .o, .p, .q, .r, .s, .t, .u, .v, .w, .x, .y, .z,
        .one, .two, .three, .four, .five, .six, .seven, .eight, .nine, .zero,
        .minus, .equal, .leftBracket, .rightBracket, .backslash, .semicolon, .quote, .comma, .period, .slash, .grave,
        .space, .tab, .return, .delete, .forwardDelete, .escape, .left, .right, .up, .down, .home, .end, .pageUp, .pageDown,
        .f1, .f2, .f3, .f4, .f5, .f6, .f7, .f8, .f9, .f10, .f11, .f12,
    ]
}
