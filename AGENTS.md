# Agent instructions

## Workflow

- **Work in a git worktree, not on `main` directly.** Create a worktree with a feature branch before making changes:

  ```sh
  git worktree add ../commando-<feature> -b <feature>
  ```

  Do all work inside that worktree so `main` and other agents' work stay untouched.

- **Commit as you go.** Make small, focused commits at each meaningful step — don't batch everything into one commit at the end. Write clear, conventional commit messages (`feat:`, `fix:`, `refactor:`, ...).

- **Use the default Commando vault for planning.** Treat the relevant Markdown note in `~/.commando/notes-vaults/default` as the source of truth for plans and task status. Update its checklist as work progresses, and mark items complete only after verification.

- **Integrate into local `main`.** The user's Commando runs from a release build (`~/.commando/releases/current`), not from the main checkout. When local `main` moves, the app shows an update banner and the user chooses when to rebuild, so integrating never interrupts their session.

  Before integrating into `main`:
  1. `npm run typecheck` passes
  2. `npm test` passes (vitest)
  3. You have exercised the feature end-to-end where practical (e.g. `npm run dev` and drive the affected flow, or the relevant Playwright test)

  **Integrating into `main` is the default, with standing user authorization.** Once the checks above pass, integrate the branch into local `main` without asking. Do not stop at opening a PR. An explicit request to leave work unintegrated or await review takes precedence.

  Local `main` is checked out in the main checkout and is never pushed. Integrate through a short-lived worktree so conflicts are resolved away from `main` and your feature branch stays clean for its PR:

  ```sh
  MAIN=$(git worktree list | head -1 | cut -d' ' -f1)      # the main checkout
  INT="$(dirname "$MAIN")/commando-integrate-<feature>"
  git -C "$MAIN" worktree add "$INT" -b integrate-<feature> main
  cd "$INT"
  git cherry-pick $(git rev-list --reverse --no-merges $(git merge-base origin/main <feature>)..<feature>)   # the branch's own commits; resolve conflicts here
  # If the cherry-pick needed conflict resolution, run typecheck and tests in this worktree.
  git -C "$MAIN" merge --ff-only integrate-<feature>        # if main moved, merge main here and retry
  cd - && git -C "$MAIN" worktree remove "$INT"
  git -C "$MAIN" branch -D integrate-<feature>
  ```

  Cherry-pick rather than merge: feature branches start from `origin/main`, which has diverged from local `main`, so merging one drags in unrelated `origin/main` history and conflicts in files the branch never touched. A branch cut from local `main` can be merged with `git merge <feature>` instead.

  The fast-forward updates the main checkout's files, so it needs that checkout clean. If it has uncommitted changes, stop and report them; never stash, reset or commit them.

  **Preserve the active session.** Preserve unrelated commits and untracked files; never reset, stash, or overwrite another agent's work, including what is already on `main`. Ask first if applying the change would require restarting/reconfiguring the shared daemon or tmux server, or a migration or destructive operation. Never run the release rebuild yourself; the user starts it from the update banner.

  **`next` is retired.** Work used to collect on a local `next` branch before reaching `main`. Do not integrate into `next` any more. If a local `next` still holds commits that `main` lacks, tell the user rather than moving them.

  **Remote merging is separate.** Opening a PR does not block integrating into `main`. Merge on GitHub / `origin/main` only when the user requests it, after any required review is complete. Do not push unrelated local-only commits as part of merging a PR remotely.

  After integrating, remove only your own finished worktree (`git -C "$MAIN" worktree remove ../commando-<feature>`). Keep the feature branch while its PR is open; once the PR is merged or closed, delete it with `git -C "$MAIN" branch -D <feature>` if `git -C "$MAIN" merge-base --is-ancestor <feature> main` succeeds (`branch -d` checks the branch's upstream instead, which a pushed PR branch always passes).

  If any check fails, do not integrate — fix it in the worktree first, or leave the branch unintegrated and report what's failing.

## Session Isolation

- Preserve ongoing tmux and Commando sessions whenever possible. Do not attach to, kill, restart, or reconfigure a shared tmux server or Commando daemon unless explicitly requested.
- When testing Commando, use a separate tmux server/socket and separate ports. Set `COMMANDO_TMUX_SOCKET_NAME` and `COMMANDO_PORT` to feature-specific values, and pass a separate Vite port with `vite --port` (for example, daemon `4410` and web `5273`).
- A daemon on a non-default tmux socket keeps its own sidebar preferences and pane identities (`~/.commando/session-tree-<hash>.json`, `pane-identities-<hash>.json`), so it can't rewrite the user's groups.
- Daemons on a non-default port skip GitHub (PR lists, quick look, branch PR badges) so test daemons don't drain the user's shared API budget. Set `COMMANDO_GITHUB=on` only when the feature under test needs GitHub, and stop that daemon when done.
- Avoid broad cleanup commands such as `tmux kill-server`, `pkill`, or stopping shared dev servers. Clean up only processes and resources launched by the agent.

## Commands

- `npm run dev` — start daemon (tsx watch) + web (vite) together
- `npm run build` — typecheck and build for production
- `npm run typecheck` — `tsc -b`
- `npm test` — run unit tests with vitest
- `npm run test:e2e:terminal` — Playwright terminal-fidelity e2e tests
