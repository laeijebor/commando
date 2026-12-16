import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'

/** Only offer a reply for a selection within a single transcript item. */
export function ReplySelection({ root, reply }: {
  root: RefObject<HTMLElement | null>
  reply: RefObject<((text: string) => void) | null>
}) {
  const [selection, setSelection] = useState<{ text: string; left: number; top: number } | null>(null)
  useEffect(() => {
    const node = root.current
    if (!node) return
    const close = () => setSelection(null)
    const read = (event: MouseEvent | KeyboardEvent) => {
      if ('key' in event && event.key === 'Escape') return close()
      const selected = document.getSelection()
      if (!selected?.rangeCount || selected.isCollapsed || !reply.current) return close()
      const range = selected.getRangeAt(0)
      const start = range.startContainer
      const item = (start instanceof Element ? start : start.parentElement)?.closest('[data-chat-item-id]')
      if (!item || !node.contains(item) || !item.contains(range.endContainer)) return close()
      const text = selected.toString().trim()
      if (!text) return close()
      const rect = range.getBoundingClientRect()
      setSelection({ text, left: Math.max(0, Math.min(rect.left, window.innerWidth - 164)),
        top: Math.max(0, Math.min(rect.bottom + 8, window.innerHeight - 86)) })
    }
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.chat-selection-menu'))) close()
    }
    node.addEventListener('mouseup', read)
    node.addEventListener('keyup', read)
    document.addEventListener('pointerdown', outside)
    return () => {
      node.removeEventListener('mouseup', read)
      node.removeEventListener('keyup', read)
      document.removeEventListener('pointerdown', outside)
    }
  }, [root, reply])
  if (!selection) return null
  return createPortal(
    <div role="menu" className="chat-selection-menu" aria-label="Selected passage" data-native-terminal-occluder=""
      style={{ left: selection.left, top: selection.top }} onMouseDown={event => event.preventDefault()}
      onKeyDown={event => { if (event.key === 'Escape') setSelection(null) }}>
      <button role="menuitem" onClick={() => { setSelection(null); reply.current?.(selection.text) }}>Reply</button>
      <button role="menuitem" onClick={() => setSelection(null)}>Cancel</button>
    </div>, document.body)
}
