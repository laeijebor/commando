import { CHAT_IMAGE_INSTRUCTIONS, agentIntegrationInstructions, defaultCommandoCliPaths, resumeInstruction } from '../agent-instructions.js'

/**
 * What a Commando chat tells its agent about the pane, as the Claude hooks do at session start.
 * A Codex chat names its Node binary, the one its hook rules let out of the sandbox.
 */
export function commandoChatInstructions(home: string, nodePath?: string): string {
  return `${agentIntegrationInstructions(defaultCommandoCliPaths(home), nodePath)}\n${CHAT_IMAGE_INSTRUCTIONS}`
}

/** The resume line for a chat: its pane's resume command plus the conversation id. */
export function chatResumeInstruction(resumeCommand: string, sessionId: string): string {
  return resumeInstruction(`${resumeCommand} --resume ${sessionId}`)
}

/**
 * Asks the user dismissed without answering since the agent last heard, one notice each. The
 * daemon tells each once, as the Claude hook's prompt context does. Never throws: a chat must
 * keep working while Commando is unavailable.
 */
export async function dismissedAskNotices(
  { port, token, paneId }: { port: string; token: () => Promise<string>; paneId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/session-brief/asks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json', 'X-Commando-Pane': paneId },
      body: '{}',
      signal: AbortSignal.timeout(1000),
    })
    if (!response.ok) return []
    const notices = (await response.json() as { notices?: unknown }).notices
    return Array.isArray(notices) ? notices.filter((notice): notice is string => typeof notice === 'string') : []
  } catch {
    return []
  }
}
