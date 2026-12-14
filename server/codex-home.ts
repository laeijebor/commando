import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isCodexHomePath } from '../shared/agent-chat.js'

/**
 * The Codex home (and so the login) a process with this environment uses: CODEX_HOME,
 * or `~/.codex` when it is unset or empty. Undefined only for a path Commando won't carry.
 */
export function codexHomeOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const home = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(env.HOME || homedir(), '.codex')
  return isCodexHomePath(home) ? home : undefined
}
