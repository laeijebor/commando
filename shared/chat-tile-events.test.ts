import { describe, expect, it } from 'vitest'

import type { ChatItem } from './agent-chat.js'
import { chatCardEvents, isRedlineArtifactUrl, parseAutofixPrompt, withoutTileEventMarker, redlineArtifactId, parseTileEventIds, tileEventMarker, tileEventSummary, tileEventTitle, tileSource, withTileEvents, type ChatTileEvent } from './chat-tile-events.js'

const base = { status: 'completed' as const, updatedAt: 0 }
const user = (id: string, text: string, createdAt: number): ChatItem => ({ ...base, id, kind: 'user_message', text, turnId: `turn-${id}`, createdAt })
const reply = (id: string, createdAt: number, parentToolUseId?: string): ChatItem => ({ ...base, id, kind: 'assistant_message', text: 'ok', turnId: 'turn-a', createdAt, ...(parentToolUseId ? { parentToolUseId } : {}) })
const event = (id: string, at: number): ChatTileEvent => ({ id, kind: 'sent', paneId: '%1', webPaneId: 'w-1', source: 'redline', fileName: 'plan.html', at, items: [], status: 'sent' })

describe('tile event markers', () => {
  it('round-trips ids on the last line only', () => {
    expect(parseTileEventIds(`Redline feedback…\n${tileEventMarker(['te-1', 'te-2'])}`)).toEqual(['te-1', 'te-2'])
    expect(parseTileEventIds(`${tileEventMarker(['te-1'])}\nmore text`)).toEqual([])
    expect(parseTileEventIds('commando-tile-event: bad id!')).toEqual([])
  })
})

describe('withTileEvents', () => {
  it('places cards by time among the main conversation, skipping subagent items', () => {
    const items = [user('u1', 'hi', 100), reply('sub', 250, 'tool-1'), reply('a1', 300)]
    const merged = withTileEvents(items, [event('te-2', 400), event('te-1', 200)])
    expect(merged.map((item) => item.id)).toEqual(['u1', 'sub', 'tile-event-te-1', 'a1', 'tile-event-te-2'])
    const card = merged[2] as Extract<ChatItem, { kind: 'user_message' }>
    expect(card.tileEvents?.[0]!.id).toBe('te-1')
    expect(card.turnId).toBe('turn-u1')
  })

  it('turns a pushed prompt into its cards instead of adding them again', () => {
    const pushed = user('u2', `Redline feedback on "Plan"…\n${tileEventMarker(['te-1'])}`, 500)
    const merged = withTileEvents([pushed], [event('te-1', 450)])
    expect(merged).toHaveLength(1)
    expect((merged[0] as Extract<ChatItem, { kind: 'user_message' }>).tileEvents?.map((item) => item.id)).toEqual(['te-1'])
  })

  it('leaves a pushed prompt as text when its events are gone', () => {
    const pushed = user('u2', `Redline feedback…\n${tileEventMarker(['te-9'])}`, 500)
    expect(withTileEvents([pushed], [event('te-1', 600)])[0]).toBe(pushed)
  })

  it('shows only this conversation’s cards, and unscoped ones only within its items', () => {
    const items = [user('u1', 'hi', 100)]
    const events = [
      event('te-old', 50), { ...event('te-other', 200), sessionId: 'other' },
      { ...event('te-early', 40), sessionId: 'mine' }, { ...event('te-mine', 300), sessionId: 'mine' },
    ]
    // A resumed chat restamps its items, so a scoped card older than them still shows.
    expect(withTileEvents(items, events, 'mine').map((item) => item.id)).toEqual(['tile-event-te-early', 'u1', 'tile-event-te-mine'])
    // A new chat in a reused pane has no id yet and an empty timeline: no old cards.
    expect(withTileEvents([], events, undefined)).toEqual([])
  })
})

describe('labels', () => {
  it('summarises and names events', () => {
    expect(tileEventSummary([
      { kind: 'answer', question: 'a', answer: 'b' }, { kind: 'answer', question: 'c', answer: 'd' },
      { kind: 'comment', target: 'x', comment: 'y' }, { kind: 'answer', question: 'e', answer: '(skipped)', skipped: true },
    ])).toBe('2 answers, 1 comment, 1 skipped')
    expect(tileEventTitle({ title: '  ', fileName: 'plan.html' })).toBe('plan.html')
    expect(tileSource({})).toBe('redline')
    expect(tileSource({ content: { kind: 'canvas' } })).toBe('canvas')
    expect(tileSource({ content: { kind: 'guide' } })).toBeUndefined()
    expect(isRedlineArtifactUrl('http://127.0.0.1:4310/redline/artifacts/abc/plan.html')).toBe(true)
    expect(isRedlineArtifactUrl('http://localhost:5173/')).toBe(false)
    expect(redlineArtifactId('http://127.0.0.1:4310/redline/artifacts/abc/plan.html')).toBe('abc')
    expect(redlineArtifactId('http://localhost:4310/redline/artifacts/abc')).toBe('abc')
    expect(redlineArtifactId('http://example.com/redline/artifacts/abc/plan.html')).toBeUndefined()
    expect(redlineArtifactId('not a url')).toBeUndefined()
  })
})

describe('chatCardEvents', () => {
  it('adds the conversation’s cards recorded under the pane it ran in before a resume', () => {
    const own = [{ ...event('te-1', 100), sessionId: 's1' }]
    const byPane = { '%2': own, '%26': [{ ...event('te-old', 50), paneId: '%26', sessionId: 's1' }, { ...event('te-x', 60), paneId: '%26', sessionId: 's2' }] }
    expect(chatCardEvents(byPane, '%2', 's1').map((item) => item.id)).toEqual(['te-1', 'te-old'])
    // Nothing elsewhere, or no conversation yet: the pane's own list as is.
    expect(chatCardEvents(byPane, '%2', 's3')).toBe(own)
    expect(chatCardEvents(byPane, '%2')).toBe(own)
    expect(chatCardEvents(byPane, '%9', 's2').map((item) => item.id)).toEqual(['te-x'])
  })
})

describe('pushed prompt text', () => {
  const prompt = 'Auto-fix CI & address comments for Save-All/Save-All#33130: https://github.com/Save-All/Save-All/pull/33130\nNew comments…\nDo not merge or archive the PR. This is fix round 2/5.'
  it('drops the marker line only when there is one', () => {
    expect(withoutTileEventMarker(`${prompt}\n${tileEventMarker(['te-a5cc3875-f2e'])}`)).toBe(prompt)
    expect(withoutTileEventMarker('plain text')).toBe('plain text')
  })
  it('reads the PR and round from an auto-fix prompt', () => {
    expect(parseAutofixPrompt(prompt)).toEqual({ repo: 'Save-All/Save-All', number: 33130, round: 2, maxRounds: 5 })
    expect(parseAutofixPrompt('Auto-fix CI & address comments for acme/app#7: url')).toEqual({ repo: 'acme/app', number: 7 })
    expect(parseAutofixPrompt('Redline feedback on Plan')).toBeUndefined()
  })
})
