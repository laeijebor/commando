import type { TurnRecord, TurnRecordPr } from '@commando/turn-recap'
import { itemTime, recapDay, type RecapItem } from '@commando/turn-recap-items'

/** Newest turns shown before "N earlier turns · show", as on the web. */
export const VISIBLE_TURNS = 5

export type RecapDay = { label: string; items: RecapItem[] }
export type RecapSections = { days: RecapDay[]; turnCount: number; hiddenTurns: number }

/**
 * The Recap's items (newest first, from the shared `buildRecap`) cut after the
 * fifth turn and grouped under day headings — the web TurnRecap's layout.
 * Loose rows older than the cut fold away with the earlier turns.
 */
export function recapSections(items: readonly RecapItem[], expanded: boolean, now = Date.now()): RecapSections {
  const turnCount = items.filter((item) => item.kind === 'turn').length
  let seen = 0
  const cut = items.findIndex((item) => item.kind === 'turn' && ++seen > VISIBLE_TURNS)
  const shown = expanded || cut < 0 ? items : items.slice(0, cut)
  const days: RecapDay[] = []
  for (const item of shown) {
    const label = item.kind === 'turn' && item.turn.status === 'running' ? 'Today' : recapDay(itemTime(item), now)
    const last = days.at(-1)
    if (last?.label === label) last.items.push(item)
    else days.push({ label, items: [item] })
  }
  return { days, turnCount, hiddenTurns: expanded || cut < 0 ? 0 : turnCount - VISIBLE_TURNS }
}

const prKey = (pr: Pick<TurnRecordPr, 'repo' | 'number'>) => `${pr.repo.toLowerCase()}#${pr.number}`

/** The newest turn that touched each PR, so only it calls the PR merged. */
export function lastPrTouch(turns: readonly TurnRecord[]): Map<string, string> {
  const touched = new Map<string, string>()
  for (const record of [...turns].sort((left, right) => left.endedAt - right.endedAt)) {
    for (const pr of record.prs ?? []) touched.set(prKey(pr), record.turnKey)
  }
  return touched
}

/** Whether `turnKey`'s chip for `pr` says merged: the PR is merged and this turn touched it last. */
export function prMergedIn(turnKey: string, pr: TurnRecordPr, lastTouch: ReadonlyMap<string, string>, mergedPrs: ReadonlySet<string>): boolean {
  return mergedPrs.has(prKey(pr)) && lastTouch.get(prKey(pr)) === turnKey
}

/** Keys (`repo#number`, repo lower-cased) of the merged PRs in a pane's PR list. */
export function mergedPrKeys(prs: readonly { repo: string; number: number; state: string }[]): Set<string> {
  return new Set(prs.filter((pr) => pr.state === 'merged').map(prKey))
}
