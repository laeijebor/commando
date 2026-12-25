import { SNAPSHOT } from '../testing/fixtures'
import {
  DEFAULT_START_WITH,
  baseLabel,
  buildSessionRequest,
  defaultPermission,
  effectiveBranch,
  previewWorktreePath,
  repoOptions,
} from './model'

const REPO = {
  isRepo: true,
  mainRoot: '/Users/leo/code/commando',
  root: '/Users/leo/code/commando',
  name: 'commando',
  branch: 'main',
  defaultBranch: 'main',
  remote: 'origin',
}

const FORM = {
  name: 'Companion App',
  directory: '/Users/leo/code/commando',
  worktreeEnabled: true,
  branch: 'companion-app',
  worktreePath: '/Users/leo/code/commando-worktrees/companion-app',
  prepareCommand: 'npm install',
  prepareEnabled: true,
}

describe('the create form model', () => {
  it('sanitises the session name into a branch until the branch is edited', () => {
    expect(effectiveBranch('Companion App / v2', null)).toBe('companion-app-v2')
    expect(effectiveBranch('Companion App', 'feat/companion')).toBe('feat/companion')
  })

  it('computes the worktree path beside the main checkout', () => {
    expect(previewWorktreePath(REPO, 'companion-app'))
      .toBe('/Users/leo/code/commando-worktrees/companion-app')
    expect(previewWorktreePath(REPO, '')).toBe('/Users/leo/code/commando-worktrees/<branch>')
    expect(previewWorktreePath(null, 'x')).toBe('')
  })

  it('follows the daemon worktrees parent when the probe reports one, and sends no path for that default', () => {
    const repo = { ...REPO, worktreesParent: '/Volumes/Dev/worktrees' }
    const preview = '/Volumes/Dev/worktrees/commando-worktrees/companion-app'
    expect(previewWorktreePath(repo, 'companion-app')).toBe(preview)
    expect(buildSessionRequest({ ...FORM, worktreePath: preview }, repo).worktree).toEqual({ branch: 'companion-app', prepareCommand: 'npm install' })
  })

  it('names the base the branch is cut from', () => {
    expect(baseLabel(REPO)).toBe('origin/main')
    expect(baseLabel({ isRepo: true, mainRoot: '/tmp/repo' })).toBe('HEAD')
  })

  it('sends the worktree block only when the directory is a checkout', () => {
    expect(buildSessionRequest(FORM, REPO)).toEqual({
      name: 'Companion App',
      cwd: '/Users/leo/code/commando',
      worktree: { branch: 'companion-app', prepareCommand: 'npm install' },
    })
    expect(buildSessionRequest(FORM, { isRepo: false }).worktree).toBeUndefined()
    expect(buildSessionRequest({ ...FORM, worktreeEnabled: false }, REPO).worktree).toBeUndefined()
  })

  it('sends a Claude profile only for Claude, as a chat or in a terminal', () => {
    const configDir = '/Users/leo/.claudep'
    expect(buildSessionRequest({ ...FORM, agent: 'claude-chat', configDir }, null).agent).toEqual({ provider: 'claude-chat', permissionMode: 'default', configDir })
    expect(buildSessionRequest({ ...FORM, agent: 'claude', configDir }, null).agent).toEqual({ provider: 'claude', configDir })
    expect(buildSessionRequest({ ...FORM, agent: 'gpt-chat', configDir }, null).agent).toEqual({ provider: 'gpt-chat', permissionMode: 'default', configDir })
    expect(buildSessionRequest({ ...FORM, agent: 'codex-chat', configDir }, null).agent).not.toHaveProperty('configDir')
    expect(buildSessionRequest({ ...FORM, agent: 'claude-chat' }, null).agent).not.toHaveProperty('configDir')
  })

  it('sends a path only when it differs from the daemon default, and drops an unwanted preparation', () => {
    const request = buildSessionRequest(
      { ...FORM, worktreePath: '/Volumes/work/companion', prepareEnabled: false },
      REPO,
    )
    expect(request.worktree).toEqual({ branch: 'companion-app', path: '/Volumes/work/companion' })
  })

  it('keeps Claude chat as the mobile default', () => {
    expect(DEFAULT_START_WITH).toBe('claude-chat')
  })

  it('sends an interactive agent launch with an intact multiline prompt', () => {
    const prompt = "Read Leo's spec\nthen inspect $HOME `whoami`"
    expect(buildSessionRequest({ ...FORM, agent: 'cursor', prompt }, REPO).agent)
      .toEqual({ provider: 'cursor', prompt })
    expect(buildSessionRequest({ ...FORM, agent: 'shell', prompt }, REPO).agent).toBeUndefined()
    expect(buildSessionRequest({ ...FORM, agent: 'opencode', prompt }, REPO).agent)
      .toEqual({ provider: 'opencode' })
    expect(buildSessionRequest({ ...FORM, agent: 'claude', prompt: '   ' }, REPO).agent)
      .toEqual({ provider: 'claude' })
  })

  it('offers the repositories the panes are in, then the remembered directories', () => {
    const options = repoOptions(SNAPSHOT, ['/Users/leo/code/commando', '/Users/leo/notes'])
    expect(options.map((option) => option.name))
      .toEqual(['commando', 'island', 'lavish', 'notes-vault', 'notes'])
    expect(options[0]?.defaultBranch).toBe('main')
    expect(options.at(-1)).toEqual({ root: '/Users/leo/notes', name: 'notes', fromHistory: true })
  })
})

it.each(['claude-chat', 'codex-chat', 'muse-chat'] as const)('mirrors the desktop chat launch body for %s', (provider) => {
  const prompt = "Read the spec\nthen ship"
  expect(buildSessionRequest({ ...FORM, agent: provider, prompt, permissionMode: 'default' }, REPO).agent).toEqual({ provider, prompt, permissionMode: 'default' })
})
it('allows provider-supported permission modes and rejects incompatible selections', () => {
  expect(buildSessionRequest({ ...FORM, agent: 'codex-chat', permissionMode: 'plan' }, REPO).agent).toEqual({ provider: 'codex-chat', permissionMode: 'plan' })
  expect(() => buildSessionRequest({ ...FORM, agent: 'muse-chat', permissionMode: 'plan' }, REPO)).toThrow('supported permission mode')
})

it('sends the model, fast mode and images only where the agent takes them', () => {
  const images = [{ id: `${'a'.repeat(64)}.png`, name: 'shot.png' }]
  const extras = { model: 'opus', effort: 'high' as const, fast: true, images }
  expect(buildSessionRequest({ ...FORM, agent: 'claude-chat', ...extras }, null).agent)
    .toEqual({ provider: 'claude-chat', permissionMode: 'default', model: 'opus', effort: 'high', fast: true, images })
  // Terminal Claude and Codex take a model but neither effort, fast mode nor images.
  expect(buildSessionRequest({ ...FORM, agent: 'claude', ...extras }, null).agent).toEqual({ provider: 'claude', model: 'opus' })
  expect(buildSessionRequest({ ...FORM, agent: 'cursor', ...extras }, null).agent).toEqual({ provider: 'cursor' })
  expect(buildSessionRequest({ ...FORM, agent: 'codex-chat', model: 'default', fast: false }, null).agent).toEqual({ provider: 'codex-chat', permissionMode: 'default' })
})

it('marks Muse full access the way the desktop does', () => {
  expect(buildSessionRequest({ ...FORM, agent: 'muse-chat', permissionMode: 'bypassPermissions' }, null).agent)
    .toEqual({ provider: 'muse-chat', permissionMode: 'bypassPermissions', fullAccess: true })
})

it('starts each chat on its remembered permission, else its own default', () => {
  expect(defaultPermission('claude-chat')).toBe('default')
  expect(defaultPermission('cursor-chat')).toBe('bypassPermissions')
  expect(defaultPermission('codex-chat', 'plan')).toBe('plan')
  expect(defaultPermission('muse-chat', 'plan')).toBe('default')
})

it('starts an empty session, and lets the daemon name one from its prompt', () => {
  expect(buildSessionRequest({ ...FORM, agent: 'none', prompt: 'ignored' }, null)).toEqual({ name: 'Companion App', cwd: FORM.directory, empty: true })
  const unnamed = { ...FORM, name: '', autoName: true, branch: '', worktreePath: previewWorktreePath(REPO, ''), prepareEnabled: false }
  expect(buildSessionRequest({ ...unnamed, agent: 'claude-chat', prompt: 'Fix it' }, REPO))
    .toEqual({ name: '', autoName: true, cwd: FORM.directory, agent: { provider: 'claude-chat', permissionMode: 'default', prompt: 'Fix it' }, worktree: { branch: '' } })
})

it('runs only a Cursor chat in Cursor cloud, without a local worktree', () => {
  const cursorCloud = { repoUrl: 'https://github.com/leo/commando', ref: 'main' }
  expect(buildSessionRequest({ ...FORM, agent: 'cursor-chat', permissionMode: 'plan', cursorCloud }, REPO))
    .toEqual({ name: 'Companion App', cwd: FORM.directory, agent: { provider: 'cursor-chat', permissionMode: 'plan', cursorCloud } })
  expect(() => buildSessionRequest({ ...FORM, agent: 'cursor-chat', permissionMode: 'default', cursorCloud }, REPO)).toThrow('supported permission mode')
  expect(buildSessionRequest({ ...FORM, agent: 'codex-chat', cursorCloud }, REPO).agent).not.toHaveProperty('cursorCloud')
})
