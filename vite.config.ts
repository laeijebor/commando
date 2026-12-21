import { execFileSync } from 'node:child_process'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
// `vitest/config` re-exports Vite's defineConfig with the `test` block typed.
import { configDefaults, defineConfig } from 'vitest/config'

const daemonPort = process.env.COMMANDO_PORT ?? '4310'
const daemonHttpTarget = `http://127.0.0.1:${daemonPort}`
const daemonWebSocketTarget = `ws://127.0.0.1:${daemonPort}`

function git(args: string[]): string | undefined {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * Stamps a production build with the commit it was built from: `build.json`
 * tells the release daemon which build it serves (server/release-updates.ts),
 * and `__COMMANDO_BUILD_COMMIT__` lets the page reload once the daemon serves
 * a newer one. Dev servers and tests get `dev`. A release folder is a
 * `git archive` with no `.git`, so desktop-release.sh passes both commits in.
 */
function buildInfo(): Plugin {
  let commit = 'dev'
  let appCommit: string | undefined
  return {
    name: 'commando-build-info',
    config(_config, { command }) {
      if (command === 'build') {
        commit = process.env.COMMANDO_BUILD_COMMIT || git(['rev-parse', 'HEAD']) || 'dev'
        appCommit = process.env.COMMANDO_BUILD_APP_COMMIT || git(['log', '-1', '--format=%H', '--', 'apps/desktop'])
      }
      return { define: { __COMMANDO_BUILD_COMMIT__: JSON.stringify(commit) } }
    },
    generateBundle() {
      if (commit === 'dev') return
      const info = { commit, appCommit, builtAt: new Date().toISOString() }
      this.emitFile({ type: 'asset', fileName: 'build.json', source: `${JSON.stringify(info, null, 2)}\n` })
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), buildInfo()],
  test: {
    setupFiles: ['./server/test-env-sandbox.ts'],
    // apps/mobile is an Expo app with its own jest-expo suite; Vite cannot
    // transform React Native sources, so it is left to `npm run mobile:test`.
    exclude: [...configDefaults.exclude, 'apps/mobile/**'],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': daemonHttpTarget,
      '/screenshots': daemonHttpTarget,
      '/chat-images': daemonHttpTarget,
      '/ask-briefs': daemonHttpTarget,
      '/ide': { target: daemonHttpTarget, ws: true },
      '/h': { target: daemonHttpTarget, ws: true },
      '/ws': {
        target: daemonWebSocketTarget,
        ws: true,
      },
    },
  },
})
