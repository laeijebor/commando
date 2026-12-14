---
name: merge-all
description: Merge this chat's ready pull requests on GitHub and make sure each one is on local main. Use when the user runs /merge-all or asks to merge this chat's PRs.
---

# Merge this chat's ready PRs

Running `/merge-all` is the user's explicit say-so for merging the **ready**
PRs this chat opened on GitHub. It does not cover other chats' PRs, PRs that
aren't ready, pushing `main`, running the release rebuild, deploys, or
force-pushes. The user installs what reaches local `main` from the update
banner when they choose.

`MAIN` below is the main checkout (`git worktree list | head -1`).

## 1. Find this chat's PRs and check readiness

```sh
node .claude/skills/merge-all/ready-prs.mjs
```

It finds open PRs whose description carries this pane's Commando marker
(`commando-pr-marker.mjs`) and checks each one. A PR is **ready** only when:

- it is not a draft, and GitHub reports it mergeable with a clean merge state
- every status check passed (no checks counts as passed)
- it has an approving review and no outstanding change request
- no bot finding is open: Codex's latest review has no unresolved findings and
  isn't still running, and no other bot (CodeRabbit) has an unresolved, current
  thread

If the script can't find the marker, stop and say this chat's PRs can't be
identified; don't guess from branch names. Show the user a short table of every
PR with ready/not ready and the reasons. **Never merge a PR that isn't ready,
and don't fix or override its blockers here.** Report them instead; fixing
them is separate work the user can ask for.

## 2. Make sure each ready PR is on local `main`

The script's `missingFromMain` lists the PR's own commits that local `main`
has neither as the same patch nor under the same subject (a conflict-resolved
cherry-pick keeps its subject). An empty list means it's on `main`.

If commits are missing, integrate the PR into `main` first, exactly as
CLAUDE.md's "Integrate into local `main`" describes: a short-lived integration
worktree, `npm run typecheck` and `npm test`, then
`git -C "$MAIN" merge --ff-only integrate-<branch>`. When the branch has
fallen behind `origin/main`, cherry-pick only its own commits
(`git log --no-merges $(git merge-base origin/main <head>)..<head>`) rather
than merging the branch, so commits that reached `main` another way don't
conflict. If the checks fail, don't merge that PR; report it. Rerun the
script afterwards and check `missingFromMain` is empty.

## 3. Merge the ready PRs on GitHub

Merge each one with a merge commit (the repo's style), pinned to the head that
was checked, so a push made since then isn't merged unchecked:

```sh
gh pr merge <number> --merge --match-head-commit <head>
gh pr view <number> --json state --jq .state   # MERGED
```

If a merge is refused, report why and go on with the others.

## 4. Tidy up and report

- Never push `main`.
- For each merged PR, delete its local branch only if
  `git -C "$MAIN" merge-base --is-ancestor <branch> main` succeeds (use
  `git branch -D`, since `-d` checks the branch's upstream). Keep branches
  whose commits reached `main` as cherry-picks, and keep any worktree another
  chat (or this one) is still running in.
- Report: the PRs merged (number, title, merge commit), the PRs left with their
  reasons, and local `main`'s commit, which the update banner now offers.
