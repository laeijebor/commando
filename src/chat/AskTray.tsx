import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { ArrowUp, Check, ChevronRight, ExternalLink, X } from 'lucide-react'
import { chatImageUrl, type ChatImageRef } from '../../shared/agent-chat'
import { fitAttachments } from '../../shared/chat-composer'
import type { SessionAsk } from '../../shared/protocol'
import { joinAskOptions } from '../../shared/session-asks'
import { relativeTime } from '../relativeTime'
import { prepareImage, type PreparedImage } from './attachImages'
import { ImageViewer, Thumbnail, type ViewableImage } from './ChatImages'
import { cn } from './cn'
import { Button } from './ui/button'
import { AskBriefLink, AskBriefView, canWriteAskBrief } from './AskBriefView'

const SENT_RETRY_MS = 15_000

/** An option picked for an ask, waiting to be sent with the others. */
export type AskAnswer = { ask: SessionAsk; answer: string }

/** An image pasted into a reply: previewed at once, sendable once it has uploaded. */
type ReplyImage = { key: string; name: string; previewUrl: string; ref?: ChatImageRef }
/** A reply typed in the tray, under its ask's options. */
type Reply = { text: string; images: readonly ReplyImage[]; error?: string }

const EMPTY_REPLY: Reply = { text: '', images: [] }

/** Unsent picks and replies by conversation, so leaving for an aside and back keeps them. */
type TrayDraft = { picked: ReadonlyMap<string, readonly string[]>; replies: ReadonlyMap<string, Reply> }
const trayDrafts = new Map<string, TrayDraft>()

/** A reply as it can outlive the tray: uploaded images previewed from the daemon, as a saved composer draft's are. */
function keepable(reply: Reply): Reply {
  const images = reply.images.flatMap((image) => image.ref ? [{ ...image, previewUrl: chatImageUrl(image.ref.id) }] : [])
  return { text: reply.text, images }
}

/** Names a reply's images by their place in the message, which carries every answer's images together. */
function imageNote(first: number, count: number): string {
  if (!count) return ''
  return count === 1 ? `[image ${first}]` : `[images ${first}–${first + count - 1}]`
}

export type AskTrayProps = {
  asks: readonly SessionAsk[]
  /** Not connected, so answers can't be sent. */
  disabled: boolean
  /** Keys of asks with a place in the conversation to jump back to. */
  anchored: ReadonlySet<string>
  /** Names the conversation, so unsent picks and replies survive the tray unmounting (a switch to an aside and back). */
  draftKey?: string
  /** Bumped to open the tray, e.g. from an inline marker. */
  openSignal?: number
  /** Sends every picked or typed answer as one message, with the images pasted into the replies. */
  onAnswer: (answers: readonly AskAnswer[], images?: readonly ChatImageRef[]) => void
  /** Uploads an image pasted into a reply; absent where the chat can't take images. */
  uploadImage?: (image: PreparedImage) => Promise<ChatImageRef>
  onJump: (ask: SessionAsk) => void
  /** Closes `ask` without answering; nothing is sent to the agent now, it hears on its next turn. */
  onDismiss?: (ask: SessionAsk) => void
  onBrief?: (ask: SessionAsk) => void
  onOpenBriefPage?: (ask: SessionAsk) => void
}

/**
 * Pinned above the composer: every question the agent is waiting on, until it is answered or
 * the agent resolves it, including the choice and approve blocks of its latest reply. It opens
 * whenever a new question arrives; collapsed, it's one line with the count and the first
 * question. Options are picked per question (several for a `multiple` one) and sent together.
 */
export function AskTray({ asks, disabled, anchored, draftKey, openSignal, onAnswer, uploadImage, onJump, onDismiss, onBrief, onOpenBriefPage }: AskTrayProps) {
  const [open, setOpen] = useState(true)
  const [whyOpen, setWhyOpen] = useState<ReadonlySet<string>>(new Set())
  const [briefOpen, setBriefOpen] = useState<ReadonlySet<string>>(new Set())
  const toggleBrief = (key: string) => setBriefOpen((current) => {
    const next = new Set(current)
    if (!next.delete(key)) next.add(key)
    return next
  })
  // Picked options by ask key, until they are sent; one each unless the ask takes several.
  const [saved] = useState(() => draftKey ? trayDrafts.get(draftKey) : undefined)
  const [picked, setPicked] = useState<ReadonlyMap<string, readonly string[]>>(() => saved?.picked ?? new Map())
  // Answers on their way: the ask stays, marked sent, until the daemon closes it.
  // A refused send leaves the ask open, so its options come back after a while.
  const [sent, setSent] = useState<ReadonlyMap<string, string>>(new Map())
  // Replies typed under an ask's options, by ask key; the box shows while the ask has one.
  const [replies, setReplies] = useState<ReadonlyMap<string, Reply>>(() => saved?.replies ?? new Map())
  // Taken back while mounted, and put away as the tray goes, so another tray on the same chat
  // (its pane and Commander's peek) never overwrites this one's mid-edit. An image still
  // uploading when the tray goes is left behind.
  const latest = useRef({ picked, replies })
  latest.current = { picked, replies }
  useLayoutEffect(() => {
    if (!draftKey) return
    // A tray this one replaces in the same commit ("Open in session") puts its draft away only
    // after this one has rendered, so the draft is read again here, before it is cleared.
    const draft = trayDrafts.get(draftKey)
    trayDrafts.delete(draftKey)
    if (draft && draft !== saved) {
      setPicked((current) => new Map([...draft.picked, ...current]))
      setReplies((current) => new Map([...draft.replies, ...current]))
    }
    return () => {
      const { picked: picks, replies: typed } = latest.current
      if (picks.size || typed.size) trayDrafts.set(draftKey, { picked: picks, replies: new Map([...typed].map(([key, reply]) => [key, keepable(reply)])) })
    }
  }, [draftKey, saved])
  const [viewing, setViewing] = useState<ViewableImage | null>(null)
  const closeViewer = useCallback(() => setViewing(null), [])
  // Object URLs for previews, released as their images go or the tray unmounts.
  const previews = useRef(new Set<string>())
  useEffect(() => () => {
    for (const url of previews.current) URL.revokeObjectURL(url)
  }, [])
  const release = (images: readonly ReplyImage[]) => {
    for (const image of images) {
      URL.revokeObjectURL(image.previewUrl)
      previews.current.delete(image.previewUrl)
    }
  }
  // The reply box to focus once it renders, and the Reply… button to focus once a box closes.
  const focusReply = useRef<string | null>(null)
  const focusReplyButton = useRef<string | null>(null)
  const known = useRef<ReadonlySet<string>>(new Set(asks.map((ask) => ask.key)))
  useEffect(() => { if (openSignal) setOpen(true) }, [openSignal])
  useEffect(() => {
    if (asks.some((ask) => !known.current.has(ask.key))) setOpen(true)
    known.current = new Set(asks.map((ask) => ask.key))
    setBriefOpen((current) => {
      const kept = [...current].filter((key) => asks.some((ask) => ask.key === key))
      return kept.length === current.size ? current : new Set(kept)
    })
    // An ask that closed or was raised again without an option drops its picks.
    setPicked((current) => {
      const kept = [...current].filter(([key, options]) => asks.some((ask) => ask.key === key && options.every((option) => ask.options.includes(option))))
      return kept.length === current.size ? current : new Map(kept)
    })
    setSent((current) => {
      const kept = [...current].filter(([key]) => asks.some((ask) => ask.key === key))
      return kept.length === current.size ? current : new Map(kept)
    })
    setReplies((current) => {
      const kept = [...current].filter(([key]) => asks.some((ask) => ask.key === key))
      if (kept.length === current.size) return current
      for (const [key, reply] of current) if (!asks.some((ask) => ask.key === key)) release(reply.images)
      return new Map(kept)
    })
  }, [asks])
  if (!asks.length) return null
  const waiting = asks.filter((ask) => !sent.has(ask.key))
  const isBriefExpanded = (ask: SessionAsk) => ask.brief?.state === 'writing' || (ask.brief?.state === 'failed' && Boolean(ask.brief.previous)) || briefOpen.has(ask.key)
  const unbriefed = waiting.filter((ask) => !ask.brief && canWriteAskBrief(ask))
  const first = waiting[0] ?? asks[0]!
  const now = Date.now()
  // Each answer is its picks and its typed reply; images are numbered across the whole message.
  let imageCount = 0
  const images: ChatImageRef[] = []
  let uploading = false
  const choices: AskAnswer[] = waiting.flatMap((ask) => {
    const options = picked.get(ask.key) ?? []
    const reply = replies.get(ask.key)
    const text = reply?.text.trim() ?? ''
    const attached = reply?.images ?? []
    if (!options.length && !text && !attached.length) return []
    if (attached.some((image) => !image.ref)) uploading = true
    const note = imageNote(imageCount + 1, attached.length)
    imageCount += attached.length
    images.push(...attached.flatMap((image) => image.ref ? [image.ref] : []))
    const answer = [[options.length ? joinAskOptions(ask, options) : '', text].filter(Boolean).join(' — '), note].filter(Boolean).join(' ')
    return [{ ask, answer }]
  })
  const pick = (ask: SessionAsk, option: string) => setPicked((current) => {
    const next = new Map(current)
    const options = current.get(ask.key) ?? []
    const toggled = options.includes(option) ? options.filter((entry) => entry !== option) : ask.multiple ? [...options, option] : [option]
    if (toggled.length) next.set(ask.key, toggled)
    else next.delete(ask.key)
    return next
  })
  const unpick = (keys: readonly string[]) => setPicked((current) => {
    const next = new Map(current)
    for (const key of keys) next.delete(key)
    return next
  })
  const updateReply = (key: string, change: (reply: Reply) => Reply | null) => setReplies((current) => {
    const next = new Map(current)
    const updated = change(current.get(key) ?? EMPTY_REPLY)
    if (updated) next.set(key, updated)
    else next.delete(key)
    return next
  })
  const closeReply = (key: string, refocus = false) => {
    release(replies.get(key)?.images ?? [])
    updateReply(key, () => null)
    if (refocus) focusReplyButton.current = key
  }
  const openReply = (ask: SessionAsk) => {
    focusReply.current = ask.key
    updateReply(ask.key, (reply) => reply)
  }
  const attach = (ask: SessionAsk, files: readonly File[]) => {
    if (!uploadImage) {
      updateReply(ask.key, (reply) => ({ ...reply, error: 'Restart this chat to attach images' }))
      return
    }
    const attachedElsewhere = [...replies].reduce((total, [, reply]) => total + reply.images.length, 0)
    const fit = fitAttachments(attachedElsewhere, files.length)
    updateReply(ask.key, ({ error: _, ...reply }) => fit.error ? { ...reply, error: fit.error } : reply)
    for (const file of files.slice(0, fit.accepted)) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      const previewUrl = URL.createObjectURL(file)
      previews.current.add(previewUrl)
      const name = file.name || 'pasted image'
      updateReply(ask.key, (reply) => ({ ...reply, images: [...reply.images, { key, name, previewUrl }] }))
      // A reply discarded, sent or stripped of this image meanwhile takes no late result.
      const settle = (change: (image: ReplyImage) => ReplyImage | null, error?: string) => setReplies((current) => {
        const reply = current.get(ask.key)
        if (!reply?.images.some((image) => image.key === key)) return current
        const images = reply.images.flatMap((image) => {
          if (image.key !== key) return [image]
          const changed = change(image)
          if (!changed) release([image])
          return changed ? [changed] : []
        })
        return new Map(current).set(ask.key, { ...reply, images, ...(error ? { error } : {}) })
      })
      void (async () => {
        const prepared = await prepareImage(file)
        if (!prepared.ok) return settle(() => null, prepared.error)
        try {
          const ref = await uploadImage(prepared.image)
          settle((image) => ({ ...image, name: prepared.image.name, ref }))
        } catch (error) {
          settle(() => null, `${name} didn't upload: ${error instanceof Error ? error.message : String(error)}`)
        }
      })()
    }
  }
  const removeImage = (ask: SessionAsk, key: string) => updateReply(ask.key, ({ error: _, ...reply }) => {
    release(reply.images.filter((image) => image.key === key))
    return { ...reply, images: reply.images.filter((image) => image.key !== key) }
  })
  const canSend = !disabled && !uploading && choices.length > 0
  const send = () => {
    if (!canSend) return
    if (images.length) onAnswer(choices, images)
    else onAnswer(choices)
    const keys = choices.map(({ ask }) => ask.key)
    unpick(keys)
    // Kept, not released: a send that never closes its asks gives the replies back too.
    const typed = new Map(keys.flatMap((key) => {
      const reply = replies.get(key)
      return reply ? [[key, reply] as const] : []
    }))
    setReplies((current) => new Map([...current].filter(([key]) => !keys.includes(key))))
    setSent((current) => {
      const next = new Map(current)
      for (const { ask, answer } of choices) next.set(ask.key, answer)
      return next
    })
    // A send that never closed its asks gives the picks and replies back, so one Send retries them all.
    window.setTimeout(() => setSent((current) => {
      const stale = choices.filter(({ ask, answer }) => current.get(ask.key) === answer)
      const staleKeys = stale.map(({ ask }) => ask.key)
      // Answers that went through no longer need their previews.
      for (const [key, reply] of typed) if (!staleKeys.includes(key)) release(reply.images)
      if (!stale.length) return current
      setPicked((picks) => new Map([...picks, ...staleKeys.flatMap((key) => picked.get(key)?.length ? [[key, picked.get(key)!] as const] : [])]))
      setReplies((current) => new Map([...current, ...staleKeys.flatMap((key) => typed.has(key) ? [[key, typed.get(key)!] as const] : [])]))
      const next = new Map(current)
      for (const key of staleKeys) next.delete(key)
      return next
    }), SENT_RETRY_MS)
  }
  const onReplyKeyDown = (ask: SessionAsk, event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && !event.shiftKey) {
      // Enter sends every answer, as the Send button does; Shift+Enter starts a new line.
      event.preventDefault()
      send()
    } else if (event.key === 'Escape') {
      // Handled here, so the pane's Escape (closing an aside, leaving a subagent) leaves a reply alone.
      event.preventDefault()
      const reply = replies.get(ask.key)
      if (reply && !reply.text && !reply.images.length) closeReply(ask.key, true)
    }
  }
  const onReplyPaste = (ask: SessionAsk, event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files].filter((file) => file.type.startsWith('image/'))
    if (!files.length) return
    event.preventDefault()
    attach(ask, files)
  }
  const onReplyDrop = (ask: SessionAsk, event: DragEvent<HTMLTextAreaElement>) => {
    const files = [...event.dataTransfer.files].filter((file) => file.type.startsWith('image/'))
    if (!files.length) return
    event.preventDefault()
    attach(ask, files)
  }
  const ownPicks = waiting.length === 1 ? picked.get(waiting[0]!.key)?.length ?? 0 : 0
  const sendLabel = choices.length > 1 ? `Send ${choices.length} answers` : 'Send answer'
  return (
    <div className="chat-ask-tray" data-testid="ask-tray">
      <div className={cn('chat-ask-panel', open && 'open')}>
        <div className="chat-ask-heading">
          <button type="button" className="chat-ask-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            <ChevronRight className="chat-ask-chevron size-3.5 shrink-0" aria-hidden="true" />
            <span className="chat-ask-diamond" aria-hidden="true">◆</span>
            <b className="shrink-0">Waiting on you</b>
            <span className="chat-ask-count" aria-label={`${waiting.length} open`}>{waiting.length}</span>
            {!open ? <span className="min-w-0 flex-1 truncate text-muted-foreground">{first.question}</span> : <span className="flex-1" />}
            <span className="shrink-0 text-2xs text-muted-foreground">asked {relativeTime(first.askedAt, now).replace('Just now', 'just now')}</span>
          </button>
          {open && onBrief && unbriefed.length >= 2 ? <div className="chat-ask-brief-all"><Button size="xs" variant="ghost-muted" disabled={disabled} onClick={() => unbriefed.forEach((ask) => onBrief(ask))}>✦ Brief all</Button></div> : null}
        </div>
        {open ? (
          <>
            <ul className={cn('chat-ask-list', asks.some(isBriefExpanded) && 'has-expanded-brief')} aria-label="Questions waiting on you">
              {asks.map((ask) => {
                const answered = sent.get(ask.key)
                const choice = picked.get(ask.key) ?? []
                const reply = replies.get(ask.key)
                const showWhy = whyOpen.has(ask.key)
                const showBrief = isBriefExpanded(ask)
                const answerControls = answered !== undefined ? (
                  <p className="chat-ask-sent text-success" role="status"><Check className="size-3.5" aria-hidden="true" /> Sent “{answered}”</p>
                ) : (
                  <div className="chat-ask-options" role="group" aria-label={ask.question}>
                    {ask.multiple ? <span className="chat-ask-hint text-2xs text-muted-foreground">Pick any</span> : null}
                    {ask.options.map((option, index) => {
                      const chosen = choice.includes(option)
                      const recommended = index === ask.recommend
                      return (
                        <Button key={option} size="xs" variant={chosen ? 'default' : 'outline'} disabled={disabled} aria-pressed={chosen}
                          className={cn(recommended && !chosen && 'chat-ask-recommended')}
                          title={recommended ? 'Recommended by the agent' : undefined}
                          onClick={() => pick(ask, option)}>
                          {chosen ? <Check className="size-3" aria-hidden="true" /> : null}
                          {option}{recommended ? ' (recommended)' : ''}
                        </Button>
                      )
                    })}
                    {/* A block takes only its own options, as it does in the reply. */}
                    {ask.block || reply ? null : (
                      <Button size="xs" variant="ghost-muted" onClick={() => openReply(ask)} ref={(node) => {
                        if (node && focusReplyButton.current === ask.key) {
                          focusReplyButton.current = null
                          node.focus()
                        }
                      }}>Reply…</Button>
                    )}
                  </div>
                )
                return (
                  <li key={ask.key} className={cn('chat-ask-item', answered !== undefined && 'sent')}>
                    <div className="chat-ask-item-head">
                      <h4>{ask.question}</h4>
                      {onDismiss && answered === undefined ? (
                        <Button size="xs" variant="ghost-muted" className="chat-ask-dismiss" aria-label={`Dismiss “${ask.question}”`}
                          title="Dismiss without answering; the agent is told on its next turn"
                          onClick={() => { unpick([ask.key]); closeReply(ask.key); onDismiss(ask) }}>
                          <X className="size-3" aria-hidden="true" /> Dismiss
                        </Button>
                      ) : null}
                    </div>
                    {ask.context ? <p className="chat-ask-context">{ask.context}</p> : null}
                    {ask.why && showWhy ? <p className="chat-ask-why">{ask.why}</p> : null}
                    {answerControls}
                    {reply && answered === undefined ? (
                      <div className="chat-ask-reply">
                        {reply.images.length ? (
                          <div className="chat-ask-reply-images" role="group" aria-label="Attached images">
                            {reply.images.map((image) => (
                              <Thumbnail key={image.key} size="sm" src={image.previewUrl} name={image.name} busy={!image.ref}
                                onOpen={() => setViewing({ src: image.previewUrl, name: image.name })}
                                onRemove={() => removeImage(ask, image.key)} />
                            ))}
                          </div>
                        ) : null}
                        <div className="chat-ask-reply-row">
                          <textarea
                            ref={(node) => {
                              if (node && focusReply.current === ask.key) {
                                focusReply.current = null
                                node.focus()
                                // Near the list's bottom edge, the new box would sit half out of view.
                                node.scrollIntoView?.({ block: 'nearest' })
                              }
                            }}
                            rows={1}
                            value={reply.text}
                            aria-label={`Reply to “${ask.question}”`}
                            placeholder={choice.length ? 'Add to your pick…' : uploadImage ? 'Type a reply, or paste an image…' : 'Type a reply…'}
                            onChange={(event) => { const text = event.target.value; updateReply(ask.key, (current) => ({ ...current, text })) }}
                            onKeyDown={(event) => onReplyKeyDown(ask, event)}
                            onPaste={(event) => onReplyPaste(ask, event)}
                            onDragOver={(event) => {
                              if (!event.dataTransfer.types.includes('Files')) return
                              event.preventDefault()
                              event.dataTransfer.dropEffect = 'copy'
                            }}
                            onDrop={(event) => onReplyDrop(ask, event)}
                          />
                          <Button size="xs" variant="ghost-muted" className="chat-ask-reply-close" aria-label={`Discard reply to “${ask.question}”`} title="Discard reply"
                            onClick={() => closeReply(ask.key, true)}>
                            <X className="size-3" aria-hidden="true" />
                          </Button>
                        </div>
                        {reply.error ? (
                          <p className="chat-ask-reply-error text-destructive" role="alert">
                            <span className="min-w-0 flex-1">{reply.error}</span>
                            <button type="button" aria-label="Dismiss" onClick={() => updateReply(ask.key, ({ error: _, ...rest }) => rest)}>
                              <X className="size-3" aria-hidden="true" />
                            </button>
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                    {onBrief || ask.brief || ask.needsContext || ask.why || anchored.has(ask.key) || ask.link ? (
                      <div className="chat-ask-links">
                        <AskBriefLink ask={ask} expanded={showBrief} onToggle={() => toggleBrief(ask.key)} onBrief={onBrief} disabled={disabled} />
                        {ask.why ? (
                          <button type="button" aria-expanded={showWhy} onClick={() => setWhyOpen((current) => {
                            const next = new Set(current)
                            if (!next.delete(ask.key)) next.add(ask.key)
                            return next
                          })}>{showWhy ? 'Hide why' : 'Why it matters'}</button>
                        ) : null}
                        {anchored.has(ask.key) ? <button type="button" onClick={() => onJump(ask)}>Jump to where I asked <ArrowUp className="size-3" aria-hidden="true" /></button> : null}
                        {ask.link ? <a href={ask.link} target="_blank" rel="noopener noreferrer">Open link <ExternalLink className="size-3" aria-hidden="true" /></a> : null}
                      </div>
                    ) : null}
                    {showBrief ? <AskBriefView ask={ask} onBrief={onBrief} onOpenBriefPage={onOpenBriefPage}
                      onCollapse={() => toggleBrief(ask.key)} disabled={disabled}
                      decide={answerControls}
                      onCorrection={answered === undefined && !ask.block ? () => {
                        focusReply.current = ask.key
                        updateReply(ask.key, (current) => current.text ? current : { ...current, text: 'About the brief: ' })
                      } : undefined} /> : null}
                  </li>
                )
              })}
            </ul>
            {waiting.length ? (
              <div className="chat-ask-actions">
                <span className="text-muted-foreground">
                  {/* Several questions count answered questions; one counts its picked options. */}
                  {waiting.length > 1 ? `${choices.length} of ${waiting.length} answered` : ownPicks ? `${ownPicks} picked` : choices.length ? 'Ready to send' : 'Pick or type an answer'}
                  {choices.length && choices.length < waiting.length ? ' · the rest stay open' : ''}
                  {uploading ? ' · uploading images…' : ''}
                </span>
                <Button size="xs" disabled={!canSend} onClick={send}>{sendLabel}</Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      <ImageViewer image={viewing} onClose={closeViewer} />
    </div>
  )
}
