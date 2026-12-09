---
name: wrap-up
description: Wrap up a conversation as one slide image showing what was done, what was discussed but not yet actioned, what was deferred or rejected, and what is waiting on the user. Use for "wrap up", "recap", "where are we", "what did we cover", "what's left", or before closing or handing off a long chat.
---

# Wrap-up

Read the whole conversation, compare it with what actually exists, and draw
the result as one 16:9 slide. The aim is to surface everything that was said
and then got lost, especially in a long chat.

`$SKILL` below means the folder containing this SKILL.md. Rendering uses the
portable `slides` skill's CLI:

```bash
SLIDES=${COMMANDO_SLIDES_CLI:-$(ls -d ~/.claude/skills/slides ~/.codex/skills/slides ~/.agents/skills/slides 2>/dev/null | head -1)/bin/slides.mjs}
```

Run `npm install` once in that skill's folder if it reports missing
dependencies.

## 1. Read the whole conversation, not your memory of it

Context compaction drops early turns, and early turns are where requests,
side ideas and "let's not do that" tend to live. Read the transcript:

```bash
node "$SKILL/conversation.mjs" > /tmp/wrap-up-transcript.md   # this session
node "$SKILL/conversation.mjs" <session-id | file.jsonl>         # another one
```

It prints every user message (slash commands as `/name args`), every agent
message and each background agent's result, without tool traffic. Agent text
and background results are cut at 1200 characters (`--agent-chars N` changes
that). A `BACKGROUND RESULT` is agent output, never a user request. Read
the file in full. If no transcript is available, say so on the slide's
kicker ("from context only") and work from what you have.

## 2. Collect every item and check it against reality

List every request, proposal, idea, question and decision. For each, find
what it ended as. Check the evidence instead of trusting the conversation:
`git log`/`git status` in each worktree touched, `gh pr view`, whether the
files exist, and the latest test or check output.

| Lane | Belongs here when | Sub-line |
|---|---|---|
| ✓ **Done** | It exists and you can point at evidence | Commit SHA, PR #, file, or check result |
| ○ **Not yet actioned** | It was asked for, agreed, or promised by you, and has no evidence. Also partly done work and work claimed but unverified | What is missing, or who raised it |
| ⏸ **Deferred** | It was explicitly parked for later | When or what unparks it |
| ✕ **Rejected** | It was decided against | Who decided and why, in a few words |

Also collect:

- **Waiting on you:** questions to the user that are still unanswered.
- **Suggested next:** the single most useful next step.

Rules:

- When in doubt between Done and Not yet actioned, choose Not yet actioned.
  An unverified "done" is the error this skill exists to prevent.
- Count your own unkept promises ("I'll also add…") as Not yet actioned.
- An agent proposal that the user never answered is Not yet actioned, marked
  "proposed, no reply". An idea dropped without a decision is the same.
- Leave out tool chatter, dead-end debugging and superseded plans. A plan
  that was replaced goes under Rejected only if someone chose against it.
- Use the user's words for their requests. Write "you" for the user.

## 3. Build the slide

```bash
DECK=~/.commando/decks/wrap-up-<topic-slug>-<yyyy-mm-dd>
node "$SLIDES" new "$DECK"
cp "$SKILL"/template/deck.html "$SKILL"/template/wrap-up.css "$DECK"/
```

Edit `$DECK/deck.html`. The template is a filled example; replace every
item. Keep its structure:

- **Title:** set `<title>` and `<meta name="deck:title">` to
  `Wrap-up · <topic>`; the footer shows it.
- **Kicker:** `Wrap-up · <topic> · <date>`.
- **Headline:** one sentence giving the state, e.g. "The fix is in review;
  the retry cap and the docs are still open". Never "Session summary".
- **Lanes:** at most 4 items each. Item text is at most 6 words, with one
  sub-line of at most 4 words: `.ev` for evidence (monospace, e.g.
  `a1b2c3d · PR #156`) or `.why` for a reason. That is what fits four items
  under a two-line headline. Keep all four
  lanes; an empty one gets `<p class="empty">Nothing</p>` and count 0.
- **Overflow:** if a lane has more than 4 items, show the 3 that matter most
  and a final `<li class="more">+N more in notes</li>`. Put the full list in
  `aside.notes`. If a lane still clips, shorten its items. Never shrink the
  type to fit.
- **Strip:** one unanswered question (or "Nothing") and one next step.
- Update every `.count` to match its lane.

## 4. Check and render

```bash
node "$SLIDES" check "$DECK/deck.html"
node "$SLIDES" png "$DECK/deck.html" --slide recap --out "$DECK/png"
```

Open the PNG and check it yourself: nothing clipped, the counts match, and
the headline is true. Fix and re-render until it reads right.

## 5. Deliver

1. Show the image inline in your reply: `![Wrap-up]($DECK/png/01-recap.png)`.
2. Under it, give the Not yet actioned and Waiting on you items as a short
   Markdown list, so they can be copied. Do not repeat the other lanes.
3. In Commando:
   - Raise each Waiting on you item as an ask (`--ask … --key …`; see the
     `session-updates` skill).
   - Publish the slide as the handoff:

     ```bash
     node "$HOME/.commando/hooks/commando-session-update.mjs" --headline "<headline>" \
       --update note "Wrap-up: <headline>" --screenshots "$DECK/png"
     ```

   - If the user wants to comment on it, open the deck with the
     `commando-slides` skill (and `redline`, when available).
4. Offer, but do not start without a yes:
   - Do the Not yet actioned items now.
   - Record the Deferred items where the project keeps its plans.
   - Open a new chat for a Deferred item (only when the user asks for one).

The wrap-up is a report. Do not change code, PRs or plans while making it.
