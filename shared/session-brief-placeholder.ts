import type { SessionBrief } from './protocol.js'

/** The headline of a brief the daemon makes up for a pane that has none stored, to carry a claim or an ask. */
export const PLACEHOLDER_BRIEF_HEADLINE = 'Pane worklog'

/**
 * A made-up brief left carrying nothing (its simulator released, its last block ask answered):
 * the pane has no brief, so a client drops it rather than show "Pane worklog" in its place.
 */
export function isEmptyPlaceholderBrief(brief: SessionBrief): boolean {
  return brief.updatedAt === 0 && brief.headline === PLACEHOLDER_BRIEF_HEADLINE && brief.headlineSource === 'hook'
    && !brief.title && !brief.recapMarkdown && !brief.tasks?.length && !brief.references?.length && !brief.screenshots?.length
    && !brief.asks?.length && !brief.simulator && !brief.devices?.length && !brief.updates.length && !brief.agentSession
}
