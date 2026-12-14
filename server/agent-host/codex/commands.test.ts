import { describe, expect, it } from 'vitest'
import { codexBuiltinCommand, codexCommands, codexSkillInputs, codexSkills } from './commands.js'

const skill = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `Long ${name}\n  description`, path: `/skills/${name}/SKILL.md`, scope: 'user', enabled: true, pluginId: null, ...extra })

describe('Codex / menu', () => {
  it('lists enabled skills once each, preferring the short description', () => {
    const skills = codexSkills({ data: [
      { cwd: '/repo', errors: [], skills: [skill('review'), skill('off', { enabled: false }), skill('short', { shortDescription: 'Legacy', interface: { shortDescription: 'Brief', iconSmallUrl: null, iconLargeUrl: null } })] },
      { cwd: '/other', errors: [], skills: [skill('review', { path: '/elsewhere' }), skill('has space'), { name: 'no-path' }] },
    ] })
    expect(skills).toEqual([
      { name: 'review', path: '/skills/review/SKILL.md', description: 'Long review description' },
      { name: 'short', path: '/skills/short/SKILL.md', description: 'Brief' },
    ])
    expect(codexSkills(null)).toEqual([])
  })
  it('puts the built-ins first and never lets a skill shadow one', () => {
    const commands = codexCommands([{ name: 'clear', path: '/x', description: 'Shadow' }, { name: 'pr-diagram', path: '/p', description: 'Draw it' }])
    expect(commands.map((command) => [command.name, command.kind])).toEqual([['compact', 'command'], ['clear', 'command'], ['rename', 'command'], ['pr-diagram', 'skill']])
  })
  it('recognises a built-in only as the whole message', () => {
    expect(codexBuiltinCommand('/clear')).toEqual({ name: 'clear', args: '' })
    expect(codexBuiltinCommand('  /compact keep the API notes ')).toEqual({ name: 'compact', args: 'keep the API notes' })
    expect(codexBuiltinCommand('/rename Release\nnotes')).toEqual({ name: 'rename', args: 'Release\nnotes' })
    expect(codexBuiltinCommand('/clearly')).toBeUndefined()
    // /clear takes nothing: with text after it, it is a message, not a wipe.
    expect(codexBuiltinCommand('  /clear  ')).toEqual({ name: 'clear', args: '' })
    expect(codexBuiltinCommand('/clear the cache and rebuild')).toBeUndefined()
    expect(codexBuiltinCommand('please /clear')).toBeUndefined()
  })
  it('sends a skill item for each skill named with / or $, wherever it is', () => {
    const skills = [{ name: 'pr-diagram', path: '/p/SKILL.md', description: '' }, { name: 'delegate:code', path: '/d/SKILL.md', description: '' }, { name: 'show', path: '/s/SKILL.md', description: '' }]
    expect(codexSkillInputs('/pr-diagram for this PR, then $delegate:code it', skills)).toEqual([
      { type: 'skill', name: 'pr-diagram', path: '/p/SKILL.md' },
      { type: 'skill', name: 'delegate:code', path: '/d/SKILL.md' },
    ])
    // Paths and longer names are not mentions.
    expect(codexSkillInputs('look in /show/me and /pr-diagrams or a/pr-diagram', skills)).toEqual([])
    expect(codexSkillInputs('open /show.txt', skills)).toEqual([])
    expect(codexSkillInputs('run /show.', skills)).toEqual([{ type: 'skill', name: 'show', path: '/s/SKILL.md' }])
  })
})
