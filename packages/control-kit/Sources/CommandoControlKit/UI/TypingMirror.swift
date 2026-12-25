import Foundation

/// Follows what the iOS keyboard does to a hidden text field and turns it into edits the Mac can
/// repeat. Autocorrect, dictation and swiping rewrite text that was already sent, so the
/// difference is what travels, not single keystrokes.
struct TypingMirror: Equatable {
    enum Edit: Equatable {
        /// Arrow keys; negative is left.
        case move(Int)
        case delete(Int)
        case insert(String)
    }

    private(set) var text: [Character] = []
    /// Where the Mac's caret is, in characters from the start of `text`.
    private(set) var caret = 0

    mutating func update(text newText: String, caret newCaret: Int) -> [Edit] {
        let new = Array(newText)
        let newCaret = min(max(newCaret, 0), new.count)
        var edits: [Edit] = []
        if new != text {
            var prefix = 0
            while prefix < text.count, prefix < new.count, text[prefix] == new[prefix] { prefix += 1 }
            var suffix = 0
            // Typing at the end needs no arrow keys: delete back to the change and type the rest again.
            if caret != text.count || newCaret != new.count {
                let longest = min(text.count, new.count) - prefix
                while suffix < longest, text[text.count - 1 - suffix] == new[new.count - 1 - suffix] { suffix += 1 }
            }
            let end = text.count - suffix
            if caret != end { edits.append(.move(end - caret)) }
            if end > prefix { edits.append(.delete(end - prefix)) }
            if new.count - suffix > prefix { edits.append(.insert(String(new[prefix..<(new.count - suffix)]))) }
            caret = new.count - suffix
            text = new
        }
        if caret != newCaret {
            edits.append(.move(newCaret - caret))
            caret = newCaret
        }
        return edits
    }

    /// Starts over, e.g. after return or when the Mac's focus moved: older text is out of reach.
    mutating func reset() {
        text = []
        caret = 0
    }
}
