#if canImport(UIKit)
import UIKit

/// Every view around the Mac's picture, and where each goes in a layout. Built anew when the
/// theme changes; the picture and the session are not touched.
@MainActor
final class ControlChrome {
    let sessionBar: SessionBar
    let dock: DockBar
    let shortcuts: ShortcutStrip
    let keyboard: KeyboardView
    let keyRow: KeyboardView
    let trackpad: TrackpadPanel
    let cover: StatusCover
    let pill: NoticePill
    let reconnecting: NoticePill
    let zoomReset: ControlButton
    let handle: DockHandle
    let menuBackdrop = UIControl()
    private let deck = UIView()
    private let hinge: HingeView
    private let theme: ControlTheme
    private var isReconnecting = false

    init(session: ControlSession, preferences: ControlPreferences, modifiers: ModifierController, theme: ControlTheme, in view: UIView) {
        self.theme = theme
        sessionBar = SessionBar(session: session, theme: theme)
        dock = DockBar(session: session, theme: theme)
        shortcuts = ShortcutStrip(session: session, preferences: preferences, modifiers: modifiers, theme: theme)
        keyboard = KeyboardView(content: .keyboard(.compact), modifiers: modifiers, preferences: preferences, theme: theme)
        keyRow = KeyboardView(content: .row(withEditing: true), modifiers: modifiers, preferences: preferences, theme: theme)
        trackpad = TrackpadPanel(session: session, theme: theme)
        cover = StatusCover(theme: theme)
        pill = NoticePill(theme: theme)
        reconnecting = NoticePill(theme: theme)
        zoomReset = ControlButton(symbol: "arrow.down.right.and.arrow.up.left", label: "Show the whole screen", identifier: "control.zoom.reset", theme: theme, size: 13, title: "1×", action: {})
        handle = DockHandle(theme: theme)
        hinge = HingeView(theme: theme)
        deck.backgroundColor = theme.deck
        keyboard.accessibilityIdentifier = "control.keyboard"
        keyRow.accessibilityIdentifier = "control.keyRow"
        zoomReset.backgroundColor = theme.deck.withAlphaComponent(0.92)
        zoomReset.layer.cornerRadius = 10
        zoomReset.isHidden = true
        menuBackdrop.isHidden = true
        menuBackdrop.accessibilityLabel = "Close menu"
        for view_ in all { view.addSubview(view_) }
    }

    /// Back to front.
    private var all: [UIView] {
        [cover, zoomReset, reconnecting, pill, sessionBar, deck, hinge, keyboard, trackpad, keyRow, shortcuts, handle, dock, menuBackdrop]
    }

    func remove() { all.forEach { $0.removeFromSuperview() } }

    func setFallbackName(_ name: String) { sessionBar.fallbackName = name }

    func refreshKeys() {
        keyboard.refresh()
        keyRow.refresh()
    }

    func cancelTouches() {
        keyboard.cancelTouches()
        keyRow.cancelTouches()
    }

    // MARK: - Layout

    func apply(_ layout: ControlLayout, panel: ControlPanel, systemKeyboard: Bool, dockVisible: Bool) {
        cover.frame = layout.display
        zoomReset.frame = CGRect(x: layout.display.maxX - 78, y: layout.display.minY + 10, width: 68, height: 40)

        sessionBar.isHidden = layout.sessionBar == nil
        if let frame = layout.sessionBar { sessionBar.frame = frame }
        hinge.isHidden = layout.hinge == nil
        if let frame = layout.hinge {
            hinge.isBook = layout.posture == .book
            hinge.frame = frame
        }

        dock.style = DockBar.Style(floats: layout.dockFloats, showsMenu: layout.sessionBar == nil, canHide: layout.posture == .flat && !layout.dockFloats)
        dock.panelSwitch.select(systemKeyboard ? .hidden : panel, animated: true)
        placeDock(layout, visible: dockVisible)

        // One surface under all the controls, down to the edge of the screen.
        deck.frame = layout.dockFloats
            ? CGRect(x: layout.dock.minX, y: deck.superview?.bounds.maxY ?? 0, width: layout.dock.width, height: 0)
            : CGRect(x: layout.dock.minX, y: layout.dock.minY, width: layout.dock.width, height: max(0, (deck.superview?.bounds.maxY ?? 0) - layout.dock.minY))
        // Under the notch of a phone on its side too, but not over a bar beside the controls.
        let besideBar = layout.sessionBar.map { $0.maxY > layout.dock.minY } ?? false
        if layout.posture == .flat, !layout.dockFloats, !besideBar {
            deck.frame.origin.x = 0
            deck.frame.size.width = deck.superview?.bounds.width ?? layout.dock.width
        }

        place(shortcuts, layout.shortcuts, below: layout)
        keyRow.content = .row(withEditing: !systemKeyboard)
        place(keyRow, layout.keyRow, below: layout)
        keyboard.content = .keyboard(layout.keyboard)
        let showsKeyboard = panel == .keyboard && layout.panel != nil
        let showsTrackpad = panel == .trackpad && layout.panel != nil
        if !showsKeyboard { keyboard.cancelTouches() }
        place(keyboard, showsKeyboard ? layout.panel : nil, below: layout)
        let pad = layout.panel.map { frame in
            guard let row = layout.keyRow else { return frame }
            return CGRect(x: frame.minX, y: row.maxY, width: frame.width, height: max(0, frame.maxY - row.maxY))
        }
        place(trackpad, showsTrackpad ? pad : layout.trackpadAbove, below: layout)
    }

    /// Shows a view in its frame, or fades it out. In a flat layout without a panel everything
    /// leaves through the bottom edge; between keyboard and trackpad they cross-fade in place.
    private func place(_ view: UIView, _ frame: CGRect?, below layout: ControlLayout) {
        if let frame {
            if view.alpha == 0 || view.isHidden {
                UIView.performWithoutAnimation {
                    view.isHidden = false
                    view.alpha = 0
                    // Content is laid out at its final size first, so only opacity animates.
                    view.frame = frame
                    view.layoutIfNeeded()
                }
            }
            view.frame = frame
            view.layoutIfNeeded()
            view.alpha = 1
            view.isUserInteractionEnabled = true
            view.accessibilityElementsHidden = false
        } else {
            view.alpha = 0
            view.isUserInteractionEnabled = false
            view.accessibilityElementsHidden = true
        }
    }

    func placeDock(_ layout: ControlLayout, visible: Bool) {
        let shown = visible || !layout.dockFloats
        dock.transform = .identity
        dock.frame = layout.dock
        dock.transform = shown ? .identity : CGAffineTransform(translationX: 0, y: 24)
        dock.alpha = shown ? 1 : 0
        dock.isUserInteractionEnabled = shown
        dock.accessibilityElementsHidden = !shown
        handle.isHidden = layout.handle == nil
        if let frame = layout.handle { handle.frame = frame }
        handle.opens = !visible
    }

    // MARK: - State

    func showZoom(_ zoom: CGFloat) {
        zoomReset.isHidden = zoom <= 1.01
        guard zoom > 1.01 else { return }
        var text = AttributedString(String(format: "%.1f×", zoom))
        text.font = ControlFont.digits(13, .semibold)
        zoomReset.configuration?.attributedTitle = text
    }

    /// The last picture stays, dimmed, so nobody clicks on something that is no longer there.
    func setReconnecting(_ on: Bool, picture: UIView) {
        guard on != isReconnecting else { return }
        isReconnecting = on
        UIView.animate(withDuration: 0.25) { picture.alpha = on ? 0.45 : 1 }
        if on {
            reconnecting.show("Reconnecting", symbol: "wifi.exclamationmark", colour: theme.warning, persistent: true)
        } else {
            reconnecting.hide()
        }
    }
}
#endif
