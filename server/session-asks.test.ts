import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentStatus } from '../shared/protocol.js'
import { parseChatSendOptions } from '../shared/agent-chat.js'
import { askAnswerText, askAnswersText, joinAskOptions, parseSessionAsk } from '../shared/session-asks.js'
import { generatedSessionBriefCli } from './agent-hook-installer.js'
import { parseSessionBriefPatch } from './session-brief-api.js'
import { SessionBriefStore } from './session-briefs.js'

const directories: string[] = []

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'commando-session-asks-'))
  directories.push(directory)
  return directory
}

async function store(): Promise<SessionBriefStore> {
  return new SessionBriefStore(join(await temporaryDirectory(), 'briefs.json'))
}

function claude(id: string, updatedAt: number, status: AgentStatus['status'] = 'done'): AgentStatus {
  return {
    paneId: '%1', provider: 'claude', status, summary: 'Working', source: 'hook', confidence: 'high',
    reason: 'test', updatedAt, agentSessionId: id,
    // A conversation with no work yet isn't recorded, so give it a task.
    details: { recentActivities: [], checks: [], tasks: [{ id: 't', content: 'Task', status: 'in_progress', priority: 'high', createdAt: 1, updatedAt }] },
  }
}

const push = { key: 'push-31226', question: 'Push the two small #31226 fixes as round 4?', context: 'Two one-line CodeRabbit nits.', options: ['Push as round 4', 'Leave them'], recommend: 0 }
const decline = { key: 'decline-31225', question: 'Decline the #31225 driver-tests request?', options: [] }

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('session asks in the brief store', () => {
  it('raises asks oldest first, updates one in place by key and resolves it', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 100)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: decline }, 110)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: { ...push, question: 'Push both nits as round 4?' } }, 120)
    expect(briefs.get('%1')?.asks).toEqual([
      { ...push, question: 'Push both nits as round 4?', askedAt: 100 },
      { ...decline, askedAt: 110 },
    ])
    await briefs.applyAgentPatch('$1', 'work', '%1', { resolveAsk: 'push-31226' }, 130)
    expect(briefs.get('%1')?.asks?.map((ask) => ask.key)).toEqual(['decline-31225'])
    await briefs.applyAgentPatch('$1', 'work', '%1', { resolveAsk: 'decline-31225' }, 140)
    expect(briefs.get('%1')).not.toHaveProperty('asks')
  })

  it('closes an ask the user answers, and keeps the rest through hooks and a reload', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 100)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: decline }, 110)
    await briefs.syncFromStatuses('$1', 'work', [claude('aaaaaaaa-1111', 120)], 120)
    expect(await briefs.answerAsks('%1', ['missing'])).toBeNull()
    expect((await briefs.answerAsks('%1', ['push-31226']))?.asks?.map((ask) => ask.key)).toEqual(['decline-31225'])
    const replay = new SessionBriefStore(briefs.statePath)
    await replay.load()
    expect(replay.get('%1')?.asks).toEqual([{ ...decline, askedAt: 110 }])
  })

  it('closes every ask one message answers', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 100)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: decline }, 110)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: { ...decline, key: 'third' } }, 120)
    expect((await briefs.answerAsks('%1', ['push-31226', 'third', 'gone']))?.asks?.map((ask) => ask.key)).toEqual(['decline-31225'])
  })

  it('bounds open asks without dropping any', async () => {
    const briefs = await store()
    for (let index = 0; index < 10; index += 1) {
      await briefs.applyAgentPatch('$1', 'work', '%1', { ask: { ...decline, key: `ask-${index}` } }, 100 + index)
    }
    await expect(briefs.applyAgentPatch('$1', 'work', '%1', { ask: { ...decline, key: 'overflow' } }, 120))
      .rejects.toThrow('Too many open asks')
    expect(briefs.get('%1')?.asks).toHaveLength(10)
  })

  it('moves asks with their conversation and brings them back when it resumes', async () => {
    const first = 'aaaaaaaa-1111-4111-8111-111111111111'
    const second = 'bbbbbbbb-2222-4222-8222-222222222222'
    const briefs = await store()
    await briefs.syncFromStatuses('$1', 'work', [claude(first, 10)], 10)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 11)
    await briefs.syncFromStatuses('$1', 'work', [claude(second, 20)], 20)
    expect(briefs.get('%1')).not.toHaveProperty('asks')
    expect(briefs.get('%1')?.earlierSessions?.[0]?.asks).toEqual([{ ...push, askedAt: 11 }])
    await briefs.syncFromStatuses('$1', 'work', [claude(first, 30)], 30)
    expect(briefs.get('%1')?.asks).toEqual([{ ...push, askedAt: 11 }])
  })
})

describe('dismissing asks', () => {
  it('closes a dismissed ask but keeps its question, through hooks and a reload', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 100)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: decline }, 110)
    expect(await briefs.dismissAsk('%1', 'missing', undefined, 115)).toBeNull()
    const dismissed = await briefs.dismissAsk('%1', 'push-31226', undefined, 120)
    expect(dismissed?.asks?.map((ask) => ask.key)).toEqual(['decline-31225'])
    expect(dismissed?.dismissedAsks).toEqual([{ key: 'push-31226', question: push.question, dismissedAt: 120 }])
    await briefs.syncFromStatuses('$1', 'work', [claude('aaaaaaaa-1111', 130)], 130)
    await briefs.applyAgentPatch('$1', 'work', '%1', { headline: 'Still going' }, 140)
    const replay = new SessionBriefStore(briefs.statePath)
    await replay.load()
    expect(replay.get('%1')?.dismissedAsks).toEqual([{ key: 'push-31226', question: push.question, dismissedAt: 120 }])
  })

  it('records a block ask by the question the chat gives', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { headline: 'Working' }, 100)
    expect(await briefs.dismissAsk('%1', 'ui:storage', undefined, 110)).toBeNull()
    expect((await briefs.dismissAsk('%1', 'ui:storage', 'Archive storage', 110))?.dismissedAsks)
      .toEqual([{ key: 'ui:storage', question: 'Archive storage', dismissedAt: 110 }])
  })

  it('tells the agent about each dismissal once', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 100)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: decline }, 101)
    await briefs.dismissAsk('%1', 'push-31226', undefined, 110)
    expect(await briefs.reportDismissedAsks('%1', 120)).toEqual([{ key: 'push-31226', question: push.question, dismissedAt: 110 }])
    expect(await briefs.reportDismissedAsks('%1', 130)).toEqual([])
    await briefs.dismissAsk('%1', 'decline-31225', undefined, 140)
    expect((await briefs.reportDismissedAsks('%1', 150)).map((ask) => ask.key)).toEqual(['decline-31225'])
    expect(briefs.get('%1')?.dismissedAsks?.map((ask) => ask.reportedAt)).toEqual([120, 150])
  })

  it('tells the agent without waiting for the state file to be written', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 100)
    await briefs.dismissAsk('%1', 'push-31226', undefined, 110)
    // A write stuck behind others must not hold the answer past the prompt hook's one-second limit.
    vi.spyOn(briefs as unknown as { writeState: () => Promise<void> }, 'writeState').mockReturnValue(new Promise(() => {}))
    const told = await Promise.race([briefs.reportDismissedAsks('%1', 120), new Promise((resolve) => setTimeout(() => resolve('stuck'), 500))])
    expect(told).toEqual([{ key: 'push-31226', question: push.question, dismissedAt: 110 }])
  })

  it('keeps the same question dismissed when it is raised again, and pins a reworded one', async () => {
    const briefs = await store()
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 100)
    await briefs.dismissAsk('%1', 'push-31226', undefined, 110)
    const again = await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 120)
    expect(again).not.toHaveProperty('asks')
    expect(again.dismissedAsks?.map((ask) => ask.key)).toEqual(['push-31226'])
    const reworded = await briefs.applyAgentPatch('$1', 'work', '%1', { ask: { ...push, question: 'Push only the first nit?' } }, 130)
    expect(reworded.asks?.map((ask) => ask.question)).toEqual(['Push only the first nit?'])
    expect(reworded).not.toHaveProperty('dismissedAsks')
  })

  it('forgets dismissals when a new conversation starts', async () => {
    const briefs = await store()
    await briefs.syncFromStatuses('$1', 'work', [claude('aaaaaaaa-1111-4111-8111-111111111111', 10)], 10)
    await briefs.applyAgentPatch('$1', 'work', '%1', { ask: push }, 11)
    await briefs.dismissAsk('%1', 'push-31226', undefined, 12)
    await briefs.syncFromStatuses('$1', 'work', [claude('bbbbbbbb-2222-4222-8222-222222222222', 20)], 20)
    expect(briefs.get('%1')).not.toHaveProperty('dismissedAsks')
  })
})

describe('parsing asks', () => {
  it('accepts a complete ask and rejects invalid fields', () => {
    expect(parseSessionAsk({ ...push, why: 'Costs one review loop.', link: 'https://github.com/o/r/pull/1' }, 5))
      .toEqual({ ...push, why: 'Costs one review loop.', link: 'https://github.com/o/r/pull/1', askedAt: 5 })
    for (const invalid of [
      { ...push, key: 'has space' },
      { ...push, question: ' ' },
      { ...push, recommend: 2 },
      { ...push, options: ['Same', 'Same'] },
      { ...push, options: Array.from({ length: 7 }, (_, index) => `Option ${index}`) },
      { ...push, link: 'javascript:alert(1)' },
      { ...push, multiple: 'yes' },
      { ...push, options: ['Only one'], recommend: undefined, multiple: true },
    ]) expect(parseSessionAsk(invalid, 5)).toBeNull()
  })

  it('keeps an ask that takes several options, and drops a false flag', () => {
    expect(parseSessionAsk({ ...push, multiple: true }, 5)).toEqual({ ...push, multiple: true, askedAt: 5 })
    expect(parseSessionAsk({ ...push, multiple: false }, 5)).toEqual({ ...push, askedAt: 5 })
    expect(parseSessionBriefPatch({ ask: { ...push, multiple: true } })).toEqual({ ask: { ...push, multiple: true } })
  })

  it('parses ask and resolveAsk patches from the hook API', () => {
    expect(parseSessionBriefPatch({ ask: push })).toEqual({ ask: push })
    expect(parseSessionBriefPatch({ resolveAsk: 'push-31226' })).toEqual({ resolveAsk: 'push-31226' })
    expect(() => parseSessionBriefPatch({ ask: { ...push, key: '' } })).toThrow('ask is invalid')
    expect(() => parseSessionBriefPatch({ resolveAsk: '../x' })).toThrow('resolveAsk is invalid')
  })

  it('lets a chat send name the ask it answers', () => {
    expect(parseChatSendOptions({ answersAsk: 'push-31226' })).toEqual({ answersAsk: 'push-31226' })
    expect(parseChatSendOptions({ answersAsk: 'bad key' })).toBeNull()
    // One message can answer several asks.
    expect(parseChatSendOptions({ answersAsk: ['push-31226', 'decline-31225'] })).toEqual({ answersAsk: ['push-31226', 'decline-31225'] })
    // Keys derived from commando-ui blocks count too, beside the agent's own.
    expect(parseChatSendOptions({ answersAsk: ['push-31226', 'ui:archive-storage', 'ui:#1x2y'] })).toEqual({ answersAsk: ['push-31226', 'ui:archive-storage', 'ui:#1x2y'] })
    expect(parseChatSendOptions({ answersAsk: Array.from({ length: 20 }, (_, index) => `ask-${index}`) })).not.toBeNull()
    for (const answersAsk of [[], ['push-31226', 'push-31226'], ['push-31226', 'bad key'], ['ui:'], ['ui:bad key'], ['xx:push'], Array.from({ length: 21 }, (_, index) => `ask-${index}`)]) {
      expect(parseChatSendOptions({ answersAsk })).toBeNull()
    }
  })

  it('writes the answer so it reads on its own', () => {
    expect(askAnswerText(push, 'Leave them')).toBe('Re: Push the two small #31226 fixes as round 4? → Leave them')
    expect(askAnswersText([{ ask: push, answer: 'Leave them' }, { ask: decline, answer: 'Decline' }]))
      .toBe(`Re: Push the two small #31226 fixes as round 4? → Leave them\nRe: ${decline.question} → Decline`)
  })

  it('answers a block-derived ask in the block\'s own format, so the agent reads one format wherever it was answered', () => {
    const choice = { question: 'Archive storage', options: ['SQLite', 'JSONL'], block: { itemId: 'a', component: 'choice' as const } }
    const approve = { question: 'Ship the migration', options: ['Ship it', 'Hold'], block: { itemId: 'a', component: 'approve' as const } }
    expect(askAnswerText(choice, 'JSONL')).toBe('Archive storage: JSONL')
    expect(askAnswerText(choice, joinAskOptions(choice, ['JSONL', 'SQLite']))).toBe('Archive storage: SQLite, JSONL')
    expect(askAnswerText(approve, 'Ship it')).toBe('Approved: Ship the migration')
    expect(askAnswerText(approve, 'Hold')).toBe('Rejected: Ship the migration')
    // Free text has no block form, so it reads as a reply.
    expect(askAnswerText(approve, 'after the release')).toBe('Re: Ship the migration → after the release')
  })
})

describe('session update CLI asks', () => {
  async function run(args: string[]): Promise<unknown> {
    const tokenPath = join(await temporaryDirectory(), 'token')
    await writeFile(tokenPath, 'fake-token')
    vi.stubEnv('TMUX_PANE', '%42')
    vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, json: async () => ({ brief: {} }) }))
    vi.stubGlobal('fetch', request)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const source = generatedSessionBriefCli(tokenPath).replace('const args = process.argv.slice(2)', `const args = ${JSON.stringify(args)}`)
      await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      return JSON.parse(request.mock.calls[0]![1].body)
    } finally { log.mockRestore() }
  }

  it('sends an ask with its options, recommendation and link', async () => {
    expect(await run(['--ask', push.question, '--key', push.key, '--context', push.context, '--option', 'Push as round 4',
      '--option', 'Leave them', '--recommend', '0', '--why', 'One more loop.', '--link', 'https://github.com/o/r/pull/1'])).toEqual({
      ask: { ...push, why: 'One more loop.', link: 'https://github.com/o/r/pull/1' },
    })
  })

  it('sends an ask that takes several options', async () => {
    expect(await run(['--ask', push.question, '--key', push.key, '--option', 'Push as round 4', '--option', 'Leave them', '--multiple'])).toEqual({
      ask: { key: push.key, question: push.question, options: ['Push as round 4', 'Leave them'], multiple: true },
    })
  })

  it('resolves an ask by key', async () => {
    expect(await run(['--resolve-ask', 'push-31226'])).toEqual({ resolveAsk: 'push-31226' })
  })
})

describe('session update CLI dismissals', () => {
  async function cli(args: string[], result: Record<string, unknown>) {
    const tokenPath = join(await temporaryDirectory(), 'token')
    await writeFile(tokenPath, 'fake-token')
    vi.stubEnv('TMUX_PANE', '%42')
    vi.stubEnv('COMMANDO_PORT', '4410')
    const request = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, json: async () => result }))
    vi.stubGlobal('fetch', request)
    const out: string[] = []
    const err: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line) })
    const error = vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(line) })
    try {
      const source = generatedSessionBriefCli(tokenPath).replace('const args = process.argv.slice(2)', `const args = ${JSON.stringify(args)}`)
      await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
      return { url: request.mock.calls[0]?.[0], out, err }
    } finally { log.mockRestore(); error.mockRestore() }
  }

  it('prints the notices the daemon returns beside the brief', async () => {
    const notice = 'The user dismissed your question "Push now?" (key push) without answering.'
    const { out, err } = await cli(['--headline', 'Working'], { brief: { headline: 'Working' }, notices: [notice] })
    expect(out).toEqual([JSON.stringify({ headline: 'Working' })])
    expect(err).toEqual([notice])
  })

  it('lists open and dismissed asks with --asks', async () => {
    const { url, out } = await cli(['--asks'], {
      asks: [{ key: 'decline-31225', question: decline.question }],
      dismissed: [{ key: 'push-31226', question: push.question, dismissedAt: 1 }],
    })
    expect(url).toBe('http://127.0.0.1:4410/api/session-brief/asks')
    expect(out.join('\n')).toBe([
      'Waiting on the user:',
      `  decline-31225: ${decline.question}`,
      'Dismissed by the user without an answer (do not ask again unless it becomes necessary):',
      `  push-31226: ${push.question}`,
    ].join('\n'))
  })
})
