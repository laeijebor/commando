import type { ComponentType } from 'react'
import { requireNativeView, requireOptionalNativeModule } from 'expo'

/** `ControlPhase` in packages/control-kit, as the native view reports it. */
export type ControlPhaseEvent = {
  phase: 'idle' | 'connecting' | 'reconnecting' | 'live' | 'failed' | 'ended'
  /** Which attempt is under way, for `reconnecting`. */
  attempt?: number
  /** Why, for `failed`. */
  reason?: 'disabled' | 'unauthorized' | 'hostUnavailable' | 'takenOver' | 'endedOnMac' | 'unreachable'
}

/** `ControlTheme` in packages/control-kit. */
export type ControlTheme = Record<
  'background' | 'deck' | 'key' | 'keyQuiet' | 'border' | 'text' | 'textSoft' | 'muted' | 'accent' | 'accentInk' | 'good' | 'warning' | 'bad',
  string
>

export type ControlViewProps = {
  /** The daemon's origin. Together with `headers` it identifies the session: changing either starts a new one. */
  baseUrl: string
  headers: Record<string, string>
  /** Shown until the Mac tells its own name. */
  hostName: string
  theme: ControlTheme
  /** Show the kit's stand-in Mac instead of connecting. Needs `hasControlPreview`. */
  preview?: boolean
  /** The user closed the session. The owner unmounts the view, which removes the screen. */
  onClose: () => void
  onPhase?: (event: { nativeEvent: ControlPhaseEvent }) => void
}

const nativeModule = requireOptionalNativeModule<{ hasPreview: boolean }>('CommandoControl')

/** False in an app built without the module, such as an older development client running this JavaScript. */
export const isControlAvailable = nativeModule !== null

/** Whether this build can show the interface with a stand-in Mac. Only debug builds can. */
export const hasControlPreview = nativeModule?.hasPreview === true

/**
 * Covers the whole screen with the remote-control interface for as long as it is mounted.
 * Null without the native module, so nothing asks React Native for a view it does not have.
 */
export const ControlView: ComponentType<ControlViewProps> | null = isControlAvailable
  ? requireNativeView<ControlViewProps>('CommandoControl')
  : null
