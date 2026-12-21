import { access, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gptCredentialsDir } from './credentials.js'

const markFile = (sessionId: string, home: string) => join(gptCredentialsDir(home), 'sessions', encodeURIComponent(sessionId))

/**
 * Notes that a conversation is a GPT chat. Its transcript sits among the Claude profile's own,
 * and nothing in it says so until a GPT model has answered.
 */
export async function markGptSession(sessionId: string, home = homedir()): Promise<void> {
  const file = markFile(sessionId, home)
  await mkdir(join(file, '..'), { recursive: true, mode: 0o700 })
  await writeFile(file, '')
}

export function isMarkedGptSession(sessionId: string, home = homedir()): Promise<boolean> {
  return access(markFile(sessionId, home)).then(() => true, () => false)
}
