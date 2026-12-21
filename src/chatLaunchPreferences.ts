import { isCursorEnvironmentName } from '../shared/cursor-cloud-agents'
import { chatPermissionModes, chatUsesClaudeProfile, type ChatLaunchProvider, type ChatPermissionMode } from '../shared/tmux-create'

export const CHAT_LAUNCH_STORAGE_KEY = 'commando.chat-launch.by-repo'
const LAST_KEY = '*'

/** How a chat pane is started: the Claude profile (login) and permission mode. */
export type ChatLaunchPreference = { configDir?: string; permissionMode: ChatPermissionMode; cursorRuntime?: 'local' | 'cloud'; cursorEnvironment?: string }

const DEFAULT_PREFERENCE: ChatLaunchPreference = { permissionMode: 'default' }

function readAll(host = 'local'): Record<string, ChatLaunchPreference> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(host === 'local' ? CHAT_LAUNCH_STORAGE_KEY : `${CHAT_LAUNCH_STORAGE_KEY}.${host}`) ?? '{}') as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, ChatLaunchPreference> : {}
  } catch {
    return {}
  }
}

/**
 * Claude keeps the bare keys it always had; other chats prefix theirs (`codex:`, `cursor:`, `muse2:`).
 * Muse's first keys (`muse:`) stored a sandboxed "approve everything" as bypassPermissions,
 * which now means full access, so those choices are left behind rather than reread.
 */
function storageKeys(repoKey: string | undefined, provider: ChatLaunchProvider): { key: string | undefined; lastKey: string } {
  if (provider === 'claude-chat') return { key: repoKey, lastKey: LAST_KEY }
  const prefix = provider === 'codex-chat' ? 'codex' : provider === 'cursor-chat' ? 'cursor' : provider === 'deepseek-chat' ? 'deepseek' : provider === 'gpt-chat' ? 'gpt' : 'muse2'
  return { key: `${prefix}:${repoKey ?? LAST_KEY}`, lastKey: `${prefix}:${LAST_KEY}` }
}

/** The preference remembered for a repository (or folder), else the last one used anywhere. */
export function loadChatLaunch(repoKey: string | undefined, provider: ChatLaunchProvider = 'claude-chat', host = 'local'): ChatLaunchPreference {
  const { key, lastKey } = storageKeys(repoKey, provider)
  const all = readAll(host)
  const stored = (key && all[key]) || all[lastKey]
  const cursorEnvironment = repoKey && key !== lastKey && key ? all[key]?.cursorEnvironment : undefined
  if (!chatUsesClaudeProfile(provider)) return { ...(provider === 'cursor-chat' && isCursorEnvironmentName(cursorEnvironment) ? { cursorEnvironment } : {}), ...(provider === 'cursor-chat' && (stored?.cursorRuntime === 'local' || stored?.cursorRuntime === 'cloud') ? { cursorRuntime: stored.cursorRuntime } : {}), permissionMode: chatPermissionModes(provider).some((mode) => mode.value === stored?.permissionMode) ? stored.permissionMode : provider === 'cursor-chat' ? 'bypassPermissions' : 'default' }
  return stored && typeof stored === 'object' ? { ...DEFAULT_PREFERENCE, ...stored } : DEFAULT_PREFERENCE
}

export function saveChatLaunch(repoKey: string | undefined, preference: ChatLaunchPreference, provider: ChatLaunchProvider = 'claude-chat', host = 'local'): void {
  try {
    const all = readAll(host)
    const { key, lastKey } = storageKeys(repoKey, provider)
    const saved = chatUsesClaudeProfile(provider) ? preference : { permissionMode: preference.permissionMode, ...(provider === 'cursor-chat' && isCursorEnvironmentName(preference.cursorEnvironment) ? { cursorEnvironment: preference.cursorEnvironment } : {}), ...(provider === 'cursor-chat' && preference.cursorRuntime ? { cursorRuntime: preference.cursorRuntime } : {}) }
    if (key) all[key] = saved
    all[lastKey] = saved
    window.localStorage.setItem(host === 'local' ? CHAT_LAUNCH_STORAGE_KEY : `${CHAT_LAUNCH_STORAGE_KEY}.${host}`, JSON.stringify(all))
  } catch {
    // Remembering is a convenience; launching still works without storage.
  }
}
