import { CHAT_EFFORTS, type ChatModelOption } from '../../../shared/agent-chat.js'

export const GPT_DEFAULT_MODEL = 'gpt-6.3-astra'
/** Claude Code asks for models by Claude's names in places (subagents, titles, WebFetch); these stand in. */
export const GPT_BALANCED_MODEL = 'gpt-6.2-sol'
export const GPT_SMALL_MODEL = 'gpt-6-luna'
/** The smallest context window among them; GPT-6.2 Sol alone has more. */
export const GPT_CONTEXT_WINDOW = 272_000

function option(value: string, displayName: string, description: string): ChatModelOption {
  return { value, resolvedModel: value, displayName, description, efforts: [...CHAT_EFFORTS] }
}

export const GPT_MODELS: ChatModelOption[] = [
  option(GPT_DEFAULT_MODEL, 'GPT-6.3 Astra', 'Most capable'),
  option(GPT_BALANCED_MODEL, 'GPT-6.2 Sol', 'Fast, for everyday work'),
  option(GPT_SMALL_MODEL, 'GPT-6 Luna', 'Quick and light on your plan'),
]

export function isGptModel(model: unknown): model is string {
  return typeof model === 'string' && /^gpt-[\w.-]+$/.test(model)
}

/** The GPT model for whatever Claude Code asked for. */
export function gptModelFor(requested: unknown): string {
  const name = typeof requested === 'string' ? requested.replace(/\[1m\]$/, '') : ''
  if (isGptModel(name)) return name
  if (/haiku/i.test(name)) return GPT_SMALL_MODEL
  if (/sonnet/i.test(name)) return GPT_BALANCED_MODEL
  return GPT_DEFAULT_MODEL
}

/** Whether a Claude Code transcript's assistant entry was written by a GPT model. */
export function isGptTranscriptEntry(entry: unknown): boolean {
  return isGptModel(((entry as { message?: { model?: unknown } } | undefined)?.message)?.model)
}
