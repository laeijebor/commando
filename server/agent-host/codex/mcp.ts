import { execFile } from 'node:child_process'
import {
  parseChatMcpServer,
  safeAuthUrl,
  type ChatMcpRequest,
  type ChatMcpResult,
  type ChatMcpServer,
  type ChatMcpStatus,
} from '../../../shared/chat-mcp.js'
import { displayCommand, displayUrl } from '../claude-mcp.js'
import { list, record, string, type RpcNotification } from './protocol.js'

/** The app-server methods the MCP panel uses, as codex-cli 0.177 takes them. */
export interface CodexMcpMethods {
  'mcpServerStatus/list': { threadId?: string; serverName?: string; cursor?: string; limit?: number; detail?: 'full' | 'toolsAndAuthOnly' }
  'config/mcpServer/reload': Record<string, never>
  'mcpServer/oauth/login': { name: string; threadId?: string }
  'config/read': { cwd?: string | null; includeLayers?: boolean }
  'config/batchWrite': { edits: { keyPath: string; value: unknown; mergeStrategy: 'replace' | 'upsert' }[]; filePath?: string; reloadUserConfig?: boolean }
}

export interface CodexMcpClient {
  request<M extends keyof CodexMcpMethods & string>(method: M, params: CodexMcpMethods[M]): Promise<unknown>
}

/** Runs the `codex` CLI for what the app-server lacks (signing out of a server). */
export type CodexMcpCli = (args: readonly string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>

export interface CodexMcpOptions {
  client: CodexMcpClient
  cwd: string
  /** The chat's thread, whose MCP connections the panel shows and restarts. */
  threadId: () => string | undefined
  cli: CodexMcpCli
  log?: (message: string) => void
}

const PAGE_LIMIT = 100
const MAX_PAGES = 20
const CLI_TIMEOUT_MS = 20_000
/** Codex only accepts these characters in a server name, so it is safe in a config key path. */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Codex's runtime state, as the panel's statuses; a server the thread hasn't reported falls back on its last discovery. */
export function codexMcpStatus(server: Record<string, unknown>, enabled?: boolean): ChatMcpStatus {
  switch (server.runtimeStatus) {
    case 'connected': return 'connected'
    case 'starting':
    case 'notStarted': return 'pending'
    case 'authenticationRequired': return 'needs-auth'
    case 'failed':
    case 'cancelled': return 'failed'
    case 'disabled': return 'disabled'
  }
  if (enabled === false) return 'disabled'
  if (server.authStatus === 'notLoggedIn') return 'needs-auth'
  return string(server.toolsError) ? 'failed' : 'pending'
}

/** Where Codex read a config key from, by the layer kinds `config/read` reports. */
function layerScope(origin: unknown): string | undefined {
  const type = record(record(origin).name).type
  if (type === 'user' || type === 'project') return type
  if (type === 'sessionFlags') return 'dynamic'
  return typeof type === 'string' ? 'managed' : undefined
}

function serverOrigin(origins: Record<string, unknown>, name: string, key?: 'enabled'): unknown {
  const prefix = `mcp_servers.${name}.`
  return (key ? origins[prefix + key] : undefined) ?? origins[`${prefix}command`] ?? origins[`${prefix}url`]
    ?? Object.entries(origins).find(([path]) => path.startsWith(prefix))?.[1]
}

/** Never env, headers or bearer tokens: they hold secrets. */
function target(config: Record<string, unknown>, httpUrl: string | undefined): { transport?: string; target?: string } {
  const url = string(config.url)
  if (url) return { transport: 'http', target: displayUrl(url) }
  const command = string(config.command)
  if (command) return { transport: 'stdio', target: displayCommand(command, list(config.args).filter((arg): arg is string => typeof arg === 'string')) }
  // Built-in servers (ChatGPT apps) have no config entry; their URL shows, but no transport that would offer OAuth.
  return httpUrl ? { target: displayUrl(httpUrl) } : {}
}

/**
 * `mcpServerStatus/list` entries as the panel's servers, with their scope and
 * command or URL from `config/read` (its `config` and `origins`).
 */
export function codexMcpServers(statuses: readonly unknown[], configRead: unknown = {}, loginErrors: ReadonlyMap<string, string> = new Map()): ChatMcpServer[] {
  const read = record(configRead)
  const configs = record(record(read.config).mcp_servers)
  const origins = record(read.origins)
  return statuses.flatMap((value) => {
    const status = record(value)
    const name = string(status.name)
    if (!name) return []
    const config = record(configs[name])
    const state = codexMcpStatus(status, typeof config.enabled === 'boolean' ? config.enabled : undefined)
    const info = record(status.serverInfo)
    const error = state === 'failed' ? string(status.toolsError) : state === 'needs-auth' ? loginErrors.get(name) : undefined
    const server = parseChatMcpServer({
      name,
      status: state,
      scope: string(status.pluginId) ? 'plugin' : layerScope(serverOrigin(origins, name)) ?? 'sdk',
      error,
      serverInfo: string(info.name) ? `${info.name} ${string(info.version) ?? ''}`.trim() : undefined,
      ...target(config, string(status.httpUrl) ?? string(status.httpOrigin)),
      tools: Object.entries(record(status.tools)).map(([key, entry]) => {
        const tool = record(entry)
        const annotations = record(tool.annotations)
        return { name: string(tool.name) ?? key, description: string(tool.description), readOnly: annotations.readOnlyHint === true, destructive: annotations.destructiveHint === true }
      }),
    })
    return server ? [server] : []
  })
}

/** The `codex` CLI, in the chat's folder and environment (its CODEX_HOME included). */
export function codexMcpCli(executable: string, cwd: string, env: Record<string, string | undefined>): CodexMcpCli {
  return (args) => new Promise((resolve) => {
    execFile(executable, [...args], { cwd, env: env as NodeJS.ProcessEnv, timeout: CLI_TIMEOUT_MS, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : '')) })
    })
  })
}

/**
 * A Codex chat's MCP servers, like Claude Code's `/mcp`: listed from the
 * thread's own connections, restarted with a config reload, turned on and off
 * in the user's config.toml, and signed in to with Codex's OAuth flow.
 */
export class CodexMcp {
  /** Why a sign-in failed, shown on its server until it connects. */
  private readonly loginErrors = new Map<string, string>()

  constructor(private readonly options: CodexMcpOptions) {}

  /** The app-server's notifications; a finished sign-in reconnects its server. */
  notification(message: RpcNotification): void {
    if (message.method !== 'mcpServer/oauthLogin/completed') return
    const params = record(message.params)
    const name = string(params.name)
    if (!name) return
    if (params.success !== true) {
      this.loginErrors.set(name, string(params.error) ?? 'Signing in failed')
      return
    }
    this.loginErrors.delete(name)
    void this.restart(name).catch((error) => this.options.log?.(`Couldn't reconnect MCP server ${name} after signing in: ${errorText(error)}`))
  }

  /** Acts on a server when asked, then lists them all; a failed action still lists them. */
  async handle(request: ChatMcpRequest): Promise<ChatMcpResult> {
    const threadId = this.options.threadId()
    if (!threadId) return { servers: [], error: 'Codex is still starting' }
    let error: string | undefined
    let authUrl: string | undefined
    if (request.action !== 'status') {
      try {
        authUrl = (await this.act(request, threadId)).authUrl
      } catch (cause) {
        error = errorText(cause)
      }
    }
    try {
      const servers = await this.servers(threadId)
      return { servers, ...(authUrl ? { authUrl } : {}), ...(error ? { error } : {}) }
    } catch (cause) {
      return { servers: [], error: error ?? `Couldn't read the MCP servers: ${errorText(cause)}` }
    }
  }

  private async servers(threadId: string): Promise<ChatMcpServer[]> {
    // The config only adds scopes and commands, so the list still shows without it.
    const config = this.options.client.request('config/read', { cwd: this.options.cwd }).catch(() => ({}))
    const statuses: unknown[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = record(await this.options.client.request('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly', limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }))
      statuses.push(...list(response.data))
      cursor = string(response.nextCursor)
      if (!cursor) break
    }
    return codexMcpServers(statuses, await config, this.loginErrors)
  }

  private async act(request: Exclude<ChatMcpRequest, { action: 'status' }>, threadId: string): Promise<{ authUrl?: string }> {
    const { server } = request
    switch (request.action) {
      case 'reconnect':
        await this.restart(server)
        return {}
      case 'enable':
      case 'disable':
        await this.setEnabled(server, request.action === 'enable')
        if (request.action === 'enable') await this.restart(server)
        return {}
      case 'authenticate': {
        this.loginErrors.delete(server)
        const response = record(await this.options.client.request('mcpServer/oauth/login', { name: server, threadId }))
        const authUrl = safeAuthUrl(response.authorizationUrl)
        if (!authUrl) throw new Error("Codex didn't return a sign-in page for this server")
        return { authUrl }
      }
      case 'clear_auth': {
        if (!SERVER_NAME.test(server)) throw new Error(`Codex can't sign out of a server named ${server}`)
        const result = await this.options.cli(['mcp', 'logout', '--', server])
        if (result.exitCode !== 0) throw new Error((result.stderr || result.stdout).trim().replace(/^Error:\s*/, '') || `Couldn't sign out of ${server}`)
        await this.options.client.request('config/mcpServer/reload', {})
        return {}
      }
    }
  }

  /**
   * A config reload restarts the thread's failed servers; listing one server on
   * the thread then starts it if Codex left it waiting for first use.
   */
  private async restart(server: string): Promise<void> {
    await this.options.client.request('config/mcpServer/reload', {})
    const threadId = this.options.threadId()
    if (threadId) await this.options.client.request('mcpServerStatus/list', { threadId, serverName: server, detail: 'toolsAndAuthOnly' })
  }

  /** Codex writes only to the user's config.toml, so servers set elsewhere are changed where they are configured. */
  private async setEnabled(server: string, enabled: boolean): Promise<void> {
    if (!SERVER_NAME.test(server)) throw new Error(`Codex can't change a server named ${server}`)
    const read = record(await this.options.client.request('config/read', { cwd: this.options.cwd }))
    const origin = serverOrigin(record(read.origins), server, 'enabled')
    if (!origin) throw new Error(`${server} is built into Codex or comes from a plugin; turn it off in Codex's settings`)
    const layer = record(record(origin).name)
    if (layer.type !== 'user') {
      const where = layer.type === 'project' ? `${string(layer.dotCodexFolder) ?? 'the project'}/config.toml` : 'a config Commando can\'t write'
      throw new Error(`${server} is configured in ${where}; set \`enabled = ${enabled}\` there`)
    }
    await this.options.client.request('config/batchWrite', {
      edits: [{ keyPath: `mcp_servers.${server}.enabled`, value: enabled, mergeStrategy: 'replace' }],
      ...(string(layer.profile) && string(layer.file) ? { filePath: layer.file as string } : {}),
      reloadUserConfig: true,
    })
  }
}
