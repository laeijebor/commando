import type { AgentSessionSpec } from '../session.js'
import { GPT_BALANCED_MODEL, GPT_CONTEXT_WINDOW, GPT_DEFAULT_MODEL, GPT_SMALL_MODEL, isGptModel } from './models.js'
import { gptProxy, type GptProxy } from './proxy.js'

/**
 * Claude Code on the chosen Claude profile (its MCP servers, connectors, skills and hooks),
 * with a GPT model behind it. The Claude login stays in place because the claude.ai
 * connectors only load with one, so no other Anthropic credential may be set.
 */
export async function gptSessionSpec(spec: AgentSessionSpec, start: () => Promise<GptProxy> = gptProxy): Promise<AgentSessionSpec> {
  const proxy = await start()
  const env = {
    ...spec.env,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_VERTEX: undefined,
    CLAUDE_CODE_USE_FOUNDRY: undefined,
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
    ...spec, claudeProvider: 'gpt', env, fast: false,
    model: isGptModel(spec.model) ? spec.model : GPT_DEFAULT_MODEL,
    signInUrl: async () => await proxy.credentials.signedIn() ? undefined : proxy.signInUrl,
  }
}
