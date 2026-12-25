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
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// The Mac's focus moved, so what was typed before is no longer beside the caret.
    func forgetText() {
        guard markedTextRange == nil else { return }
        isResetting = true
        text = ""
        isResetting = false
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
