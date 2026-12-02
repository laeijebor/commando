import type { ChatState } from '../../shared/agent-chat'

// The asks' pure logic lives in shared/, so the phone reads asks the same way.
export { askAnchors, askMarkerCounts, paneAsks } from '../../shared/pane-asks'

/** Whether the chat takes an answer now: never while the host would drop it, as for the composer. */
export function chatTakesAskAnswers(chat: Pick<ChatState, 'hostConnected' | 'session'>, connected: boolean): boolean {
  return connected && chat.hostConnected && chat.session.status !== 'closed' && chat.session.status !== 'error'
    && !(chat.session.provider !== 'cursor' && Boolean(chat.session.claudeCodeSwitch))
}
