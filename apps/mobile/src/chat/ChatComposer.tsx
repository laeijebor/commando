import { useEffect, useMemo, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import Feather from '@expo/vector-icons/Feather'
import * as Haptics from 'expo-haptics'

import {
  MAX_CHAT_IMAGES,
  hostTakesInput,
  hostTakesSettings,
  answerDelivery,
  hostTakesTurnFlow,
  type ChatCarriedDraft,
  type ChatCommand,
  type ChatFileSearchResult,
  type ChatImageRef,
  type ChatSendOptions,
  type ChatSessionInfo,
} from '@commando/agent-chat'
import {
  detectTrigger,
  filterCommands,
  fitAttachments,
  mentionText,
  modelMenuAvailable,
  moveCommandToStart,
  replaceRange,
  type ComposerTrigger,
} from '@commando/chat-composer'

import type { Host } from '../hosts/types'
import { providerPresentation } from '../ui/providerPresentation'
import { withAlpha } from '../ui/primitives'
import { useTheme } from '../theme'
import { CHAT_SEND_REFUSAL_MS, type ChatChannel, type ChatSendError } from './channel'
import { ContextMeter, IconButton, Pill, QueueList, SessionUsageBadge, SettingsPills, TriggerMenu, type MenuItem } from './ComposerParts'
import { pastedImage, useClipboardImage, type ClipboardImageData } from './clipboard'
import { spliceDictation, useDictation } from './dictation'
import { chatImageUri } from './images'
import { attachmentKey, AttachmentStrip, pickFromSheet, useAttachmentUploads, type Attachment } from './attachments'
import { PasteImageBar } from './PasteImageBar'
import { RelayChip } from './Subagents'
import { answeredAskKeys, answersAskOption, type AskReplyInsert } from './asks'
import type { SessionAsk } from '@commando/protocol'

const NO_ASKS: readonly SessionAsk[] = []

/** A pane's unsent draft, kept while the chat is off screen so it comes back on return. */
type Draft = { text: string; attachments: Attachment[] }
const drafts = new Map<string, Draft>()

/** Carried drafts this app already put in a composer, with how many of their images (the web's takenCarries). */
const takenCarries = new Map<string, number>()

const FILE_SEARCH_DEBOUNCE_MS = 80

/** Stands in for the dictation caret while the composer rewrites the draft around it. */
const DICTATION_MARK = '\u0000'

function restored(refs: readonly ChatImageRef[], baseUrl: string, prefix: string): Attachment[] {
  return refs.map((ref) => ({ key: attachmentKey(prefix), name: ref.name ?? 'image', uri: chatImageUri(baseUrl, ref.id), ref }))
}

/** `@` results for the trigger's query; stale answers are dropped. */
function useFileSearch(query: string | null, channel: ChatChannel | null) {
  const [state, setState] = useState<{ query: string; result: ChatFileSearchResult } | null>(null)
  useEffect(() => {
    if (query === null || !channel) return
    let current = true
    const timer = setTimeout(() => {
      void channel.searchFiles(query).then((result) => { if (current) setState({ query, result }) })
    }, FILE_SEARCH_DEBOUNCE_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, channel])
  // Keep the last answer while the next one loads, so the list doesn't flicker.
  return { result: state?.result ?? null, loading: query !== null && state?.query !== query }
}

function menuFor(
  trigger: ComposerTrigger,
  session: ChatSessionInfo,
  commands: readonly ChatCommand[] | undefined,
  files: { result: ChatFileSearchResult | null; loading: boolean },
  configureAllowed: boolean,
): { label: string; items: MenuItem[]; status: string | null } {
  if (trigger.kind === 'slash') {
    const query = trigger.query.toLowerCase()
    const natives: MenuItem[] = [
      ...(configureAllowed && modelMenuAvailable(session) ? [{ key: 'native:model', type: 'native' as const, name: 'model' as const, description: 'Choose the model' }] : []),
      // Muse has no plan mode.
      ...(configureAllowed && session.aside?.mode !== 'read-only' && hostTakesSettings(session) && session.permissionMode && session.provider !== 'muse'
        ? [{ key: 'native:plan', type: 'native' as const, name: 'plan' as const, description: session.permissionMode === 'plan' ? 'Leave plan mode' : 'Switch to plan mode' }]
        : []),
    ].filter((item) => item.type === 'native' && item.name.includes(query))
    const matched = filterCommands(commands ?? [], trigger.query)
    return {
      label: 'Commands and skills',
      items: [
        ...natives,
        // Skills run anywhere in a message; commands only at its start (a pick mid-message moves it there).
        ...matched.map((command) => ({ key: `${command.kind}:${command.name}`, type: 'command' as const, command, runsHere: command.kind === 'skill' || trigger.atStart })),
      ],
      status: commands ? (natives.length || matched.length ? null : 'No matching commands') : hostTakesInput(session) ? `${providerPresentation(session.provider).name}'s commands appear once the session has started` : `Restart this chat to list ${providerPresentation(session.provider).name}'s commands`,
    }
  }
  const entries = files.result?.entries ?? []
  return {
    label: 'Files and folders',
    items: entries.map((entry) => ({ key: `file:${entry.path}`, type: 'file' as const, entry })),
    status: files.result?.error ?? (files.loading && !entries.length ? 'Searching files…' : !entries.length && files.result ? 'No matching files or folders' : files.result?.truncated ? 'Showing the best matches; type more to narrow' : null),
  }
}

/**
 * The chat's composer on the phone, after the web's ChatComposer: send (or
 * queue while Claude works), Steer and Stop, the queue, images, the `/` and
 * `@` menus and the settings pills. Open requests sit above it.
 */
export function ChatComposer({ active = true, host, session, hostConnected, commands, carried, channel, sendError, onDismissSendError, actionError, onDismissActionError, onSend, relayTarget, onClearRelay, onStartAside, newAside = false, composerDisabled = false, reportDraft, onReportDraftTaken, askReply, openAsks = NO_ASKS }: {
  active?: boolean
  /** A free-text reply the asks tray started. */
  askReply?: AskReplyInsert | undefined
  /** The pane's open asks; a sent draft closes each whose answer line it still holds. */
  openAsks?: readonly SessionAsk[] | undefined
  onStartAside?: (text: string, images: ChatImageRef[]) => Promise<boolean>
  newAside?: boolean
  composerDisabled?: boolean
  reportDraft?: { id: number; text: string }
  onReportDraftTaken?: () => void
  onSend?: () => void
  /** Messages go to this subagent, relayed through the main agent. */
  relayTarget?: { agentId: string; label: string } | undefined
  onClearRelay?: (() => void) | undefined
  host: Host
  session: ChatSessionInfo
  /** The phone is connected to the daemon, and the daemon to the chat's host. */
  hostConnected: boolean
  commands?: ChatCommand[] | undefined
  carried?: ChatCarriedDraft | undefined
  channel: ChatChannel
  sendError: ChatSendError | null
  onDismissSendError: () => void
  actionError: string | null
  onDismissActionError: () => void
}): React.JSX.Element {
  const theme = useTheme()
  const draftKey = `${host.id}:${channel.paneId}${newAside ? ':new-aside' : ''}`
  const [text, setText] = useState(() => drafts.get(draftKey)?.text ?? '')
  const [sendAsAside, setSendAsAside] = useState(false)
  const [openingAside, setOpeningAside] = useState(false)
  const [attachError, setAttachError] = useState<string | null>(null)
  const { attachments, setAttachments, add: addImages, remove: removeAttachment, uploading } = useAttachmentUploads(host, setAttachError, () => drafts.get(draftKey)?.attachments ?? [])
  // Aside creation can outlast further edits; its completion must read the latest draft.
  const currentDraft = useRef<Draft>({ text, attachments })
  currentDraft.current = { text, attachments }
  const [selection, setSelection] = useState({ start: text.length, end: text.length })
  /** Set for one render after a pick rewrites the text, to move the caret. */
  const [forcedSelection, setForcedSelection] = useState<{ start: number; end: number } | undefined>()
  const [dismissed, setDismissed] = useState<ComposerTrigger | null>(null)
  const [modelSheet, setModelSheet] = useState(0)
  const input = useRef<TextInput>(null)
  useEffect(() => { if (!active) input.current?.blur() }, [active])
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])

  // Only uploaded images are kept: an upload in flight belongs to this screen.
  useEffect(() => {
    drafts.set(draftKey, { text, attachments: attachments.filter((attachment) => attachment.ref) })
  }, [draftKey, text, attachments])

  const running = session.status === 'running' || session.status === 'waiting'
  const closed = session.status === 'closed' || session.status === 'error'
  // A switch to Claude Code takes the draft as it is; answers and Stop still work.
  const switching = Boolean(session.claudeCodeSwitch)
  const disabled = composerDisabled || !hostConnected || closed || switching || openingAside
  const richInput = hostTakesInput(session)
  const turnFlow = hostTakesTurnFlow(session)
  const queue = turnFlow ? session.queue ?? [] : []
  const canSend = !disabled && !uploading && Boolean(text.trim() || attachments.length)

  const candidate = selection.start === selection.end ? detectTrigger(text, selection.start) : null
  const blocked = candidate && dismissed && candidate.kind === dismissed.kind && candidate.rangeStart === dismissed.rangeStart
  useEffect(() => {
    // A dismissed menu stays closed until the caret leaves its token.
    if (dismissed && !blocked) setDismissed(null)
  }, [dismissed, blocked])
  const trigger = active && !disabled && candidate && !blocked && (candidate.kind === 'slash' || (candidate.kind === 'mention' && richInput)) ? candidate : null
  const files = useFileSearch(trigger?.kind === 'mention' ? trigger.query : null, channel)
  const menu = useMemo(() => (trigger ? menuFor(trigger, session, commands, files, !newAside) : null), [trigger, session, commands, files, newAside])

  // The draft as of the latest change, ahead of the render it causes (a dictation can start in between).
  const draftNow = useRef({ text, selection })
  draftNow.current = { text, selection }

  const applyText = (next: { text: string; cursor: number }) => {
    draftNow.current = { text: next.text, selection: { start: next.cursor, end: next.cursor } }
    setText(next.text)
    setSelection({ start: next.cursor, end: next.cursor })
    setForcedSelection({ start: next.cursor, end: next.cursor })
  }

  const pick = (item: MenuItem) => {
    if (!trigger) return
    void Haptics.selectionAsync()
    switch (item.type) {
      case 'native':
        if (newAside) return
        applyText(replaceRange(text, trigger.rangeStart, trigger.rangeEnd, ''))
        if (item.name === 'model') setModelSheet((count) => count + 1)
        else channel.configure({ permissionMode: session.permissionMode === 'plan' ? 'default' : 'plan' })
        return
      case 'command':
        applyText(item.runsHere
          ? replaceRange(text, trigger.rangeStart, trigger.rangeEnd, `/${item.command.name} `)
          : moveCommandToStart(text, trigger, item.command.name))
        return
      case 'file':
        applyText(replaceRange(text, trigger.rangeStart, trigger.rangeEnd, mentionText(item.entry)))
    }
  }

  /** Room for more images, or why there is none (the error is shown). */
  const roomForImages = (): number => {
    setAttachError(null)
    if (!richInput) {
      setAttachError('Restart this chat to attach images')
      return 0
    }
    const room = MAX_CHAT_IMAGES - attachments.length
    if (room <= 0) setAttachError(`A message can carry at most ${MAX_CHAT_IMAGES} images`)
    return Math.max(0, room)
  }

  /** The paperclip offers the camera or the library. */
  const attachButton = useRef<View>(null)
  const attach = async () => {
    const room = roomForImages()
    if (!room) return
    let picked
    try {
      picked = await pickFromSheet(attachButton.current, room)
    } catch (error) {
      setAttachError(error instanceof Error ? error.message : String(error))
      return
    }
    if (!picked?.length || !mounted.current) return
    addImages(picked)
  }

  // The clipboard's image is offered while it holds one; a paste uses it up until the clipboard changes.
  const clipboardImage = useClipboardImage(active && richInput && !disabled)
  const pasteImage = (data: ClipboardImageData) => {
    // Kept on offer when there's no room, so it can come in once an image is removed.
    if (!roomForImages()) return
    clipboardImage.dismiss()
    const image = pastedImage(data)
    if (!image) {
      setAttachError('The clipboard image is in a format that can\'t be attached')
      return
    }
    void Haptics.selectionAsync()
    addImages([image])
  }

  // Dictation replaces the selection it started on; each new transcript redoes that from the same draft.
  const [dictationHint, setDictationHint] = useState<string | null>(null)
  const dictationBase = useRef({ text: '', selection: { start: 0, end: 0 } })
  const dictation = useDictation({
    onBegin: () => {
      dictationBase.current = draftNow.current
      setDictationHint(null)
      setAttachError(null)
    },
    onTranscript: (spoken) => applyText(spliceDictation(dictationBase.current.text, dictationBase.current.selection, spoken)),
    onError: setAttachError,
    onHint: setDictationHint,
  })
  useEffect(() => {
    if (!dictationHint) return
    const timer = setTimeout(() => setDictationHint(null), 2500)
    return () => clearTimeout(timer)
  }, [dictationHint])
  /**
   * The composer adding text to the draft itself (restored queue, refused send, carried draft).
   * A take in progress rebuilds the draft from its starting draft, so that gets the same edit,
   * with a marker keeping its place for the words.
   */
  const rewriteDraft = (rewrite: (current: string) => string) => {
    setText(rewrite)
    const base = dictationBase.current
    const marked = rewrite(`${base.text.slice(0, base.selection.start)}${DICTATION_MARK}${base.text.slice(base.selection.end)}`)
    const at = marked.indexOf(DICTATION_MARK)
    if (at >= 0) dictationBase.current = { text: marked.replace(DICTATION_MARK, ''), selection: { start: at, end: at } }
  }
  const takenReport = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!reportDraft || takenReport.current === reportDraft.id) return
    takenReport.current = reportDraft.id
    rewriteDraft((current) => [current.trim(), reportDraft.text].filter(Boolean).join('\n\n'))
    onReportDraftTaken?.()
  }, [reportDraft])
  // A reply from the tray goes in once; a composer that remounts with it already taken leaves it.
  const takenReply = useRef<number | undefined>(askReply?.id)
  useEffect(() => {
    if (!askReply || takenReply.current === askReply.id) return
    takenReply.current = askReply.id
    rewriteDraft((current) => [askReply.text, current.trim()].filter(Boolean).join('\n\n'))
    const caret = askReply.text.length
    setSelection({ start: caret, end: caret })
    setForcedSelection({ start: caret, end: caret })
    input.current?.focus()
  }, [askReply])
  const canDictate = active && dictation.available && !closed && !switching
  // The mic leaves mid-hold when the session ends or switches; its release would never come.
  useEffect(() => {
    if (!canDictate) dictation.cancel()
  }, [canDictate, dictation.cancel])

  const clearDraft = () => {
    drafts.set(draftKey, { text: '', attachments: [] })
    // A take still finishing would put the sent words back when its last result lands.
    dictation.cancel()
    setAttachments([])
    setAttachError(null)
    setText('')
    setSelection({ start: 0, end: 0 })
  }

  // Each send's draft is kept by its request id, so a refusal puts back what it refused.
  const sentDrafts = useRef(new Map<string, { text: string; images: ChatImageRef[]; at: number }>())
  useEffect(() => {
    let count = attachments.length
    for (const { requestId, code } of sendError?.refused ?? []) {
      const sent = sentDrafts.current.get(requestId)
      if (!sent || Date.now() - sent.at > CHAT_SEND_REFUSAL_MS) continue
      sentDrafts.current.delete(requestId)
      if (sent.text) rewriteDraft((current) => (current.trim() ? `${current}\n\n${sent.text}` : sent.text))
      // A missing image has to be attached again, as the error says.
      if (!sent.images.length || code === 'chat_image_missing') continue
      const fit = fitAttachments(count, sent.images.length)
      if (fit.error) setAttachError(fit.error)
      count += fit.accepted
      setAttachments((current) => [...current, ...restored(sent.images.slice(0, fit.accepted), host.baseUrl, 'refused')])
    }
    // Only a new refusal restores; the attachments it reads are this render's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendError])

  // Back from Claude Code: what the chat held comes back into the composer, once.
  const reportedCarries = useRef(new Set<string>())
  useEffect(() => {
    if (!carried || switching || reportedCarries.current.has(carried.id)) return
    let taken = takenCarries.get(carried.id)
    if (taken === undefined) {
      const fit = fitAttachments(attachments.length, carried.images.length)
      const waiting = carried.images.length - fit.accepted
      if (waiting) setAttachError(`${waiting} image${waiting === 1 ? '' : 's'} from before Claude Code ${waiting === 1 ? "doesn't" : "don't"} fit in this message yet; ${waiting === 1 ? 'it comes' : 'they come'} back once you send or remove attachments`)
      if (!carried.text && fit.accepted === 0) return
      taken = fit.accepted
      takenCarries.set(carried.id, taken)
      if (carried.text) rewriteDraft((current) => [carried.text, current.trim()].filter(Boolean).join('\n\n'))
      const images = restored(carried.images.slice(0, taken), host.baseUrl, 'carried')
      if (images.length) setAttachments((current) => [...images, ...current])
    }
    // Unreported, the daemon would offer the same draft to another composer; try again on the next render.
    if (channel.carryTaken(carried.id, taken)) reportedCarries.current.add(carried.id)
    // A carried draft is taken once; room for its images is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [carried?.id, attachments.length, switching])

  /** While relaying, nothing queues or steers: the main agent forwards it now. */
  const queueing = running && turnFlow && !relayTarget && !sendAsAside
  /** Enter (the send button) queues while Claude works; Steer sends now. A relay always goes now. */
  const submit = async (steer = false) => {
    if (!canSend) return
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    const images = attachments.flatMap((attachment) => (attachment.ref ? [attachment.ref] : []))
    const options: ChatSendOptions = relayTarget ? { relayTo: relayTarget } : queueing ? { delivery: steer ? 'steer' : 'queue' } : {}
    const sent = text.trim()
    const prefix = /^\/aside(?:\s|$)/.test(sent)
    if (onStartAside && !relayTarget && (newAside || sendAsAside || prefix)) {
      const question = prefix ? sent.replace(/^\/aside\s*/, '') : sent
      if (!question && !images.length) { setAttachError('Write a question for the aside'); return }
      setOpeningAside(true)
      try {
        if (await onStartAside(question, images)) {
          const current = currentDraft.current
          if (current.text === text && current.attachments.length === attachments.length && current.attachments.every((attachment, index) => attachment === attachments[index])) clearDraft()
          setSendAsAside(false)
        }
      } catch (error) { setAttachError(error instanceof Error ? error.message : String(error)) }
      finally { setOpeningAside(false) }
      return
    }
    // The draft's answer lines close their asks, however it got here (a reply, a restored draft, typing).
    const answered = relayTarget ? [] : answeredAskKeys(sent, openAsks)
    // A draft that answers an ask goes out as an answer does: it joins a Codex turn instead of queueing.
    const delivery = answered.length && options.delivery === 'queue' ? answerDelivery(session) : {}
    const requestId = channel.send(sent, images, { ...options, ...delivery, ...answersAskOption(answered) })
    onSend?.()
    const now = Date.now()
    for (const [id, draft] of sentDrafts.current) if (now - draft.at > CHAT_SEND_REFUSAL_MS) sentDrafts.current.delete(id)
    sentDrafts.current.set(requestId, { text: sent, images, at: now })
    clearDraft()
  }

  /** Stop. As in the Claude Code TUI, queued messages come back into the composer to edit. */
  const stop = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    if (!queue.length) {
      channel.interrupt()
      return
    }
    // Only what fits beside the attachments already here comes back; the rest stays queued.
    let room = MAX_CHAT_IMAGES - attachments.length
    const taken = queue.filter((queued) => {
      const count = queued.images?.length ?? 0
      if (count > room) return false
      room -= count
      return true
    })
    rewriteDraft((current) => [...taken.map((queued) => queued.text), current.trim()].filter(Boolean).join('\n\n'))
    const images = restored(taken.flatMap((queued) => queued.images ?? []), host.baseUrl, 'queued')
    if (images.length) setAttachments((current) => [...images, ...current])
    const left = queue.length - taken.length
    if (left) setAttachError(`${left} queued message${left === 1 ? ' has' : 's have'} too many images to bring back here, so ${left === 1 ? 'it stays' : 'they stay'} queued`)
    channel.interrupt(taken.map((queued) => queued.id))
  }

  const shownError = attachError ?? sendError?.message ?? actionError
  const dismissError = () => {
    if (attachError) setAttachError(null)
    else if (sendError) onDismissSendError()
    else onDismissActionError()
  }
  const placeholder = !hostConnected
    ? 'Reconnecting to the agent host…'
    : switching
      ? 'Switching to Claude Code…'
      : closed
        ? 'This session has ended'
        : relayTarget
          ? `Message @${relayTarget.label} through main ${providerPresentation(session.provider).name}…`
          : running ? 'Queue a message…' : `Ask ${providerPresentation(session.provider).name}… / for commands, @ for files`

  return (
    <View style={styles.wrap}>
      <View style={[styles.box, { backgroundColor: theme.surface, borderColor: theme.borderMid }]} testID="chat-composer">
        {relayTarget && onClearRelay ? <RelayChip label={relayTarget.label} onClear={onClearRelay} provider={providerPresentation(session.provider).name} /> : null}
        {queue.length ? (
          <QueueList active={active} provider={session.provider}
            disabled={!hostConnected}
            onChange={(change) => channel.queue(change)}
            onEditOrphaned={(edit) => {
              rewriteDraft((current) => [current.trim(), edit].filter(Boolean).join('\n\n'))
              setAttachError('That message was sent before your edit was saved; your edit is in the composer')
            }}
            queue={queue}
          />
        ) : null}
        {menu && trigger ? (
          <TriggerMenu items={menu.items} label={menu.label} onDismiss={() => setDismissed(trigger)} onPick={pick} status={menu.status} />
        ) : null}
        {attachments.length ? (
          <AttachmentStrip
            attachments={attachments}
            onRemove={(attachment) => {
              setAttachError(null)
              removeAttachment(attachment.key)
            }}
            style={styles.attachments}
          />
        ) : null}
        {shownError ? (
          <View style={styles.error}>
            <Text accessibilityLiveRegion="polite" style={[styles.errorText, { color: theme.red }]}>{shownError}</Text>
            <IconButton icon="x" label="Dismiss" onPress={dismissError} />
          </View>
        ) : null}
        {dictationHint ? (
          <Text accessibilityLiveRegion="polite" style={[styles.hint, { color: theme.muted }]}>{dictationHint}</Text>
        ) : null}
        {clipboardImage.available ? (
          <PasteImageBar onDismiss={clipboardImage.dismiss} onError={setAttachError} onImage={pasteImage} />
        ) : null}
        <TextInput
          accessibilityLabel={`Message ${providerPresentation(session.provider).name}`}
          autoCapitalize="sentences"
          autoFocus={active && newAside}
          // A dropped connection only stops sending: making the field read-only
          // would resign it, so a reconnect would close the keyboard mid-sentence.
          editable={active && !closed && !switching}
          multiline
          onChangeText={(next) => {
            // Typing wins over a take still finishing, whose last result would overwrite it.
            dictation.cancel()
            setText(next)
          }}
          onFocus={clipboardImage.recheck}
          onSelectionChange={(event) => {
            setSelection(event.nativeEvent.selection)
            if (forcedSelection) setForcedSelection(undefined)
          }}
          placeholder={dictation.listening ? 'Listening…' : placeholder}
          placeholderTextColor={theme.textDim}
          ref={input}
          scrollEnabled
          selection={forcedSelection}
          style={[styles.field, { color: theme.text }]}
          testID="chat-input"
          value={text}
        />
        <View style={styles.settingsBar}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.pills} style={styles.pillsScroll} keyboardShouldPersistTaps="always">
            {!newAside ? <SettingsPills
              disabled={disabled || session.status === 'starting'}
              modelSheet={modelSheet}
              onConfigure={(change) => { if (!newAside) channel.configure(change) }}
              onModelSheetShown={() => input.current?.blur()}
              session={session}
            /> : null}
            {session.contextUsage ? (
              <ContextMeter usage={session.contextUsage} />
            ) : session.sessionUsage && session.sessionUsage.totalTokens > 0 ? (
              <SessionUsageBadge usage={session.sessionUsage} />
            ) : null}
          </ScrollView>
        </View>
        <View testID="chat-composer-controls" style={styles.bar}>
          {richInput ? <IconButton disabled={disabled} icon="paperclip" label="Attach images" onPress={() => void attach()} ref={attachButton} /> : null}
          <View style={styles.asideToggle}>
            {onStartAside && !newAside && !relayTarget ? <Pill compact a11y="Send as aside" label="Send as aside" on={sendAsAside} tone="cyan" disabled={disabled} onPress={() => setSendAsAside((value) => !value)} /> : null}
          </View>
          {running ? (
            <Pressable
              accessibilityLabel="Stop"
              accessibilityRole="button"
              accessibilityHint={queue.length ? 'Queued messages come back into the composer' : undefined}
              disabled={!hostConnected}
              onPress={stop}
              style={[styles.round, styles.stop, { borderColor: theme.borderMid, opacity: hostConnected ? 1 : 0.4 }]}
            >
              <View style={[styles.stopGlyph, { backgroundColor: theme.red }]} />
            </Pressable>
          ) : null}
          {queueing ? (
            <Pressable
              accessibilityLabel="Steer now"
              accessibilityHint={`Ends ${providerPresentation(session.provider).name}'s turn at its next safe point and sends this`}
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSend }}
              disabled={!canSend}
              onPress={() => submit(true)}
              style={[styles.round, styles.stop, { borderColor: theme.borderMid, opacity: canSend ? 1 : 0.4 }]}
            >
              <Feather color={theme.accent} name="zap" size={15} />
            </Pressable>
          ) : null}
          {canDictate ? (
            <Pressable
              accessibilityHint="Hold to talk; release to stop"
              accessibilityLabel={dictation.listening ? 'Listening' : 'Dictate'}
              accessibilityRole="button"
              accessibilityState={{ busy: dictation.listening }}
              onPressIn={dictation.begin}
              onPressOut={dictation.end}
              style={[styles.round, styles.stop, dictation.listening
                ? { backgroundColor: withAlpha(theme.red, 0.18), borderColor: theme.red }
                : { borderColor: theme.borderMid }]}
              testID="chat-dictate"
            >
              <Feather color={dictation.listening ? theme.red : theme.muted} name="mic" size={16} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityLabel={newAside || sendAsAside ? 'Send aside' : queueing ? 'Queue' : 'Send'}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canSend }}
            disabled={!canSend}
            onPress={() => submit()}
            style={[styles.round, { backgroundColor: theme.accent, opacity: canSend ? 1 : 0.4 }]}
          >
            <Feather color={theme.accentInk} name="arrow-up" size={18} />
          </Pressable>
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { width: '100%', maxWidth: 776, alignSelf: 'center', flexShrink: 0, paddingHorizontal: 12, paddingTop: 4, paddingBottom: 8 },
  box: { borderWidth: 1, borderRadius: 20, overflow: 'hidden' },
  attachments: { gap: 8, paddingHorizontal: 12, paddingTop: 10 },
  error: { flexDirection: 'row', alignItems: 'flex-start', paddingLeft: 14, paddingRight: 4, paddingTop: 8 },
  errorText: { flex: 1, fontSize: 12.5, lineHeight: 17, paddingTop: 6 },
  hint: { fontSize: 12.5, lineHeight: 17, paddingHorizontal: 14, paddingTop: 8 },
  field: { fontSize: 15, lineHeight: 20, paddingHorizontal: 14, paddingTop: 10, paddingBottom: 4, minHeight: 40, maxHeight: 140 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 6, paddingRight: 8, paddingBottom: 8 },
  settingsBar: { paddingHorizontal: 12, paddingBottom: 6 },
  asideToggle: { flex: 1, minWidth: 0 },
  pillsScroll: { flexGrow: 0, minWidth: 0 },
  pills: { alignItems: 'center', gap: 6, paddingRight: 4 },
  round: { flexShrink: 0, width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  stop: { borderWidth: 1 },
  stopGlyph: { width: 11, height: 11, borderRadius: 2 },
})
