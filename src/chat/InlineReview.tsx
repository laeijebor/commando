import { use, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import { Eye, EyeOff, MessageSquarePlus, Send, X } from 'lucide-react'
import {
  formatReviewMessage, ownedReviewTexts, parseReviewMessage, pinPoint, reviewHeader, settledReviews, REVIEW_LIMITS,
  type ReviewPin, type ReviewTarget,
} from '../../shared/chat-inline-review'
import { CommandoUiActionsContext, CommandoUiReplyContext, useOptimisticSend } from './CommandoUiBlock'
import type { ChatBlockAction } from './ChatBlock'

type Draft = ReviewPin & { id: number }
const NO_OWNERS = new Map<string, readonly number[]>()

/** Reads the text under a pin (fractions of the content box), where a block can; undefined when it can't. */
export type ReviewLocate = (x: number, y: number) => Promise<string | undefined>

/**
 * Comment mode for a chat block that shows a visual: the user pins numbered
 * notes on it and sends them to the agent as one message through the pane's
 * send path (as commando-ui answers go). Sent pins are parsed back from the
 * transcript, so they stay on the block, muted, across reloads; a message
 * belongs to the latest copy of the block before it.
 * Without a send path (another host, a closed chat) there is no Comment action.
 */
export function useInlineReview(target: ReviewTarget | undefined, locate?: ReviewLocate) {
  const { onAnswer, positions, queued, reviewOwners } = use(CommandoUiActionsContext)
  const { itemId, answerable } = use(CommandoUiReplyContext)
  const header = target ? reviewHeader(target) : undefined
  const settled = useMemo(() => {
    if (!header) return []
    const order = itemId === undefined ? undefined : positions.replyOrder.get(itemId)
    return settledReviews(header, ownedReviewTexts(header, order, positions.userMessages, queued, reviewOwners ?? NO_OWNERS))
  }, [header, itemId, positions, queued, reviewOwners])
  const { sent, sentText, send } = useOptimisticSend<ReviewPin[]>((text) => settled.some((entry) => entry.text === text))
  const [active, setActive] = useState(false)
  const [drafts, setDrafts] = useState<readonly Draft[]>([])
  const [editing, setEditing] = useState<number | null>(null)
  const [showSent, setShowSent] = useState(true)
  const nextId = useRef(1)
  const available = Boolean(target && onAnswer && answerable)

  const groups = useMemo(() => {
    const pins = settled.map((entry) => entry.pins)
    return sent && !settled.some((entry) => entry.text === sentText) ? [...pins, sent] : pins
  }, [settled, sent, sentText])
  const ready = drafts.filter((draft) => draft.note.trim())

  // Keeps the same (empty) list when there is nothing to drop, so cancelling an idle block doesn't re-render it.
  const cancel = () => { setActive(false); setDrafts((current) => current.length ? [] : current); setEditing(null) }
  // A block that can no longer send (the chat closed) or now shows another target drops its drafts.
  const key = available ? header : undefined
  const previousKey = useRef(key)
  useEffect(() => {
    if (previousKey.current === key) return
    previousKey.current = key
    setActive(false); setDrafts((current) => current.length ? [] : current); setEditing(null)
  }, [key])

  /** Closes the open note; a pin left without one goes. */
  const closeNote = () => {
    setDrafts((current) => current.filter((draft) => draft.id !== editing || draft.note.trim()))
    setEditing(null)
  }
  const place = (x: number, y: number) => {
    if (drafts.length >= REVIEW_LIMITS.pins) return
    const id = nextId.current++
    setDrafts((current) => [...current.filter((draft) => draft.id !== editing || draft.note.trim()), { id, x, y, note: '' }])
    setEditing(id)
    locate?.(x, y).then((near) => {
      if (near) setDrafts((current) => current.map((draft) => draft.id === id ? { ...draft, near } : draft))
    }, () => {})
  }
  const sendAll = () => {
    if (!target || !header || !ready.length) return
    const text = formatReviewMessage(target, ready)
    send(text, parseReviewMessage(header, text) ?? [])
    setShowSent(true)
    cancel()
  }

  // Esc and Cmd+Enter belong to comment mode while it is on, ahead of a maximised block's Esc and the composer's.
  const keys = useRef({ editing, closeNote, cancel, sendAll })
  useLayoutEffect(() => { keys.current = { editing, closeNote, cancel, sendAll } })
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return
      const current = keys.current
      if (event.key === 'Escape') {
        if (current.editing !== null) current.closeNote()
        else current.cancel()
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) current.sendAll()
      else return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [active])

  const count = ready.length === 1 ? '1 comment' : `${ready.length} comments`
  const actions: ChatBlockAction[] = !available ? [] : active ? [
    { key: 'comment-send', label: `Send ${count} (⌘↩)`, text: `Send ${count}`, icon: Send, disabled: !ready.length, onSelect: sendAll },
    { key: 'comment', label: 'Cancel comments (Esc)', text: 'Cancel', icon: X, onSelect: cancel },
  ] : [
    ...(groups.length ? [{ key: 'comment-sent', label: showSent ? 'Hide sent comments' : 'Show sent comments', icon: showSent ? Eye : EyeOff, pressed: showSent, onSelect: () => setShowSent((value) => !value) }] : []),
    { key: 'comment', label: 'Comment on this', text: 'Comment', icon: MessageSquarePlus, onSelect: () => { setActive(true); setShowSent(true) } },
  ]

  return {
    available, active, actions,
    status: active && !drafts.length ? 'Click to pin a comment · Esc to cancel' : undefined,
    /** Starts comment mode, for a block that opens a view first (a canvas board maximises a frame). */
    start: () => { if (available) { setActive(true); setShowSent(true) } },
    cancel,
    layer: { active, drafts, editing, groups: showSent ? groups : [], place, closeNote, edit: setEditing,
      dropNear: (id: number) => setDrafts((current) => current.map((draft) => draft.id === id ? { x: draft.x, y: draft.y, note: draft.note, id: draft.id } : draft)),
      setNote: (id: number, note: string) => setDrafts((current) => current.map((draft) => draft.id === id ? { ...draft, note: note.slice(0, REVIEW_LIMITS.note) } : draft)),
      remove: (id: number) => { setDrafts((current) => current.filter((draft) => draft.id !== id)); setEditing(null) } },
  }
}

export type InlineReview = ReturnType<typeof useInlineReview>

/**
 * The pins over a block's content box. It fills its positioned parent, or,
 * given `content` (a selector within that parent), sits on that element's box
 * (the image inside a padded picture, a scaled canvas frame). In comment mode a transparent capture
 * layer covers the content, so clicks over a live frame land here, not in
 * the page.
 */
export function ReviewLayer({ review, content, label }: { review: InlineReview; content?: string; label: string }) {
  const { active, drafts, editing, groups, place, closeNote, edit, setNote, dropNear, remove } = review.layer
  const layer = useRef<HTMLSpanElement>(null)
  const capture = useRef<HTMLButtonElement>(null)
  const [box, setBox] = useState<CSSProperties>()
  const shown = active || groups.length > 0

  useLayoutEffect(() => {
    const node = layer.current
    const parent = node?.parentElement
    if (!node || !parent || !content) return
    const find = () => parent.querySelector(content)
    const measure = () => {
      const target = find()
      if (!target) return setBox(undefined)
      const outer = parent.getBoundingClientRect()
      const inner = target.getBoundingClientRect()
      const left = inner.left - outer.left + parent.scrollLeft - parent.clientLeft
      const top = inner.top - outer.top + parent.scrollTop - parent.clientTop
      setBox((current) => current && current.left === left && current.top === top && current.width === inner.width && current.height === inner.height
        ? current : { left, top, width: inner.width, height: inner.height, right: 'auto', bottom: 'auto' })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    const target = find()
    if (target) observer.observe(target)
    return () => observer.disconnect()
  }, [content, shown])

  useEffect(() => { if (active && editing === null) capture.current?.focus({ preventScroll: true }) }, [active, editing])

  if (!shown) return <span ref={layer} hidden />
  const onCapture = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    // A keyboard press has no point; it pins the middle.
    if (event.detail === 0) return place(0.5, 0.5)
    const point = pinPoint(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY)
    place(point.x, point.y)
  }
  const at = (pin: ReviewPin): CSSProperties => ({ left: `${pin.x * 100}%`, top: `${pin.y * 100}%` })
  const open = drafts.find((draft) => draft.id === editing)
  return (
    <span ref={layer} className="chat-review-layer" data-active={active ? '' : undefined} style={box} onClick={(event) => event.stopPropagation()}>
      {active ? (
        <button ref={capture} type="button" className="chat-review-capture" aria-label={`Pin a comment on ${label}`} onClick={onCapture} />
      ) : null}
      {groups.flatMap((pins, group) => pins.map((pin, index) => (
        <span key={`sent-${group}-${index}`} className="chat-review-pin is-sent" style={at(pin)} role="img"
          aria-label={`Sent comment ${index + 1}: ${pin.note}`} title={pin.note} data-testid="chat-review-sent-pin">{index + 1}</span>
      )))}
      {drafts.map((draft, index) => (
        <button key={draft.id} type="button" className="chat-review-pin" style={at(draft)} aria-pressed={draft.id === editing}
          aria-label={`Comment ${index + 1}${draft.note ? `: ${draft.note}` : ''}`} title={draft.note || undefined}
          onClick={(event) => { event.stopPropagation(); edit(draft.id) }}>{index + 1}</button>
      ))}
      {open ? (
        <span className="chat-review-composer" style={at(open)} data-flip-x={open.x > 0.55 ? '' : undefined} data-flip-y={open.y > 0.55 ? '' : undefined}
          role="dialog" aria-label={`Comment ${drafts.indexOf(open) + 1}`}>
          {/* What the page says is under the pin: shown, and sent marked as the page's label, never as the user's words. */}
          {open.near ? (
            <span className="chat-review-near" title="Reported by the page under this pin; sent as the element's label">
              <span>Near the element labelled “<b>{open.near}</b>”</span>
              <button type="button" aria-label="Don't mention the element" onClick={() => dropNear(open.id)}><X aria-hidden="true" /></button>
            </span>
          ) : null}
          <textarea autoFocus rows={2} placeholder="Add a comment" aria-label="Comment" value={open.note}
            onChange={(event) => setNote(open.id, event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              closeNote()
            }} />
          <span className="chat-review-composer-bar">
            <span className="chat-review-hint">↩ add · ⌘↩ send all</span>
            <button type="button" className="chat-block-button chat-block-ghost" onClick={() => remove(open.id)}>Remove</button>
            <button type="button" className="chat-block-button" disabled={!open.note.trim()} onClick={closeNote}>Add</button>
          </span>
        </span>
      ) : null}
    </span>
  )
}
