import type { ChatSendOptions } from '@commando/agent-chat'
import type { SessionAsk } from '@commando/protocol'
import { askAnswerText, askAnswersText } from '@commando/session-asks'

/**
 * The phone's "Waiting on you" tray, as data: what a pick means for each ask,
 * the one message every picked answer goes out in, and the reply a question
 * starts in the composer. The web's AskTray and ChatPane follow the same rules.
 */

/** An answer picked for an ask, waiting to be sent with the others. */
export type AskAnswer = { ask: SessionAsk; answer: string }

/** Options picked per ask key; a multiple-choice ask can hold several. */
export type AskPicks = ReadonlyMap<string, readonly string[]>

/** Whether an ask takes several options. A newer daemon may mark one so; anything else takes one. */
export function takesSeveral(ask: SessionAsk): boolean {
  return (ask as SessionAsk & { multiple?: unknown }).multiple === true
}

/** Picks `option` for `ask`, or takes it back: a second tap on the picked one clears it. */
export function togglePick(picks: AskPicks, ask: SessionAsk, option: string): AskPicks {
  const next = new Map(picks)
  const current = picks.get(ask.key) ?? []
  const chosen = current.includes(option)
    ? current.filter((value) => value !== option)
    : takesSeveral(ask) ? [...current, option] : [option]
  if (chosen.length) next.set(ask.key, chosen)
  else next.delete(ask.key)
  return next
}

/** The answer an ask's picks make: the option, or a multiple-choice ask's picks in option order. */
export function pickedAnswer(ask: SessionAsk, picks: AskPicks): string | undefined {
  const chosen = picks.get(ask.key)
  if (!chosen?.length) return undefined
  return takesSeveral(ask) ? ask.options.filter((option) => chosen.includes(option)).join(', ') : chosen[0]
}

/** Picks that still stand: an ask that closed, or came back without the option, drops it. */
export function keepPicks(picks: AskPicks, asks: readonly SessionAsk[]): AskPicks {
  const kept = [...picks].filter(([key, chosen]) => {
    const ask = asks.find((candidate) => candidate.key === key)
    return ask !== undefined && chosen.every((option) => ask.options.includes(option))
  })
  return kept.length === picks.size ? picks : new Map(kept)
}

/** Every picked answer, in the asks' order. */
export function pickedAnswers(asks: readonly SessionAsk[], picks: AskPicks): AskAnswer[] {
  return asks.flatMap((ask) => {
    const answer = pickedAnswer(ask, picks)
    return answer === undefined ? [] : [{ ask, answer }]
  })
}

/** `answersAsk` names one key, or a list of them. */
export function answersAskOption(keys: readonly string[]): Pick<ChatSendOptions, 'answersAsk'> {
  return keys.length ? { answersAsk: keys.length === 1 ? keys[0]! : [...keys] } : {}
}

/** One message answering every picked ask, a `Re: question → answer` line each, closing them all. */
export function askAnswersMessage(answers: readonly AskAnswer[]): { text: string; options: Pick<ChatSendOptions, 'answersAsk'> } {
  return { text: askAnswersText(answers), options: answersAskOption(answers.map(({ ask }) => ask.key)) }
}

/** An ask a composer draft answers, closed on send if a draft line still starts with `prefix`. */
export type AskReplyLine = { key: string; prefix: string }
/** Text the tray puts in the composer for a free-text reply. */
export type AskReplyInsert = { id: number; text: string; answersAsk: readonly AskReplyLine[] }

/**
 * A free-text reply to `ask`: the answers already picked come along above its line, and its own
 * pick (if any) starts the line, so nothing chosen in the tray is lost.
 */
export function askReplyInsert(id: number, ask: SessionAsk, picked: readonly AskAnswer[], current?: string): AskReplyInsert {
  const text = [...picked.map(({ ask: other, answer }) => askAnswerText(other, answer)), askAnswerText(ask, current ? `${current} ` : '')].join('\n')
  const answersAsk = [...picked.map(({ ask: other }) => other), ask].map((other) => ({ key: other.key, prefix: askAnswerText(other, '').trim() }))
  return { id, text, answersAsk }
}

/**
 * The asks a draft answers: each whose line still starts a line of it, however it was edited.
 * The prefix may span lines (questions can hold newlines); indenting and CRLF don't matter.
 */
export function answeredAskKeys(draft: string, replyingTo: ReadonlyMap<string, string>): string[] {
  const lineText = (value: string) => value.replace(/\r\n?/g, '\n').replace(/\n[ \t]+/g, '\n')
  const lines = lineText(draft.trim())
  return [...replyingTo].flatMap(([key, prefix]) => {
    const line = lineText(prefix)
    return lines.startsWith(line) || lines.includes(`\n${line}`) ? [key] : []
  })
}
