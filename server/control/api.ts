import type { IncomingMessage, ServerResponse } from 'node:http'
import { CONTROL_ROUTES, type ControlPermissionKind } from '../../shared/control.js'
import { readJson, writeJson } from '../device-lock-api.js'
import { DeviceLockError } from '../device-locks.js'
import type { ControlFiles } from './files.js'
import type { ControlHub } from './hub.js'

const PERMISSIONS: readonly ControlPermissionKind[] = ['screenRecording', 'accessibility']

export type ControlApiOptions = {
  hub: ControlHub
  files: ControlFiles
  /** The owner rather than a paired device. */
  ownerAuthorized: (request: IncomingMessage, url: URL) => Promise<boolean>
  /** Whether a change comes from Commando itself and not from another page using the owner's cookie. */
  trustedMutation: (request: IncomingMessage, url: URL) => boolean
}

/** `/api/control/…` (see shared/control.ts); the caller has already checked for an owner or paired device. */
export class ControlApi {
  constructor(private readonly options: ControlApiOptions) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname
    if (!path.startsWith('/api/control/')) return false
    const { hub, files } = this.options
    if (request.method !== 'GET' && !this.options.trustedMutation(request, url)) {
      writeJson(response, 403, { error: 'Trusted Origin required' })
      return true
    }
    if (path === CONTROL_ROUTES.files || path.startsWith(`${CONTROL_ROUTES.files}/`)) {
      if (hub.status().enabled) await files.handle(request, response, url)
      else writeJson(response, 403, { error: 'Remote control is turned off on the Mac' })
      return true
    }
    try {
      if (path === CONTROL_ROUTES.status && request.method === 'GET') { /* answered below */ }
      else if (path === CONTROL_ROUTES.settings && request.method === 'PATCH') {
        // A paired phone may use remote control but not turn it back on after the owner turned it off.
        if (!(await this.options.ownerAuthorized(request, url))) throw new DeviceLockError(403, 'Change this in Commando on the Mac')
        const { enabled } = await readJson(request)
        if (typeof enabled !== 'boolean') throw new DeviceLockError(400, 'enabled must be true or false')
        hub.setEnabled(enabled)
      } else if (path === CONTROL_ROUTES.permissions && request.method === 'POST') {
        const { kind } = await readJson(request)
        const permission = PERMISSIONS.find((entry) => entry === kind)
        if (!permission) throw new DeviceLockError(400, `kind must be ${PERMISSIONS.join(' or ')}`)
        // It starts the helper and puts a prompt on the Mac's screen.
        if (!(await this.options.ownerAuthorized(request, url))) throw new DeviceLockError(403, 'Allow this in Commando on the Mac')
        if (!hub.status().enabled) throw new DeviceLockError(403, 'Remote control is turned off on the Mac')
        await hub.requestPermission(permission).catch((error: Error) => { throw new DeviceLockError(503, error.message) })
      } else if (path === CONTROL_ROUTES.disconnect && request.method === 'POST') {
        hub.disconnect()
      } else throw new DeviceLockError(404, 'Not found')
      writeJson(response, 200, hub.status())
    } catch (error) {
      if (!(error instanceof DeviceLockError)) console.error('[control] request failed', error)
      writeJson(response, error instanceof DeviceLockError ? error.status : 500, { error: error instanceof DeviceLockError ? error.message : 'Remote control request failed' })
    }
    return true
  }
}
