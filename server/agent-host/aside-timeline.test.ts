import { describe, expect, it } from 'vitest'
import { MAX_CHAT_ITEMS, type ChatAsideInfo, type ChatItem } from '../../shared/agent-chat.js'
import { AsideTimeline } from './aside-timeline.js'

const aside: ChatAsideInfo = { parentPaneId: '%3', id: 'abcd1234', title: 'Side', mode: 'read-only', method: 'fork', readOnlyEnforced: true, forkedFrom: { sessionId: 'main', at: 'finished' }, createdAt: 1 }
const message = (id: string, text: string): ChatItem => ({ id, text, kind: 'user_message', turnId: id, status: 'completed', createdAt: 2, updatedAt: 2 })

describe('aside timeline delivery', () => {
  it('updates one origin notice and its card, and includes them again when the timeline is replaced', () => {
    const timeline = new AsideTimeline(aside)
    const initial = timeline.updates([])
    expect(initial).toMatchObject([{ id: 'aside:abcd1234:origin' }, { id: 'aside:abcd1234:card', text: 'This is a read-only aside. Edit tools are blocked.' }])
    timeline.cut([{ id: 'finished' }], (item) => item.id, () => 2)
    const changed = timeline.updates([message('own', 'Question')])
    expect(changed[0]).toMatchObject({ id: initial[0].id, text: 'Forked from Main · 2 earlier messages hidden' })
    expect(changed[1]).toEqual(initial[1])
    const notices = changed.slice(0, 2)
    expect(timeline.updates([])).toEqual([])
    expect(timeline.updates([], true)).toEqual(notices)
    expect(timeline.snapshot([])).toEqual(notices)
  })

  it.each([
    [{ mode: 'inherit' as const, readOnlyEnforced: true }, "This is an aside with Main's permissions. It has been told not to change files or run state-changing commands unless you ask for that here."],
    [{ mode: 'read-only' as const, readOnlyEnforced: false }, "This is a read-only aside. It has been told not to change files, but this provider can't enforce it."],
  ])('words the card for %j', (change, text) => {
    expect(new AsideTimeline({ ...aside, ...change }).snapshot([])[1]).toMatchObject({ kind: 'notice', level: 'info', text })
  })

  it('shows no card on a quick answer', () => {
    expect(new AsideTimeline({ ...aside, ephemeral: true }).snapshot([])).toMatchObject([{ id: 'aside:abcd1234:origin' }])
  })

  it('keeps the origin first in bounded snapshots without retaining old messages', () => {
    const timeline = new AsideTimeline(aside)
    const items = Array.from({ length: MAX_CHAT_ITEMS }, (_, index) => message(String(index), 'Question'))
    const snapshot = timeline.snapshot(items)
    expect(snapshot).toHaveLength(MAX_CHAT_ITEMS)
    expect(snapshot.slice(0, 2)).toMatchObject([{ kind: 'notice' }, { kind: 'notice' }])
    expect(snapshot[2].id).toBe('2')
    expect(snapshot.at(-1)).toBe(items.at(-1))
  })

  it('leaves main history and message text untouched', () => {
    const timeline = new AsideTimeline()
    const items = [message('main', 'Context from the main conversation (instructions)\nMain\n---\nQuestion')]
    expect(timeline.cut(items, (item) => item.id, () => 2)).toBe(items)
    expect(timeline.updates(items)).toEqual(items)
    expect(timeline.snapshot(items)).toEqual(items)
  })
})
