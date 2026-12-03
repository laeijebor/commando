import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, WebPane, WebPaneFeedbackNote } from '../shared/protocol.js'
import { CanvasPush, canvasPushPrompt, canvasRepoRoot, redlinePushPrompt } from './canvas-push.js'
import { parseTileEventIds } from '../shared/chat-tile-events.js'

const id = 'w-12345678'
const note = (key = 'one'): WebPaneFeedbackNote => ({ deliveryKey: key, comment: 'Fix this\nrow', selector: '#row', tag: 'button', rect: { x: 0, y: 0, width: 1, height: 1 }, pageUrl: 'http://localhost/', capturedAt: 1,
  canvas: { frameId: 'settings', frameTitle: 'Settings', label: 'Row', threadId: 'ct-' + 'a'.repeat(24), point: { x: 0, y: 0 } } })
function fixture(chat = false, initial: AgentStatus['status'] = 'done') {
  let status = { paneId: '%1', provider: 'claude', status: initial } as AgentStatus
  const pane = vi.fn(() => ({ id, anchorPaneId: '%1', content: { kind: 'canvas' } }) as WebPane)
  const sendChat = vi.fn(() => true), sendTerminal = vi.fn(async (_paneId: string, _text: string) => {}), owns = vi.fn(() => chat)
  const push = new CanvasPush({ pane, title: () => 'Board', owns, sendChat, sendTerminal, status: () => status })
  return { push, sendChat, sendTerminal, pane, owns, status: (next: Partial<AgentStatus>) => { status = { ...status, ...next } } }
}
describe('CanvasPush (injected senders only)', () => {
  it.each([false, true])('keeps canvas feedback owed during a Tidy paste and retries when available (busy=%s)', async (busy) => {
    const f = fixture(); let finish!: () => void
    f.sendTerminal.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const tidy = f.push.deliverPrompt('%1', 'Tidy', 'tidy-id')
    await f.push.deliver(id, [note('one')]); await f.push.deliver(id, [note('two')])
    expect(f.sendTerminal).toHaveBeenCalledTimes(1)
    if (busy) f.status({ status: 'working' })
    finish(); await tidy
    if (busy) {
      expect(f.sendTerminal).toHaveBeenCalledTimes(1)
      f.status({ status: 'done' }); await f.push.statusChanged('%1')
    }
    expect(f.sendTerminal).toHaveBeenCalledTimes(2)
    expect(f.sendTerminal.mock.calls[1][1]).toBe(canvasPushPrompt('Board', id, [note('one'), note('two')]))
    await f.push.statusChanged('%1'); await f.push.deliver(id, [note('one'), note('two')])
    expect(f.sendTerminal).toHaveBeenCalledTimes(2)
  })
  it.each(['canvas', 'redline'] as const)('drains %s feedback that arrives while Tidy holds the chat sending lock', async (kind) => {
    let push!: CanvasPush
    const feedback = kind === 'canvas' ? note() : { ...note(), canvas: undefined }
    const sendChat = vi.fn((_pane: string, _text: string, requestId: string) => {
      if (requestId === 'tidy-id') void push.deliver(id, [feedback])
      return true
    })
    push = new CanvasPush({ pane: () => ({ id, anchorPaneId: '%1', ...(kind === 'canvas' ? { content: { kind: 'canvas' } } : {}) }) as WebPane,
      title: () => 'Board', owns: () => true, sendChat, sendTerminal: vi.fn(), status: () => undefined, chatIdle: () => true })
    expect(await push.deliverPrompt('%1', 'Tidy', 'tidy-id')).toBe(true)
    expect(sendChat).toHaveBeenCalledTimes(2)
    expect(sendChat.mock.calls[1][1]).toBe(kind === 'canvas' ? canvasPushPrompt('Board', id, [feedback]) : redlinePushPrompt('Board', id, 1))
    await push.statusChanged('%1'); await push.deliver(id, [feedback]); expect(sendChat).toHaveBeenCalledTimes(2)
  })
  it('checks cancellation again immediately before chat submission', async () => {
    let cancelled = false
    const sendChat = vi.fn(() => true)
    const push = new CanvasPush({ pane: () => undefined, title: () => '', owns: () => true, status: () => undefined,
      chatIdle: () => { cancelled = true; return true }, sendChat, sendTerminal: vi.fn() })
    expect(await push.deliverPrompt('%1', 'Tidy', 'tidy-id', () => !cancelled)).toBe(false)
    expect(sendChat).not.toHaveBeenCalled()
  })
  it('passes the cancellation guard through terminal delivery to prevent a delayed submit', async () => {
    let cancelled = false, release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve }), submitted = vi.fn()
    const sendTerminal = vi.fn(async (_pane: string, _text: string, canSend?: () => boolean) => {
      await gate
      if (!canSend?.()) throw new Error('Cancelled before submit')
      submitted()
    })
    const push = new CanvasPush({ pane: () => undefined, title: () => '', owns: () => false, status: () => ({ provider: 'codex', status: 'done' }) as AgentStatus,
      sendChat: vi.fn(), sendTerminal })
    const delivery = push.deliverPrompt('%1', 'Tidy', 'tidy-id', () => !cancelled)
    cancelled = true; release()
    expect(await delivery).toBe(false); expect(submitted).not.toHaveBeenCalled()
  })
  it('queues through hub.send even while a chat turn is working, and never duplicates a delivery', async () => {
    const f = fixture(true, 'working')
    await f.push.deliver(id, [note()]); await f.push.deliver(id, [note()]); await f.push.statusChanged('%1')
    expect(f.sendChat).toHaveBeenCalledExactlyOnceWith('%1', canvasPushPrompt('Board', id, [note()]), expect.stringMatching(/^canvas-/))
    expect(f.sendTerminal).not.toHaveBeenCalled()
  })
  it('sends to a done terminal with one literal prompt and remembers it', async () => {
    const f = fixture()
    await f.push.deliver(id, [note(), note('two')])
    await f.push.deliver(id, [note(), note('two')])
    expect(f.sendTerminal).toHaveBeenCalledExactlyOnceWith('%1', canvasPushPrompt('Board', id, [note(), note('two')]))
    expect(f.sendChat).not.toHaveBeenCalled()
  })
  it.each(['working', 'needs_input', 'failed', 'stale', 'unknown'] as const)('owes %s terminals until done and pushes once', async (status) => {
    const f = fixture(false, status)
    await f.push.deliver(id, [note()]); await f.push.deliver(id, [note('two')])
    await f.push.statusChanged('%1')
    expect(f.sendTerminal).not.toHaveBeenCalled()
    f.status({ status: 'done' })
    await f.push.statusChanged('%2')
    expect(f.sendTerminal).not.toHaveBeenCalled()
    await f.push.statusChanged('%1'); await f.push.statusChanged('%1')
    expect(f.sendTerminal).toHaveBeenCalledTimes(1)
    expect(f.sendTerminal.mock.calls[0][1]).toContain('(2 comment(s))')
  })
  it('does not type into unknown providers and clears closed tabs', async () => {
    const f = fixture(); f.status({ provider: 'unknown' })
    await f.push.deliver(id, [note()]); expect(f.sendTerminal).not.toHaveBeenCalled()
    f.push.retain(new Set()); f.status({ provider: 'codex' })
    await f.push.statusChanged('%1'); expect(f.sendTerminal).not.toHaveBeenCalled()
  })
  it('keeps failed sends owed and prevents overlapping sends of the same delivery', async () => {
    const f = fixture()
    f.sendTerminal.mockRejectedValueOnce(new Error('unavailable'))
    await f.push.deliver(id, [note()])
    let finish!: () => void
    f.sendTerminal.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const sending = f.push.statusChanged('%1')
    await f.push.deliver(id, [note()]); await f.push.statusChanged('%1')
    expect(f.sendTerminal).toHaveBeenCalledTimes(2)
    finish(); await sending; await f.push.statusChanged('%1')
    expect(f.sendTerminal).toHaveBeenCalledTimes(2)
  })
  it('keeps a missing agent status owed, then sends when a known provider finishes', async () => {
    let status: AgentStatus | undefined
    const sendTerminal = vi.fn(async (_paneId: string, _text: string) => {})
    const push = new CanvasPush({ pane: () => ({ id, anchorPaneId: '%1', content: { kind: 'canvas' } }) as WebPane,
      title: () => 'Board', owns: () => false, sendChat: vi.fn(), status: () => status, sendTerminal })
    await push.deliver(id, [note()]); await push.statusChanged('%1')
    expect(sendTerminal).not.toHaveBeenCalled()
    status = { paneId: '%1', provider: 'codex', status: 'done' } as AgentStatus
    await push.statusChanged('%1'); await push.statusChanged('%1')
    expect(sendTerminal).toHaveBeenCalledTimes(1)
  })
  it('does not mark a disconnected chat host as delivered', async () => {
    const f = fixture(true); f.sendChat.mockReturnValueOnce(false)
    await f.push.deliver(id, [note()]); await f.push.statusChanged('%1'); await f.push.statusChanged('%1')
    expect(f.sendChat).toHaveBeenCalledTimes(2)
    expect(f.sendTerminal).not.toHaveBeenCalled()
  })
  it('formats the collection/reply instructions, unlabelled notes and bounded truncation', () => {
    const prompt = canvasPushPrompt('Board', id, [note()])
    expect(prompt).toBe(`Canvas feedback on "Board" (1 comment(s)) — webPaneId ${id}.\n- [Settings › Row] Fix this row  (thread ct-${'a'.repeat(24)})\nRun "${canvasRepoRoot}scripts/commando-feedback" ${id} to collect them (this also acknowledges them), apply the changes, and reply in each thread with "${canvasRepoRoot}scripts/commando-canvas" reply ${id} <threadId> "<text>" [--resolve].`)
    expect(canvasPushPrompt('Board', id, [{ ...note(), canvas: { ...note().canvas!, label: undefined } }])).toContain('› unlabelled]')
    const many = Array.from({ length: 200 }, (_, i) => ({ ...note(String(i)), comment: 'x'.repeat(4096), canvas: { ...note().canvas!, frameTitle: 't'.repeat(1024), label: 'l'.repeat(256) } }))
    const long = canvasPushPrompt('t'.repeat(1024), id, many)
    expect(long.length).toBeLessThanOrEqual(2000)
    expect(long).toContain('…'); expect(long).toMatch(/\d+ item\(s\) omitted/)
    expect(long).toContain('scripts/commando-feedback'); expect(long).toContain('[--resolve]')
  })
})

const answer = (key = 'a1'): WebPaneFeedbackNote => ({ deliveryKey: key, comment: 'Who gets the ping?: All group chats\n\nNote: for now', selector: '[data-canvas-note="q1"]', tag: 'redline',
  rect: { x: 0, y: 0, width: 0, height: 0 }, pageUrl: 'http://localhost/canvas.json', capturedAt: 1, response: { question: 'Who gets the ping?', answer: 'All group chats', note: 'for now' } })
describe('canvas question answers', () => {
  it('pushes sent answers, which carry no frame or thread, to the agent', async () => {
    const f = fixture(true)
    await f.push.deliver(id, [answer(), answer('a2')])
    expect(f.sendChat).toHaveBeenCalledExactlyOnceWith('%1', `Canvas feedback on "Board" (2 answer(s)) — webPaneId ${id}.\n- [Answer] Who gets the ping?: All group chats  Note: for now\n- [Answer] Who gets the ping?: All group chats  Note: for now\nRun "${canvasRepoRoot}scripts/commando-feedback" ${id} to collect them (this also acknowledges them), then act on the answers.`, expect.stringMatching(/^canvas-/))
  })
  it('lists answers beside comments and keeps the thread reply instructions', () => {
    const prompt = canvasPushPrompt('Board', id, [note(), answer()])
    expect(prompt).toContain('(1 comment(s), 1 answer(s))')
    expect(prompt).toContain('- [Settings › Row] Fix this row')
    expect(prompt).toContain('- [Answer] Who gets the ping?: All group chats')
    expect(prompt).toContain('reply in each thread')
  })
  it('still skips canvas notes that are neither comments nor answers', async () => {
    const f = fixture(true)
    await f.push.deliver(id, [{ ...note(), canvas: undefined }])
    expect(f.sendChat).not.toHaveBeenCalled()
  })
})

it('uses injected absolute checkout paths and removes every C0/C1 control from interpolated fields', () => {
  const attack = '\u001b[201~\u0003' + Array.from({ length: 160 }, (_, i) => String.fromCharCode(i)).join('')
  const n = note(); n.comment = attack; n.canvas = { ...n.canvas!, frameTitle: attack, label: attack, threadId: attack }
  const prompt = canvasPushPrompt(attack, attack, [n], '/tmp/other checkout')
  expect(prompt).toContain('"/tmp/other checkout/scripts/commando-feedback"')
  expect(prompt).toContain('"/tmp/other checkout/scripts/commando-canvas"')
  expect(prompt).not.toContain('\u001b[201~\u0003')
  expect(prompt.replaceAll('\n', '')).not.toMatch(/[\x00-\x1f\x7f-\x9f]/)
})
it('serializes two canvases at one anchor and rechecks availability before the second paste', async () => {
  const f = fixture()
  let finish!: () => void
  f.sendTerminal.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
  const first = f.push.deliver(id, [note()])
  await f.push.deliver('w-87654321', [note('two')])
  expect(f.sendTerminal).toHaveBeenCalledTimes(1)
  f.status({ status: 'working' }); finish(); await first
  expect(f.sendTerminal).toHaveBeenCalledTimes(1)
  f.status({ status: 'done' }); await f.push.statusChanged('%1')
  expect(f.sendTerminal).toHaveBeenCalledTimes(2)
})
it('drops acknowledged owed feedback before done', async () => {
  const f = fixture(false, 'working')
  await f.push.deliver(id, [note()]); f.push.acknowledge(id, ['one'])
  f.status({ status: 'done' }); await f.push.statusChanged('%1')
  expect(f.sendTerminal).not.toHaveBeenCalled()
})
it('keeps only the last 2000 pushed delivery keys', async () => {
  const f = fixture(true)
  await f.push.deliver(id, Array.from({ length: 2001 }, (_, i) => note(String(i))))
  await f.push.deliver(id, [note('2000')]); expect(f.sendChat).toHaveBeenCalledTimes(1)
  await f.push.deliver(id, [note('0')]); expect(f.sendChat).toHaveBeenCalledTimes(2)
})

describe('redline tiles', () => {
  const redlineNote = (key = 'one'): WebPaneFeedbackNote => ({ deliveryKey: key, comment: 'Plan?: Pro', selector: '#plan', tag: 'redline-choice', rect: { x: 0, y: 0, width: 1, height: 1 }, pageUrl: 'http://127.0.0.1:4310/redline/artifacts/a/p.html', capturedAt: 1,
    response: { question: 'Plan?', answer: 'Pro' } })
  function redline({ chat = true, idle = true, undelivered = (keys: readonly string[]) => [...keys] } = {}) {
    const state = { idle, undelivered }
    const sendChat = vi.fn((..._args: unknown[]) => true), sendTerminal = vi.fn(async () => {}), delivered = vi.fn()
    const push = new CanvasPush({
      pane: () => ({ id, anchorPaneId: '%1', url: 'http://127.0.0.1:4310/redline/artifacts/a/p.html' }) as WebPane,
      title: () => 'Plan', owns: () => chat, sendChat, sendTerminal,
      status: () => ({ paneId: '%1', provider: 'claude', status: 'done' }) as AgentStatus,
      undelivered: (_id, keys) => state.undelivered(keys), chatIdle: () => state.idle,
      eventIds: () => ['te-1'], delivered,
    })
    return { push, sendChat, sendTerminal, delivered, state }
  }
  it('types a prompt into an idle chat, tagged with its card', async () => {
    const f = redline()
    await f.push.deliver(id, [redlineNote(), redlineNote('two')])
    expect(f.sendChat).toHaveBeenCalledTimes(1)
    const [paneId, text, requestId] = f.sendChat.mock.calls[0]!
    expect(paneId).toBe('%1')
    expect(text).toBe(`${redlinePushPrompt('Plan', id, 2)}\ncommando-tile-event: te-1`)
    expect(parseTileEventIds(text as string)).toEqual(['te-1'])
    expect(requestId).toMatch(/^redline-/)
    expect(f.delivered).toHaveBeenCalledWith(['te-1'])
  })
  it('leaves notes a poll already picked up', async () => {
    const f = redline({ undelivered: () => [] })
    await f.push.deliver(id, [redlineNote()])
    expect(f.sendChat).not.toHaveBeenCalled()
  })
  it('waits for a busy chat to go idle, then pushes only what no poll took', async () => {
    const f = redline({ idle: false })
    await f.push.deliver(id, [redlineNote(), redlineNote('two')])
    expect(f.sendChat).not.toHaveBeenCalled()
    f.state.idle = true
    f.state.undelivered = (keys) => keys.filter((key) => key === 'two')
    await f.push.statusChanged('%1')
    expect(f.sendChat).toHaveBeenCalledTimes(1)
    expect(f.sendChat.mock.calls[0]![1]).toContain('(1 note(s))')
    await f.push.statusChanged('%1')
    expect(f.sendChat).toHaveBeenCalledTimes(1)
  })
  it('never types redline notes into a terminal agent', async () => {
    const f = redline({ chat: false })
    await f.push.deliver(id, [redlineNote()])
    await f.push.statusChanged('%1')
    expect(f.sendChat).not.toHaveBeenCalled()
    expect(f.sendTerminal).not.toHaveBeenCalled()
  })
})
