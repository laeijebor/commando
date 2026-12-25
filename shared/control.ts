/**
 * Remote control of this Mac: the daemon's HTTP API, used by Settings and by the phone. The sockets
 * (`/ws/control` for the phone, `/control-host/ws` for the helper app) carry the messages defined in
 * packages/control-kit/Sources/CommandoControlProtocol, which the daemon pipes without reading.
 */
export const CONTROL_ROUTES = {
  /** GET → ControlStatus */
  status: '/api/control/status',
  /** PATCH ControlSettings → ControlStatus */
  settings: '/api/control/settings',
  /** POST { kind: ControlPermissionKind } → ControlStatus, once macOS has been asked to prompt. */
  permissions: '/api/control/permissions',
  /** POST → ControlStatus */
  disconnect: '/api/control/disconnect',
  /**
   * The Mac's Downloads folder. GET → ControlFilesResponse; POST ?name=<name> with the raw bytes as the
   * body → ControlUploadResponse; GET <files>/<name> → the file's bytes.
   */
  files: '/api/control/files',
} as const

export type ControlPermissionKind = 'screenRecording' | 'accessibility'
export type ControlPermissions = Record<ControlPermissionKind, boolean>

export type ControlSettings = { enabled: boolean }

export type ControlStatus = {
  /** False when the daemon does not run on a Mac. */
  supported: boolean
  enabled: boolean
  /** `version` is the running helper's, or the installed one's while it is not running. */
  helper: { installed: boolean; running: boolean; version: string | null }
  /** What macOS allows the helper to do; null until it has run and reported. */
  permissions: ControlPermissions | null
  /** The phone controlling this Mac now. `startedAt` is in milliseconds since 1970. */
  session: { deviceName: string; startedAt: number } | null
}

/** `modifiedAt` is in milliseconds since 1970. */
export type ControlFile = { name: string; size: number; modifiedAt: number }
/** The most recently changed files, newest first. */
export type ControlFilesResponse = { files: ControlFile[] }
/** `name` is what the file is called in Downloads, which differs from the requested name when that was taken. */
export type ControlUploadResponse = { name: string; size: number }
