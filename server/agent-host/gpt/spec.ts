import { rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentSessionSpec } from '../session.js'
import { GPT_BALANCED_MODEL, GPT_CONTEXT_WINDOW, GPT_DEFAULT_MODEL, GPT_SMALL_MODEL, isGptModel } from './models.js'
import { gptProxy, type GptProxy } from './proxy.js'
import { markGptSession } from './sessions.js'

const written = new Set<string>()

/**
 * The routing again, as settings: a Claude profile's own settings.json can set these variables
 * too, and it beats the environment. In a private file because the address holds the proxy's
 * secret, and settings passed directly would show in the process list.
 */
async function writeSettings(dir: string, env: Record<string, string | undefined>): Promise<string> {
  const file = join(dir, `settings-${process.pid}.json`)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(file, JSON.stringify({ fastMode: false, env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value ?? ''])) }), { mode: 0o600 })
  if (!written.size) process.once('exit', () => { for (const path of written) rmSync(path, { force: true }) })
  written.add(file)
  return file
}

/**
 * Claude Code on the chosen Claude profile (its MCP servers, connectors, skills and hooks),
 * with a GPT model behind it. The Claude login stays in place because the claude.ai
 * connectors only load with one, so no other Anthropic credential may be set.
 */
export async function gptSessionSpec(spec: AgentSessionSpec, start: () => Promise<GptProxy> = gptProxy): Promise<AgentSessionSpec> {
  const proxy = await start()
  const routing = {
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_VERTEX: undefined,
    CLAUDE_CODE_USE_FOUNDRY: undefined,
    CLAUDE_CODE_USE_MANTLE: undefined,
    CLAUDE_CODE_USE_ANTHROPIC_AWS: undefined,
    CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: undefined,
    CLAUDE_CODE_USE_GATEWAY: undefined,
    ANTHROPIC_BASE_URL: proxy.baseUrl,
    ANTHROPIC_DEFAULT_FABLE_MODEL: GPT_DEFAULT_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: GPT_DEFAULT_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: GPT_BALANCED_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: GPT_SMALL_MODEL,
    // The smallest window among these models. Left alone, Claude Code assumes a million tokens and never compacts in time.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(GPT_CONTEXT_WINDOW),
    // Claude Code turns this off behind a proxy, and every connector's tools would then ride along with every request.
    ENABLE_TOOL_SEARCH: 'true',
  }
  return {
    ...spec, claudeProvider: 'gpt', env: { ...spec.env, ...routing }, fast: false,
    settingsFile: await writeSettings(proxy.credentials.dir, routing),
    onSessionId: (sessionId) => void markGptSession(sessionId).catch((error: unknown) => console.warn('Could not note this conversation as a GPT chat', error)),
    model: isGptModel(spec.model) ? spec.model : GPT_DEFAULT_MODEL,
    signInUrl: async () => await proxy.credentials.signedIn() ? undefined : proxy.signInUrl,
  }
}
