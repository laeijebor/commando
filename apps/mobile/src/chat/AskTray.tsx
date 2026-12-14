import { useEffect, useRef, useState } from 'react'
import { Keyboard, Linking, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import Feather from '@expo/vector-icons/Feather'

import type { SessionAsk } from '@commando/protocol'
import type { AskBriefState } from '../../../../shared/ask-briefs'

import type { Host } from '../hosts/types'
import { relativeTime } from '../time'
import { useTheme } from '../theme'
import { Button, withAlpha } from '../ui/primitives'
import { keepPicks, pickedAnswer, pickedAnswers, takesSeveral, togglePick, type AskAnswer, type AskPicks } from './asks'
import { AskBriefSheet } from './AskBriefSheet'
import { briefReadMinutes, canWriteAskBrief, writeAskBrief } from './askBriefs'

/** A send the daemon never closed gives its picks back after this long, so one Send retries them. */
export const ASK_SENT_RETRY_MS = 15_000

export type AskTrayProps = {
  host: Host
  paneId: string
  asks: readonly SessionAsk[]
  /** Not connected, so answers can't be sent. */
  disabled: boolean
  /** Keys of asks with a reply in the chat to jump back to. */
  anchored: ReadonlySet<string>
  /** Bumped to open the tray, e.g. from a reply's inline marker. */
  openSignal?: number
  /** Sends every picked answer as one message. */
  onAnswer: (answers: readonly AskAnswer[]) => void
  /** Starts a free-text answer to `ask` (after its own pick, if any) in the composer, below the other answers picked so far. */
  onReply: (ask: SessionAsk, picked: readonly AskAnswer[], current?: string) => void
  onJump: (ask: SessionAsk) => void
}

function safeLink(link: string | undefined): string | null {
  if (!link) return null
  try {
    const protocol = new URL(link).protocol
    return protocol === 'https:' || protocol === 'http:' ? link : null
  } catch {
    return null
  }
}

/**
 * Pinned above the composer: every question the agent is waiting on, until it
 * is answered or the agent resolves it — the web's AskTray. It opens whenever a
 * new question arrives; collapsed, it's one line with the count and the first
 * question. Options are picked per question and go out together in one message.
 */
export function AskTray({ host, paneId, asks, disabled, anchored, openSignal, onAnswer, onReply, onJump }: AskTrayProps): React.JSX.Element | null {
  const theme = useTheme()
  const { height } = useWindowDimensions()
  // The keyboard takes half the phone: an open tray then leaves the composer no room. So the tray
  // folds while it is up, and anything that would open it (a new question, the reply's marker)
  // opens it once the keyboard goes down instead.
  const keyboardUp = useRef(Keyboard.isVisible())
  const openWhenHidden = useRef(keyboardUp.current)
  const [open, setOpen] = useState(() => !keyboardUp.current)
  useEffect(() => {
    const shown = Keyboard.addListener('keyboardDidShow', () => {
      keyboardUp.current = true
      setOpen(false)
    })
    const hidden = Keyboard.addListener('keyboardDidHide', () => {
      keyboardUp.current = false
      if (openWhenHidden.current) setOpen(true)
      openWhenHidden.current = false
    })
    return () => { shown.remove(); hidden.remove() }
  }, [])
  const reveal = (dismissKeyboard: boolean) => {
    if (!keyboardUp.current) { setOpen(true); return }
    openWhenHidden.current = true
    // Asked for from the chat (the marker): put the keyboard away so the tray can open now.
    if (dismissKeyboard) Keyboard.dismiss()
  }
  // The header: folding is immediate; opening goes through the keyboard like the marker does.
  const toggle = () => {
    if (open) { openWhenHidden.current = false; setOpen(false); return }
    reveal(true)
  }
  const [whyOpen, setWhyOpen] = useState<ReadonlySet<string>>(new Set())
  const [picks, setPicks] = useState<AskPicks>(new Map())
  // Answers on their way: the ask stays, marked sent, until the daemon closes it.
  const [sent, setSent] = useState<ReadonlyMap<string, string>>(new Map())
  const known = useRef<ReadonlySet<string>>(new Set(asks.map((ask) => ask.key)))
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())
  useEffect(() => () => { timers.current.forEach(clearTimeout) }, [])
  useEffect(() => { if (openSignal) reveal(true) }, [openSignal])
  useEffect(() => {
    // A new question doesn't take the keyboard away from a message being written.
    if (asks.some((ask) => !known.current.has(ask.key))) reveal(false)
    known.current = new Set(asks.map((ask) => ask.key))
    setPicks((current) => keepPicks(current, asks))
    setSent((current) => {
      const kept = [...current].filter(([key]) => asks.some((ask) => ask.key === key))
      return kept.length === current.size ? current : new Map(kept)
    })
  }, [asks])
  if (!asks.length) return null
  const waiting = asks.filter((ask) => !sent.has(ask.key))
  const first = waiting[0] ?? asks[0]!
  const choices = pickedAnswers(waiting, picks)
  const unpick = (keys: readonly string[]) => setPicks((current) => {
    const next = new Map(current)
    for (const key of keys) next.delete(key)
    return next
  })
  const send = () => {
    if (!choices.length || disabled) return
    onAnswer(choices)
    // What was picked, to give back as it was if the send never closes its asks.
    const given = new Map(choices.map(({ ask }) => [ask.key, picks.get(ask.key) ?? []] as const))
    unpick(choices.map(({ ask }) => ask.key))
    setSent((current) => new Map([...current, ...choices.map(({ ask, answer }) => [ask.key, answer] as const)]))
    const timer = setTimeout(() => {
      timers.current.delete(timer)
      setSent((current) => {
        const stale = choices.filter(({ ask, answer }) => current.get(ask.key) === answer)
        if (!stale.length) return current
        setPicks((existing) => new Map([...existing, ...stale.map(({ ask }) => [ask.key, given.get(ask.key) ?? []] as const)]))
        const next = new Map(current)
        for (const { ask } of stale) next.delete(ask.key)
        return next
      })
    }, ASK_SENT_RETRY_MS)
    timers.current.add(timer)
  }
  const reply = (ask: SessionAsk) => {
    const others = choices.filter((choice) => choice.ask.key !== ask.key)
    onReply(ask, others, pickedAnswer(ask, picks))
    unpick([ask.key, ...others.map((choice) => choice.ask.key)])
    // The reply is written in the composer; the folded tray leaves it the room.
    setOpen(false)
  }
  const sendLabel = choices.length > 1 ? `Send ${choices.length} answers` : 'Send answer'
  const status = waiting.length > 1
    ? `${choices.length} of ${waiting.length} picked${choices.length && choices.length < waiting.length ? ' · the rest stay open' : ''}`
    : choices.length ? '1 picked' : 'Pick an answer'
  const age = relativeTime(first.askedAt)
  return (
    <View style={[styles.tray, { backgroundColor: theme.surface, borderColor: withAlpha(theme.purple, 0.35) }]} testID="ask-tray">
      <Pressable
        accessibilityLabel={`Waiting on you: ${waiting.length} open`}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={toggle}
        style={styles.head}
      >
        <Feather color={theme.muted} name={open ? 'chevron-down' : 'chevron-right'} size={14} />
        <Text style={[styles.diamond, { color: theme.purple }]}>◆</Text>
        <Text style={[styles.title, { color: theme.text }]}>Waiting on you</Text>
        <Text style={[styles.count, { color: theme.textSoft, backgroundColor: withAlpha(theme.purple, 0.3) }]}>{waiting.length}</Text>
        {!open ? <Text numberOfLines={1} style={[styles.collapsed, { color: theme.muted }]}>{first.question}</Text> : <View style={styles.spacer} />}
        {age ? <Text style={[styles.age, { color: theme.textDim }]}>asked {age === 'now' ? 'just now' : `${age} ago`}</Text> : null}
      </Pressable>
      {open ? (
        <>
          <ScrollView accessibilityLabel="Questions waiting on you" keyboardShouldPersistTaps="handled" style={[styles.list, { maxHeight: Math.min(300, height * 0.38) }]} contentContainerStyle={styles.listContent}>
            {asks.map((ask) => {
              const answered = sent.get(ask.key)
              const chosen = picks.get(ask.key) ?? []
              const showWhy = whyOpen.has(ask.key)
              const link = safeLink(ask.link)
              return (
                <View key={ask.key} style={[styles.item, { borderColor: theme.border, backgroundColor: theme.surfaceDeep, opacity: answered !== undefined ? 0.6 : 1 }]} testID={`ask-${ask.key}`}>
                  <Text selectable style={[styles.question, { color: theme.text }]}>{ask.question}</Text>
                  {ask.context ? <Text selectable style={[styles.context, { color: theme.muted }]}>{ask.context}</Text> : null}
                  {ask.why && showWhy ? <Text selectable style={[styles.context, { color: theme.textSoft }]}>{ask.why}</Text> : null}
                  <AskBriefAction ask={ask} host={host} paneId={paneId} chosen={chosen} disabled={disabled || answered !== undefined}
                    onPick={(option) => setPicks((current) => togglePick(current, ask, option))} onReply={() => reply(ask)} />
                  {answered !== undefined ? (
                    <Text accessibilityLiveRegion="polite" style={[styles.sent, { color: theme.green }]}>✓ Sent “{answered}”</Text>
                  ) : (
                    <View accessibilityLabel={ask.question} style={styles.options}>
                      {ask.options.map((option, index) => {
                        const picked = chosen.includes(option)
                        const recommended = index === ask.recommend
                        return (
                          <Pressable
                            accessibilityHint={recommended ? 'Recommended by the agent' : undefined}
                            accessibilityRole={takesSeveral(ask) ? 'checkbox' : 'button'}
                            accessibilityState={{ selected: picked, checked: takesSeveral(ask) ? picked : undefined, disabled }}
                            disabled={disabled}
                            key={option}
                            onPress={() => setPicks((current) => togglePick(current, ask, option))}
                            style={[styles.option, {
                              backgroundColor: picked ? theme.accent : 'transparent',
                              borderColor: picked ? theme.accent : recommended ? withAlpha(theme.purple, 0.7) : theme.borderMid,
                              opacity: disabled ? 0.5 : 1,
                            }]}
                          >
                            <Text style={[styles.optionLabel, { color: picked ? theme.accentInk : theme.textSoft }]}>
                              {picked ? '✓ ' : ''}{option}{recommended ? ' (recommended)' : ''}
                            </Text>
                          </Pressable>
                        )
                      })}
                      <Pressable accessibilityRole="button" onPress={() => reply(ask)} style={styles.reply}>
                        <Text style={[styles.optionLabel, { color: theme.muted }]}>Reply…</Text>
                      </Pressable>
                    </View>
                  )}
                  {ask.why || anchored.has(ask.key) || link ? (
                    <View style={styles.links}>
                      {ask.why ? (
                        <Pressable accessibilityRole="button" accessibilityState={{ expanded: showWhy }} hitSlop={6} onPress={() => setWhyOpen((current) => {
                          const next = new Set(current)
                          if (!next.delete(ask.key)) next.add(ask.key)
                          return next
                        })}>
                          <Text style={[styles.link, { color: theme.accent }]}>{showWhy ? 'Hide why' : 'Why it matters'}</Text>
                        </Pressable>
                      ) : null}
                      {anchored.has(ask.key) ? (
                        <Pressable accessibilityRole="button" hitSlop={6} onPress={() => onJump(ask)}>
                          <Text style={[styles.link, { color: theme.accent }]}>Jump to where I asked ↑</Text>
                        </Pressable>
                      ) : null}
                      {link ? (
                        <Pressable accessibilityRole="link" hitSlop={6} onPress={() => { void Promise.resolve(Linking.openURL(link)).catch(() => undefined) }}>
                          <Text style={[styles.link, { color: theme.accent }]}>Open link ↗</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              )
            })}
          </ScrollView>
          {waiting.length ? (
            <View style={[styles.actions, { borderTopColor: theme.border }]}>
              <Text style={[styles.status, { color: theme.muted }]}>{status}</Text>
              <Button disabled={disabled || !choices.length} label={sendLabel} onPress={send} style={styles.send} variant="primary" />
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  )
}

/** Kept per ask key so stream updates refresh an open sheet without losing the tray's picks. */
function AskBriefAction({ ask, host, paneId, chosen, disabled, onPick, onReply }: {
  ask: SessionAsk
  host: Host
  paneId: string
  chosen: readonly string[]
  disabled: boolean
  onPick: (option: string) => void
  onReply: () => void
}): React.JSX.Element {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState<{ source: SessionAsk; startedAt: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const writable = canWriteAskBrief(ask)
  useEffect(() => { setError(null) }, [ask.brief, ask.question])
  // A 202 acknowledges the request; keep showing progress until the stream replaces this ask.
  const submitting = pending?.source === ask
  const previous = ask.brief?.state === 'ready' ? ask.brief.brief : ask.brief?.previous
  const state: AskBriefState | undefined = submitting
    ? { state: 'writing', startedAt: pending.startedAt, steps: [], previous }
    : error ? { state: 'failed', at: Date.now(), reason: error, previous } : ask.brief
  const write = async () => {
    if (!writable || disabled || inFlight.current || state?.state === 'writing') return
    inFlight.current = true
    setPending({ source: ask, startedAt: Date.now() })
    setError(null)
    setOpen(true)
    try {
      await writeAskBrief(host, paneId, ask.key)
    } catch (cause) {
      setPending(null)
      setError(cause instanceof Error ? cause.message : 'Could not write brief')
    } finally {
      inFlight.current = false
    }
  }
  const readPrevious = !writable && state?.state === 'failed' && !!state.previous
  const label = state?.state === 'ready' || readPrevious ? '✦ Read brief'
    : state?.state === 'writing' ? 'Writing brief…'
      : state?.state === 'failed' ? 'Brief failed · Try again' : '✦ Brief me'
  const color = state?.state === 'writing' ? theme.cyan : state?.state === 'failed' ? theme.red : theme.accent
  const canRead = state?.state === 'ready' || state?.state === 'writing' || readPrevious
  return (
    <>
      <View style={styles.briefRow}>
        {canRead || writable ? <Pressable accessibilityRole="button" disabled={!canRead && disabled} accessibilityState={{ disabled: !canRead && disabled }}
          onPress={() => { if (canRead) setOpen(true); else void write() }} style={styles.briefAction}>
          <Text style={[styles.link, { color }, state?.state === 'writing' ? [styles.chip, { borderColor: withAlpha(color, 0.45), backgroundColor: withAlpha(color, 0.08) }] : undefined]}>{label}</Text>
        </Pressable> : state?.state === 'failed' ? <Text style={[styles.link, { color: theme.red }]}>Brief failed</Text> : null}
        {state?.state === 'ready' ? <Text style={[styles.chip, { color: theme.accent, borderColor: withAlpha(theme.accent, 0.5), backgroundColor: withAlpha(theme.accent, 0.12) }]}>Brief ready · {briefReadMinutes(state.brief)} min read</Text> : null}
        {ask.needsContext ? <Text style={[styles.chip, { color: theme.amber, borderColor: withAlpha(theme.amber, 0.45), backgroundColor: withAlpha(theme.amber, 0.1) }]}>Needs context</Text> : null}
      </View>
      {open && state ? <AskBriefSheet ask={ask} state={state} chosen={chosen} disabled={disabled} onClose={() => setOpen(false)} onPick={onPick} onReply={onReply} onRegenerate={() => void write()} /> : null}
    </>
  )
}

const styles = StyleSheet.create({
  tray: { flexShrink: 0, marginHorizontal: 12, marginBottom: 6, borderWidth: 1, borderRadius: 12, overflow: 'hidden' },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 8, minHeight: 36 },
  diamond: { fontSize: 11 },
  title: { fontSize: 13, fontWeight: '700' },
  count: { fontSize: 11, fontWeight: '600', minWidth: 18, textAlign: 'center', borderRadius: 9, paddingHorizontal: 5, overflow: 'hidden' },
  collapsed: { flex: 1, fontSize: 12.5 },
  spacer: { flex: 1 },
  age: { fontSize: 11 },
  list: { flexGrow: 0 },
  listContent: { gap: 6, paddingHorizontal: 8, paddingBottom: 8 },
  item: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 10, paddingVertical: 8, gap: 6 },
  question: { fontSize: 13.5, fontWeight: '600', lineHeight: 19 },
  context: { fontSize: 12.5, lineHeight: 17 },
  sent: { fontSize: 12.5, fontWeight: '600' },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  option: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 6, minHeight: 32, justifyContent: 'center' },
  optionLabel: { fontSize: 12.5, fontWeight: '600' },
  reply: { paddingHorizontal: 6, paddingVertical: 6, minHeight: 32, justifyContent: 'center' },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: 14 },
  link: { fontSize: 12, fontWeight: '600' },
  briefRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  briefAction: { minHeight: 32, justifyContent: 'center' },
  chip: { fontSize: 11, fontWeight: '600', borderWidth: 1, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2, overflow: 'hidden' },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 10, borderTopWidth: 1, paddingHorizontal: 10, paddingVertical: 8 },
  status: { flex: 1, fontSize: 12 },
  send: { paddingVertical: 7, paddingHorizontal: 12, minHeight: 34, borderRadius: 9 },
})
