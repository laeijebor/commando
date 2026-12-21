import { useLayoutEffect, useRef, type RefObject } from 'react'
import { Schema, Slice, type Node } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { EditorView } from '@tiptap/pm/view'
import { deleteSelection } from '@tiptap/pm/commands'
import { closeHistory, history, redo, undo } from '@tiptap/pm/history'
import { keymap } from '@tiptap/pm/keymap'
import { dropCursor } from '@tiptap/pm/dropcursor'
import { replyParts } from './replyText'
import { lineEditFor } from './composerKeys'

const schema = new Schema({
  nodes: {
    doc: { content: '(text | reply)*', whitespace: 'pre' },
    text: { inline: true },
    reply: {
      inline: true, draggable: true, attrs: { quote: {} },
      leafText: node => node.attrs.quote,
      toDOM(node) {
        const passage = node.attrs.quote.slice('⟦Reply: '.length, -1).replaceAll('⟧⟧', '⟧')
        return ['span', { class: 'chat-reply-pill', title: passage },
          ['span', { 'aria-hidden': 'true' }, '↩'],
          ['span', { class: 'chat-reply-excerpt' }, passage],
          ['button', { type: 'button', 'aria-label': 'Remove reply', title: 'Remove reply' }, '×']]
      },
    },
  },
})

function parse(text: string) {
  return schema.node('doc', null, replyParts(text).flatMap((part, index) =>
    !part ? [] : index % 2 ? schema.node('reply', { quote: part }) : schema.text(part)))
}

// A pill occupies one editor position, but the whole quote in the plain draft.
function offset(doc: Node, pos: number) {
  return doc.textBetween(0, pos).length
}
function position(doc: Node, at: number) {
  let remaining = at
  for (let i = 0, pos = 0; i < doc.childCount; i++) {
    const child = doc.child(i)
    if (remaining <= 0) return pos
    if (remaining <= child.textContent.length) return pos + (child.isText ? remaining : 1)
    remaining -= child.textContent.length
    pos += child.nodeSize
  }
  return doc.content.size
}

export type ReplyField = Pick<HTMLTextAreaElement, 'focus' | 'selectionStart' | 'selectionEnd' | 'selectionDirection' | 'value' | 'setSelectionRange'>

/** Only drafts with inline quotes need a structured editor. */
export function ReplyInput({ field, value, disabled, label, onEdit, onSelect }: {
  field: RefObject<ReplyField | null>
  value: string
  disabled: boolean
  label: string
  onEdit: (value: string) => void
  onSelect: (field: ReplyField) => void
}) {
  const mount = useRef<HTMLDivElement>(null)
  const editor = useRef<EditorView | null>(null)
  const latest = useRef({ disabled, onEdit, onSelect })
  latest.current = { disabled, onEdit, onSelect }

  const restore = useRef<number | null>(null)
  useLayoutEffect(() => {
    const view = new EditorView(mount.current, {
      state: EditorState.create({
        doc: parse(value),
        plugins: [
          history(),
          keymap({ 'Mod-z': undo, 'Mod-Shift-z': redo, 'Mod-y': redo, Backspace: deleteSelection, Delete: deleteSelection }),
          dropCursor(),
        ],
      }),
      attributes: { role: 'textbox', 'aria-label': label, 'aria-multiline': 'true', 'data-chat-composer': '',
        class: 'chat-composer-input chat-reply-editor block max-h-60 min-h-11 w-full px-3 pt-2.5 pb-1 text-base text-foreground outline-none' },
      editable: () => !latest.current.disabled,
      dispatchTransaction(transaction) {
        view.updateState(view.state.apply(transaction))
        if (transaction.docChanged) latest.current.onEdit(view.state.doc.textContent)
        if (field.current && view.hasFocus()) latest.current.onSelect(field.current)
      },
      clipboardTextParser: text => new Slice(parse(text).content, 0, 0),
      // Rich clipboard HTML would otherwise paste the excerpt and its × as text.
      handlePaste(view, event) {
        const text = event.clipboardData?.getData('text/plain')
        if (!text || event.defaultPrevented) return false
        view.dispatch(view.state.tr.replaceSelection(new Slice(parse(text).content, 0, 0)).scrollIntoView())
        return true
      },
      handleDOMEvents: {
        mousedown: (_, event) => {
          if (!(event.target instanceof Element && event.target.closest('button'))) return false
          event.preventDefault()
          return true
        },
        click: (view, event) => {
          if (latest.current.disabled || !(event.target instanceof Element && event.target.closest('button'))) return false
          const pill = event.target.closest('.chat-reply-pill')!
          const from = view.posAtDOM(pill.parentNode!, Array.prototype.indexOf.call(pill.parentNode!.childNodes, pill))
          view.focus()
          view.dispatch(view.state.tr.delete(from, from + 1).scrollIntoView())
          return true
        },
      },
      handleKeyDown(view, event) {
        if (event.defaultPrevented || event.isComposing || !field.current) return false
        // A quoted passage occupies one position, even when it contains newlines.
        const { doc, selection, tr } = view.state
        const edit = lineEditFor(event, {
          get value() { return doc.textBetween(0, doc.content.size, '', '\uFFFC') },
          selectionStart: selection.from,
          selectionEnd: selection.to,
          selectionDirection: field.current.selectionDirection,
        })
        if (edit?.kind === 'select') {
          const { start, end, direction } = edit
          const range = direction === 'backward' ? TextSelection.create(doc, end, start) : TextSelection.create(doc, start, end)
          view.dispatch(tr.setSelection(range).scrollIntoView())
          return true
        }
        if (edit?.kind === 'insert' || (event.key === 'Enter' && event.shiftKey)) {
          view.dispatch(view.state.tr.insertText('\n').scrollIntoView())
          return true
        }
        return false
      },
    })
    editor.current = view
    field.current = {
      focus: () => view.focus(),
      get value() { return view.state.doc.textContent },
      get selectionStart() { return offset(view.state.doc, view.state.selection.from) },
      get selectionEnd() { return offset(view.state.doc, view.state.selection.to) },
      get selectionDirection(): HTMLTextAreaElement['selectionDirection'] {
        const { anchor, head } = view.state.selection
        return anchor === head ? 'none' : anchor > head ? 'backward' : 'forward'
      },
      setSelectionRange(start, end, direction) {
        const { doc, tr } = view.state
        const a = position(doc, start ?? 0), b = position(doc, end ?? 0)
        const selection = direction === 'backward' ? TextSelection.create(doc, b, a) : TextSelection.create(doc, a, b)
        view.dispatch(tr.setSelection(selection).scrollIntoView())
      },
    }
    if (restore.current !== null) {
      view.focus()
      field.current.setSelectionRange(restore.current, restore.current)
    }
    return () => {
      restore.current = view.hasFocus() ? field.current?.selectionEnd ?? null : null
      view.destroy()
      editor.current = null
      field.current = null
    }
  }, [field, label])

  useLayoutEffect(() => {
    const view = editor.current!
    view.setProps({ editable: () => !disabled })
    if (view.state.doc.textContent !== value) {
      // A menu insertion is a standalone undo step, even when the next
      // keystroke immediately deletes it.
      view.dispatch(closeHistory(view.state.tr.replaceWith(0, view.state.doc.content.size, parse(value).content)))
      view.dispatch(closeHistory(view.state.tr))
    }
  }, [value, disabled])

  return <div ref={mount} />
}
