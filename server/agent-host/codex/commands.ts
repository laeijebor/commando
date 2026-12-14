import type { ChatCommand } from '../../../shared/agent-chat.js'
import { list, record, string, type UserInput } from './protocol.js'

/** Commands the chat runs itself, as Claude's SDK runs its built-ins. */
export const CODEX_BUILTIN_COMMANDS: readonly ChatCommand[] = [
  { name: 'compact', description: 'Summarise the conversation to free up context', kind: 'command' },
  { name: 'clear', description: 'Start a fresh conversation', kind: 'command' },
  { name: 'rename', description: 'Rename the conversation', argumentHint: '<name>', kind: 'command' },
]
export type CodexBuiltinCommand = { name: 'compact' | 'clear' | 'rename'; args: string }

/**
 * A message that is one of the built-in commands, with what follows it. `/clear` takes
 * nothing, so `/clear and then…` stays a message rather than wiping the conversation.
 */
export function codexBuiltinCommand(text: string): CodexBuiltinCommand | undefined {
  const trimmed = text.trim()
  if (trimmed === '/clear') return { name: 'clear', args: '' }
  const match = /^\/(compact|rename)(?:\s+([\s\S]*))?$/.exec(trimmed)
  return match ? { name: match[1] as CodexBuiltinCommand['name'], args: (match[2] ?? '').trim() } : undefined
}

export interface CodexSkill { name: string; path: string; description: string }

const collapse = (value: unknown) => (string(value) ?? '').replace(/\s+/g, ' ').trim()

/** The enabled skills from a `skills/list` answer, first of each name (the cwd's own entry comes first). */
export function codexSkills(value: unknown): CodexSkill[] {
  const seen = new Set<string>()
  return list(record(value).data).flatMap((entry) => list(record(entry).skills)).flatMap((value) => {
    const skill = record(value)
    const name = string(skill.name)
    const path = string(skill.path)
    if (!name || !path || skill.enabled === false || /\s/.test(name) || seen.has(name)) return []
    seen.add(name)
    const description = collapse(record(skill.interface).shortDescription) || collapse(skill.shortDescription) || collapse(skill.description)
    return [{ name, path, description: description.slice(0, 500) }]
  })
}

/** The `/` menu: the built-ins, then the skills (which never shadow a built-in). */
export function codexCommands(skills: readonly CodexSkill[]): ChatCommand[] {
  const builtins = new Set(CODEX_BUILTIN_COMMANDS.map((command) => command.name))
  return [
    ...CODEX_BUILTIN_COMMANDS,
    ...skills.filter((skill) => !builtins.has(skill.name)).map((skill): ChatCommand => ({ name: skill.name, description: skill.description, kind: 'skill' })),
  ]
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The skill items for the skills a message names, as the Codex TUI sends them
 * beside the text: `/name` (the `/` menu's form) or `$name` (the TUI's), at
 * the start or after whitespace, and ending there or at punctuation (so not a path).
 */
export function codexSkillInputs(text: string, skills: readonly CodexSkill[]): UserInput[] {
  if (!skills.length || !/[/$]/.test(text)) return []
  return skills.flatMap((skill) => new RegExp(`(?:^|\\s)[/$]${escape(skill.name)}(?=$|[\\s,;!?)]|[.:](?:\\s|$))`).test(text)
    ? [{ type: 'skill' as const, name: skill.name, path: skill.path }]
    : [])
}

/** The active turn while a compaction Codex has accepted has not yet named its turn. */
export const CODEX_COMPACTING = 'codex-compacting'
