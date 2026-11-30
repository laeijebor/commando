import { Cloud, Laptop, Server } from 'lucide-react'
import type { ChatLocation } from './chatIdentity'

const ICONS = { local: Laptop, host: Server, cloud: Cloud } as const

export function ChatLocationIcon({ kind }: { kind: ChatLocation['kind'] }) {
  const Icon = ICONS[kind]
  return <Icon aria-hidden="true" />
}
