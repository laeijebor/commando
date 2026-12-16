import type { TmuxPane } from '../shared/protocol'
import { commanderInbox, type CommanderInboxInput, type CommanderInboxRow, type InboxGroup } from './commanderInbox'

/** A chat another chat opened (`commando-chat open`), with its live state as in Commander's inbox. */
export type OpenedChat = {
  row: CommanderInboxRow
  group: InboxGroup
  /** Its pane is open but its agent isn't connected, such as while the daemon restarts. */
  disconnected?: true
}

/** Keeps the place of an opened chat whose agent isn't connected, so its opener doesn't fall back to its own chat. */
export function disconnectedChat(pane: TmuxPane, sessionName: string): OpenedChat {
  return { disconnected: true, group: 'idle', row: {
    paneId: pane.id, targetId: pane.targetId, title: pane.chatTitle || pane.title || `Pane ${pane.index}`, sessionName,
    status: 'unknown', attention: 'idle', briefTone: 'normal', unread: false, time: 0,
  } }
}

const paneNumber = (paneId: string) => Number(paneId.slice(1)) || 0

/** The open chats each chat opened, keyed by the opener's target id, oldest first. */
export function openedChatsByParent(input: Omit<CommanderInboxInput, 'repoFilter'>): ReadonlyMap<string, OpenedChat[]> {
  const parents = new Map(input.snapshot?.panes.flatMap((pane) => pane.openedBy ? [[pane.targetId, pane.openedBy] as const] : []))
  const opened = new Map<string, OpenedChat[]>()
  if (!input.snapshot || !parents.size) return opened
  const inbox = commanderInbox({ ...input, snapshot: { ...input.snapshot, panes: input.snapshot.panes.filter((pane) => pane.openedBy) } })
  for (const [group, rows] of Object.entries(inbox) as [InboxGroup, CommanderInboxRow[]][]) {
    for (const row of rows) {
      const parent = parents.get(row.targetId)!
      opened.set(parent, [...opened.get(parent) ?? [], { row, group }])
    }
  }
  // By age rather than state, so rows stay put while their chats start and finish turns.
  for (const chats of opened.values()) chats.sort((a, b) => paneNumber(a.row.paneId) - paneNumber(b.row.paneId))
  return opened
}
