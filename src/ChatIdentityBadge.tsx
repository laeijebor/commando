import type { ChatIdentity } from './chatIdentity'
import { ChatLocationIcon } from './ChatLocationIcon'
import './chat-identity.css'

/** The pane header's answer to "which agent, which account, running where?". */
export function ChatIdentityBadge({ identity }: { identity: ChatIdentity }) {
  const who = identity.account ? `${identity.agent} · ${identity.account}` : identity.agent
  const description = `${who}, running on ${identity.location.label}`
  return (
    <span className="chat-identity" role="group" aria-label={description} title={description}>
      <span className="chat-identity-who">{who}</span>
      <span className={`chat-identity-where is-${identity.location.kind}`}>
        <ChatLocationIcon kind={identity.location.kind} />
        <span>{identity.location.label}</span>
      </span>
    </span>
  )
}
