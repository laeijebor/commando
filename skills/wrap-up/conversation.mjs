#!/usr/bin/env node
// Prints a conversation's spoken turns (user and agent text, no tool traffic)
// from a Claude Code or Codex JSONL transcript, so a wrap-up can read what was
// said before context compaction dropped it.
//
//   node conversation.mjs [session-id | transcript.jsonl] [--agent-chars N]
//
// Without a target it uses this session ($CLAUDE_CODE_SESSION_ID or
// $CODEX_THREAD_ID). A session id is looked up under every ~/.claude*/projects
// and ~/.codex/sessions.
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
  const codex = join(home, '.codex', 'sessions')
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
const injected = /^(# AGENTS\.md instructions|<environment_context>|<user_instructions>|<permissions instructions>|<command-(name|message|args)>|<local-command-stdout>|Base directory for this skill:|Caveat: The messages below)/
const clean = (text) => text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()

function turn(entry) {
  // Claude Code: { type: 'user'|'assistant', message: { content } }
  if ((entry.type === 'user' || entry.type === 'assistant') && entry.message && !entry.isMeta && !entry.isSidechain) {
    const { content } = entry.message
    const parts = typeof content === 'string' ? [content] : content.filter((part) => part.type === 'text').map((part) => part.text)
    return { role: entry.type, text: parts.join('\n'), at: entry.timestamp, summary: entry.isCompactSummary === true }
  }
  // Codex: { type: 'response_item', payload: { type: 'message', role, content } }
  const payload = entry.payload
  if (entry.type === 'response_item' && payload?.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
    const text = payload.content.filter((part) => part.type === 'input_text' || part.type === 'output_text').map((part) => part.text).join('\n')
    return { role: payload.role, text, at: entry.timestamp }
  }
  return null
}

let printed = 0
for (const line of readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue
  let entry
  try { entry = JSON.parse(line) } catch { continue }
  const found = turn(entry)
  if (!found || found.summary) continue
  const text = clean(found.text)
  if (!text || injected.test(text)) continue
  const shown = found.role === 'assistant' && text.length > agentChars ? `${text.slice(0, agentChars)} […]` : text
  const when = found.at ? ` ${String(found.at).slice(0, 16).replace('T', ' ')}` : ''
  console.log(`--- ${found.role === 'user' ? 'USER' : 'AGENT'}${when}\n${shown}\n`)
  printed++
}
console.error(`${printed} turns from ${file}`)
