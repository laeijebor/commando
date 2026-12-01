import { deriveSessionIdentity } from '@commando/session-identity'
import { asideReportText } from '@commando/agent-chat'
import { EMPTY_HOST_STATE } from '../daemon/state'
import { SNAPSHOT, NEEDS_INPUT_STATUS, WORKING_STATUS, DONE_STATUS, BRIEFS } from '../testing/fixtures'
import { buildChatGroups, paneAskCounts, paneAttention, placeSessionCreations, sessionIndicator } from './chatListModel'

const state = { ...EMPTY_HOST_STATE, snapshot: SNAPSHOT, agentStatuses: { '%14': NEEDS_INPUT_STATUS, '%20': WORKING_STATUS } }
it('cleans report envelopes from native chat titles and status summary fallbacks', () => {
  const { chatState, session } = require('../chat/testing') as typeof import('../chat/testing')
  const text = asideReportText({ asideId: 'aside001', title: 'Layout', body: 'Ready for review\n- Check iPad' })
  const chat = chatState({ paneId: '%14', session: session({ paneId: '%14', title: text }) })
  const native = buildChatGroups({ ...EMPTY_HOST_STATE, snapshot: SNAPSHOT }, { '%14': chat }).flatMap((group) => group.sessions).find((row) => row.session.id === '$1')!
  expect(native.subtitle).toBe('From aside “Layout”: Ready for review')
  const hooks = buildChatGroups({ ...state, agentStatuses: { '%14': { ...WORKING_STATUS, paneId: '%14', details: undefined, summary: text } } }).flatMap((group) => group.sessions).find((row) => row.session.id === '$1')!
  expect(hooks.subtitle).toBe('From aside “Layout”: Ready for review')
})
it('groups by repo, resolves identities, and opens the only agent rather than a shell', () => {
  const groups = buildChatGroups(state)
  const commando = groups.find((group) => group.name === 'commando')!.sessions[0]!
  expect(commando.agents.map((pane) => pane.id)).toEqual(['%14'])
  expect(commando.openPaneId).toBe('%14')
  expect(commando.identity).toEqual(deriveSessionIdentity('commando'))
  const saved = deriveSessionIdentity('test')
  expect(buildChatGroups(state, {}, { commando: saved })[0]!.sessions[0]!.identity).toEqual(saved)
})
it('shows multiple agents as children with no implicit destination', () => {
  const groups = buildChatGroups({ ...state, agentStatuses: { ...state.agentStatuses, '%15': { ...WORKING_STATUS, paneId: '%15' } } })
  const row = groups.find((group) => group.name === 'commando')!.sessions[0]!
  expect(row.agents).toHaveLength(2)
  expect(row.openPaneId).toBeUndefined()
})
it('matches desktop attention semantics and ranking including marks', () => {
  const panes = SNAPSHOT.panes.slice(0, 2)
  const working = { ...WORKING_STATUS, paneId: '%15' }
  const review = { ...DONE_STATUS, settledAt: 200, details: undefined }
  expect(paneAttention(review, 100)).toBe('review')
  expect(paneAttention(review, 300)).toBe('idle')
  expect(paneAttention({ ...review, details: { recentActivities: [], checks: [], recap: { outcome: 'done', declared: true, summary: '', completedAt: 200 } } })).toBe('finished')
  expect(sessionIndicator(panes, { '%14': NEEDS_INPUT_STATUS, '%15': working }, {})?.attention).toBe('needs_input')
  expect(sessionIndicator(panes, { '%14': review, '%15': working }, {})?.attention).toBe('review')
  const mark = { targetId: '%14', label: 'Follow up', tone: 'amber' as const, markedAt: 1, activityCount: 1 }
  expect(sessionIndicator(panes, { '%15': working }, { '%14': mark })?.mark).toBe(mark)
})
it('ranks open asks below a blocked or failed agent and above everything routine, as src/sessionIndicator.ts does', () => {
  const panes = SNAPSHOT.panes.slice(0, 2)
  const working = { ...WORKING_STATUS, paneId: '%15' }
  const review = { ...DONE_STATUS, paneId: '%14', settledAt: 200, details: undefined }
  const failed = { ...WORKING_STATUS, paneId: '%14', status: 'failed' as const }
  const mark = { targetId: '%14', label: 'Follow up', tone: 'amber' as const, markedAt: 1, activityCount: 1 }
  expect(sessionIndicator(panes, { '%14': review, '%15': working }, { '%14': mark }, {}, {}, { '%15': 2 })).toMatchObject({ paneId: '%15', asks: 2 })
  const blocked = sessionIndicator(panes, { '%14': NEEDS_INPUT_STATUS, '%15': working }, {}, {}, {}, { '%15': 2 })
  expect(blocked?.attention).toBe('needs_input')
  expect(blocked?.asks).toBeUndefined()
  expect(sessionIndicator(panes, { '%14': failed, '%15': working }, {}, {}, {}, { '%15': 1 })?.attention).toBe('failed')
  expect(sessionIndicator(panes, { '%15': working }, {}, {}, {}, {})?.asks).toBeUndefined()
})
it('counts a pane\'s open asks from its brief, ignoring a brief left by an earlier pane with the same id', () => {
  const ask = (key: string) => ({ key, question: `Question ${key}?`, options: ['Yes', 'No'], askedAt: 1 })
  const briefs = {
    '%14': { ...BRIEFS['%40']!, paneId: '%14', targetId: '%14', asks: [ask('a'), ask('b')] },
    '%15': { ...BRIEFS['%40']!, paneId: '%15', targetId: '%old', asks: [ask('c')] },
  }
  const withAsks = { ...state, agentStatuses: { '%14': { ...DONE_STATUS, paneId: '%14', details: undefined } }, briefs }
  expect(paneAskCounts(withAsks)).toEqual({ '%14': 2 })
  const row = buildChatGroups(withAsks).flatMap((group) => group.sessions).find((entry) => entry.session.id === '$1')!
  expect(row.indicator).toMatchObject({ paneId: '%14', asks: 2 })
  expect(row.asks).toBe(2)
})
it('moves auxiliary worktree sessions into Background at the bottom', () => {
  const snapshot = { ...SNAPSHOT, sessions: SNAPSHOT.sessions.map((s) => s.id === '$2' ? { ...s, name: 'native_app-lavish' } : s), panes: SNAPSHOT.panes.map((p) => p.sessionId === '$2' ? { ...p, repo: { ...p.repo!, worktreeRoot: p.path } } : p) }
  const groups = buildChatGroups({ ...state, snapshot })
  expect(groups.at(-1)?.name).toBe('Background')
  expect(groups.at(-1)?.sessions[0]?.session.name).toBe('native_app-lavish')
})
it('matches desktop repo ownership when the first pane differs from the majority', () => {
  const first = SNAPSHOT.panes[0]!
  const second = SNAPSHOT.panes[1]!
  const snapshot = { ...SNAPSHOT, panes: [first, { ...second, repo: { ...second.repo!, root: '/other', name: 'other' } }, { ...second, id: '%extra', repo: { ...second.repo!, root: '/other', name: 'other' } }, ...SNAPSHOT.panes.slice(2)] }
  const groups = buildChatGroups({ ...state, snapshot })
  expect(groups.find((group) => group.name === 'commando')?.sessions[0]?.session.id).toBe('$1')
})
it('derives native chat states even before agent hooks have supplied a status', () => {
  const { chatState, session } = require('../chat/testing') as typeof import('../chat/testing')
  const chat = chatState({ paneId: '%14', session: session({ paneId: '%14', provider: 'codex', status: 'running', title: 'Native chat progress' }) })
  const groups = buildChatGroups({ ...EMPTY_HOST_STATE, snapshot: SNAPSHOT }, { '%14': chat })
  const row = groups.find((group) => group.name === 'commando')!.sessions[0]!
  expect(row.indicator?.attention).toBe('working')
  expect(row.provider).toBe('codex')
  expect(row.subtitle).toBe('Native chat progress')
  expect(row.openPaneId).toBe('%14')
})

it('opens the active pane of the active window for shell-only sessions', () => {
  const snapshot = { ...SNAPSHOT, sessions: SNAPSHOT.sessions.map((session) => session.id === '$1' ? { ...session, activeWindowId: '@2' } : session), panes: SNAPSHOT.panes.map((pane) => ({ ...pane, command: 'zsh', title: 'shell' })) }
  const row = buildChatGroups({ ...EMPTY_HOST_STATE, snapshot }).flatMap((group) => group.sessions).find((entry) => entry.session.id === '$1')!
  expect(row.agents).toHaveLength(0)
  expect(row.openPaneId).toBe('%15')
})
it('places unfinished creations in their repository group, else in a section of their own', () => {
  const base = { name: 'x', startedAt: 1 }
  const placed = placeSessionCreations([
    { ...base, id: 'a', cwd: '/src/commando/', stage: 'checking-out' },
    { ...base, id: 'b', cwd: '/elsewhere', stage: 'failed', error: 'boom' },
    { ...base, id: 'c', cwd: '/src/commando', stage: 'done' },
  ], ['repo:/src/commando', 'no-repo'])
  expect(placed.get('repo:/src/commando')?.map((creation) => creation.id)).toEqual(['a'])
  expect(placed.get('')?.map((creation) => creation.id)).toEqual(['b'])
  expect([...placed.keys()]).toHaveLength(2)
})
