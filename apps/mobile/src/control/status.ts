import { CONTROL_ROUTES, type ControlStatus } from '@commando/control'

import { daemonFetch, DaemonHttpError } from '../hosts/api'
import type { Host } from '../hosts/types'

/** What `GET /api/control/status` means for someone holding a phone. */
export type ControlAvailability =
  /** The daemon is older than remote control. */
  | { kind: 'outdated' }
  | { kind: 'not-a-mac' }
  | { kind: 'off' }
  | { kind: 'helper-missing' }
  /** Without Screen Recording there is no picture. */
  | { kind: 'no-picture' }
  | { kind: 'in-use'; deviceName: string }
  /** `viewOnly`: without Accessibility the Mac shows its screen but ignores touches. */
  | { kind: 'ready'; viewOnly: boolean }

export function controlAvailability(status: ControlStatus): ControlAvailability {
  if (!status.supported) return { kind: 'not-a-mac' }
  if (!status.enabled) return { kind: 'off' }
  if (!status.helper.installed && !status.helper.running) return { kind: 'helper-missing' }
  if (status.permissions?.screenRecording === false) return { kind: 'no-picture' }
  if (status.session) return { kind: 'in-use', deviceName: status.session.deviceName }
  return { kind: 'ready', viewOnly: status.permissions?.accessibility === false }
}

export async function fetchControlAvailability(host: Host): Promise<ControlAvailability> {
  const response = await daemonFetch(host, CONTROL_ROUTES.status)
  if (response.status === 404) return { kind: 'outdated' }
  if (!response.ok) throw new DaemonHttpError(response.status, `The Mac answered with an error (${response.status}).`)
  return controlAvailability(await response.json() as ControlStatus)
}

export type ControlSummary = { label: string; tone: 'ok' | 'warn' | 'mute'; title: string; body: string }

/** The words for each state: `label` for the Settings row, `title` and `body` for the full screen. */
export function describeAvailability(availability: ControlAvailability): ControlSummary {
  switch (availability.kind) {
    case 'outdated':
      return { label: 'Update the Mac', tone: 'mute', title: 'Update Commando on the Mac', body: 'The Commando on this Mac is older than remote control. Update it there, then try again.' }
    case 'not-a-mac':
      return { label: 'Macs only', tone: 'mute', title: 'This host is not a Mac', body: 'Remote control needs a host that runs macOS.' }
    case 'off':
      return { label: 'Off', tone: 'mute', title: 'Remote control is off', body: 'On the Mac, open Commando’s Settings → Remote control and turn it on.' }
    case 'helper-missing':
      return { label: 'Helper missing', tone: 'warn', title: 'The helper app is not installed', body: 'Remote control needs Commando’s helper app on the Mac. Update Commando there to install it.' }
    case 'no-picture':
      return { label: 'Permission missing', tone: 'warn', title: 'The Mac may not share its screen yet', body: 'On the Mac, open Commando’s Settings → Remote control and choose Allow beside Screen Recording.' }
    case 'in-use':
      return { label: 'In use', tone: 'warn', title: `${availability.deviceName} is controlling this Mac`, body: 'Only one device can control it at a time. Taking over disconnects the other one.' }
    case 'ready':
      return availability.viewOnly
        ? { label: 'View only', tone: 'warn', title: 'Ready, view only', body: 'To type and click, open Settings → Remote control in Commando on the Mac and choose Allow beside Accessibility.' }
        : { label: 'Ready', tone: 'ok', title: 'Ready', body: 'See and use the Mac’s screen from here.' }
  }
}
