import ApplicationServices
import CommandoControlProtocol
import CoreGraphics

/// What Accessibility says about the element that receives typing.
struct FocusedElement: Equatable, Sendable {
    var windowTitle: String?
    var role: String?
    var subrole: String?
    /// Part of something editable on a web page, whatever its own role is.
    var isInEditable = false
    var frame: CGRect?
    var caret: CGRect?
}

enum FocusRules {
    private static let textRoles: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole]
    private static let textSubroles: Set<String> = [kAXSearchFieldSubrole, kAXSecureTextFieldSubrole]
    /// Terminals that draw their own text and tell Accessibility nothing about it.
    private static let terminals: Set<String> = [
        "com.github.wez.wezterm", "net.kovidgoyal.kitty", "org.alacritty", "io.alacritty", "com.mitchellh.ghostty", "dev.warp.Warp-Stable", "co.zeit.hyper",
    ]

    static func takesText(_ element: FocusedElement, bundleId: String?) -> Bool {
        if let role = element.role, textRoles.contains(role) { return true }
        if let subrole = element.subrole, textSubroles.contains(subrole) { return true }
        return element.isInEditable || bundleId.map(terminals.contains) ?? false
    }

    /// The point to keep in sight: the caret, or the middle of a small field. The middle of a
    /// whole document would only be misleading.
    static func point(_ element: FocusedElement) -> CGPoint? {
        if let caret = element.caret, caret.height > 0, caret.height < 200 { return CGPoint(x: caret.midX, y: caret.midY) }
        guard let frame = element.frame, frame.width > 0, frame.height > 0, frame.height <= 120 else { return nil }
        return CGPoint(x: frame.midX, y: frame.midY)
    }

    static func state(_ element: FocusedElement?, bundleId: String?, display: CGRect) -> FocusState {
        guard let element else { return FocusState(bundleId: bundleId, windowTitle: nil, isTextInput: false) }
        let point = point(element).flatMap { DesktopGeometry.displayPoint($0, in: display) }
        return FocusState(
            bundleId: bundleId, windowTitle: element.windowTitle, isTextInput: takesText(element, bundleId: bundleId),
            caretX: point.map { Double($0.x.rounded()) }, caretY: point.map { Double($0.y.rounded()) }
        )
    }
}

extension AppAccess {
    /// Call inside `run`.
    func focusedElement() -> FocusedElement? {
        var focus = FocusedElement()
        focus.windowTitle = app.node(kAXFocusedWindowAttribute)?.string(kAXTitleAttribute)
        guard let element = app.node(kAXFocusedUIElementAttribute),
              let values = element.values([kAXRoleAttribute, kAXSubroleAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXSelectedTextRangeAttribute, "AXHighestEditableAncestor"]) else { return focus }
        focus.role = values[kAXRoleAttribute] as? String
        focus.subrole = values[kAXSubroleAttribute] as? String
        focus.isInEditable = AXNode.node(values["AXHighestEditableAncestor"]) != nil
        if let position = AXNode.point(values[kAXPositionAttribute]), let size = AXNode.size(values[kAXSizeAttribute]) {
            focus.frame = CGRect(origin: position, size: size)
        }
        if let range = values[kAXSelectedTextRangeAttribute] {
            var bounds: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(element.element, kAXBoundsForRangeParameterizedAttribute as CFString, range, &bounds) == .success,
               let bounds, CFGetTypeID(bounds) == AXValueGetTypeID() {
                var rect = CGRect.zero
                if AXValueGetValue(bounds as! AXValue, .cgRect, &rect), rect.height > 0 { focus.caret = rect }
            }
        }
        return focus
    }
}
