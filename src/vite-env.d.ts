/// <reference types="vite/client" />

/** The commit a production build came from, or `dev` (see vite.config.ts). */
declare const __COMMANDO_BUILD_COMMIT__: string

interface Window {
  __commandoQaTerminals?: Map<string, import('@xterm/xterm').Terminal>
}
