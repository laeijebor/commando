# Commando

Commando is a local-first cockpit for existing tmux sessions and coding agents. It keeps tmux as the source of truth while adding session navigation, app-owned pane layouts, UI-only pane maximize, terminal input, an agent attention HUD, and a native macOS notch companion.

## Requirements

- Node.js 24 or newer
- tmux 3.6 or newer
- An existing local tmux server
- macOS 14 or newer for Commando Island

## Development

```bash
npm install
COMMANDO_OWNER_EMAIL=leo@ijebor.com npm run dev
```

Open `http://127.0.0.1:5173`. On first use, Commando asks you to create the owner account with the configured email address and a password of at least 12 characters. Later visits restore a signed, `HttpOnly` session cookie; the session lasts 30 days and is refreshed while active.

To run the native companion during development, install the agent bridges once and launch the Swift package in another terminal:

```bash
npm run hooks:install
npm run island:dev
```

If `COMMANDO_OWNER_EMAIL` is unset, Commando retains its original token-only mode and prints an authenticated URL such as:

```text
http://127.0.0.1:5173/#token=<ephemeral-token>
```

Open that exact URL. Commando removes the token from the address bar and retains it in session storage for the current browser tab. Token authentication remains available alongside owner authentication for automation and recovery.

## Production

```bash
npm run build
COMMANDO_OWNER_EMAIL=leo@ijebor.com npm start
```

The production daemon serves the compiled app and prints its `127.0.0.1` URL.

## Remote hosts

A local daemon can proxy another Commando daemon on the same Tailscale tailnet. This is daemon support for a future multi-machine UI; no client UI is included yet. Enable Tailscale listening on the remote daemon (`COMMANDO_TAILSCALE=1`). When using a MagicDNS hostname, add its origin to the remote daemon's `COMMANDO_TRUSTED_ORIGINS` so its Host check accepts that name.

Host management and proxy access require the owner's session cookie or the local daemon's bearer token. Paired-device and agent hook tokens cannot use either route; phones connect to the hub directly.

- `GET /api/hosts` returns `{ hosts }`, each with health (`online`, `offline`, `unauthorized`, or `unknown`).
- `POST /api/hosts` accepts `{ name, baseUrl, token }` and returns `{ host }` after probing `/api/health` and the protected `/api/snapshot` endpoint.
- `PATCH /api/hosts/:id` accepts `{ name?, token? }`; replacing a token requires a successful probe. `DELETE /api/hosts/:id` removes it.
- `/h/:id/api/...` proxies HTTP methods and `/h/:id/ws` proxies WebSockets. Other host paths return 404. Both require local owner authorization; paired-device and agent hook tokens are rejected.

Credentials remain in `~/.commando/hosts.json` (atomic writes, mode `0600`; override with `COMMANDO_HOSTS_PATH`). Registry responses never include tokens. A corrupt file returns `hosts_corrupt` and blocks mutations until repaired and the daemon restarted. Only HTTP(S) loopback, Tailscale IP addresses, and `.ts.net` names are allowed. MagicDNS addresses are checked again during every new connection; any DNS answer outside loopback/Tailscale ranges is rejected. Incoming credentials, cookies, Origin, Referer, and hop-by-hop headers are removed; the remote token is injected server-side, and remote Set-Cookie is removed. Redirects are returned without following them. Every proxied HTTP response overrides CSP with `sandbox; default-src 'none'` and sets `X-Content-Type-Options: nosniff`, preventing hub content from executing scripts in the local origin. Treat registered hosts as trusted owner-equivalent daemons and protect the registry and remote tokens accordingly; HTTPS or the encrypted tailnet protects credentials in transit.

Health checks run about every 30 seconds, backing off to five minutes on failures. HTTP connections have a five-second connect timeout and a 30-second idle timeout. WS handshakes time out after five seconds and use 30-second heartbeats, deferred while forwarding is paused for backpressure. HTTP bodies stream with backpressure without a response size cap, including video and Range responses. Only buffered health probes are capped (64 KiB). Hub WS messages may be up to 80 MiB to accommodate chat replay; client messages use the daemon's own input limit. WS forwarding pauses the sender above the daemon's 32 MiB backlog threshold and resumes after draining below 16 MiB, with a 256 MiB absolute backlog safety limit. JSON errors include a stable `code`, such as `invalid_host`, `host_unreachable`, or `host_unauthorized`.

### Desktop release build

For everyday use, run the desktop app as a Release build against a production daemon instead of `npm run desktop:dev`. The dev setup loads the Vite dev server (React's development build) and, in Debug, draws terminals without Metal; both cost noticeably more CPU.

```bash
# Stop npm run desktop:dev first; both use port 4310.
COMMANDO_TOKEN=<your token> npm run desktop:release -- install
```

`install` creates `~/.commando/desktop-release.env` (port, token and any other daemon variables), builds the web UI and the Release app, installs `/Applications/Commando.app`, and registers a launchd agent (`dev.commando.daemon`) that keeps `NODE_ENV=production` running through a login shell. It also puts a **Rebuild Commando** icon on the Desktop, which rebuilds from this checkout, restarts the daemon and relaunches the app, posting a notification when it finishes or fails (log: `~/.commando/logs/rebuild.log`; daemon log: `~/.commando/logs/daemon.log`).

```bash
npm run desktop:release -- rebuild   # same as the Desktop icon
npm run desktop:release -- stop      # quit the app and disable the daemon (also across logins), e.g. before npm run desktop:dev
npm run desktop:release -- start     # enable the daemon again and open the app
```

Both also build and install the helper app behind [remote control](#remote-control) when its source has changed. If only that build fails, the release still goes ahead and you get a notification.

Run `install` from the main checkout: the agent and the Rebuild icon point at it. The daemon runs the server code straight from that checkout, so server changes on `main` take effect at the next daemon restart (normally a rebuild), while UI changes need the rebuild.

### Remote control

Use this Mac from the Commando app on an iPhone or iPad: tap **Control this Mac**. While the phone is connected the Mac gets a display shaped like the phone, and everything is put back when it leaves. It is off until you turn it on in **Settings → Remote control** on the Mac, which also shows who is connected and asks macOS for the two permissions it needs (Screen Recording and Accessibility).

```mermaid
flowchart LR
  phone["Phone (packages/control-kit)"] -- "/ws/control" --> hub["Daemon (server/control)"]
  helper["Commando Control Host.app (apps/control-host)"] -- "/control-host/ws" --> hub
  phone -- "/api/control/files" --> downloads["Downloads folder"]
```

The daemon opens the helper when a phone connects and passes everything between the two without reading it. The helper is a separate app in `~/.commando/apps`, so macOS grants the permissions to it and not to Node. A desktop release installs it; otherwise run `npm run control-host:install`. One phone at a time: a second one takes over.

| Variable | Default | Purpose |
|---|---|---|
| `COMMANDO_CONTROL_HOST_APP` | `~/.commando/apps/Commando Control Host.app` | The helper to open. A plain executable is run directly, for development. |
| `COMMANDO_CONTROL_SETTINGS_PATH` | `~/.commando/control-<port>.json` | Where the on/off setting is kept. |

## Commands

```bash
npm run hooks:install
npm run control-host:build
npm run control-host:install
npm run control-host:test
npm run control-kit:test -- <simulator udid>
npm run island:build
npm run island:test
npm run island:install
npm run typecheck
npm test
npm run build
```

## Agent Status Hooks

Install the authenticated Claude Code, Codex, OpenCode, and Cursor CLI status bridges for the current user:

```bash
npm run hooks:install
```

The command safely merges Commando entries into `~/.claude/settings.json`, writes the Claude bridge under `~/.commando/hooks/`, installs the global OpenCode plugin at `~/.config/opencode/plugins/commando-agent-status.js`, points Codex's `notify` program at `~/.commando/hooks/commando-codex-notify.mjs`, and registers the Cursor bridge in `~/.cursor/hooks.json`. It is safe to rerun after upgrading or changing configuration: unrelated settings, hooks, and plugin files are preserved, and prior Commando entries are replaced rather than duplicated.

For a named Claude profile, set Claude's standard `CLAUDE_CONFIG_DIR` while installing. Repeat the command for each profile that should report to Commando; the bridge, update CLI, hook token, and OpenCode plugin remain shared:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claudep" npm run hooks:install
CLAUDE_CONFIG_DIR="$HOME/.claudey" npm run hooks:install
```

The installer generates a dedicated hook bearer token at `~/.commando/agent-hook-token`. The token is separate from browser and automation authentication, remains on disk with mode `0600`, and is read at hook runtime rather than embedded in generated files. Set `COMMANDO_AGENT_HOOK_TOKEN_PATH` for both installation and daemon startup to use another path. Hooks post to the loopback `COMMANDO_PORT`, defaulting to `4310`, and silently continue when Commando is unavailable.

The Claude and OpenCode bridges also provide the HUD with bounded task intent, normalized tool activity, todo progress, changed-file counts, check outcomes, attention prompts, and final-response metadata. They do not forward raw tool arguments or output, full shell commands, file contents, patches, reasoning, or complete message arrays. Final lines using the `🟢`, `🟡`, or `🔴` quick-recap convention become the completed card headline; otherwise Commando produces a deterministic local recap from the final response and structured progress. `🟢` means everything the user asked for is finished, and the session shows as finished (as does `commando-session-update.mjs --state complete` during the turn); `🔴` means the agent is blocked on the user. The latest completed recap remains visible until that pane starts another agent turn or closes.

The session tree shows one dot per session for its most urgent pane: an amber diamond when an agent is blocked on you, a red square when it failed, a green dot when a turn ended that you have not looked at since ("to review"), a pulsing dot while working, a grey ring once you have seen the result ("idle"), and a green check when every agent in the session says it is finished. Viewing a session while the window is active marks its panes seen; the daemon keeps seen times in memory, shared by all connected clients.

The same authenticated lifecycle updates maintain a persisted worklog for each active tmux pane. Every pane has a collapsed right-side worklog handle, even before agent metadata arrives; notes and linked PRs remain accessible, and an empty-state message explains how to enable automatic tasks and activity. Expand it to see the current checklist above a chronological milestone history, short Markdown recap, important terms (feature flags, URLs, issue/ticket links, deployment previews, build/release IDs, and the agent's resume command), and one next action. The resume term (`--session "claudep --resume <id>"`, `claudew`, `opencode --yolo -s <id>`) types the command into the pane without pressing Enter when clicked, with a separate copy button; the Claude and OpenCode bridges hand each agent its exact command at session start. History, references and local notes follow the durable pane target across session renames, moves, and matching tmux-resurrect restorations. Worklogs live in `~/.commando/session-briefs.json`; absent pane histories are retained separately (up to 512 attached and 512 detached worklogs, 150 updates each) while tmux restores incrementally. Alternate `COMMANDO_TMUX_SOCKET_NAME` / `COMMANDO_TMUX_SOCKET_PATH` values use separate brief files unless `COMMANDO_SESSION_BRIEFS_PATH` explicitly overrides the location. Agents can publish deliberate milestones and references through `~/.commando/hooks/commando-session-update.mjs` (`--feature-flag NAME`, `--url URL`, `--issue URL`, `--deployment URL`, `--build ID`, `--release ID`; optional `--url-label LABEL` for links and `--link URL` for build/release IDs; corresponding `--remove-…` options). Run `npm run skills:install` to install the `session-updates` and `commando-prs` skills alongside the other Commando skills. The `commando-ui` skill teaches agents the chat conventions (inline images, path cards, diagrams and the ```` ```commando-ui ```` interactive blocks).

The installed OpenCode plugin and Claude startup/prompt hooks remind agents to retrieve `~/.commando/hooks/commando-pr-marker.mjs` and include its hidden comment in every PR they are asked to create. The marker is required for HUD navigation and pane PR history; status hooks do not automatically modify GitHub bodies. Existing PR descriptions must retain their markers. Backfill a missing marker only when the originating pane is confirmed, not merely because its branch matches.

Commando records pane identity bindings in `~/.commando/pane-identities.json` as it discovers panes. After a different tmux server starts, panes with missing identity options can recover their original target from a unique session-name/window-index/pane-index and working-directory match, even when numeric pane IDs change. Existing valid identities win; missing options on replacement panes within the same server get new identities. Identity files are also socket-scoped (override with `COMMANDO_PANE_IDENTITIES_PATH`). No tmux-resurrect hooks or user configuration changes are required. Run this version of Commando before the next restart so it can record those bindings. Restored worklogs display saved history with an inactive indicator until fresh agent hooks arrive; shell/title inference cannot replace the saved handoff. Personal notes remain local to the same browser/app storage, keyed by the restored target. This protects future restores but cannot recover history already pruned by an earlier version.

After reinstalling hooks or skills, restart OpenCode when convenient so it loads the new plugin; existing sessions retain their loaded configuration. Install hooks for each named Claude profile you use. Missing hook data is reported in the worklog rather than making the worklog disappear.

To restore only the worklog/PR skills without replacing other installed skills, run `npm run skills:install -- session-updates commando-prs`. The installer copies complete skill directories, including Redline playbooks, into `~/.claude/skills`, `~/.claudep/skills`, `~/.claudey/skills`, `~/.cursor/skills`, and `~/.config/opencode/skills`. Set `CLAUDE_CONFIG_DIR` to also install into a custom Claude profile's skills directory, including one outside HOME. Selected names are validated before any destination is written; repeat runs refresh canonical files while preserving unrelated skills and extra destination files. A destination symlink to the same canonical skill is already current and is skipped.

Cursor documents both user roots (`~/.cursor/skills`, `~/.agents/skills`) and project roots (`.cursor/skills`, `.agents/skills`), plus Claude/Codex compatibility paths. Commando explicitly distributes to `~/.cursor/skills`; it does not need another `.agents` copy. This repo's `.claude/skills/verify` is in a documented compatibility path. Confirm actual discovery in a live Cursor session after installation; a successful copy alone does not verify discovery. Cursor also reads root `AGENTS.md` and `CLAUDE.md`, so keep those shared instructions rather than creating Cursor copies. The PR marker, simulator, web-tile and Redline tools remain reusable from the same tmux pane. See [Cursor skill directories](https://cursor.com/docs/context/skills) and [CLI rules](https://cursor.com/docs/cli/using).

Installer regression tests run only against a disposable source checkout and temporary HOME. They clear inherited profile paths, especially `CLAUDE_CONFIG_DIR`, before spawning the script; an explicit custom profile test stays inside the disposable sandbox. Worklog helper tests use explicit temporary state paths and never execute hook installation. Run `npm test -- scripts/install-show-in-commando-skill.test.ts scripts/cursor-worklog.test.ts` to exercise distribution, resume references, textual plans and restoration provenance without installing hooks or touching active profiles.

Interactive bridges — Claude Code and OpenCode, not Codex — additionally forward bounded permission labels, question text, and answer labels while a request is pending. Values pass through the same credential redaction and size limits as HUD metadata. Claude Code receives answers through its synchronous `PermissionRequest` hook output; OpenCode receives them through its local permission and question SDK methods. If Commando Island is not connected, hooks return immediately and the normal terminal prompt remains in control.

### Codex

Codex CLI has no per-tool hook surface: its one external callback is the top-level `notify` program, which Codex spawns once per turn with a single JSON argument. The installer writes the bridge and merges a `notify` entry into `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`). Because Commando ships no TOML parser, the merge is deliberately narrow: it rewrites only its own block, marked with a `# commando:codex-notify v1` comment, leaves every other line's text and position untouched, creates the file when missing, and never looks at a `notify` inside a `[table]`. A `notify` you already configured is preserved — the marker records it and the Commando bridge re-spawns it with the same JSON argument — and a `notify` Commando cannot safely parse is left exactly as it is, with an instruction printed instead:

```toml
# commando:codex-notify v1 wrapped=["notify-send","Codex"]
notify = ["node", "/Users/you/.commando/hooks/commando-codex-notify.mjs"]
```

The Codex bridge reports turn completion and nothing else. An `agent-turn-complete` callback becomes a hook-sourced `done` with the recap and headline taken from Codex's last assistant message and the turn intent from its input messages, so "Codex finished" stops being a guess. It cannot report tool activity, checks, file changes, or progress, and **Codex permission and approval prompts stay in the terminal** — they are never forwarded and cannot be answered from Commando or the companion app. Because the callback only describes the turn that just ended, heuristics take the pane back to `working` as soon as it visibly resumes, and the next callback records a fresh completion.

### Cursor CLI setup, launch and resume

Cursor uses provider identity `cursor` and executable `agent`. Install the
[Cursor CLI](https://cursor.com/docs/cli/installation) and authenticate on the
**daemon/tmux host**, under the account that runs its panes:

```bash
agent --version
agent login
agent status
npm run hooks:install
npm run skills:install
```

`agent login` uses Cursor's [authentication flow](https://cursor.com/docs/cli/reference/authentication).
Commando's desktop, Island and mobile packages do not install or authenticate
providers. Ensure `agent` is on the pane shell's PATH.

Commando installs `~/.commando/hooks/commando-cursor-agent-status.mjs` and
merges its native entries into `~/.cursor/hooks.json`, preserving unrelated
hooks. Cursor's native contract uses lowerCamelCase events in user
`~/.cursor/hooks.json` with schema `version: 1`, separate from
[`~/.cursor/cli-config.json`](https://cursor.com/docs/cli/reference/configuration).
`sessionStart` can supply `additional_context`; `beforeSubmitPrompt` begins
work; tool/edit events provide activity; `afterAgentResponse` provides a
response candidate; `stop` reports completed, aborted or error for a turn.
`sessionEnd` describes the conversation ending. See the
[native hook reference](https://cursor.com/docs/hooks).
The Commando installers resolve native hooks and skills under HOME;
`CURSOR_CONFIG_DIR` and `XDG_CONFIG_HOME` are CLI configuration overrides, not
destination overrides for this skill installer.

Cursor [imports Claude hooks by default](https://cursor.com/docs/reference/third-party-hooks).
Commando's native adapter owns Cursor telemetry and context; its Claude bridge
guards recognized Cursor callbacks against duplicate or wrong-provider updates.
Unrelated user hooks and import settings remain in place. Operational pane
context requires a supported foreground Cursor process with verified PID/ancestry
and tmux socket association; unsupported, background or non-tmux processes get
no operational pane context. Synthetic collision tests pass, but actual imported
Claude callbacks were not observed during native acceptance, so live collision
prevention remains unproven.

Reported native acceptance with Cursor CLI `2026.10.01-e373342` passed **22/22**
checks. Initial launch and exact-ID resume produced 13 native HTTP 200 hook
deliveries. The adapter supports both stop-before-response and
response-before-stop ordering. The skill menu listed `session-updates` and
`verify` once each; this did not establish project/global origin, precedence,
or discovery of every installed skill.

In web/desktop **New session**, choose **Cursor** in the **Start with** selector to
start the CLI inside the newly created terminal pane, after any worktree
preparation succeeds. It uses the selected checkout/worktree. Mobile adds
Cursor as another choice and keeps Claude as the default; see its
[host setup guidance](apps/mobile/README.md#agent-setup-on-the-host).
Selecting a provider does not authenticate it or confirm successful agent work.
Use Ctrl+J for multiline Cursor prompts through tmux or SSH; see
[CLI input shortcuts](https://cursor.com/docs/cli/using).

Resume a specific conversation from its original checkout/worktree with
`agent --resume=<actual-conversation-id>`. Pin the exact command supplied by
the bridge when available, or use a confirmed ID from Cursor's conversation
history (`agent ls`). Avoid latest-session aliases for pane-specific handoffs.
Exact-ID resume retained conversation context in native acceptance without a
fresh `sessionStart`; prompt hooks re-established live activity. Resume does not
depend on newly injected startup context.
Do not add `--force`/`--yolo` by default; those flags alter approval policy.
See [CLI parameters](https://cursor.com/docs/cli/reference/parameters).
The worklog's session reference types the command without submitting Enter and
offers a separate copy action. Restoring a tmux layout preserves saved history;
fresh authenticated hooks are required to reconnect its live status. Process
or title detection alone does not establish that provenance, and Commando does
not ingest Cursor transcripts or automatically resume archived conversations.

Use `node "$HOME/.commando/hooks/commando-session-update.mjs" --recap-markdown "Plan: inspect, fix, verify" --next "Inspect the failing path"`
for a textual plan when structured tasks are unavailable. The helper has no
tasks input and does not populate the checklist. Automatic Cursor todos and
remote permission/question answers are unsupported in the current integration;
use textual plans and the terminal for approvals/questions.
Commando has no Cursor quota API integration.

The completed [ACP feasibility spike](docs/cursor-acp-feasibility.md) proves
initialize-only transport with a new ACP child. It does not provide a production
integration, attachment to a live tmux process, or rich answer/todo parity.
The default `node scripts/cursor-acp-spike.mjs` prints help without launching a
subprocess. To opt into the bounded transport probe:

```bash
node scripts/cursor-acp-spike.mjs --live --timeout-ms 10000
```

## Session IDE (code-server PoC)

Use **Open IDE** in a session's toolbar, the code icon on its sidebar row, or
**Actions → Open IDE**. An **IDE** badge remains visible on attached sessions
in the left-hand menu; click it to return to the editor. **Minimize IDE** returns
to the session's panes without unloading the editor or discarding its buffers.

The daemon starts one shared code-server backend lazily. Each session attaches to at most one
workspace, selected from the focused pane's exact Git checkout/worktree root
(or its directory when it is outside Git). Reopening reuses that attachment;
sessions on the same canonical workspace share one editor frame. Different
worktrees have separate folder workbenches backed by the same code-server process,
so settings and extension installs have a single owner rather than concurrent writers.
**Detach IDE** opens an in-app confirmation; **Confirm detach** removes a
session's attachment and closes its editor when no sessions use that worktree.
The shared backend stops when no worktrees remain attached. Save files
before detaching the last session. Deleted or
archived sessions are pruned, and daemon shutdown stops its owned IDEs.

Install code-server yourself (`brew install code-server` on macOS), or set
`COMMANDO_CODE_SERVER_PATH` to an executable. The PoC was exercised with native
macOS code-server 4.112.0. It uses a private Unix socket and proxies HTTP and
WebSockets through Commando. Opening the IDE authorizes that browser with an
HttpOnly, path-scoped cookie; no unauthenticated code-server TCP listener or
owner token is exposed. For local clients, each IDE gets a lightweight,
authenticated loopback proxy on a distinct port. This gives VS Code a separate
browser origin for its configuration cache, storage and workers as well as
its folder-specific workspace storage. Proxy listeners are closed with their IDEs.
This PoC requires a Unix host (macOS/Linux). Non-loopback clients currently
retain the main proxy route; per-origin remote routing is a follow-up.

The shared profile and extensions persist under `~/.commando/ides/base/`,
independent of daemon port or checkout path. `user-data/User/settings.json`
and `keybindings.json` are the common preferences; `extensions/` contains
installed extensions. Set `COMMANDO_IDE_DATA_DIR` to a private root for every
additional daemon/test stack (its profile goes in `<root>/base/`). New profiles
start with a dark theme, no welcome editor or AI
chat, and telemetry disabled. Existing preferences are preserved. Attachments
are currently daemon-lifetime state: after a daemon restart, use **Open IDE**
again. The PoC does not automatically install Python/Swift extensions.
Install compatible extensions from Open VSX; native macOS execution gives
Swift tooling access to the installed Apple toolchain.

Different worktrees have different workspace folders, editor frames, tabs and
workspace storage. User settings, keybindings and installed extensions are shared.
Project `.vscode/settings.json` still overrides the common user preferences.
Sessions using the same worktree share
that worktree's IDE. The attachment stays pinned to the checkout selected on
first open; to change it after moving a session to a different checkout,
detach and reopen the IDE.

Use the IDE's **Extensions** view to install from Open VSX, and **Manage →
Settings**, **Color Theme**, or **Keyboard Shortcuts** to customize it normally.
Saved preferences and extensions carry into new worktrees and survive backend
and daemon restarts. Existing workbenches may cache User settings: after changing
them in another worktree, use **Developer: Reload Window** to pick up the latest
saved setup. Extensions may also request a reload; Commando never automatically
reloads editors over unsaved work. Desktop VS Code configuration is not imported
automatically. We only seed defaults for new
profiles. Microsoft Marketplace/proprietary extensions are not interchangeable
with the Open VSX ecosystem; VSIX installation still requires a compatible,
appropriately licensed extension.

On the first launch of a new shared base, Commando copies settings, keybindings
and extension packages from the selected worktree's old PoC profile
(`~/.commando/ides/<daemon-port>/<workspace-hash>/`, or `<root>/<workspace-hash>/`
for a custom root). Original profiles are preserved. The first selected profile
becomes the base; later profiles never overwrite an established setup. Workspace
storage and cached extension registry paths are not imported. To bring in a
different old setup, save/merge its preferences deliberately and reinstall its
additional extensions through the normal Extensions UI.

An opt-in Playwright regression covers shared processes, sidebar badges,
TypeScript file editing, retained buffers, proxy authentication and detach:

```bash
COMMANDO_IDE_E2E_URL=http://127.0.0.1:5279 \
COMMANDO_IDE_E2E_TOKEN=ide-poc \
COMMANDO_CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
npx playwright test e2e/session-ide.pw.ts --workers=1
```

Use a dedicated daemon/tmux socket with sessions named `TypeScript` and
`Shared-worktree`, both rooted at a disposable directory containing
`src/ide-fixture.ts` (exporting `createSessionIdesApi`). The regression resets
IDE attachments on that stack and edits only this fixture. Never point it at
your regular Commando daemon.

`e2e/session-ide-isolation.pw.ts` is an additional opt-in check, enabled with
`COMMANDO_IDE_ISOLATION_E2E_URL` and `COMMANDO_IDE_ISOLATION_E2E_TOKEN`. Use
disposable, distinct Git worktrees named `worktree-a` and `worktree-b`, with
sessions `Worktree-A` and `Worktree-B` and files `ide-fixtures/a-only.ts` and
`ide-fixtures/b-only.ts` containing `WORKTREE_A` and `WORKTREE_B` respectively.
It checks separate contexts and preserved tabs, a shared user-settings edit,
a real Dracula theme installation inherited by B, deliberate configuration
reload and backend-stop/reopen persistence. It requires
network access and must only target disposable editor profiles.

Optional `COMMANDO_IDE_SHARED_MIGRATION_E2E=1` checks a legacy A profile seeded
with font size 19, a theme named `Commando Legacy` (editor background `#151515`)
and a Ctrl+Alt+9 → New Untitled File binding, plus a third `Worktree-C` with
`ide-fixtures/c-only.ts` and a project font-size override of 18. After the first
test, restart only the disposable daemon while preserving its profile and set
`COMMANDO_IDE_SHARED_RESTART_E2E=1`; run the `daemon restart` test to verify font
size 24, Dracula and the imported keybinding persist across a full daemon restart.

## Provider-hosted cloud tasks

**Cloud tasks** is a separate area beside Workspace, Linear, and Notes. It tracks
Claude Code Cloud sessions and Codex Cloud tasks independently of tmux. A compact
Cloud tasks group in the workspace HUD opens the same saved records. Removing a
local session or archiving a cloud card does not cancel provider work.

The **Connection** picker offers **Claude Team**, **Claude Max**, and **Codex**.
Team uses Claude's default login with `CLAUDE_CONFIG_DIR` unset; Max uses
`~/.claudep`. Each subprocess gets its own profile setting, so concurrent work
does not switch another agent's login. Task cards and the HUD show the selected
connection. A saved task remains bound to that connection across reloads,
reordering and recovery; an unavailable Max connection never falls back to Team.

### Current provider support

| Action | Claude Code Cloud | Codex Cloud |
| --- | --- | --- |
| Link an existing ID | Yes, explicitly user-supplied | Yes, explicitly user-supplied |
| Create from Commando | Version-gated interactive CLI in a private scratch clone | Version-gated CLI submission |
| Live status | Open the session in Claude | Version-gated, exact-ID CLI lookup |
| Follow-up | Version-gated CLI message acknowledgement | Open the task in Codex |
| Diff | Open the session in Claude | Version-gated, bounded read-only preview |

Linking records an identity; it does not prove provider acceptance or delivery of
an earlier message. Claude creation resolves the selected checkout's GitHub origin
and verifies the requested branch on that remote. Commando records the remote URL,
branch and commit, then shallow-clones the branch into a fresh private directory
(mode 0700). The cloned commit must still match before Claude starts. Claude runs
only in that clone, so unpushed changes, ignored files and untracked files from the
user's checkout cannot be uploaded. The CLI may upload the pushed clone itself;
Commando never runs it in the user's working checkout.

Creation runs `claude --cloud "<prompt>"` interactively on a unique private tmux
socket, with the prompt passed as one literal argv element. Only the exact known
folder-trust prompt in that owned scratch checkout is auto-accepted. A complete
matching session URL/resume receipt records `provider_receipt` evidence. Clone or
tmux setup failures reject the request; any uncertainty after launch (including
timeouts, unexpected output or a killed pane) becomes `delivery_unknown`, with no
automatic retry. The private session and scratch directory are cleaned up after
every attempt. Provider work continues independently after acceptance.

Cloud CLI execution is **off by default until a minimum verified version is
configured**. Missing binaries and unsupported capabilities appear in the task
dialog. This implementation's automated tests use synthetic executables and API
fixtures; they are not evidence of an authenticated provider smoke test.

On the daemon host, sign in through the official CLI using the subscription
account that owns the cloud environment/session. After checking that version's
cloud commands, receipt output, and detach behavior against a disposable target,
configure the minimum stable semantic version you verified:

```sh
COMMANDO_CODEX_CLI=/absolute/path/to/codex
COMMANDO_CLOUD_CODEX_VERIFIED_VERSION='<verified-semver>'
COMMANDO_CLOUD_CODEX_CONTEXT=codex-work-account

COMMANDO_CLAUDE_CLI=/absolute/path/to/claude
COMMANDO_CLOUD_CLAUDE_TEAM_VERIFIED_VERSION='<verified-team-semver>'
COMMANDO_CLOUD_CLAUDE_MAX_VERIFIED_VERSION='<verified-max-semver>'

# Optional: these are the default connection identities and Max directory.
COMMANDO_CLOUD_CLAUDE_TEAM_CONTEXT=claude:team
COMMANDO_CLOUD_CLAUDE_MAX_CONTEXT=claude:max
COMMANDO_CLOUD_CLAUDE_MAX_CONFIG_DIR="$HOME/.claudep"
# Optional: only when the Team login lives in its own directory.
COMMANDO_CLOUD_CLAUDE_TEAM_CONFIG_DIR="$HOME/.claudew"
```

Pass these variables to the daemon's launch environment. Executable overrides
are optional: discovery checks PATH, then `~/.local/bin`, and for Codex checks
installed NVM Node versions newest-first. An explicit override always wins,
including an invalid one; it never silently falls back to a different binary.
Discovery does not execute shell aliases or install/update software. Version values are
minimum numeric `major.minor.patch` versions, not the full `codex-cli …` or
`… (Claude Code)` label. Installed versions equal to or newer than the configured
minimum enable capabilities; older, prerelease, malformed, label-formatted and
ranged values remain unverified. Strict receipt parsers still fail closed if a
new CLI changes its output. Each Claude setting enables creation and follow-up
only for its own connection; verifying Team does not enable Max. The former singular
`COMMANDO_CLOUD_CLAUDE_VERIFIED_VERSION` is not used by the two-connection factory.
Context labels are local identity namespaces, not credentials. Use a new context
when changing accounts; the app checks declared context changes and requires
confirmation when the provider's actual account identity cannot be inspected.

By default Team explicitly removes `CLAUDE_CONFIG_DIR` from its child environment
even if the daemon inherited it. Set `COMMANDO_CLOUD_CLAUDE_TEAM_CONFIG_DIR` (an
absolute path) when the Team login lives in its own directory instead. It is important not to replace this with an explicit
`~/.claude` value: those selections can resolve different saved credentials.
Max's directory override must be an absolute path. The parent environment and
other local agent processes are unchanged.

Legacy records using `claude-default` or a custom singular context remain visible
but are not silently assigned to Team or Max. If their original profile is known,
set the corresponding new connection's `*_CONTEXT` to that recorded identity;
otherwise explicitly link under the intended connection. The former singular
`COMMANDO_CLOUD_CLAUDE_CONTEXT` does not select either new connection.

The daemon lets the official CLIs manage subscription authentication. It does
not copy OAuth credentials, use private cloud-task APIs, install provider CLIs,
push branches, or apply/merge returned patches. Codex creation requires an
existing provider environment ID and branch; local uncommitted changes are not
sent to it. A branch remains a moving ref unless the provider establishes its
resolved commit.

### Delivery and recovery

- **Recorded locally / Sending:** no confirmed remote acceptance yet. Keep the
  laptop awake until a provider receipt arrives.
- **Submitted:** provider receipt saved. Provider-hosted execution can continue
  with Commando closed. Provider limits, expiry and input requests still apply.
- **Delivery unknown:** dispatch may have succeeded. Commando never automatically
  retries it. Inspect the provider and explicitly link its identity when known.
- **Prepared after restart:** explicitly reconfirm the saved request/account to
  resume a create, message or local link; uncertain operations cannot be replayed.

The browser saves pending keys and request digests, not prompts or credentials,
before sending. Reload recovery checks the original operation by key. Re-entering
an identical unrecorded draft can reuse its key; changing it requires an explicit
new intent. Follow-up message uncertainty remains separate from session identity.
Conflicting late receipts retain both identities for review.

Tasks and operations live in the private `~/.commando/cloud-tasks.sqlite` journal.
Set `COMMANDO_CLOUD_TASKS_PATH` to isolate another daemon or test run. A corrupt
journal disables cloud routes instead of replacing history or taking local tmux
offline. All cloud APIs require the existing owner cookie or daemon bearer token;
the agent hook token does not authorize cloud operations.

Codex observations refresh while the area/HUD is subscribed, with shared bounded
reads and error backoff. On reconnect, cached state remains visible until a fresh
observation arrives. A provider result being ready is not a claim that the task
succeeded or its tests passed. Diff previews are escaped text capped at 256 KiB
or 5,000 lines; the provider link offers the full result.

Verification: `npm test` includes journal, CLI, orchestration, client and actual
daemon authorization/restart tests. Run `npx playwright test e2e/cloud-tasks.pw.ts
--workers=1` for isolated real-App/CSS browser fixtures; set `COMMANDO_CHROMIUM`
to an installed browser executable when needed.

## Web Pane Tiles

Agents (and you) can open a web page as a tile in the pane grid, right beside a
tmux pane — a Lavish review page, an `npx serve` output, a vite dev server, or
docs. From inside any mirrored tmux pane:

```bash
scripts/commando-open http://127.0.0.1:41300/plan          # beside this pane
scripts/commando-open http://localhost:5173/ below         # placement: right|below|auto
```

The script posts to `POST /api/web-panes` with the agent hook token and this
pane's `$TMUX_PANE` as the anchor; the tile appears in every connected client.
In the UI, type a URL (or `localhost:5173` / `:5173` shorthand) into the ⌘K
palette to open a tile beside the focused pane, or Option-right-click a
detected port in the Ports panel and pick "Open as web tile".

Trust model: `localhost`/loopback URLs open immediately; any other origin
renders as a pending card until the owner clicks Open (optionally "Always
allow" to remember the origin). Web panes and the origin allowlist persist in
`~/.commando/web-panes.json`. Tiles exist only in Commando's rendered layout —
tmux never sees them; the real panes are resized around the tile through the
usual resize-lease machinery, and raw tmux attachments keep seeing only real
panes. The API also accepts owner auth: `GET /api/web-panes`,
`POST /api/web-panes {url, anchor, placement?, engine?}`,
`POST /api/web-panes/:id/confirm {allowOrigin?}`, `DELETE /api/web-panes/:id`,
`GET /api/web-panes/:id/cdp`.

### Chromium engine (CDP)

Pass `--engine chromium` (API: `"engine":"chromium"`) to render the tile
through a daemon-managed headless Chromium instead of an iframe/WKWebView.
The page streams into the tile via CDP screencast (input relays back), and
`GET /api/web-panes/:id/cdp` returns the page's raw CDP websocket plus a full
DevTools frontend URL — so an agent can watch network traffic, set
breakpoints, or trace the exact page you are looking at, and the tile's 🛠
button opens DevTools as a sibling tile. The browser runs with a throwaway
profile under `~/.commando/chromium-profile` and a loopback-only DevTools
port; the daemon discovers an installed Chromium-family browser
(Chrome/Canary/Chromium/Edge/Brave, override with `COMMANDO_CHROMIUM_PATH`,
or drop a Chrome-for-Testing build at `~/.commando/chrome-for-testing/chrome`).
The trust policy still applies: navigating a chromium tile to an unconfirmed
external origin blanks the page and re-shows the confirm card.

For agents, install the `show-in-commando` skill into the Claude Code, Cursor and
OpenCode skill directories with `scripts/install-show-in-commando-skill show-in-commando`
(canonical copy: `skills/show-in-commando/SKILL.md`, safe to rerun after
edits). It teaches agents in any project to open served pages beside their
own pane and to fall back to sharing the URL when Commando is absent.

## Commando Island

Commando Island is a dependency-free SwiftUI/AppKit app under `apps/island`. It uses a non-activating top-center panel on every display, including Macs without a notch. The compact bar shows the current status, tmux session name, agent session title or stable agent-session reference, remaining provider usage, and total session count. Hover or click to expand the panel and see every tmux session. Pending permission requests and questions expand it automatically.

Build and install the ad-hoc signed app for the current user:

```bash
npm run hooks:install
npm run island:install
open "$HOME/Applications/Commando Island.app"
```

`island:install` defaults to `~/Applications`. Set `COMMANDO_ISLAND_INSTALL_DIR=/Applications` to choose another destination; that location may require administrator permissions.

Use the menu-bar icon's **Move to Display** submenu to move the island immediately and remember that monitor across launches. Choose **Use Pointer Location at Launch** to clear the preference and restore pointer-based placement.

Press **Fn+Option+F12** to toggle the bottom-screen visor terminal. On keyboards where F12 is already a function key, **Option+F12** is sufficient. The visor runs your account's login shell in a local PTY, separate from tmux, and keeps that shell alive when hidden. Press the shortcut again or click another app to hide it; shortcut dismissal restores the app that was active before the visor opened.

Open the actions menu in the expanded island header to enable or disable request interruptions, enter or exit **Minimal Mode**, or quit Commando Island. Request interruptions are enabled by default; disabling them keeps permission requests and agent questions available in the island without automatically expanding it or taking keyboard focus. Minimal Mode persists across launches and keeps the compact island on the left side of the camera notch, leaving the right menu-bar area clear; on displays without a notch, the smaller compact island remains top-centered.

The app connects only to `127.0.0.1` and reads the private `~/.commando/agent-hook-token` generated by `hooks:install`. It receives a companion-only snapshot: session names, agent-session identity, bounded HUD status, pending answer choices, quota percentages, and up to 40 lines of plain-text terminal output for the currently focused agent. While the companion is connected, the daemon retains bounded tails for live agents so their final output remains available after completion; collection stops as soon as an agent reports completion or failure, and the tails are cleared when the companion disconnects. Terminal output can contain sensitive data, but the companion endpoint is restricted to the authenticated loopback connection. The companion cannot request output from non-agent panes or send arbitrary terminal input.

Claude and Codex usage are fetched by the daemon directly from their provider usage endpoints using the CLI OAuth sessions already stored in macOS Keychain and `~/.codex/auth.json`. Credentials remain in the daemon process; the companion receives only percentages and reset timestamps. Providers that are signed out, rate limited, or do not expose a current window appear as unavailable rather than blocking the rest of the panel.

The same usage is also available to owner clients outside the island: a `/ws` socket receives `provider_usage` pushes after sending `watch_usage`, and `GET /api/usage` returns the cached snapshot, with the daemon running a single shared refresh loop for as long as any consumer wants it.

The companion uses `COMMANDO_PORT`, defaulting to `4310`, when run from a terminal. For an installed Finder-launched app using a non-default daemon port, set the app preference once:

```bash
defaults write com.commando.island CommandoPort -int 4310
```

Remove that override with `defaults delete com.commando.island CommandoPort`.

### Companion clients

Island is not the only client that can answer an agent. Any owner-authenticated `/ws` client may opt in with `{type:'watch_interactions', enabled:true, requestId}` and answer with `{type:'answer_agent_request', paneId, interactionId, answer, requestId}`; the daemon acks with `{type:'agent_request_answered', paneId, interactionId, changed, requestId}` and refuses with an `error` carrying `request_unavailable`, `invalid_answer`, or `invalid_pane`. The `requestId` doubles as the idempotency key, so a retried answer re-acks instead of answering a second request. Notification actions that have no socket can use `POST /api/agent-requests/:paneId/:interactionId/answer` with `{answer, idempotencyKey}` (the pane id is percent-encoded, so `%12` is sent as `%2512`), which returns `{ok:true, changed}` behind the same owner authorization as every other `/api/*` route.

Opting in holds agent hooks open exactly like Island does: a pending permission or question keeps the agent's hook request waiting while at least one consumer — a companion socket or an opted-in owner socket — is connected, and every pending request is cancelled back to the terminal prompt once the last one disconnects. The desktop web cockpit opts in too, since its HUD cards answer approvals and single-choice questions. Clients that do not opt in still see pending requests in `agent_status` but do not hold hooks open. A chat pane's requests come from its agent host instead of a hook: they are listed whether or not anyone opts in, and stay until answered (in the chat or anywhere else) or withdrawn by the host. The first valid answer wins, so Island and a phone can be connected at once.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `COMMANDO_PORT` | Local daemon port | `4310` |
| `COMMANDO_GITHUB` | `on`/`off`: GitHub reads (PR lists, quick look, branch PR badges). Daemons on other ports share the same `gh` API budget | `on` at `4310`, `off` on other ports |
| `COMMANDO_WORKTREE_ROOT` | Absolute folder new worktrees are created under, as `<root>/<repo>-worktrees/<branch>`; see [Worktree volume](#worktree-volume) | Beside the main checkout: `<parent>/<repo>-worktrees/<branch>` |
| `COMMANDO_TURN_BRIEFS` | Case-insensitive `off`/`0`/`false` disables model turn briefs; `on`/`1`/`true` enables them | Enabled at `4310`, disabled on other ports |
| `COMMANDO_OWNER_EMAIL` | Enables email/password auth and restricts first-owner creation to this address | Token-only mode |
| `COMMANDO_AUTH_DB_PATH` | Better Auth SQLite database | `~/.commando/auth.sqlite` |
| `COMMANDO_AUTH_SECRET_PATH` | Generated cookie-signing secret | `~/.commando/auth.secret` |
| `COMMANDO_AGENT_HOOK_TOKEN_PATH` | Persisted bearer token shared by installed agent hooks and the daemon | `~/.commando/agent-hook-token` |
| `COMMANDO_SESSION_BRIEFS_PATH` | Persisted pane-local worklogs and task history | `~/.commando/session-briefs.json` |
| `COMMANDO_PUSH_DEVICES_PATH` | Registered companion push devices and their notification rules | `~/.commando/push-devices.json` |
| `EXPO_ACCESS_TOKEN` | Expo access token sent as a bearer when posting push notifications | None (Expo accepts unauthenticated sends) |
| `BETTER_AUTH_SECRET` | Explicit cookie-signing secret of at least 32 characters | Generated and persisted locally |
| `BETTER_AUTH_URL` | Canonical auth URL, primarily for an HTTPS proxy | `http://127.0.0.1:<port>` |
| `COMMANDO_TOKEN` | Fixed bearer token for automation or recovery | Random per daemon start |
| `COMMANDO_TAILSCALE` | Also listen on detected Tailscale IPv4/IPv6 addresses | `false` |
| `COMMANDO_TRUSTED_ORIGINS` | Comma-separated additional exact HTTP(S) origins, such as a MagicDNS URL | None |
| `COMMANDO_STATE_PATH` | Saved workspace layout file | `~/.commando/state.json` |
| `COMMANDO_NOTES_DIR` | Explicit startup vault override; point this at a dedicated Markdown directory | Most recently opened vault, initially `~/.commando/notes-vaults/default` |
| `COMMANDO_NOTES_PATH` | Legacy JSON note file imported once on startup | `~/.commando/notes.json` |
| `COMMANDO_TMUX_SOCKET_NAME` | Connect through `tmux -L <name>` | Default tmux server |
| `COMMANDO_TMUX_SOCKET_PATH` | Connect through `tmux -S <path>` | Default tmux server |

Set only one tmux socket override.

### Worktree volume

With many agents churning `node_modules` and build output, macOS's `fseventsd`
can fall behind writing its on-disk journal. The kernel then drops file events
and every watcher (watchman, Metro, Vite, Spotlight) rescans in a loop until a
reboot. A dedicated APFS volume with journaling and Spotlight switched off avoids
that: watchers still receive live events, only the journal stops.

```bash
sudo bash scripts/dev-volume.sh                        # creates /Volumes/Dev
sudo DEV_VOLUME_NAME=Work bash scripts/dev-volume.sh   # another name
export COMMANDO_WORKTREE_ROOT=/Volumes/Dev/worktrees   # in the shell profile the daemon starts from
```

The script adds the volume to the existing APFS container (no repartitioning),
marks it `.fseventsd/no_log`, runs `mdutil -i off`, excludes it from Time
Machine, and points the npm cache and Xcode DerivedData at it (the old cache
folders are left in place). It is safe to re-run, and refuses a volume of that
name it did not create unless `DEV_VOLUME_ADOPT=1` is set. pnpm needs no change:
it keeps a per-volume store so hard links keep working.
With `COMMANDO_WORKTREE_ROOT` set, new worktrees are created at
`<root>/<repo>-worktrees/<branch>` and both clients preview that path; existing
worktrees stay where they are, so migrate gradually as branches merge.

## Tailscale Access

Build the production app, then enable Tailscale listeners explicitly:

```bash
npm run build
COMMANDO_OWNER_EMAIL=leo@ijebor.com COMMANDO_TAILSCALE=true npm start
```

Commando listens separately on `127.0.0.1` and each detected Tailscale address. It does not bind to every LAN interface, and it rejects peers outside the loopback and Tailscale address ranges. Open the Tailscale URL printed at startup.

Direct access by Tailscale IP needs no additional origin configuration. To use a MagicDNS hostname directly over HTTP, allow its exact origin:

```bash
COMMANDO_OWNER_EMAIL=leo@ijebor.com \
COMMANDO_TAILSCALE=true \
COMMANDO_TRUSTED_ORIGINS=http://machine.example-tailnet.ts.net:4310 \
npm start
```

If Tailscale Serve or another reverse proxy terminates HTTPS and forwards to the loopback listener, set both `COMMANDO_TRUSTED_ORIGINS` and `BETTER_AUTH_URL` to that public HTTPS origin. The proxy is responsible for TLS; Commando itself serves HTTP.

Email delivery, address verification, password-reset emails, invitations, and additional owners are intentionally deferred. The database schema and Better Auth integration can support those flows later without replacing existing accounts or sessions.

## Always-on hub

Use a second Mac on your Tailscale tailnet to run Commando and agents while your
main MacBook is closed. [Hub setup](docs/hub.md) checks prerequisites, installs
separate daemon and power-aware keep-awake login items, and documents removal.
Multi-host UI and daemon proxy support will follow in a separate change.

## Push Notifications

The companion app registers its Expo push token with the daemon, and the daemon posts a notification to Expo's push service (`https://exp.host/--/api/v2/push/send`, batched at 100 messages, 5 second timeout) when an agent needs input, finishes, or fails. Completion and failure pushes come only from hook-reported lifecycle events (Claude Code, OpenCode, Codex and Cursor bridges), never from heuristic status, so an idle prompt does not read as a finished turn. Cursor supports completion/failure lifecycle pushes; cancelled turns are excluded, and rich needs-input/answer support is unavailable. Devices are persisted at `~/.commando/push-devices.json` with mode `0600`; at most 16 are kept. Set `EXPO_ACCESS_TOKEN` to send with an Expo access token. A device Expo reports as `DeviceNotRegistered` is dropped from the registry automatically.

All routes are owner-authenticated, take JSON bodies of at most 16 KiB, and live under `/api/push`:

| Route | Purpose |
| --- | --- |
| `GET /api/push/devices` | List registered devices |
| `PUT /api/push/devices/:id` | Register or update a device (the id is client-chosen, up to 64 characters of `A-Za-z0-9._-`) |
| `DELETE /api/push/devices/:id` | Remove a device |
| `POST /api/push/devices/:id/test` | Send a test notification to one device, ignoring its rules. The answer has `ok`, and `reason` when it was rejected |

A registration body carries the Expo token, a display name, the platform, and the notification rules:

```json
{
  "expoPushToken": "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]",
  "name": "iPhone",
  "platform": "ios",
  "rules": {
    "needsInput": true,
    "done": true,
    "failed": true,
    "quietHours": { "start": "23:00", "end": "07:00", "timeZone": "Europe/Berlin" },
    "mutedSessions": ["scratch"]
  }
}
```

Rules are evaluated per device: the three kind toggles, then `mutedSessions` (tmux session names, at most 64), then `quietHours`, which may cross midnight and is evaluated in the device's own IANA time zone. Multiple status changes for the same pane within one second are coalesced to the latest one, a pending request notifies at most once per request id, and a completion notifies once per recap.

Notifications use the categories `needs_input`, `permission`, `done` and `failed`, and carry a payload the app deep-links from:

```json
{
  "paneId": "%12",
  "sessionId": "$3",
  "sessionName": "island",
  "provider": "claude",
  "kind": "needs_input",
  "requestId": "req-1",
  "requestKind": "permission",
  "interactionId": "req-1"
}
```

`interactionId` is the pending request's id, so a notification action can answer it directly through `POST /api/agent-requests/:paneId/:interactionId/answer`.

## Markdown Notes

Commando stores each managed note as an individual Markdown file with YAML frontmatter. The Notes sidebar can create vaults, open existing Markdown directories, switch through recently used vaults, and clear that history without deleting any files. The most recently opened vault is restored on startup. `COMMANDO_NOTES_DIR` remains available as an explicit startup override.

The default vault is `~/.commando/notes-vaults/default`. On first use, an existing `~/.commando/notes` directory is moved there so previous notes remain available. Other Markdown files in a selected vault are left untouched unless they contain Commando's `commando_id` frontmatter field.

Folders in the sidebar map directly to directories in the active vault. Creating or moving a note updates its Markdown file location, and generated image attachments move with it so relative links continue to work in Obsidian.

The first startup after this format change imports notes from `COMMANDO_NOTES_PATH`, writes them as Markdown, and renames the source file to `notes.json.migrated`. IDs and timestamps are preserved. Commando polls for edits made in Obsidian and requires an explicit reload or overwrite if an external edit conflicts with unsaved browser changes.

The block editor intentionally exposes only content that round-trips through standard Markdown: paragraphs, headings, bulleted and numbered lists, checklists, tables, quotes, code blocks, dividers, links, images, bold, italic, strikethrough, and inline code.

## Pane Model

Commando discovers tmux sessions, windows, and panes by stable tmux IDs. It polls structural metadata once per second and refreshes immediately for tmux layout and pane-mode notifications. Visible sessions use persistent ignore-size tmux control-mode clients, attributed dual-buffer screen seeds, and pane-tagged live output streams rendered by xterm.js.

Group layout and ordering changes do not alter tmux's split layout. The available group presets are:

- Equal grid
- Full first, then halves
- Two full-width panes followed by two half-width panes
- Lead pane with a side stack

Dragging or using the move buttons changes only Commando's saved pane order. The focused pane temporarily owns its tmux window size: Commando saves the original window layout and sizing policy, zooms the focused pane, and resizes it to the browser terminal viewport. Maximizing the focused pane updates that lease to the larger viewport. Switching focus, leaving the workspace, disconnecting, or shutting down restores the original tmux dimensions, split layout, active pane, zoom state, and sizing policy.

Pane layouts expose draggable splitters between adjacent terminals. Vertical splitters change neighboring widths and horizontal splitters change neighboring heights without changing the group's outer size. Keyboard users can focus a splitter and use the arrow keys; hold Shift for larger steps. Double-clicking resets that split. Split ratios are stored locally in the browser and do not change the saved workspace definition.

The **Web owns tmux** checkbox keeps that baseline lease open and makes each browser group authoritative for its tmux window. Commando generates a checked tmux layout from the measured browser pane capacities, reapplies it after leaving a maximized pane, and preserves the browser's stable pane order. Incomplete final rows stretch to fill the window while ownership is active because tmux cannot represent empty grid cells. Unchecking restores the exact baseline captured when ownership began.

Pane groups have independent right-edge, bottom-edge, and corner drag handles in addition to the splitters between panes. Outer dimensions are saved with the workspace and feed the same terminal measurement path, so changing a group's footprint updates tmux while web ownership is active without discarding its internal split ratios. Arrow keys resize a focused handle, Shift uses a larger step, and double-click resets that axis to the responsive default.

Unfocused browser terminals preserve the source tmux pane's columns and rows. If the source grid is larger than its card, the grid scrolls instead of reflowing or clipping. Focused terminals request a real tmux resize and wait for the authoritative reseed instead of resizing xterm optimistically. Seeds restore the normal and alternate screens, tab stops, scroll margins, wrapping, keypad, mouse, and cursor state before live output resumes. xterm.js owns local scrollback, terminal attributes, Unicode cell widths, cursor state, and IME input. Literal input and semantic special keys use the persistent controller so tmux can preserve pane application-key modes without spawning a process for each key. Paste is sent through a dedicated tmux buffer with a 256 KiB UTF-8 limit.

The browser terminal renderer bundles JetBrains Mono and uses the Rosé Pine Moon palette from the local WezTerm profile. Production CSP allows inline styles because xterm.js requires measured inline canvas and viewport styles; scripts remain restricted to the application origin. The Refresh action also requests authoritative pane reseeds.

Tmux-generated copy-mode UI is not emitted by control mode. Page Up, Page Down, and the mouse wheel therefore navigate xterm.js scrollback and the source-sized current screen instead of entering tmux copy mode.

Selecting text in a Workspace terminal copies it to the browser device's clipboard. When a mouse-aware TUI owns pointer input, use Shift-drag on Linux and Windows or Option-drag on macOS to force terminal selection.

## Terminal Profile

The browser terminal mirrors the local WezTerm profile with a 10 px font size and the Rosé Pine Moon palette. It uses the scheme's original muted ANSI and bright colors without browser contrast correction, and bold ANSI colors use their bright variants to match WezTerm's default bold-color behavior.

The font stack starts with `JetBrains Mono`, then falls back to `SFMono-Regular`, `Cascadia Mono`, `Menlo`, `Consolas`, `Liberation Mono`, and the browser's generic monospace font. The browser bundles Fontsource's JetBrains Mono 400 and 700 faces. The AppKit desktop bundles matching Google Fonts Regular and Bold TTFs, registers them only for the app process, and resolves its terminal profile from those bundled files rather than requiring a system installation.

## Security

- The daemon binds only to `127.0.0.1` unless Tailscale access is explicitly enabled.
- Owner passwords are hashed by Better Auth and browser sessions use signed, `HttpOnly`, `SameSite=Lax` cookies.
- HTTP and WebSocket access accept either an owner session or the automation bearer token.
- Host, Origin, listener, and peer-address checks are limited to loopback and explicitly enabled Tailscale access.
- Owner registration is restricted to `COMMANDO_OWNER_EMAIL`; other email addresses cannot create accounts.
- Browser input can execute shell commands in the selected pane; access to Commando is equivalent to local shell access.
- Attributed seed captures, live stream buffers, and status-inference tails are bounded and kept in memory. Commando persists layouts, not terminal output.
- Production assets use a restrictive Content Security Policy.

For automated or destructive testing, use a dedicated tmux socket:

```bash
tmux -L commando-qa -f /dev/null new-session -d -s qa
COMMANDO_TMUX_SOCKET_NAME=commando-qa COMMANDO_TOKEN=qa-token npm run dev
```

### Pair the iOS companion

In the web or desktop sidebar, choose **Pair a phone** beside **Machine / Local
sessions**. Scan the QR with the iPhone Camera or **Hosts → Scan QR code** in the
companion, then confirm the machine. Each code lasts two minutes and works once;
**New code** invalidates the previous code. The phone receives its own token,
stored in its keychain. View last-seen devices and **Revoke** access in the same
modal; revocation also disconnects live sockets.

For a physical phone, run the daemon with `COMMANDO_TAILSCALE=true` and enable
Tailscale on both devices. The QR advertises resolvable Tailscale MagicDNS and
IPv4 addresses. MagicDNS still needs the existing `COMMANDO_TRUSTED_ORIGINS`
configuration; otherwise pairing falls back to the IPv4 address. Without
Tailscale binding, the QR uses loopback for a simulator. Pairing does not change
network access rules. Device-token hashes and metadata live in
`~/.commando/paired-devices-<port>.json` (0600); codes live only in memory. Device tokens
have the existing automation bearer’s access, except pairing management, which
requires the owner session or `COMMANDO_TOKEN`.

DeepSeek V4.1 Flash is available as **DeepSeek chat**. See [DeepSeek chat setup](docs/deepseek-chat.md) for API key configuration and supported behavior.

**GPT chat** runs GPT models in Claude Code on one of your Claude profiles, using your ChatGPT plan. See [GPT chat](docs/gpt-chat.md).
