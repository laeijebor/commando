// The agent menu and model helpers live in shared code so the phone's create screen offers the same.
export {
  agentOptions, DEFAULT_MODEL, modelCatalogFor, modelChoices, modelProvider, takesImages, takesPrompt, usesClaudeProfile,
  type AgentOption, type StartWith,
} from '../shared/tmux-create'

export const MODEL_STORAGE_KEY = 'commando.tmux-create.model-by-agent'
const LAST = '*'

function readModels(): Record<string, string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(MODEL_STORAGE_KEY) ?? '{}') as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : {}
  } catch {
    return {}
  }
}

/** The model last picked for this agent in this repository, else anywhere. */
export function loadModelChoice(repoKey: string | undefined, catalogKey: string): string | undefined {
  const all = readModels()
  const stored = (repoKey ? all[`${repoKey}|${catalogKey}`] : undefined) ?? all[`${LAST}|${catalogKey}`]
  return typeof stored === 'string' ? stored : undefined
}

export function saveModelChoice(repoKey: string | undefined, catalogKey: string, model: string): void {
  try {
    const all = readModels()
    if (repoKey) all[`${repoKey}|${catalogKey}`] = model
    all[`${LAST}|${catalogKey}`] = model
    window.localStorage.setItem(MODEL_STORAGE_KEY, JSON.stringify(all))
  } catch {
    // Remembering is a convenience; launching still works without storage.
  }
}

/** `~/…` for paths under a home folder, so the summary line stays short. */
export function shortPath(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/u, '~')
}

export function relativeAge(updatedAt: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - updatedAt) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}
