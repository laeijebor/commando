import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ControlSettings } from '../../shared/control.js'

export function defaultControlSettingsPath(port: number): string {
  return process.env.COMMANDO_CONTROL_SETTINGS_PATH ?? join(homedir(), '.commando', `control-${port}.json`)
}

/** Settings > Remote control, per daemon port. On until the user turns it off. */
export class ControlSettingsStore {
  private settings: ControlSettings = { enabled: true }

  constructor(private readonly path: string) {
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8')) as Partial<ControlSettings> | null
      this.settings = { enabled: saved?.enabled !== false }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      // The file exists only because the user changed the setting, so an unreadable one must not switch control back on.
      console.error(`[control] could not read ${path}; remote control stays off until it is turned on in Settings`, error)
      this.settings = { enabled: false }
    }
  }

  get enabled(): boolean { return this.settings.enabled }

  update(settings: ControlSettings): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, this.path)
    this.settings = settings
  }
}
