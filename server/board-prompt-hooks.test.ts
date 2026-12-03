import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { AgentStatusHookApi } from './agent-status-api.js'
import { AgentStatusRegistry } from './agent-status-registry.js'
import { BoardStore } from './boards.js'
import { BoardLinkHarvest } from './board-link-harvest.js'
const target = '00000000-0000-4000-8000-000000000001'
const token = 't'.repeat(64)
const url = 'https://linear.app/team/issue/KEY-123/fix-profiles?utm_source=prompt'
async function submit(provider: string, payload: unknown, authorization = token) {
  const store = new BoardStore(), harvest = new BoardLinkHarvest(store, 4491), registry = new AgentStatusRegistry()
  const api = new AgentStatusHookApi({ token, registry, paneExists: () => true, paneCommand: () => provider, onChange: () => {}, onUserPromptLinks: (_pane, links) => harvest.prompt(target, links.join('\n')) })
  const request = Readable.from([Buffer.from(JSON.stringify(payload))]) as IncomingMessage
  request.method = 'POST'; request.headers = { authorization: `Bearer ${authorization}`, 'content-type': 'application/json', 'x-commando-pane': '%1' }
  let status = 0
  const response = { setHeader: () => {}, writeHead: (code: number) => { status = code }, end: () => {} } as unknown as ServerResponse
  await api.handle(request, response, new URL(`http://localhost/api/agent-status/hooks/${provider}`))
  return { store, status }
}
describe('prompt hook to Board delivery without a server', () => {
  it.each([
    ['claude', { hook_event_name: 'UserPromptSubmit', session_id: 'session-one', boardPromptLinks: [url, 'https://example.com'] }],
    ['codex', { event: { type: 'agent-turn-complete', 'thread-id': 'session-one', boardPromptLinks: [url] } }],
    ['opencode', { directory: '/workspace', event: { type: 'commando.turn.started', properties: { sessionID: 'session-one', boardPromptLinks: [url] } } }],
  ])('harvests normalized work references from authenticated %s prompts', async (provider, payload) => {
    const { store, status } = await submit(provider as string, payload)
    expect(status).toBe(200)
    expect(store.get(target).items).toHaveLength(1)
    expect(store.get(target).items[0]).toMatchObject({ title: 'KEY-123 · Fix profiles', ref: { service: 'linear', url: url.split('?')[0] } })
    store.capturePr(target, { repo: 'owner/repo', number: 231, headRefName: 'fix/key-123' })
    expect(Object.values(store.get(target).placements).every((p) => p.group === 'pr-231')).toBe(true)
  })
  it('does not harvest unauthenticated requests or non-prompt events', async () => {
    const payload = { hook_event_name: 'UserPromptSubmit', session_id: 'session-one', boardPromptLinks: [url] }
    const rejected = await submit('claude', payload, 'wrong')
    expect(rejected.status).toBe(401); expect(rejected.store.get(target).items).toEqual([])
    const tool = await submit('claude', { ...payload, hook_event_name: 'PostToolUse', tool_name: 'Read' })
    expect(tool.store.get(target).items).toEqual([])
  })
})
