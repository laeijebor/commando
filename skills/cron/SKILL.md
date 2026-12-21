---
name: cron
description: Create, list, edit, pause, run or delete Commando schedules — a prompt that opens a new Commando chat on a cron schedule or once at a set time (daily briefs, release-health checks, recurring slides, "remind me at 3pm to check the deploy"). Use when the user runs /cron or asks to schedule, repeat or automate an agent task in Commando. Also explains `report` for chats started by a schedule.
---

# Commando schedules (/cron)

A schedule saves a prompt and a timing. Each time it fires, Commando opens a **new chat**
on the schedule's profile and sends the prompt, with the run number, the previous run's
summary and an output folder. Run history and every run's chat appear in Commando's
Schedules view; the user can open any run and reply in it.

The CLI runs from your own Commando pane and prints JSON (or a summary for `list`):

```sh
node ~/.commando/hooks/commando-cron.mjs list
node ~/.commando/hooks/commando-cron.mjs create --name "Release health" --cron "0 9 * * 1-5" --tz Europe/London --prompt-file /abs/brief.md
node ~/.commando/hooks/commando-cron.mjs create --name "Check the deploy" --at 2026-12-02T15:00:00+00:00 --prompt "Is #268 live and healthy?"
node ~/.commando/hooks/commando-cron.mjs update sch-… --pause | --enable | --cron "30 7 * * *" | --prompt-file …
node ~/.commando/hooks/commando-cron.mjs run sch-…      # start a run now (a test run)
node ~/.commando/hooks/commando-cron.mjs delete sch-…
```

## Creating a schedule

1. Turn the user's words into a five-field cron (`minute hour day-of-month month day-of-week`)
   or, for a single future run, `--at` with an ISO 8601 time including its offset. Read
   it back in plain English ("every weekday at 09:00 London time") before creating it.
   Use the user's timezone (`--tz`, IANA name); it defaults to the Mac's.
2. Write a **self-contained prompt** to a file and pass `--prompt-file`. The run starts with
   no memory of this conversation: state the goal, where to look (repos, PRs, dashboards,
   tools), what counts as worth flagging, and the output wanted (brief, slides, report).
3. Defaults: your own provider and Claude profile, your repository's main checkout as the
   working folder, and the most autonomous safe mode (Claude accept-edits; Codex workspace access; Cursor `auto`).
   `--no-cwd` runs in the run's output folder instead; `--worktree` gives each run its own
   worktree (only for runs that change code). `--agent`, `--config-dir`, `--model` and
   `--permission-mode` override; you cannot choose `bypassPermissions`, nor a mode above your
   own permission level (a Codex or Cursor Auto-review run needs a full-access agent). A default
   above your level is lowered to it; a schedule above it, you cannot edit or run.
   Without `--model` a run uses the profile's default model, which may be the most expensive
   one: pick a model that fits the job (`sonnet` for routine reads and reports) and
   `--no-model` to go back to the default.
4. Schedules are **live as soon as they are created** and the user sees a notice. Use
   `--paused` only if the user asks. Offer `run <id>` as a dry run.
5. Tell the user the schedule id, the timing in words and when it next runs.

Only create schedules the user asked for. Missed runs (Mac asleep, Commando stopped)
catch up once; an occurrence is skipped while the previous run is still going.

## When you are a scheduled run

If your opening message says you are running a scheduled task, finish the task, then
report once — this decides whether the user's phone is notified:

```sh
node ~/.commando/hooks/commando-cron.mjs report --flag "Checkout errors tripled after #268"   # needs attention
node ~/.commando/hooks/commando-cron.mjs report --quiet "4 PRs checked, all healthy"         # nothing to act on
```

Keep the summary to one line; it becomes the run's entry in the history and the next
run's "previous run" context. Save files in the output folder named in your brief.
