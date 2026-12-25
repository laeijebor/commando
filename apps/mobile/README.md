# Commando companion (`apps/mobile`)

The pocket version of the Commando HUD: see every agent, answer what needs
answering, and start new work from an iPhone or iPad over Tailscale. Designed
against `docs/superpowers/specs/2026-09-18-companion-app-design.md` and the
mockups in `docs/mockups/2026-09-18-companion-app.html`.

Expo SDK 57, expo-router with typed routes, TypeScript strict, iOS and iPadOS
only. Bundle id `com.commando.companion`.

## What is here today

- **Hosts** — add a daemon, probe it with `GET /api/health`, sign in with the
  owner's Better Auth email and password or an automation token. The list, the
  tokens included, lives in the iOS keychain via `expo-secure-store`.
- **Chats** — the default Sessions-tab segment mirrors the desktop repo menu:
  collapsible repo groups, persistent animal identities, status shapes, pending
  answers, PR counts and agent children. Attention and Tree remain available;
  the selected view and collapsed groups are remembered on the device.
- **Pane** — native remote chats for Claude, Codex, Cursor, Muse and other
  providers, with session identity headers, right-aligned user bubbles, flat
  Markdown replies, foldable tool/thinking activity and scrollable code/diffs.
  Sending, queueing, steering, stopping, attachments and command/file menus use
  the existing chat channel. The paperclip offers Take Photo (the camera, one
  photo, asking for camera access the first time) or Choose from Library.
  While the clipboard holds an image (a screenshot,
  an image copied in Photos or Safari, or one from the Mac over Universal
  Clipboard) the composer offers it above the field; iOS's paste control reads
  it without the "Allow Paste" prompt, and it uploads like a picked photo. Text
  still pastes through the field's own menu. Holding the composer's mic button
  dictates through Apple's speech recogniser (`expo-speech-recognition`): the
  words stream into the draft at the caret and stop on release. The first hold
  asks for the microphone and speech recognition; a build without the module
  simply has no mic. Terminal-only panes retain xterm, fit, keys and paste.
- **Pane tabs** — Chat/Terminal, Worklog, Changes, linked PRs and attached web
  tabs in desktop order. Switching keeps the conversation mounted. Chromium
  opens the existing full-screen tile route with its interaction/review controls;
  native content explains its host-only view, and WebKit offers reopening.
- **Demo studio (development only)** — add address `demo`, or launch Metro with
  `EXPO_PUBLIC_COMMANDO_DEMO=1` to add it and select it on a fresh install.
  Tap the Chats header’s host name to return to Hosts and add a real daemon. The in-memory
  host seeds four repos, eight sessions, four providers, questions, rich turns,
  worklogs, changes, a PR with its description, diff and review conversation,
  and browser/simulator/canvas/guide tabs. Sending produces
  a short streamed reply. Unsupported actions fail locally. Production builds
  exclude the fake transport; saved demo hosts are filtered out.
- **Theme** — the five desktop themes, ported token for token from
  `src/styles.css`, with the choice persisted.
- **Pull requests** — a linked PR's pane tab, and every PR row in the Info
  sheet, open a native PR view over the desktop panel's own routes:
  **Description** (title, state, branch → base, author, checks and review
  readiness, and the body as Markdown with GitHub's HTML — hidden markers,
  `<details>`, `<img>` — turned into native Markdown), **Diff** (GitHub's
  "Files changed" from `GET /api/prs/diff?base=pr`: a virtualised file list,
  each file's numbered unified diff drawn only when opened and in 300-line
  chunks) and **Conversation** (`GET /api/prs/details`: comments, reviews
  with their verdicts, and review threads with file, line, code, replies and
  resolved/outdated state; resolved threads fold away). Details load when the
  view shows and the diff when its tab is first opened; nothing polls, and
  pull to refresh asks the daemon to bypass its GitHub cache.
- **Info sheet** — pushed over a pane: the worklog (headline, recap, Next, plan
  checklist and activity timeline from `session_brief`), the HUD details when a
  pane has no brief, the diff from `GET /api/git/summary` polled every 15s with
  a file-diff viewer, linked pull requests from `GET /api/prs/pane`, the
  session's open ports with "Open as tile", and screenshot folders with a
  full-screen viewer.
- **Create** — new session (repository, directory, worktree branch and path,
  preparation command, agent and opening prompt), new window and split pane,
  reached from the "+" affordances on the tree's session and window rows.
- **Answer** — screen 04. A pending `AgentInteractionRequest` from
  `AgentStatus.details.requests` is rendered as one card per `AgentQuestion`
  (radio or checkbox options per `multiple`, descriptions, a custom-answer
  field per `custom`) with **Answer** and **Reject**, or, for a permission, the
  tool name and prompt over **Allow once / Always / Deny**. The answer goes out
  as `answer_agent_request` on the live socket and falls back to
  `POST /api/agent-requests/:paneId/:interactionId/answer` with the same id as
  the `idempotencyKey`. A request that is no longer pending says so.
- **Notifications** — permission, the Expo push token and a stable per-install
  device id in the keychain, registered with every host through
  `PUT /api/push/devices/:id`. See below.
- **Tiles** — every web pane the daemon holds, grouped by session, with the
  owner's confirmation card for an external origin, a "Reopen as chromium"
  offer for webkit tiles (which only exist inside the host's own WebView), and
  a "+" sheet that opens a URL beside a chosen pane. Opening a chromium tile
  streams it: the daemon's screencast arrives as PNG frames over
  `/ws/web-tiles/:id`, the phone sends its own viewport and pixel ratio so the
  page lays out for a phone, and touches become CDP input — tap is a click,
  a drag is a wheel, a long press is a right click. **Review** mode swaps taps
  for the `inspect` hit test, anchors a comment card to the element, draws a
  pin for every queued note, and puts the pending queue on a strip with
  Send all and Send + Build. The redline controls inside the page keep working
  through the screencast, because the queue binding lives in the daemon's
  Chromium.
- **Native tiles** — pages the phone can load itself skip the screencast and
  render in a `react-native-webview` (`src/tiles/native/`): native scrolling,
  text selection, pinch zoom, crisp text and no PNG traffic. Daemon-served
  pages (`/redline/…`: artifacts, the SDK, show-me pages) are loaded from the
  phone's daemon address and open natively, webkit tiles included; a public
  page on a chromium tile streams by default (the host's Chromium holds its
  logins) and the header's **Native / Stream** toggle switches; a page on the
  Mac's own localhost (a dev server) only streams. If the WebView cannot load
  the page, a chromium tile falls back to the stream on its own. An injected
  bridge (`bridge.ts`) installs the same `__commandoRedlineQueue` binding the
  desktop WebView and Chromium provide, so the SDK's controls queue answers
  and publish their open questions, which the **Questions** sheet answers
  natively; Review taps name an element and pin queued notes on the page. All
  of it uses the daemon's pending-queue routes under the tile's canonical
  (`127.0.0.1`) URL, so the desktop sees the same queue and sent answers.
  **Canvas** tabs read `canvas.json`: question notes are answered natively into
  the canvas's answer queue, and each frame opens as a native page.
- **Settings** — the notification rules, muted sessions and quiet hours; the
  push registration and a test notification; the five themes; and the terminal
  defaults ("Fit pane to phone" and the font size) a newly opened pane starts
  from.
- **Remote control** — **Control this Mac** in the header of the sessions screen
  shows the Mac's screen full size and sends touches, typing and a trackpad to it;
  see below.
- **iPad** — the three-column cockpit of screen 10; see below.
- **Activity** is the one tab that is not built: it is a real route that names
  what will fill it (a cross-session worklog feed), so the tab bar matches the
  mockup. It is not one of the spec's ten screens.

## iPad

`useLayoutMode()` reads the window, not the device: under 900pt of width (or
under 600pt of height, which is how a landscape iPhone 16 Pro Max's 956pt is
kept on the phone layout) the app is the iPhone app. At 900pt and up — a
landscape iPad, or a large one in portrait — it is the cockpit of mockup 10:
the sessions list at 300pt, the focused pane's terminal, and a 340pt HUD
column, divided by the theme's border under one status row with the host, the
connection phase and the snapshot revision. Between 700 and 900pt the sessions
list moves into a slide-over opened from that row and the other two columns
stay. `useWindowDimensions` drives it, so a rotation or a Split View drag moves
between the three on its own.

Nothing is duplicated to get there. The columns are `SessionsPanel` (the same
component and the same remembered Attention / Tree choice as screen 02),
`PaneView` (the phone's pane screen, minus its nav), `AnswerCards` (screen 04's
cards, answering in place) and `PaneInfoSections` (the Info sheet's worklog,
changes, PR and ports; screenshots stay in the sheet).

The focused pane is the first pane that needs the owner, else the first one
working, else whatever is there; a pane picked by hand stays picked for as long
as it exists, per host, for the run of the app. Selecting a row focuses it
rather than navigating, and the list highlights it in both views.

Routing stays one set of routes for both form factors: `/(host)/[hostId]/sessions`
renders the phone list or the cockpit, and `/pane/[paneId]` and
`/answer/[paneId]/[interactionId]` redirect to it with `?focus=<paneId>` when
the screen is wide. A notification deep link therefore lands in the cockpit with
its pane focused and its question in the HUD column, and on an iPhone it still
opens the full-screen pane or answer screen.

## Remote control

**Control this Mac** sits in the sessions header (phone, unfolded Duo and iPad) and in
Settings, where the row also says whether the Mac is ready. Both open
`/(host)/[hostId]/control`. That screen asks `GET /api/control/status` first and
explains what is missing (turned off, helper not installed, no screen permission, an
older daemon); it keeps checking, so fixing it on the Mac continues on the phone. When
another device is connected it asks before taking over.

The interface itself is native: `packages/control-kit`, a Swift package that the standalone
app in `apps/control` uses too. `modules/commando-control` is the local Expo module
around it.

- `expo-module.config.json` lists two podspecs, the module's and
  `packages/control-kit/CommandoControlKit.podspec`. Autolinking adds both to the generated
  Podfile, so `expo prebuild --clean` needs no config plugin, and a change to the
  kit changes the native fingerprint that continuous delivery compares.
  `.fingerprintignore` leaves the kit's tests and README out of it.
- Mounting `<ControlView>` presents the kit's controller over the whole app; unmounting it
  ends the session. The session lives in the native view, so re-renders, rotation and
  folding leave it alone. `CommandoControlView.swift` says why it is presented and
  not embedded.
- The route is a hidden tab and stays mounted, so the view is only rendered while the
  route has focus.
- It signs in like the live socket: a token host sends its bearer token, a session host its
  cookie. The module takes that cookie from the system cookie jar, which
  survives a restart of the app.
- `ControlView` is null in a build without the module, and the screen asks for an update.
- The demo host opens the interface over the kit's stand-in Mac in debug builds
  (`hasControlPreview`); a release build has no preview and says so.

## The terminal page

`src/terminal/terminal-html.ts` is generated, not written: a WebView has no
network of its own, so `scripts/build-terminal-html.mjs` inlines the xterm.js
bundle, its stylesheet and `src/terminal/page-script.js` into one document and
exports it as a string. Regenerate it after bumping `@xterm/xterm` or editing
the page script, and commit the result:

```sh
npm run build:terminal
```

The page only renders bytes and reports what it measures — React Native owns the
socket, the keyboard and the pane's size — so the parts worth testing live in
`src/terminal/bridge.ts` rather than inside the page. JetBrains Mono is not
available in a WebView without bundling the font, so the page falls back to the
system monospace stack; the Rosé Pine Moon palette and the xterm options match
`src/XtermPane.tsx` token for token.

A pane renders at its source `cols × rows` and pans sideways (Decision 2 in the
spec). The header's **Fit** toggle measures the page's own cell size, computes
cols/rows and takes the daemon's resize lease with `resize_pane`, which shrinks
the real tmux pane; it is released on toggle-off, on blur, on unmount and when
the socket drops. Its default lives in Settings → Terminal.

## Running it

```sh
npm install          # inside apps/mobile; the root install does not cover it
npx expo start       # or `npm run mobile:start` from the repo root
```

`expo-secure-store`, the terminal WebView and push notifications are native
modules, so **Expo Go will not run this app**. Build an EAS dev client once and
then `expo start` against it:

```sh
npx eas build --profile development --platform ios
```

## Over-the-air updates

The app is linked to the EAS project `@laeijebor/commando-companion` and
checks the `production` channel on every launch. A new update downloads in the
background and runs from the next cold start, so after publishing, open the
app, swipe it away, and open it again.

Publish JavaScript and asset changes from `apps/mobile`:

```sh
npx eas-cli update --channel production --platform ios --message "what changed"
```

An update only reaches builds with the same runtime version, which follows the
app version (`expo.version` in `app.json`). Adding, removing or upgrading a
native module needs a new build: bump `expo.version`, rebuild, and install it.
So does a new permission in `app.json` (camera, microphone): iOS ends an app
that asks for one its build has no wording for.
A phone build signed with the team's development profile can be shared without
a cable through EAS internal distribution:

```sh
npx expo prebuild -p ios --clean
xcodebuild -workspace ios/Commando.xcworkspace -scheme Commando -configuration Release \
  -destination 'generic/platform=iOS' -archivePath /tmp/Commando.xcarchive \
  -allowProvisioningUpdates archive
xcodebuild -exportArchive -archivePath /tmp/Commando.xcarchive \
  -exportOptionsPlist scripts/ExportOptions.development.plist -exportPath /tmp/Commando-ipa \
  -allowProvisioningUpdates
npx eas-cli upload --platform ios --build-path /tmp/Commando-ipa/Commando.ipa
```

Only devices in that profile can install it. Builds made before EAS Update was
added never check for updates and must be replaced once.

### Continuous delivery from `main`

`scripts/mobile-ota.mjs` publishes an update whenever local `main` moves and
the change touches `apps/mobile/` or `shared/`. A LaunchAgent
(`com.commando.mobile-ota`) watches the `main` ref, with a 15-minute poll as a
fallback, so it runs while the Mac is awake. Each run:

1. checks `main` out in its own detached worktree (`../commando-mobile-ota`);
2. compares the native fingerprint and runtime version with the baseline
   recorded for the installed build, and stops if they differ, because that
   change needs a new build;
3. runs the mobile typecheck and tests;
4. runs `eas update` on `production`, named after the mobile commits it brings.

Each outcome (published, or blocked and why) raises a macOS notification and
goes to `~/.commando/logs/mobile-ota.log`. State lives in
`~/.commando/mobile-ota.json`.

```sh
node scripts/mobile-ota.mjs install    # once; re-run after moving the repo or changing the watched branch
node scripts/mobile-ota.mjs baseline <commit>   # the commit a new native build was made from
node scripts/mobile-ota.mjs status
node scripts/mobile-ota.mjs run --force   # publish now, even if main hasn't moved
node scripts/mobile-ota.mjs uninstall
```

A native change needs a new build *and* a new `expo.version`: `baseline`
refuses a different fingerprint under the same runtime version, because older
builds of that version would then receive updates they can't run. After
installing the new build, record its baseline with the commit it was built
from; until then CD reports the native change and doesn't publish. The
LaunchAgent runs a fixed launcher (`~/.commando/bin/mobile-ota-launch`), which
notifies you if the CD worktree, Node or the script itself goes missing. The
worktree is `git worktree lock`ed so cleanups leave it alone. `eas-cli` is
pinned in the script.

## Pointing at a daemon over Tailscale

Start the daemon on the Mac with Tailscale binding enabled:

```sh
COMMANDO_TAILSCALE=true npm start
```

Then add the host in the app as `studio.tail-1a2b.ts.net:4310` (or the raw
`100.x.y.z:4310` address). A MagicDNS hostname also needs the daemon to trust
it:

```sh
COMMANDO_TRUSTED_ORIGINS=http://studio.tail-1a2b.ts.net:4310
```

A native client sends no `Origin` header, so it passes the daemon's origin
check on its own; the trusted-origins list only matters for browser clients on
the same name. Token-only daemons work too — switch the sign-in sheet to "Use
automation token" and paste `COMMANDO_TOKEN`.

### iOS HTTP transport and token isolation

Tailscale's `100.64.0.0/10` addresses need `NSAllowsArbitraryLoads: true` in
`NSAppTransportSecurity`. `NSAllowsLocalNetworking` must be absent: on iOS 10+
its presence overrides the arbitrary-load setting. A `ts.net` exception also
allows insecure HTTP for MagicDNS subdomains. Tailscale encrypts this traffic
with WireGuard. Rebuild the iOS app after changing these settings; an ATS -1022
probe error names this requirement rather than suggesting Tailscale is off.

Token-host fetches (including images and tiles) omit credentials. Native sockets
send bearer headers without putting tokens in URLs or explicitly forwarding
cookies. **Remaining native limitation:** RN 0.86's iOS `RCTWebSocketModule`
always merges `sharedHTTPCookieStorage` into handshakes before adding supplied
headers. Its JavaScript API cannot suppress those cookies. Full socket cookie
isolation needs a native implementation change; avoid pairing an untrusted
service on a hostname where you have an owner session until that is available.

## Agent setup on the host

Install and authenticate each CLI on the daemon/tmux host, under the account
running its panes. Installing the mobile app or an Expo development client
does not install providers. For Cursor, follow the
[CLI installation guide](https://cursor.com/docs/cli/installation), ensure
`agent` is on the pane shell's PATH, then run `agent login` and `agent status`
on that host. Install Commando's bridges and skills there with
`npm run hooks:install` and `npm run skills:install`. Skills are copied
explicitly into `~/.cursor/skills`, including supporting directories/playbooks;
confirm discovery in a live CLI session.

The Cursor creation choice launches executable `agent` in the new terminal
pane and uses the selected checkout/worktree after successful preparation.
Claude remains the mobile default. Web/desktop has its own **Start with** selector.
Provider selection acknowledges pane creation, not authentication or completed
agent work. See the root README's
[Cursor setup contract](../../README.md#cursor-cli-setup-launch-and-resume)
for native hooks, Claude-import duplication guards and live acceptance checks.

Cursor status/worklog activity depends on genuine authenticated native hooks.
Operational pane context requires a supported foreground Cursor process with
verified PID/ancestry and tmux socket association; unsupported, background or
non-tmux processes get no operational pane context.
Saved history after a tmux restore stays inactive until hooks reconnect; a
provider label inferred from the pane is insufficient. Pin
`agent --resume=<actual-conversation-id>` for the originating conversation and
checkout/worktree. The web/desktop worklog's session reference types the command
without submitting Enter, with a separate copy action. Mobile's Info sheet does
not currently render those reference controls; enter the confirmed resume
command in its terminal. No approval-bypass flag is added by default.
Exact-ID resume retained conversation context without a fresh `sessionStart` in
native acceptance; prompt hooks re-established live activity.
For multiline Cursor input through tmux/SSH, use Ctrl+J. See
[CLI parameters](https://cursor.com/docs/cli/reference/parameters) and
[input shortcuts](https://cursor.com/docs/cli/using).

The Answer screen requires a real pending request from a supported bridge.
Remote Cursor permission/question answers and automatic todos are unsupported
in the current integration; use the terminal for approvals/questions and a
textual plan in the worklog. The completed ACP spike proves initialize-only
transport, not production answer/todo support or attachment to a live tmux
process. The shared worklog
update helper accepts textual plans and next actions, not task snapshots.
Commando does not fetch Cursor quota data.

## Push notifications

The app registers one device per install with every host it knows:

- the device id is created once and kept in `expo-secure-store`, so a
  re-registration updates the same row in `~/.commando/push-devices.json`;
- the rules (needs input / finishes / fails, quiet hours in the device's IANA
  time zone, muted tmux sessions) are edited on the Settings screen, persisted
  locally and re-`PUT` to every host on change — the daemon evaluates them, so
  a mute stops the push at the source;
- the categories match the daemon's: `needs_input` ("Answer", "Open pane"),
  `permission` ("Allow once", "Deny" — both answered in the background over the
  HTTP answer route — and "Open"), `done` and `failed` (tap opens the pane);
- a tapped notification deep-links by its `data`. The payload carries no host
  id, so the app picks the registered host whose snapshot holds the pane, then
  the only registered host, then the host on screen.

A push token needs a real device and an EAS project id; on the simulator, or
without one, the Settings screen says so instead of failing silently.

Expo also needs an Apple push key for the bundle id. Local Xcode builds never
create one, so add it once per Expo project: run `npx eas-cli credentials -p ios`
here (with dependencies installed), sign in to the Apple team that signs the app,
then choose *Push Notifications* → *Set up your project to use Push
Notifications*. Without it a phone still registers, but Expo rejects every push
with `InvalidCredentials`; "Send test notification" in Settings shows the reason,
and the daemon logs it. The app does not need a rebuild afterwards.

## Shared protocol

`@commando/protocol` resolves to `<repo>/shared/protocol.ts` and
`@commando/tmux-create` to `<repo>/shared/tmux-create.ts` — the same files the
daemon and the web cockpit compile, never a copy. TypeScript learns about them
through the path aliases in `tsconfig.json`, Metro through `watchFolders` and
`resolver.extraNodeModules` in `metro.config.js`, and Jest through
`moduleNameMapper` in `package.json`.

The create flows keep their directory history and per-repo preparation commands
on the device (SecureStore, under the desktop's own
`commando.tmux-create.*` keys) and the sessions to notify about under
`commando.notify.sessions`. The daemon's
`/api/session-management/preferences` is not a home for them: it only persists
the session tree's grouping and drops every other key.

## Checks

```sh
npx tsc --noEmit     # or `npm run mobile:typecheck` from the repo root
npx jest             # or `npm run mobile:test`
npx expo config --type public
```

The root `npm run typecheck` and `npm test` deliberately skip this directory:
`tsc -b` excludes it and Vitest's `exclude` list does too, because React Native
sources need Metro's transformer, not Vite's.

## Pair by QR code

Choose **Pair a phone** beside **Machine / Local sessions** in the Mac's web or
desktop app. Use the iPhone Camera (opens `commando://pair?...`) or the companion's
**Hosts → Scan QR code** action, also available in **Add host**. Confirm the
machine name and addresses; Commando probes them in parallel, briefly preferring
earlier addresses, then opens Chats after saving this phone's token in SecureStore.
Re-pairing a known machine updates its existing host row and keeps its preferences. Manual add-host and sign-in
continue to work.

Codes expire after two minutes, work once, and are replaced by **New code**. If
one expires or was used, ask the Mac for a new code. If unreachable, check
Tailscale on both devices and `COMMANDO_TAILSCALE=true` on the daemon. The Mac's
pairing modal lists devices and revokes access immediately, including live
connections. A denied camera permission can be enabled through **Open Settings**;
the iPhone Camera deep link also works without granting Commando camera access.

The `expo-camera` permission plugin requires a rebuilt iOS development client.
A simulator can use the QR's loopback URL when the daemon does not bind Tailscale;
physical camera scanning needs a real iPhone. The pairing types are shared through
`@commando/pairing` in TypeScript, Metro and Jest.
