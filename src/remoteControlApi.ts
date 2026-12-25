import { CONTROL_ROUTES, type ControlPermissionKind, type ControlStatus } from '../shared/control'
import { createOwnerJsonRequest } from './webPanesApi'

export type RemoteControlApi = {
  status: () => Promise<ControlStatus>
  setEnabled: (enabled: boolean) => Promise<ControlStatus>
  requestPermission: (kind: ControlPermissionKind) => Promise<ControlStatus>
  disconnect: () => Promise<ControlStatus>
}

export function createRemoteControlApi(token: string, fetcher: typeof fetch = fetch): RemoteControlApi {
  const request = createOwnerJsonRequest(token, fetcher)
  const send = async (route: string, method: string, input?: object) =>
    await request(route, { method, ...(input ? { body: JSON.stringify(input) } : {}) }) as ControlStatus
  return {
    status: () => send(CONTROL_ROUTES.status, 'GET'),
    setEnabled: (enabled) => send(CONTROL_ROUTES.settings, 'PATCH', { enabled }),
    requestPermission: (kind) => send(CONTROL_ROUTES.permissions, 'POST', { kind }),
    disconnect: () => send(CONTROL_ROUTES.disconnect, 'POST', {}),
  }
}
