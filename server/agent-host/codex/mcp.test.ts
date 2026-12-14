import { describe, expect, it, vi } from 'vitest'
import { CodexMcp, codexMcpServers, codexMcpStatus, type CodexMcpCli, type CodexMcpMethods } from './mcp.js'
import type { RpcNotification } from './protocol.js'
import { CodexChatSession } from './session.js'

/** Entries as codex-cli 0.177.4's `mcpServerStatus/list` returns them on a thread. */
const status = (name: string, extra: Record<string, unknown> = {}) => ({
  name, environmentId: null, runtimeStatus: 'connected', pluginId: null, httpOrigin: null, httpUrl: null, serverInfo: null,
  serverCapabilities: null, toolListMeta: null, tools: {}, toolsError: null, resources: [], resourceTemplates: [], authStatus: 'unsupported', ...extra,
})
const echo = status('echo', {
  serverInfo: { name: 'echo-test', title: null, version: '0.1.0' },
  tools: {
    echo: { name: 'echo', description: 'Echo back the given text', inputSchema: {}, annotations: { readOnlyHint: true } },
    wipe: { name: 'wipe', description: 'Pretends to delete things', inputSchema: {}, annotations: { destructiveHint: true } },
  },
})
const linear = status('linear', {
  runtimeStatus: 'authenticationRequired', authStatus: 'notLoggedIn', httpOrigin: 'https://mcp.linear.app', httpUrl: 'https://mcp.linear.app/mcp',
  toolsError: 'MCP startup failed: handshaking with MCP server failed: Auth required',
})
const broken = status('broken', { runtimeStatus: 'failed', toolsError: 'MCP startup failed: No such file or directory (os error 2)' })
const apps = status('codex_apps', { authStatus: 'bearerToken', httpOrigin: 'https://chatgpt.com', httpUrl: 'https://chatgpt.com/backend-api/ps/mcp', tools: { 'github.search': { name: 'github.search' } } })
const user = { name: { type: 'user', file: '/home/me/.codex/config.toml', profile: null }, version: 'sha256:1' }
const project = { name: { type: 'project', dotCodexFolder: '/work/app/.codex' }, version: 'sha256:2' }
const configRead = {
  config: {
    mcp_servers: {
      echo: { command: 'node', args: ['/tmp/echo-mcp.mjs', '--token=abc123secretvaluexyz9999'], enabled: true },
      linear: { url: 'https://mcp.linear.app/mcp?key=secret', enabled: true },
      broken: { command: '/nonexistent/mcp', args: [], enabled: true },
      sleepy: { command: 'node', args: [], enabled: false },
      projecho: { command: 'node', args: [], enabled: true },
    },
  },
  origins: {
    'mcp_servers.echo.command': user,
    'mcp_servers.linear.url': user,
    'mcp_servers.broken.command': user,
    'mcp_servers.sleepy.command': user,
    'mcp_servers.sleepy.enabled': user,
    'mcp_servers.projecho.command': project,
  },
}

describe('codexMcpStatus', () => {
  it('maps the runtime states onto the panel statuses', () => {
    expect(codexMcpStatus({ runtimeStatus: 'connected' })).toBe('connected')
    expect(codexMcpStatus({ runtimeStatus: 'starting' })).toBe('pending')
    expect(codexMcpStatus({ runtimeStatus: 'notStarted' })).toBe('pending')
    expect(codexMcpStatus({ runtimeStatus: 'authenticationRequired' })).toBe('needs-auth')
    expect(codexMcpStatus({ runtimeStatus: 'failed' })).toBe('failed')
    expect(codexMcpStatus({ runtimeStatus: 'cancelled' })).toBe('failed')
    expect(codexMcpStatus({ runtimeStatus: 'disabled' })).toBe('disabled')
  })

  it('falls back on the config and the last discovery when the thread reports nothing', () => {
    expect(codexMcpStatus({ runtimeStatus: null }, false)).toBe('disabled')
    expect(codexMcpStatus({ runtimeStatus: null, authStatus: 'notLoggedIn', toolsError: 'Auth required' })).toBe('needs-auth')
    expect(codexMcpStatus({ runtimeStatus: null, toolsError: 'spawn ENOENT' })).toBe('failed')
    expect(codexMcpStatus({ runtimeStatus: null })).toBe('pending')
  })
})

describe('codexMcpServers', () => {
  it('maps statuses, tools, scopes and targets without secrets', () => {
    const servers = codexMcpServers([echo, linear, broken, apps, status('sleepy', { runtimeStatus: 'disabled' }), status('projecho'), status('docs', { pluginId: 'docs@market' })], configRead)
    expect(servers.find((server) => server.name === 'echo')).toEqual({
      name: 'echo', status: 'connected', scope: 'user', serverInfo: 'echo-test 0.1.0', transport: 'stdio', target: 'node /tmp/echo-mcp.mjs --token=•••',
      tools: [{ name: 'echo', description: 'Echo back the given text', readOnly: true }, { name: 'wipe', description: 'Pretends to delete things', destructive: true }],
    })
    expect(servers.find((server) => server.name === 'linear')).toEqual({ name: 'linear', status: 'needs-auth', scope: 'user', transport: 'http', target: 'https://mcp.linear.app/mcp', tools: [] })
    expect(servers.find((server) => server.name === 'broken')).toMatchObject({ status: 'failed', error: 'MCP startup failed: No such file or directory (os error 2)', transport: 'stdio', target: '/nonexistent/mcp' })
    // Built in: no config entry, so no transport that would offer an OAuth sign-in.
    expect(servers.find((server) => server.name === 'codex_apps')).toEqual({ name: 'codex_apps', status: 'connected', scope: 'sdk', target: 'https://chatgpt.com/backend-api/ps/mcp', tools: [{ name: 'github.search' }] })
    expect(servers.find((server) => server.name === 'sleepy')).toMatchObject({ status: 'disabled', scope: 'user' })
    expect(servers.find((server) => server.name === 'projecho')).toMatchObject({ scope: 'project' })
    expect(servers.find((server) => server.name === 'docs')).toMatchObject({ scope: 'plugin' })
  })

  it('shows a failed sign-in on a server that still needs one', () => {
    const [server] = codexMcpServers([linear], configRead, new Map([['linear', 'The user declined']]))
    expect(server).toMatchObject({ status: 'needs-auth', error: 'The user declined' })
  })

  it('skips entries it cannot read and lists without the config', () => {
    expect(codexMcpServers([null, { name: '' }, status('a\u0000b'), echo]).map((server) => server.name)).toEqual(['echo'])
    expect(codexMcpServers([echo])[0]).toMatchObject({ scope: 'sdk', serverInfo: 'echo-test 0.1.0' })
  })
})

function fakeClient(overrides: Partial<Record<keyof CodexMcpMethods, (params: never) => unknown>> = {}) {
  const calls: { method: keyof CodexMcpMethods; params: unknown }[] = []
  const handlers: Record<string, (params: never) => unknown> = {
    'mcpServerStatus/list': () => ({ data: [echo, linear], nextCursor: null }),
    'config/read': () => configRead,
    'config/mcpServer/reload': () => ({}),
    'config/batchWrite': () => ({ status: 'ok' }),
    'mcpServer/oauth/login': () => ({ authorizationUrl: 'https://mcp.linear.app/authorize?state=1', loginId: 'l1' }),
    ...overrides,
  }
  const request = vi.fn(async (method: keyof CodexMcpMethods, params: unknown) => {
    calls.push({ method, params })
    const reply = handlers[method]!(params as never)
    if (reply instanceof Error) throw reply
    return reply
  })
  return { client: { request } as never, calls, methods: () => calls.map((call) => call.method) }
}

function controller(overrides?: Parameters<typeof fakeClient>[0], cli: CodexMcpCli = async () => ({ exitCode: 0, stdout: '', stderr: '' }), threadId: string | null = 'thread-1') {
  const fake = fakeClient(overrides)
  const cliSpy = vi.fn(cli)
  return { ...fake, cli: cliSpy, mcp: new CodexMcp({ client: fake.client, cwd: '/work/app', threadId: () => threadId ?? undefined, cli: cliSpy }) }
}

describe('CodexMcp', () => {
  it("lists the thread's servers, page by page", async () => {
    const { mcp, calls } = controller({
      'mcpServerStatus/list': (params: { cursor?: string }) => params.cursor ? { data: [broken], nextCursor: null } : { data: [echo, linear], nextCursor: 'two' },
    })
    const result = await mcp.handle({ action: 'status' })
    expect(result.servers.map((server) => server.name)).toEqual(['echo', 'linear', 'broken'])
    expect(result.error).toBeUndefined()
    expect(calls.filter((call) => call.method === 'mcpServerStatus/list').map((call) => call.params)).toEqual([
      { threadId: 'thread-1', detail: 'toolsAndAuthOnly', limit: 100 },
      { threadId: 'thread-1', detail: 'toolsAndAuthOnly', limit: 100, cursor: 'two' },
    ])
    expect(calls.find((call) => call.method === 'config/read')?.params).toEqual({ cwd: '/work/app' })
  })

  it('waits for the thread before listing', async () => {
    const { mcp, calls } = controller(undefined, undefined, null)
    expect(await mcp.handle({ action: 'status' })).toEqual({ servers: [], error: 'Codex is still starting' })
    expect(calls).toEqual([])
  })

  it('still lists when the config cannot be read, and reports a failed list', async () => {
    const withoutConfig = controller({ 'config/read': () => new Error('config broken') })
    expect((await withoutConfig.mcp.handle({ action: 'status' })).servers.map((server) => server.scope)).toEqual(['sdk', 'sdk'])
    const failing = controller({ 'mcpServerStatus/list': () => new Error('Codex app-server is not connected') })
    expect(await failing.mcp.handle({ action: 'status' })).toEqual({ servers: [], error: "Couldn't read the MCP servers: Codex app-server is not connected" })
  })

  it('reconnects with a config reload, then starts the server on the thread', async () => {
    const { mcp, calls, methods } = controller()
    await mcp.handle({ action: 'reconnect', server: 'broken' })
    expect(methods().slice(0, 2)).toEqual(['config/mcpServer/reload', 'mcpServerStatus/list'])
    expect(calls[1]!.params).toEqual({ threadId: 'thread-1', serverName: 'broken', detail: 'toolsAndAuthOnly' })
  })

  it("turns a user server off and on in the user's config.toml", async () => {
    const { mcp, calls, methods } = controller()
    await mcp.handle({ action: 'disable', server: 'echo' })
    const write = calls.find((call) => call.method === 'config/batchWrite')
    expect(write?.params).toEqual({ edits: [{ keyPath: 'mcp_servers.echo.enabled', value: false, mergeStrategy: 'replace' }], reloadUserConfig: true })
    expect(methods()).not.toContain('config/mcpServer/reload')
    calls.length = 0
    await mcp.handle({ action: 'enable', server: 'sleepy' })
    expect(methods().slice(0, 4)).toEqual(['config/read', 'config/batchWrite', 'config/mcpServer/reload', 'mcpServerStatus/list'])
    expect(calls[1]!.params).toMatchObject({ edits: [{ keyPath: 'mcp_servers.sleepy.enabled', value: true }] })
    expect(calls[3]!.params).toMatchObject({ serverName: 'sleepy' })
  })

  it("says where to change a server Codex can't write", async () => {
    const { mcp, methods } = controller()
    expect((await mcp.handle({ action: 'disable', server: 'projecho' })).error).toBe('projecho is configured in /work/app/.codex/config.toml; set `enabled = false` there')
    expect((await mcp.handle({ action: 'disable', server: 'codex_apps' })).error).toMatch(/built into Codex or comes from a plugin/)
    expect((await mcp.handle({ action: 'disable', server: 'bad.name' })).error).toMatch(/can't change a server named/)
    expect(methods()).not.toContain('config/batchWrite')
  })

  it('writes to the profile file a server is enabled in', async () => {
    const profile = { name: { type: 'user', file: '/home/me/.codex/work.config.toml', profile: 'work' } }
    const { mcp, calls } = controller({ 'config/read': () => ({ ...configRead, origins: { ...configRead.origins, 'mcp_servers.echo.enabled': profile } }) })
    await mcp.handle({ action: 'disable', server: 'echo' })
    expect(calls.find((call) => call.method === 'config/batchWrite')?.params).toMatchObject({ filePath: '/home/me/.codex/work.config.toml' })
  })

  it("returns the OAuth sign-in page for the thread's server", async () => {
    const { mcp, calls } = controller()
    const result = await mcp.handle({ action: 'authenticate', server: 'linear' })
    expect(result.authUrl).toBe('https://mcp.linear.app/authorize?state=1')
    expect(calls[0]).toEqual({ method: 'mcpServer/oauth/login', params: { name: 'linear', threadId: 'thread-1' } })
    expect(result.servers.map((server) => server.name)).toEqual(['echo', 'linear'])
  })

  it('reports a sign-in Codex refuses, and a page that is not a web page', async () => {
    const refused = controller({ 'mcpServer/oauth/login': () => new Error('OAuth login is only supported for streamable HTTP servers.') })
    expect((await refused.mcp.handle({ action: 'authenticate', server: 'echo' })).error).toBe('OAuth login is only supported for streamable HTTP servers.')
    const odd = controller({ 'mcpServer/oauth/login': () => ({ authorizationUrl: 'file:///etc/passwd' }) })
    const result = await odd.mcp.handle({ action: 'authenticate', server: 'linear' })
    expect(result.authUrl).toBeUndefined()
    expect(result.error).toMatch(/didn't return a sign-in page/)
  })

  it('reconnects a server once its sign-in completes, and shows why one failed', async () => {
    const { mcp, calls } = controller()
    mcp.notification({ method: 'mcpServer/oauthLogin/completed', params: { name: 'linear', threadId: 'thread-1', success: false, error: 'The user declined' } })
    expect((await mcp.handle({ action: 'status' })).servers.find((server) => server.name === 'linear')?.error).toBe('The user declined')
    calls.length = 0
    mcp.notification({ method: 'mcpServer/oauthLogin/completed', params: { name: 'linear', threadId: 'thread-1', success: true } })
    await vi.waitFor(() => expect(calls.map((call) => call.method)).toEqual(['config/mcpServer/reload', 'mcpServerStatus/list']))
    expect(calls[1]!.params).toMatchObject({ serverName: 'linear' })
    expect((await mcp.handle({ action: 'status' })).servers.find((server) => server.name === 'linear')?.error).toBeUndefined()
  })

  it('signs out with `codex mcp logout`, then reloads', async () => {
    const { mcp, cli, methods } = controller()
    expect((await mcp.handle({ action: 'clear_auth', server: 'linear' })).error).toBeUndefined()
    expect(cli).toHaveBeenCalledWith(['mcp', 'logout', '--', 'linear'])
    expect(methods()[0]).toBe('config/mcpServer/reload')
  })

  it("reports the CLI's error when signing out fails", async () => {
    const { mcp, methods } = controller(undefined, async () => ({ exitCode: 1, stdout: '', stderr: "Error: No MCP server named 'nosuch' found in configuration.\n" }))
    expect((await mcp.handle({ action: 'clear_auth', server: 'nosuch' })).error).toBe("No MCP server named 'nosuch' found in configuration.")
    expect(methods()).not.toContain('config/mcpServer/reload')
  })
})

describe('CodexChatSession.mcp', () => {
  it("manages the thread's servers once the thread has started, and reconnects after a sign-in", async () => {
    const notify: ((message: RpcNotification) => void)[] = []
    const request = vi.fn(async (method: string, _params: unknown): Promise<unknown> => {
      if (method === 'model/list') return { data: [], nextCursor: null }
      if (method === 'thread/start') return { thread: { id: 'thread-9', turns: [] }, model: 'gpt-test' }
      if (method === 'mcpServerStatus/list') return { data: [echo], nextCursor: null }
      return {}
    })
    const client = { start: async () => ({}), request, onNotification: (listener: (message: RpcNotification) => void) => notify.push(listener), onRequest: () => {}, onClose: () => {}, respond: () => {}, reject: () => {}, close: () => {} }
    const session = new CodexChatSession({ paneId: '%1', cwd: '/work/app', permissionMode: 'default', env: {} }, client as never)
    await session.start()
    expect((await session.mcp({ action: 'status' })).servers.map((server) => server.name)).toEqual(['echo'])
    expect(request).toHaveBeenCalledWith('mcpServerStatus/list', { threadId: 'thread-9', detail: 'toolsAndAuthOnly', limit: 100 })
    request.mockClear()
    notify.forEach((listener) => listener({ method: 'mcpServer/oauthLogin/completed', params: { name: 'echo', threadId: 'thread-9', success: true } }))
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('mcpServerStatus/list', { threadId: 'thread-9', serverName: 'echo', detail: 'toolsAndAuthOnly' }))
    session.close()
    expect(await session.mcp({ action: 'status' })).toEqual({ servers: [], error: "This session isn't running" })
  })
})
