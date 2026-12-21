import { createContext, use, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent } from 'react'
import { Eye, EyeOff, MessageSquarePlus, RotateCw, Send, X } from 'lucide-react'
import {
  formatReviewMessage, ownedReviewTexts, parseReviewMessage, pinPoint, reviewHeader, settledReviews, REVIEW_LIMITS,
  type ReviewPin, type ReviewTarget,
} from '../../shared/chat-inline-review'
import { CommandoUiActionsContext, CommandoUiReplyContext, useOptimisticSend } from './CommandoUiBlock'
import type { ChatBlockAction } from './ChatBlock'

type Draft = ReviewPin & { id: number }

/** Reads the text under a pin (fractions of the content box), where a block can; undefined when it can't. */
export type ReviewLocate = (x: number, y: number) => Promise<string | undefined>

/** Which block is in comment mode. Only one is at a time: starting one ends the other. */
export function createActiveReviewStore() {
  let active: string | null = null
  const listeners = new Set<() => void>()
  return {
    get: () => active,
    set: (id: string | null) => { if (active === id) return; active = id; for (const listener of listeners) listener() },
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
export type ActiveReviewStore = ReturnType<typeof createActiveReviewStore>
/** Shared by every chat on the page unless a subtree provides its own; a store, so a change re-renders only the two blocks it affects. */
export const ActiveReviewContext = createContext<ActiveReviewStore>(createActiveReviewStore())

const NO_OWNERS = new Map<string, readonly number[]>()

/**
 * Comment mode for a chat block that shows a visual: the user pins numbered
 * notes on it and sends them to the agent as one message through the pane's
 * send path (as commando-ui answers go). Sent pins are parsed back from the
 * transcript, so they stay on the block, muted, across reloads; a message
 * belongs to the latest copy of the block before it.
 * Without a send path (another host, a closed chat) there is no Comment action.
 */
export function useInlineReview(target: ReviewTarget | undefined, locate?: ReviewLocate) {
  const { onAnswer, positions, queued, refused, reviewOwners } = use(CommandoUiActionsContext)
  const { itemId, answerable } = use(CommandoUiReplyContext)
  const store = use(ActiveReviewContext)
  const id = useId()
  const header = target ? reviewHeader(target) : undefined
  const settled = useMemo(() => {
    if (!header) return []
    const order = itemId === undefined ? undefined : positions.replyOrder.get(itemId)
    return settledReviews(header, ownedReviewTexts(header, order, positions.userMessages, queued, reviewOwners ?? NO_OWNERS))
  }, [header, itemId, positions, queued, reviewOwners])
  // Pins just sent, with the header they went out under: a block that now shows another target (a canvas's other frame) doesn't show them.
  const { sent, sentText, send, clear } = useOptimisticSend<{ header: string; pins: ReviewPin[] }>((text) => settled.some((entry) => entry.text === text))
  const sentHere = sent?.header === header ? sent : undefined
  const sentSettled = Boolean(sentHere && settled.some((entry) => entry.text === sentText))
  // Once the transcript holds the review, it is shown from there and the optimistic copy goes. A queued one keeps it,
  // so the pins don't blink out between leaving the queue and arriving as a message.
  const delivered = sentSettled && !queued.includes(sentText ?? '')
  useEffect(() => { if (delivered) clear() }, [delivered, clear])
  const active = useSyncExternalStore(store.subscribe, () => store.get() === id)
  const [drafts, setDrafts] = useState<readonly Draft[]>([])
  const [editing, setEditing] = useState<number | null>(null)
  const [showSent, setShowSent] = useState(true)
  const nextId = useRef(1)
  /** The pin whose hit test may still answer: the one just placed, until its composer closes. */
  const awaitingHit = useRef<number | null>(null)
  const available = Boolean(target && onAnswer && answerable)
  /** The pins and notes of a send still in flight, kept until it is settled or queued, so a refusal can give them back. */
  const [submitted, setSubmitted] = useState<{ header: string; text: string; requestId: string; drafts: readonly Draft[] }>()
  /** The last send was refused: its comments are back as drafts, to retry. */
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!submitted || submitted.header !== header) return
    if (settled.some((entry) => entry.text === submitted.text)) { setSubmitted(undefined); return }
    if (!refused.includes(submitted.requestId)) return
    setSubmitted(undefined)
    setDrafts(submitted.drafts)
    setEditing(null)
    setFailed(true)
    // Back into comment mode, unless another block is in it: then the pins wait quietly with a Retry.
    if (store.get() === null) store.set(id)
  }, [submitted, header, settled, refused, store, id])

  const groups = useMemo(() => {
    const pins = settled.map((entry) => entry.pins)
    return sentHere && !sentSettled ? [...pins, sentHere.pins] : pins
  }, [settled, sentHere, sentSettled])
  const ready = drafts.filter((draft) => draft.note.trim())

  const start = () => { if (available) { store.set(id); setShowSent(true) } }
  const cancel = () => { if (store.get() === id) store.set(null) }
  // Leaving comment mode, by Esc or because another block started it, drops the drafts. The same (empty)
  // list is kept when there is nothing to drop, so an idle block doesn't re-render.
  useEffect(() => {
    if (active) return
    awaitingHit.current = null
    setDrafts((current) => current.length ? [] : current)
    setEditing(null)
    setFailed(false)
  }, [active])
  useEffect(() => () => { if (store.get() === id) store.set(null) }, [store, id])
  // A block that can no longer send (the chat closed) or now shows another target leaves comment mode.
  const key = available ? header : undefined
  const previousKey = useRef(key)
  useEffect(() => {
    if (previousKey.current === key) return
    previousKey.current = key
    if (store.get() === id) store.set(null)
  }, [key, store, id])

  /** Closes the open note; a pin left without one goes. */
  const closeNote = () => {
    awaitingHit.current = null
    setDrafts((current) => current.filter((draft) => draft.id !== editing || draft.note.trim()))
    setEditing(null)
  }
  const place = (x: number, y: number) => {
    if (drafts.length >= REVIEW_LIMITS.pins) return
    const pin = nextId.current++
    setDrafts((current) => [...current.filter((draft) => draft.id !== editing || draft.note.trim()), { id: pin, x, y, note: '' }])
    setEditing(pin)
    awaitingHit.current = pin
    locate?.(x, y).then((near) => {
      // Only while this pin's composer is still open from placing it, where the chip shows; a late answer could
      // otherwise add page text to a saved note that is then sent unseen.
      if (near && awaitingHit.current === pin) setDrafts((current) => current.map((draft) => draft.id === pin ? { ...draft, near } : draft))
    }, () => {})
  }
  const sendAll = () => {
    if (!target || !header || !ready.length) return
    const text = formatReviewMessage(target, ready)
    const requestId = send(text, { header, pins: parseReviewMessage(header, text) ?? [] })
    if (requestId) setSubmitted({ header, text: text.trim(), requestId, drafts: ready })
    setShowSent(true)
    setFailed(false)
    // A retry from the quiet bar isn't in comment mode, so its drafts are dropped here rather than on leaving it.
    setDrafts([])
    setEditing(null)
    cancel()
  }
  /** Esc and Cmd+Enter while comment mode is on; true when the key was this block's. */
  const handleKey = (event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'isComposing'>) => {
    if (event.isComposing) return false
    if (event.key === 'Escape') {
      if (editing !== null) closeNote()
      else cancel()
      return true
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { sendAll(); return true }
    return false
  }

  // With focus nowhere (on the page body), the keys still reach comment mode, ahead of a maximised block's Esc.
  // Keys typed anywhere else (the chat composer, another block) are left alone.
  const keys = useRef(handleKey)
  useLayoutEffect(() => { keys.current = handleKey })
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== document.body && event.target !== document.documentElement) return
      if (keys.current(event)) { event.preventDefault(); event.stopPropagation() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [active])

  const count = ready.length === 1 ? '1 comment' : `${ready.length} comments`
  const discard = () => { setDrafts([]); setEditing(null); setFailed(false) }
  const retry: ChatBlockAction = { key: 'comment-send', label: `Retry sending ${count} (⌘↩)`, text: 'Retry', icon: RotateCw, disabled: !ready.length, onSelect: sendAll }
  const actions: ChatBlockAction[] = !available ? [] : active ? [
    failed ? retry : { key: 'comment-send', label: `Send ${count} (⌘↩)`, text: `Send ${count}`, icon: Send, disabled: !ready.length, onSelect: sendAll },
    { key: 'comment', label: 'Cancel comments (Esc)', text: 'Cancel', icon: X, onSelect: cancel },
  ] : failed && drafts.length ? [
    retry,
    { key: 'comment', label: 'Discard unsent comments', text: 'Discard', icon: X, onSelect: discard },
  ] : [
    ...(groups.length ? [{ key: 'comment-sent', label: showSent ? 'Hide sent comments' : 'Show sent comments', icon: showSent ? Eye : EyeOff, pressed: showSent, onSelect: () => setShowSent((value) => !value) }] : []),
    { key: 'comment', label: 'Comment on this', text: 'Comment', icon: MessageSquarePlus, onSelect: start },
  ]

  return {
    available, active, actions,
    status: failed && drafts.length ? 'Send failed' : active && !drafts.length ? 'Click to pin a comment · Esc to cancel' : undefined,
    /** Starts comment mode, for a block that opens a view first (a canvas board maximises a frame). */
    start,
    cancel,
    layer: { active, drafts, editing, groups: showSent ? groups : [], place, closeNote, handleKey,
      // A restored pin waiting with Retry opens in comment mode, which takes it from any other block.
      edit: (pin: number) => { if (pin !== awaitingHit.current) awaitingHit.current = null; if (!active) store.set(id); setEditing(pin) },
      setNote: (pin: number, note: string) => setDrafts((current) => current.map((draft) => draft.id === pin ? { ...draft, note: note.slice(0, REVIEW_LIMITS.note) } : draft)),
      dropNear: (pin: number) => setDrafts((current) => current.map((draft) => draft.id === pin ? { x: draft.x, y: draft.y, note: draft.note, id: draft.id } : draft)),
      remove: (pin: number) => { awaitingHit.current = null; setDrafts((current) => current.filter((draft) => draft.id !== pin)); setEditing(null) } },
  }
}

export type InlineReview = ReturnType<typeof useInlineReview>

/**
 * The pins over a block's content box. It fills its positioned parent, or,
 * given `content` (a selector within that parent), sits on that element's box
 * (the image inside a padded picture, a scaled canvas frame). In comment mode
 * a transparent capture layer covers the content, so clicks over a live frame
 * land here, not in the page. Esc and Cmd+Enter are handled here, for keys
 * typed in this layer only.
 */
export function ReviewLayer({ review, content, label }: { review: InlineReview; content?: string; label: string }) {
  const { active, drafts, editing, groups, place, closeNote, handleKey, edit, setNote, dropNear, remove } = review.layer
  const layer = useRef<HTMLSpanElement>(null)
  const capture = useRef<HTMLButtonElement>(null)
  const [box, setBox] = useState<CSSProperties>()
  const shown = active || groups.length > 0 || drafts.length > 0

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
  // Ahead of a maximised block's Esc, which skips a handled (default-prevented) key.
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (active && handleKey(event.nativeEvent)) { event.preventDefault(); event.stopPropagation() }
  }
  const at = (pin: ReviewPin): CSSProperties => ({ left: `${pin.x * 100}%`, top: `${pin.y * 100}%` })
  const open = drafts.find((draft) => draft.id === editing)
  return (
    <span ref={layer} className="chat-review-layer" data-active={active ? '' : undefined} style={box} onClick={(event) => event.stopPropagation()} onKeyDown={onKeyDown}>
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
            <span className="chat-review-near" title={`Reported by the page under this pin; sent as the element's label: ${open.near}`}>
              <span>Near the element labelled “<b>{open.near}</b>”</span>
              <button type="button" aria-label="Don't mention the element" onClick={() => dropNear(open.id)}><X aria-hidden="true" /></button>
            </span>
          ) : null}
          <textarea autoFocus rows={2} placeholder="Add a comment" aria-label="Comment" value={open.note}
            onChange={(event) => setNote(open.id, event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              event.stopPropagation()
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
