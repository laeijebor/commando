import { providerName, type ChatSessionInfo, type ChatState } from '../shared/agent-chat'
import { claudeProfileLabel, type ClaudeProfile } from '../shared/tmux-create'

export const CURSOR_CLOUD_LABEL = 'Cursor Cloud'

/** Where a chat's agent runs: the Mac being viewed (this one or another), or a provider's cloud. */
export type ChatLocation = { kind: 'local' | 'host' | 'cloud'; label: string }

export type ChatIdentity = { agent: string; account?: string; location: ChatLocation }

type IdentitySession = Pick<ChatSessionInfo, 'provider' | 'sessionId' | 'configDir'>

/**
 * The Cursor SDK picks the runtime from the agent ID: `bc-` IDs go to Cursor's cloud, even
 * though the chat host passes local options. Every other chat runs on its pane's Mac.
 */
export function isCursorCloudChat(session: IdentitySession): boolean {
  return session.provider === 'cursor' && Boolean(session.sessionId?.startsWith('bc-'))
}

/**
 * The Settings label of a Claude chat's profile, else its folder name. A host reports no folder
 * only when neither its flags nor its environment set one, so that chat uses `~/.claude`.
 */
function claudeAccount(configDir: string | undefined, profiles: readonly ClaudeProfile[]): string | undefined {
  if (!configDir) return profiles.find((candidate) => candidate.name === 'claude')?.label ?? 'default'
  const profile = profiles.find((candidate) => candidate.configDir === configDir)
  return profile ? claudeProfileLabel(profile) : configDir.split('/').filter(Boolean).pop()?.replace(/^\./u, '')
}

export function chatIdentity(
  session: IdentitySession,
  host: { local: boolean; hostName: string },
  profiles: readonly ClaudeProfile[],
): ChatIdentity {
  const account = session.provider === 'claude' ? claudeAccount(session.configDir, profiles) : undefined
  return {
    agent: providerName(session.provider),
    ...(account ? { account } : {}),
    location: isCursorCloudChat(session)
      ? { kind: 'cloud', label: CURSOR_CLOUD_LABEL }
      : { kind: host.local ? 'local' : 'host', label: host.hostName },
  }
}

export function cursorCloudPaneIds(chats: Readonly<Record<string, ChatState>>): ReadonlySet<string> {
  return new Set(Object.entries(chats).flatMap(([paneId, chat]) => isCursorCloudChat(chat.session) ? [paneId] : []))
}
