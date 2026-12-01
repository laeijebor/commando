import { ChatChannel } from '../chat/channel'
import { ASIDE_REPORT_PROMPT, hostTakesAsides, parseAsideReports } from '@commando/agent-chat'
import { pendingRequests } from '@commando/chat-timeline'
import { DemoDaemonClient } from './client'
import { demoMessages, demoIdentities } from './seed'
import { demoHost, isDemoHost, autoDemoEnabled } from './flags'
import { demoResponse } from './http'
import { DEMO_SUBAGENT_PANE } from './subagents'
import { DEMO_TURNS_PANE } from './turns'
import { recordsByChatTurn } from '@commando/turn-cards'
import { useDaemonStore } from '../daemon/store'
import { useChatStore } from '../chat/store'
import { useSessionPreferences } from '../ui/sessionPreferences'
import { buildChatGroups } from '../ui/chatListModel'

beforeEach(() => {
  jest.useFakeTimers()
  useDaemonStore.setState({ byHost: {} })
  useChatStore.setState({ byHost: {} })
})
afterEach(() => jest.useRealTimers())
it('seeds the real reducers with four repos, eight sessions, mixed providers and pane attachments', () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  const state = useDaemonStore.getState().byHost[client.hostId]!
  const chats = useChatStore.getState().byHost[client.hostId]!
  expect(state.phase).toBe('live')
  expect(state.snapshot?.sessions).toHaveLength(8)
  expect(buildChatGroups(state, chats)).toHaveLength(4)
  expect(new Set(Object.values(chats).map((chat) => chat.session.provider))).toEqual(new Set(['claude', 'codex', 'cursor', 'muse']))
  expect(state.webPanes.map((tile) => tile.content?.kind ?? 'browser')).toEqual(['browser', 'simulator', 'canvas', 'guide'])
  expect(state.briefs['%demo0']?.tasks?.length).toBeGreaterThan(0)
  expect(pendingRequests(chats['%demo0']!.items)).toHaveLength(1)
  const attentions = buildChatGroups(state, chats).flatMap((group) => group.sessions.map((row) => row.indicator?.attention))
  expect(attentions.filter((value) => value === 'working')).toHaveLength(2)
  expect(attentions.filter((value) => value === 'review')).toHaveLength(1)
  expect(Object.values(state.agentStatuses).some((status) => status.status === 'failed')).toBe(true)
  client.stop()
})
it('appends the user immediately and updates one assistant item like a stream after about a second', () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  const listener = jest.fn()
  client.subscribe(listener)
  client.send({ type: 'chat_send', paneId: '%demo3', text: 'Use the spacious layout' })
  const chat = () => useChatStore.getState().byHost[client.hostId]!['%demo3']!
  expect(chat().items.at(-1)).toMatchObject({ kind: 'user_message', text: 'Use the spacious layout' })
  jest.advanceTimersByTime(250)
  const firstText = chat().items.at(-1)
  jest.advanceTimersByTime(450)
  expect(chat().items.at(-1)).not.toEqual(firstText)
  const replyId = chat().items.at(-1)!.id
  expect(chat().items.at(-1)).toMatchObject({ kind: 'assistant_message', status: 'running' })
  jest.advanceTimersByTime(900)
  expect(chat().items.at(-1)).toMatchObject({ id: replyId, status: 'completed' })
  expect(chat().session.status).toBe('idle')
  expect(listener).toHaveBeenCalled()
  client.stop()
})
it('cancels pending replies when the demo disconnects', () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  client.send({ type: 'chat_send', paneId: '%demo3', text: 'Hello' })
  client.stop()
  const before = useChatStore.getState().byHost[client.hostId]
  jest.advanceTimersByTime(2000)
  expect(useChatStore.getState().byHost[client.hostId]).toBe(before)
  expect(client.send({ type: 'chat_send', paneId: '%demo3', text: 'Offline' })).toBeNull()
})
it('serves authenticated metadata locally and rejects unsupported demo actions locally', async () => {
  expect((await demoResponse('/api/health', {}).json()).sessions).toBe(8)
  expect((await demoResponse('/api/session-management/preferences', {}).json()).preferences.sessionIdentities['remote-chat']).toBeTruthy()
  expect((await demoResponse('/api/git/summary?paneId=%demo0', {}).json()).additions).toBe(18)
  expect((await demoResponse('/api/prs/pane?paneId=%demo0', {}).json()).list.pullRequests[0].number).toBe(257)
  expect(demoResponse('/api/tmux/sessions', { method: 'POST' }).status).toBe(409)
})
it('is unreachable when the production build disables __DEV__ even with the environment flag', () => {
  const previous = __DEV__
  const flag = process.env.EXPO_PUBLIC_COMMANDO_DEMO
  try {
    Object.assign(globalThis, { __DEV__: false })
    process.env.EXPO_PUBLIC_COMMANDO_DEMO = '1'
    expect(isDemoHost(demoHost())).toBe(false)
    expect(autoDemoEnabled()).toBe(false)
    expect(() => demoMessages()).toThrow('development')
    expect(() => new DemoDaemonClient({ host: demoHost() })).toThrow('development')
  } finally {
    Object.assign(globalThis, { __DEV__: previous })
    if (flag === undefined) delete process.env.EXPO_PUBLIC_COMMANDO_DEMO
    else process.env.EXPO_PUBLIC_COMMANDO_DEMO = flag
  }
})

it('uses distinct demo animals and recent PR dates', async () => {
  const identities = Object.values(demoIdentities())
  expect(new Set(identities.map((identity) => identity.glyph)).size).toBe(identities.length)
  const body = await demoResponse('/api/prs/pane?paneId=%demo0', {}).json()
  expect(Date.now() - Date.parse(body.list.pullRequests[0].updatedAt)).toBe(120_000)
})
it('broadcasts authoritative seen state and clears a viewed web tab through the fake API', async () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  client.send({ type: 'mark_panes_seen', paneIds: ['%demo0'] })
  expect(useSessionPreferences.getState().seen[client.hostId]?.['%demo0']).toBe(Date.now())
  const tile = useDaemonStore.getState().byHost[client.hostId]!.webPanes.find((entry) => entry.unseen)!
  demoResponse(`/api/web-panes/${tile.id}/seen`, { method: 'POST' })
  expect(useDaemonStore.getState().byHost[client.hostId]!.webPanes.find((entry) => entry.id === tile.id)?.unseen).toBe(false)
  client.stop()
})

it('gives native-preview a long transcript for viewport and scroll-follow checks', () => {
  const snapshot = demoMessages().find((message) => message.type === 'chat_snapshot')!
  if (snapshot.type !== 'chat_snapshot') throw new Error('Missing demo chats')
  const chat = snapshot.chats.find((entry) => entry.paneId === '%demo5')!
  expect(chat.items.filter((entry) => entry.kind === 'user_message')).toHaveLength(5)
  expect(chat.items.filter((entry) => entry.kind === 'assistant_message')).toHaveLength(5)
  const text = chat.items.flatMap((entry) => 'text' in entry ? [entry.text] : []).join(' ')
  expect(text.length).toBeGreaterThan(1500)
})

it('fans the extra Claude chat out to subagents and answers their stop, transcript and relay messages', () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  const listener = jest.fn()
  client.subscribe(listener)
  const chat = () => useChatStore.getState().byHost[client.hostId]![DEMO_SUBAGENT_PANE]!
  const subagents = chat().items.filter((entry) => entry.kind === 'subagent')
  expect(new Set(subagents.map((entry) => entry.kind === 'subagent' && entry.state))).toEqual(new Set(['completed', 'running', 'failed']))
  const runs = () => useChatStore.getState().externalRuns[client.hostId]![DEMO_SUBAGENT_PANE]!
  expect(runs().map((run) => run.state)).toEqual(['quiet', 'completed'])

  client.send({ type: 'chat_task', paneId: DEMO_SUBAGENT_PANE, action: 'stop', agentId: 'demo-agent-tests', toolUseId: 'demo-sub-tests' })
  client.send({ type: 'chat_external_stop', paneId: DEMO_SUBAGENT_PANE, runId: 'demo-run-codex' })
  const read = client.send({ type: 'chat_subagent_transcript', paneId: DEMO_SUBAGENT_PANE, agentId: 'demo-agent-history' })
  jest.advanceTimersByTime(600)
  expect(chat().items.find((entry) => entry.id === 'demo-sub-tests')).toMatchObject({ state: 'stopped' })
  expect(runs()[0]).toMatchObject({ id: 'demo-run-codex', state: 'stopped' })
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat_subagent_transcript_result', requestId: read }))

  client.send({ type: 'chat_send', paneId: DEMO_SUBAGENT_PANE, text: 'Keep it amber', relayTo: { agentId: 'demo-agent-metrics', label: 'Port the metrics line' } })
  expect(chat().items.at(-1)).toMatchObject({ kind: 'user_message', relayTo: { agentId: 'demo-agent-metrics' } })
  client.stop()
})

it('seeds an open aside, a closed aside and a Main report without adding a pane row', () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  const chats = useChatStore.getState().byHost[client.hostId]!
  const main = chats['%demo0']!
  expect(hostTakesAsides(main.session)).toBe(true)
  expect(main.asides?.map((record) => record.status)).toEqual(['open', 'closed'])
  expect(chats['%demo0~layout01']?.session.aside?.parentPaneId).toBe('%demo0')
  expect(chats['%demo0~layout01']?.items.some((entry) => entry.kind === 'assistant_message')).toBe(true)
  expect(main.items.some((entry) => entry.kind === 'user_message' && entry.text.includes('<!-- commando-aside:report01 -->'))).toBe(true)
  const report = main.items.find((entry) => entry.kind === 'user_message' && entry.text.includes('<!-- commando-aside:report01 -->'))!
  expect(report.kind === 'user_message' && parseAsideReports(report.text)).toEqual([expect.objectContaining({ kind: 'report', asideId: 'report01' })])
  expect(useDaemonStore.getState().byHost[client.hostId]?.snapshot?.panes.some((pane) => pane.id.includes('~'))).toBe(false)
  client.stop()
})
it('supports demo aside lifecycle and drafting over the real channel', async () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  const channel = new ChatChannel(client, '%demo0', { sendRefused: jest.fn(), actionRefused: jest.fn() })
  const unsubscribe = client.subscribe((message) => channel.receive(message))
  const opened = await channel.aside({ action: 'open', text: 'Explore the spacing' })
  expect(opened.ok).toBe(true)
  const key = `%demo0~${opened.asideId}`
  expect(useChatStore.getState().byHost[client.hostId]?.[key]?.items[0]).toMatchObject({ text: 'Explore the spacing' })
  await expect(channel.aside({ action: 'close', asideId: opened.asideId! })).resolves.toMatchObject({ ok: true })
  expect(useChatStore.getState().byHost[client.hostId]?.[key]).toBeUndefined()
  await expect(channel.aside({ action: 'reopen', asideId: opened.asideId! })).resolves.toMatchObject({ ok: true })
  expect(useChatStore.getState().byHost[client.hostId]?.[key]).toBeDefined()
  unsubscribe(); channel.dispose(); client.stop()
})
it('drafts a demo report when the shared report prompt is sent', () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  const channel = new ChatChannel(client, '%demo0~layout01', { sendRefused: jest.fn(), actionRefused: jest.fn() })
  channel.send(ASIDE_REPORT_PROMPT)
  jest.advanceTimersByTime(250)
  const aside = useChatStore.getState().byHost[client.hostId]!['%demo0~layout01']!
  expect(aside.items.at(-1)).toMatchObject({ kind: 'assistant_message', status: 'completed', text: expect.stringContaining('Keyboard layout checked') })
  expect(aside.session.status).toBe('idle')
  channel.dispose(); client.stop()
})

it('seeds open asks and finished turns, and an answer naming an ask closes it', () => {
  const client = new DemoDaemonClient({ host: demoHost() })
  client.start()
  const state = () => useDaemonStore.getState().byHost[client.hostId]!
  const chat = useChatStore.getState().byHost[client.hostId]![DEMO_TURNS_PANE]!
  expect(state().briefs[DEMO_TURNS_PANE]?.asks?.map((ask) => ask.key)).toEqual(['reply-density', 'card-files'])
  const cards = recordsByChatTurn(chat.items, state().turnRecords[DEMO_TURNS_PANE])
  expect([...cards.keys()].sort()).toEqual(['demo-layout-0', 'demo-layout-1', 'demo-layout-2', 'demo-layout-3', 't1'])
  expect(cards.get('demo-layout-2')?.outcome).toBe('Reading position survives streaming; jump button added')
  const groups = buildChatGroups(state(), useChatStore.getState().byHost[client.hostId]!)
  expect(groups.flatMap((group) => group.sessions).find((row) => row.session.name === 'native-preview')?.indicator?.asks).toBe(2)
  client.send({ type: 'chat_send', paneId: DEMO_TURNS_PANE, text: 'Re: How dense should replies read on the phone? → Compact', answersAsk: 'reply-density' })
  jest.advanceTimersByTime(300)
  expect(state().briefs[DEMO_TURNS_PANE]?.asks?.map((ask) => ask.key)).toEqual(['card-files'])
  client.stop()
})
