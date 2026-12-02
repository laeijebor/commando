import { readFileSync, writeFileSync } from 'node:fs'

/**
 * Lets `npm run desktop:dev` stop the whole dev stack when the daemon cannot start.
 *
 * `tsx watch` keeps running after the daemon exits, so `concurrently -k` would leave Vite and the
 * desktop app up, proxying to a dead port. The dev script passes a status file: the daemon records
 * "listening" once it binds, and a failure before that writes the reason and stops `tsx watch`,
 * which makes `concurrently` stop the rest. A failed restart after an edit leaves the stack running.
 */
const LISTENING = 'listening'

// Read once and drop it, so tmux panes and agents the daemon starts don't inherit it and kill their
// own parent if a daemon they run fails. `tsx watch` still passes it to each restart of this daemon.
const devStartupFile = process.env.COMMANDO_DEV_STARTUP_FILE || undefined
delete process.env.COMMANDO_DEV_STARTUP_FILE

type DevStartupOptions = {
  statusFile?: string
  stopWatcher?: () => void
}

function statusFile(options: DevStartupOptions): string | undefined {
  return options.statusFile ?? devStartupFile
}

export function markDevStartupListening(options: DevStartupOptions = {}): void {
  const file = statusFile(options)
  if (file) writeFileSync(file, LISTENING)
}

/** Returns true when the failure was the first boot and the dev stack is being stopped. */
export function stopDevStackOnStartupFailure(error: unknown, options: DevStartupOptions = {}): boolean {
  const file = statusFile(options)
  if (!file) return false
  let status: string
  try {
    status = readFileSync(file, 'utf8')
  } catch {
    return false // The dev script that created it has exited.
  }
  if (status === LISTENING) return false
  writeFileSync(file, error instanceof Error ? error.message : String(error))
  ;(options.stopWatcher ?? (() => process.kill(process.ppid, 'SIGTERM')))()
  return true
}
