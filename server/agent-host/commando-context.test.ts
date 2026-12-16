import { describe, expect, it, vi } from 'vitest'
import { AgentHookInstaller } from '../agent-hook-installer.js'
import { CHAT_IMAGE_INSTRUCTIONS, defaultCommandoCliPaths } from '../agent-instructions.js'
import { chatResumeInstruction, commandoChatInstructions, dismissedAskNotices } from './commando-context.js'

describe('commandoChatInstructions', () => {
  it('names the CLIs the installer writes and adds the chat conventions', () => {
    const home = '/Users/someone'
    const installed = new AgentHookInstaller({ home }).paths
    const text = commandoChatInstructions(home)
    expect(defaultCommandoCliPaths(home)).toEqual({
      prMarkerCliPath: installed.prMarkerCliPath, sessionBriefCliPath: installed.sessionBriefCliPath, simCliPath: installed.simCliPath,
      chatCliPath: installed.chatCliPath, deviceCliPath: installed.deviceCliPath, boardCliPath: installed.boardCliPath,
    })
    expect(text).toMatch(/^Commando pane integration/)
    expect(text).toContain(`node ${JSON.stringify(installed.sessionBriefCliPath)} --ask`)
    expect(text).toContain(`node ${JSON.stringify(installed.prMarkerCliPath)}`)
    expect(text).toContain('not only in prose. Add --brief-file <json> with a one-page brief when the question depends on a long thread.')
    expect(text.endsWith(`\n${CHAT_IMAGE_INSTRUCTIONS}`)).toBe(true)
  })
  it('runs every CLI with the given command, unquoted, so a Codex chat matches its hook rules', () => {
    const home = '/Users/someone'
    const text = commandoChatInstructions(home, '/Users/someone/.commando/bin/node')
    for (const path of Object.values(defaultCommandoCliPaths(home))) expect(text).toContain(`/Users/someone/.commando/bin/node ${JSON.stringify(path)}`)
    expect(text).not.toMatch(/(^|[^/])\bnode "\//u)
  })
  it('appends the conversation id to the pane resume command', () => {
    expect(chatResumeInstruction("/c/scripts/commando-agent codex --model 'gpt-6'", 'thread-1'))
      .toBe("Resume command for this conversation: /c/scripts/commando-agent codex --model 'gpt-6' --resume thread-1 (pin it once with the --session flag)")
  })
})

describe('dismissedAskNotices', () => {
  it('reads the pane notices from the daemon', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ notices: ['Dismissed: deploy?', 7] }), { status: 200 }))
    expect(await dismissedAskNotices({ port: '4441', paneId: '%3', token: async () => 'secret' }, fetchImpl)).toEqual(['Dismissed: deploy?'])
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4441/api/session-brief/asks', expect.objectContaining({
      method: 'POST', body: '{}',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json', 'X-Commando-Pane': '%3' },
    }))
  })
  it('returns nothing when the daemon refuses or is unavailable', async () => {
    expect(await dismissedAskNotices({ port: '4441', paneId: '%3', token: async () => 'secret' }, async () => new Response('', { status: 404 }))).toEqual([])
    expect(await dismissedAskNotices({ port: '4441', paneId: '%3', token: async () => 'secret' }, async () => { throw new Error('ECONNREFUSED') })).toEqual([])
    expect(await dismissedAskNotices({ port: '4441', paneId: '%3', token: async () => { throw new Error('no token') } }, vi.fn())).toEqual([])
  })
})
