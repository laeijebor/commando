import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const releaseRoot = process.env.COMMANDO_RELEASE_ROOT
// Read once and dropped, like the other release variables: a tmux server this
// daemon starts would hand it to every pane, and a dev daemon started there
// would then point its panes at the release instead of its own checkout.
delete process.env.COMMANDO_RELEASE_ROOT

/**
 * The Commando checkout as panes and agents should see it. A release daemon
 * runs from `~/.commando/releases/<commit>` but is given the `releases/current`
 * link, so launcher paths and resume commands it hands out keep working after
 * that folder is replaced and cleaned up. Elsewhere it is this checkout.
 */
export const COMMANDO_ROOT = releaseRoot ? resolve(releaseRoot) : fileURLToPath(new URL('../', import.meta.url))
