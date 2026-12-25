#if canImport(UIKit)
import UIKit

/// The iOS keyboard for the Mac: dictation, emoji, other languages and autocorrect. It types
/// into a hidden text view, and every change there is repeated on the Mac.
@MainActor
final class SystemKeyboard: UITextView, UITextViewDelegate {
    private let session: ControlSession
    private let modifiers: ModifierController
    private var mirror = TypingMirror()
    private var isResetting = false
    /// The messages being sent repeat this keyboard's own text.
    private var isRepeating = false
    /// The text was to be forgotten while a word was still being composed.
    private var isForgettingDue = false
    private var place: FocusState?
    /// Typing goes into a password field on the Mac: iOS must not learn, suggest or correct it.
    var isSecure = false {
        didSet {
            guard isSecure != oldValue else { return }
            // A word still being composed was meant for another field.
            clear()
            isSecureTextEntry = isSecure
            autocorrectionType = isSecure ? .no : .default
            spellCheckingType = isSecure ? .no : .default
            if isFirstResponder { reloadInputViews() }
        }
    }
    /// iOS showed or put away the keyboard for this view.
    var onActiveChange: (Bool) -> Void = { _ in }

    init(session: ControlSession, modifiers: ModifierController) {
        self.session = session
        self.modifiers = modifiers
        super.init(frame: CGRect(x: 0, y: 0, width: 1, height: 1), textContainer: nil)
        delegate = self
        alpha = 0.011 // Fully transparent views cannot take the keyboard.
        isScrollEnabled = false
        isAccessibilityElement = false
        accessibilityElementsHidden = true
        // Plain characters: the Mac app decides about quotes, dashes and capitals.
        autocapitalizationType = .none
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        keyboardAppearance = .dark
        inputAssistantItem.leadingBarButtonGroups = []
        inputAssistantItem.trailingBarButtonGroups = []
        session.willSend = { [weak self] in self?.heard($0) }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The Mac's caret moves with every character typed here, so that alone says nothing: autocorrect
    /// still has to know the word. Clicks and keys that move it come past `heard`.
    func focusMoved(to focus: FocusState?) {
        var place = focus
        place?.caretX = nil
        place?.caretY = nil
        guard place != self.place else { return }
        self.place = place
        forgetText()
    }

    private func heard(_ message: ClientMessage) {
        guard !isRepeating else { return }
        switch message {
        case let .pointer(event) where event.kind == .down: forgetText()
        case let .key(event) where event.down: forgetText()
        case let .app(request) where request.verb != .refresh: forgetText()
        // What was typed while there was no connection never reached the Mac.
        case .text, .action, .window, .hello: forgetText()
        default: break
        }
    }

    /// What was typed before is no longer beside the Mac's caret.
    func forgetText() {
        isForgettingDue = markedTextRange != nil
        if !isForgettingDue { clear() }
    }

    private func clear() {
        isResetting = true
        unmarkText()
        text = ""
        isResetting = false
        isForgettingDue = false
        mirror.reset()
    }

    override var canBecomeFirstResponder: Bool { true }

    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became { onActiveChange(true) }
        return became
    }

    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned {
            forgetText()
            onActiveChange(false)
        }
        return resigned
    }

    /// With nothing left to delete here, delete on the Mac.
    override func deleteBackward() {
        if text.isEmpty {
            press(.delete)
        } else {
            super.deleteBackward()
        }
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
        if text == "\n" {
            press(.return)
            forgetText()
            return false
        }
        // With ⌘, ⌃ or ⌥ on, a character is a shortcut, not text.
        if !modifiers.held.isDisjoint(with: [.command, .control, .option]), text.count == 1, let character = text.first, let (key, shift) = MacKeyMap.key(for: character) {
            press(key, shift)
            return false
        }
        return true
    }

    func textViewDidChange(_ textView: UITextView) { sync() }
    func textViewDidChangeSelection(_ textView: UITextView) { sync() }

    private func sync() {
        // Marked text is still being composed, e.g. pinyin; it arrives when it is chosen.
        guard !isResetting, markedTextRange == nil, let selection = selectedTextRange else { return }
        let before = text(in: textRange(from: beginningOfDocument, to: selection.end) ?? selection) ?? ""
        isRepeating = true
        defer { isRepeating = false }
        for edit in mirror.update(text: text, caret: before.count) {
            switch edit {
            case let .move(count):
                for _ in 0..<abs(count) { tap(count < 0 ? .left : .right) }
            case let .delete(count):
                for _ in 0..<count { tap(.delete) }
            case let .insert(string):
                session.send(.text(string))
            }
        }
        if !modifiers.held.isEmpty { modifiers.consume() }
        // Not from within UIKit's own change to the text.
        if isForgettingDue { DispatchQueue.main.async { [weak self] in self?.forgetText() } }
    }

    /// A key the user meant, modifiers included.
    private func press(_ key: MacKey, _ extra: Modifiers = []) {
        let flags = modifiers.active.union(extra)
        modifiers.use()
        for down in [true, false] { session.send(.key(KeyEvent(code: key.rawValue, down: down, modifiers: flags))) }
        modifiers.consume()
    }

    /// A key that only edits, which a latched modifier must not change.
    private func tap(_ key: MacKey) {
        for down in [true, false] { session.send(.key(KeyEvent(code: key.rawValue, down: down))) }
    }
}
#endif
