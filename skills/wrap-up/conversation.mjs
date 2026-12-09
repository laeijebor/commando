#!/usr/bin/env node
// Prints a conversation's spoken turns (user and agent text, slash commands
// and background-agent results, no tool traffic) from a Claude Code or Codex
// JSONL transcript, so a wrap-up can read what was said before context
// compaction dropped it.
//
//   node conversation.mjs [session-id | transcript.jsonl] [--agent-chars N]
//
// Without a target it uses this session ($CLAUDE_CODE_SESSION_ID or
// $CODEX_THREAD_ID). A session id is looked up under every ~/.claude*/projects
// and $CODEX_HOME/sessions (default ~/.codex/sessions).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const limitAt = args.indexOf('--agent-chars')
const target = args.find((arg, i) => !arg.startsWith('--') && (limitAt < 0 || i !== limitAt + 1))
  ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CODEX_THREAD_ID
const agentChars = limitAt >= 0 ? Number(args[limitAt + 1]) : 1200
if (!target || !Number.isFinite(agentChars)) {
  console.error('Usage: node conversation.mjs [session-id | transcript.jsonl] [--agent-chars N]')
  process.exit(2)
}

function findTranscript(id) {
  if (existsSync(id)) return id
  if (!/^[A-Za-z0-9-]+$/.test(id)) return null
  const home = homedir()
  const claudeRoots = readdirSync(home).filter((name) => /^\.claude/.test(name)).map((name) => join(home, name, 'projects'))
  if (process.env.CLAUDE_CONFIG_DIR) claudeRoots.push(join(process.env.CLAUDE_CONFIG_DIR, 'projects'))
  for (const root of claudeRoots) {
    if (!existsSync(root)) continue
    for (const project of readdirSync(root)) {
      const file = join(root, project, `${id}.jsonl`)
      if (existsSync(file)) return file
    }
  }
  const codex = join(process.env.CODEX_HOME || join(home, '.codex'), 'sessions')
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) { const hit = walk(path); if (hit) return hit }
      else if (name.endsWith(`${id}.jsonl`)) return path
    }
    return null
  }
  return existsSync(codex) ? walk(codex) : null
}

const file = findTranscript(target)
if (!file) {
  console.error(`No transcript found for ${target}`)
  process.exit(1)
}

// Harness-injected context is not something anyone said.
const injected = /^(# AGENTS\.md instructions|<environment_context>|<user_instructions>|<permissions instructions>|<local-command-(stdout|stderr|caveat)>|<bash-(input|stdout|stderr)>|Base directory for this skill:|Caveat: The messages below)/
const clean = (text) => text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
const tag = (text, name) => text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1].trim() ?? ''

// Returns the speaker label and text to print, or null for harness noise.
function classify(role, text) {
  if (role === 'assistant') return { who: 'AGENT', text, cut: true }
  // "/skill some request" is stored only in the command tags.
  const command = tag(text, 'command-name')
  if (command) return { who: 'USER', text: [command.startsWith('/') ? command : `/${command}`, tag(text, 'command-args')].filter(Boolean).join(' ') }
  // Background agents and shells report back in user-role messages.
  if (text.startsWith('<task-notification>')) return { who: 'BACKGROUND RESULT', text: tag(text, 'result') || tag(text, 'summary'), cut: true }
  if (injected.test(text)) return null
  return { who: 'USER', text }
}

const textOf = (content) => (Array.isArray(content) ? content : []).map((part) => part?.text ?? '').join('\n')

function turn(entry, codexItems) {
  // Claude Code: { type: 'user'|'assistant', message: { content } }
  if ((entry.type === 'user' || entry.type === 'assistant') && entry.message && !entry.isMeta && !entry.isSidechain) {
    const { content } = entry.message
    const parts = typeof content === 'string' ? [content] : content.filter((part) => part.type === 'text').map((part) => part.text)
    return { role: entry.type, text: parts.join('\n'), at: entry.timestamp, summary: entry.isCompactSummary === true }
  }
  const payload = entry.payload
  // Codex records each spoken turn twice in current rollouts. The completed
  // UserMessage/AgentMessage items leave out injected AGENTS.md text, so read
  // those when the file has them, and response_item messages otherwise.
  if (codexItems) {
    const item = payload?.item
    if (entry.type !== 'event_msg' || payload?.type !== 'item_completed') return null
    if (item?.type === 'UserMessage') return { role: 'user', text: textOf(item.content), at: entry.timestamp }
    if (item?.type === 'AgentMessage') return { role: 'assistant', text: textOf(item.content), at: entry.timestamp }
    return null
  }
  if (entry.type === 'response_item' && payload?.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
    const text = textOf((Array.isArray(payload.content) ? payload.content : []).filter((part) => part?.type === 'input_text' || part?.type === 'output_text'))
    return { role: payload.role, text, at: entry.timestamp }
  }
  return null
}

const entries = readFileSync(file, 'utf8').split('\n').flatMap((line) => {
  try { const entry = line.trim() ? JSON.parse(line) : null; return entry && typeof entry === 'object' ? [entry] : [] } catch { return [] }
})
const codexItems = entries.some((entry) => entry.type === 'event_msg' && entry.payload?.type === 'item_completed'
  && ['UserMessage', 'AgentMessage'].includes(entry.payload.item?.type))

let printed = 0
for (const entry of entries) {
  const found = turn(entry, codexItems)
  if (!found || found.summary) continue
  const shown = classify(found.role, clean(found.text))
  if (!shown?.text) continue
  const body = shown.cut && shown.text.length > agentChars ? `${shown.text.slice(0, agentChars)} […]` : shown.text
  const when = found.at ? ` ${String(found.at).slice(0, 16).replace('T', ' ')}` : ''
  console.log(`--- ${shown.who}${when}\n${body}\n`)
  printed++
}
console.error(`${printed} turns from ${file}`)
