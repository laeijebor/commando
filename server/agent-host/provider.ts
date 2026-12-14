import type {
  ChatAnswer,
  ChatForkPoint,
  ChatCommand,
  ChatFileSearchResult,
  ChatImageRef,
  ChatItem,
  ChatPlanUsage,
  ChatQueueAction,
  ChatQueuedMessage,
  ChatSendOptions,
  ChatSessionInfo,
  ChatSettingsChange,
  ChatSubagentTranscript,
  ChatSwitchAction,
  ChatTaskAction,
} from '../../shared/agent-chat.js'
import type { ChatMcpRequest, ChatMcpResult } from '../../shared/chat-mcp.js'

export interface ChatProviderSessionEvents {
  /** `replace`: the conversation started over (/clear), so these items are all the chat shows. */
  items: (items: ChatItem[], replace?: true) => void
  /** Relayed to the daemon as session_update. */
  session: (info: ChatSessionInfo) => void
  commands: (commands: ChatCommand[]) => void
  closed: () => void
  /** The provider needs its host respawned (same conversation) before the next turn can run. */
  restart: () => void
}

/** Optional handoff to the provider's terminal UI on the same conversation. */
export interface ChatProviderTui {
  readonly label: string
  readonly env: Record<string, string>
  onReady(listener: () => void): void
  requestSwitch(action: ChatSwitchAction): Promise<void>
  command(launcher: string | undefined, returnFlags: readonly string[], sessionId: string | undefined): string
  handOver(): void
  endSwitch(notice?: string): void
}

/** What the host and its terminal need from a chat session. */
export interface ChatProviderSession {
  readonly paneId: string
  readonly commands: ChatCommand[] | null
  /** Includes pending answers, queued messages and sends still on their way. */
  readonly busy: boolean
  readonly queued: ChatQueuedMessage[]
  readonly tui?: ChatProviderTui
  on<K extends keyof ChatProviderSessionEvents>(event: K, listener: ChatProviderSessionEvents[K]): void
  forkPoint?(itemId?: string): ChatForkPoint | null
  start(): Promise<void>
  send(text: string, images?: ChatImageRef[], options?: ChatSendOptions): void
  updateQueue(change: ChatQueueAction): void
  interrupt(dropQueued?: readonly string[]): Promise<void>
  answer(requestId: string, answer: ChatAnswer): boolean
  configure(change: ChatSettingsChange): Promise<void>
  searchFiles(query: string): Promise<ChatFileSearchResult>
  controlTask(action: ChatTaskAction, agentId: string, toolUseId: string): Promise<void>
  subagentTranscript(agentId: string): Promise<ChatSubagentTranscript>
  /** The agent's MCP servers, after acting on one; absent where the provider has none to manage. */
  mcp?(request: ChatMcpRequest): Promise<ChatMcpResult>
  setResumeCommand(command: string): void
  /**
   * A reading of the login's plan limits from the daemon: its own (Claude), or the newest a
   * sibling chat on the same login made (Codex). Absent where readings aren't shared.
   */
  applyPlanUsage?(usage: ChatPlanUsage): void
  /** The host has started a profile switch: refuse sends from now on. Claude chats only. */
  startProfileSwitch?(): void
  /** Withdraws a waiting profile switch the host couldn't carry out, saying why. Claude chats only. */
  cancelProfileSwitch?(notice: string): void
  /**
   * Ends background processes a restart would kill, before the host is respawned, so the
   * provider's history records how they ended. Codex chats only (background shells).
   */
  stopBackgroundWork?(): Promise<void>
  /** Shows a host-level problem (a failed restart, say) in the chat as well as the pane. */
  hostNotice?(level: 'info' | 'error', text: string): void
  snapshot(): { session: ChatSessionInfo; items: ChatItem[] }
  close(): void
}
