import { describe, expect, it } from 'vitest'
import { chatImageArg, chatLaunchPermission, chatPermissionModes, parseChatImageArg, sanitizeBranchName, sessionAgentArgv } from './tmux-create.js'

describe('interactive agent arguments', () => {
  it.each([['claude', 'claude'], ['codex', 'codex'], ['opencode', 'opencode'], ['cursor', 'agent']] as const)('maps %s to its actual CLI', (provider, command) => {
    expect(sessionAgentArgv({ provider })).toEqual([command])
  })
  it.each(['update', 'install', 'mcp', 'login', 'auth', 'exec', '--force'])('keeps the collision prompt %j out of all providers command parsers', (prompt) => {
    const claude = sessionAgentArgv({ provider: 'claude', prompt })
    // Exact matcher extracted and safely evaluated from installed Claude 2.1.292.
    const commands = ['update', 'upgrade', 'install', 'mcp', 'auth', 'doctor']
    const findClaudeCommand = (operand: string) => commands.find((name) => name === operand)
    expect(claude.slice(1)).toEqual(['--', ` ${prompt}`])
    expect(findClaudeCommand(claude[2])).toBeUndefined()
    expect(claude[2].trimStart()).toBe(prompt)
    expect(sessionAgentArgv({ provider: 'codex', prompt })).toEqual(['codex', '--', prompt])
    expect(sessionAgentArgv({ provider: 'cursor', prompt })).toEqual(['agent', 'agent', '--', prompt])
    expect(sessionAgentArgv({ provider: 'opencode', prompt })).toEqual(['opencode', `--prompt=${prompt}`])
  })
  it('treats command-like and flag-like prompts as literal data and preserves newlines', () => {
    expect(sessionAgentArgv({ provider: 'cursor', prompt: 'login' })).toEqual(['agent', 'agent', '--', 'login'])
    expect(sessionAgentArgv({ provider: 'cursor', prompt: '--force\nsecond line' })).toEqual(['agent', 'agent', '--', '--force\nsecond line'])
    expect(sessionAgentArgv({ provider: 'claude', prompt: 'Fix' })).toEqual(['claude', '--', ' Fix'])
    expect(sessionAgentArgv({ provider: 'codex', prompt: 'Fix' })).toEqual(['codex', '--', 'Fix'])
    expect(sessionAgentArgv({ provider: 'opencode', prompt: 'Fix' })).toEqual(['opencode', '--prompt=Fix'])
  })
  it('starts terminal Claude and Codex on a chosen model, with or without a prompt', () => {
    expect(sessionAgentArgv({ provider: 'claude', model: 'sonnet' })).toEqual(['claude', '--model', 'sonnet'])
    expect(sessionAgentArgv({ provider: 'claude', model: 'sonnet', prompt: 'Fix' })).toEqual(['claude', '--model', 'sonnet', '--', ' Fix'])
    expect(sessionAgentArgv({ provider: 'codex', model: 'gpt-6.1-sol', prompt: 'Fix' })).toEqual(['codex', '--model', 'gpt-6.1-sol', '--', 'Fix'])
  })
  it('starts a chat in fast mode only when asked', () => {
    expect(sessionAgentArgv({ provider: 'claude-chat', model: 'opus', fast: true })).toEqual(['commando-agent', 'claude', '--model', 'opus', '--fast', '--permission-mode', 'default'])
    expect(sessionAgentArgv({ provider: 'codex-chat' })).not.toContain('--fast')
  })
  it('round-trips image ids and names through --image, splitting at the first colon', () => {
    const id = `${'c'.repeat(64)}.png`
    expect(parseChatImageArg(chatImageArg({ id, name: 'a: b.png' }))).toEqual({ id, name: 'a: b.png' })
    expect(parseChatImageArg(chatImageArg({ id }))).toEqual({ id })
    expect(sessionAgentArgv({ provider: 'codex-chat', images: [{ id }], prompt: '' })).toEqual(['commando-agent', 'codex', '--permission-mode', 'default', '--image', id])
  })
})

describe('sanitizeBranchName', () => {
  it('lowercases and joins words with dashes', () => {
    expect(sanitizeBranchName('Bot admission click cooldown')).toBe('bot-admission-click-cooldown')
  })

  it('turns slashes, ampersands and plus signs into dashes and collapses runs', () => {
    expect(sanitizeBranchName('Sam / U Fit updates')).toBe('sam-u-fit-updates')
    expect(sanitizeBranchName('Seeded Demo & Doc Generation')).toBe('seeded-demo-doc-generation')
    expect(sanitizeBranchName('leo+help-kit-p1')).toBe('leo-help-kit-p1')
  })

  it('keeps dots, digits and existing dashes', () => {
    expect(sanitizeBranchName('vv-verify686')).toBe('vv-verify686')
    expect(sanitizeBranchName('release 1.2.3')).toBe('release-1.2.3')
  })

  it('drops characters git refs cannot contain and trims leading or trailing separators', () => {
    expect(sanitizeBranchName('  ~^:?*[fix] "quotes"  ')).toBe('fix-quotes')
    expect(sanitizeBranchName('---dashes---')).toBe('dashes')
    expect(sanitizeBranchName('.hidden.')).toBe('hidden')
  })

  it('never produces a double dot or a .lock suffix', () => {
    expect(sanitizeBranchName('a..b')).toBe('a.b')
    expect(sanitizeBranchName('index.lock')).toBe('index')
  })

  it('caps the result at 64 characters without a trailing dash', () => {
    const long = 'word '.repeat(30)
    const result = sanitizeBranchName(long)
    expect(result.length).toBeLessThanOrEqual(64)
    expect(result.endsWith('-')).toBe(false)
  })

  it('returns an empty string when nothing survives', () => {
    expect(sanitizeBranchName('???')).toBe('')
    expect(sanitizeBranchName('')).toBe('')
  })
})

describe('defaultWorktreePath', () => {
  it('places the worktree in a sibling <repo>-worktrees folder next to the main checkout', async () => {
    const { defaultWorktreePath } = await import('./tmux-create.js')
    expect(defaultWorktreePath('/Users/leo/dev/gizmo/Save-All', 'bot-rematch-flow'))
      .toBe('/Users/leo/dev/gizmo/Save-All-worktrees/bot-rematch-flow')
  })

  it('tolerates a trailing slash on the main checkout', async () => {
    const { defaultWorktreePath } = await import('./tmux-create.js')
    expect(defaultWorktreePath('/Users/leo/vivifit/', 'chat-video')).toBe('/Users/leo/vivifit-worktrees/chat-video')
  })

  it('keeps the <repo>-worktrees folder under a configured root instead of beside the checkout', async () => {
    const { defaultWorktreePath } = await import('./tmux-create.js')
    expect(defaultWorktreePath('/Users/leo/dev/gizmo/Save-All', 'bot-rematch-flow', '/Volumes/Dev/worktrees'))
      .toBe('/Volumes/Dev/worktrees/Save-All-worktrees/bot-rematch-flow')
    expect(defaultWorktreePath('/Users/leo/vivifit/', 'fix/chat-video', '/Volumes/Dev/worktrees/'))
      .toBe('/Volumes/Dev/worktrees/vivifit-worktrees/fix/chat-video')
  })
})

describe('chat launch arguments', () => {
  it('passes a stashed plan folder before the prompt, which the host reads to the end', () => {
    const dir = `/home/me/.commando/chat-plans/${'e'.repeat(32)}`
    expect(sessionAgentArgv({ provider: 'claude-chat', permissionMode: 'acceptEdits', readableDir: dir, prompt: 'PLEASE IMPLEMENT --now' })).toEqual([
      'commando-agent', 'claude', '--permission-mode', 'acceptEdits', '--readable-dir', dir, '--prompt', 'PLEASE IMPLEMENT --now',
    ])
  })
})

describe('Codex chat launch', () => {
  it('launches the host with Codex and literal prompt text, without Claude flags', () => {
    expect(sessionAgentArgv({ provider: 'codex-chat', permissionMode: 'plan', prompt: '--model malicious\nhello' }))
      .toEqual(['commando-agent', 'codex', '--permission-mode', 'plan', '--prompt', '--model malicious\nhello'])
    expect(sessionAgentArgv({ provider: 'codex-chat', configDir: '/unused/.claude', readableDir: '/unused' }))
      .toEqual(['commando-agent', 'codex', '--permission-mode', 'default'])
  })
})

describe('Muse chat launch', () => {
  it('launches the host with Muse, its resume target and literal prompt text', () => {
    expect(sessionAgentArgv({ provider: 'muse-chat', permissionMode: 'bypassPermissions', fullAccess: true, resume: '01a14dc2-082e-7781-9892-8b5bc1fea332', prompt: 'hi' }))
      .toEqual(['commando-agent', 'muse', '--permission-mode', 'bypassPermissions', '--yolo', '--resume', '01a14dc2-082e-7781-9892-8b5bc1fea332', '--prompt', 'hi'])
    expect(sessionAgentArgv({ provider: 'muse-chat', permissionMode: 'acceptEdits' })).toEqual(['commando-agent', 'muse', '--permission-mode', 'acceptEdits'])
    // A bare bypassPermissions, as older clients send it, keeps the sandbox.
    expect(sessionAgentArgv({ provider: 'muse-chat', permissionMode: 'bypassPermissions' })).toEqual(['commando-agent', 'muse', '--permission-mode', 'bypassPermissions'])
    expect(chatLaunchPermission('muse-chat', 'bypassPermissions')).toEqual({ permissionMode: 'bypassPermissions', fullAccess: true })
    expect(chatLaunchPermission('codex-chat', 'bypassPermissions')).toEqual({ permissionMode: 'bypassPermissions' })
    expect(chatPermissionModes('muse-chat').map((mode) => mode.value)).toEqual(['default', 'acceptEdits', 'bypassPermissions'])
  })
})

describe('Cursor chat launch arguments', () => {
  it('defaults to full access and forwards readableDir before --prompt while ignoring configDir', () => {
    const dir = `/home/me/.commando/chat-plans/${'e'.repeat(32)}`
    expect(sessionAgentArgv({ provider: 'cursor-chat', configDir: '/unused' }))
      .toEqual(['commando-agent', 'cursor', '--permission-mode', 'bypassPermissions'])
    expect(sessionAgentArgv({ provider: 'cursor-chat', configDir: '/unused', readableDir: dir, prompt: 'PLEASE IMPLEMENT --now' }))
      .toEqual(['commando-agent', 'cursor', '--permission-mode', 'bypassPermissions', '--readable-dir', dir, '--prompt', 'PLEASE IMPLEMENT --now'])
  })
  it('places resume before arbitrary prompt data', () => {
    expect(sessionAgentArgv({ provider: 'cursor-chat', permissionMode: 'auto', resume: 'agent-12345678-0000', prompt: '--model injected\nhello' }))
      .toEqual(['commando-agent', 'cursor', '--permission-mode', 'auto', '--resume', 'agent-12345678-0000', '--prompt', '--model injected\nhello'])
  })
  it('emits cloud flags before --resume and --prompt only for cursor-chat', () => {
    expect(sessionAgentArgv({
      provider: 'cursor-chat',
      cloud: { repo: 'acme/widget', ref: 'main', autoCreatePr: true },
      resume: 'bc-12345678-0000',
      prompt: '--cloud-repo injected',
    })).toEqual([
      'commando-agent', 'cursor', '--permission-mode', 'bypassPermissions',
      '--cloud', '--cloud-repo', 'acme/widget', '--cloud-ref', 'main', '--auto-create-pr',
      '--resume', 'bc-12345678-0000', '--prompt', '--cloud-repo injected',
    ])
    expect(sessionAgentArgv({ provider: 'cursor-chat', cloud: {} }))
      .toEqual(['commando-agent', 'cursor', '--permission-mode', 'bypassPermissions', '--cloud'])
    expect(sessionAgentArgv({ provider: 'claude-chat', cloud: { autoCreatePr: true } }))
      .toEqual(['commando-agent', 'claude', '--permission-mode', 'default'])
  })
  it('validates cloud repo and ref strings', async () => {
    const { isValidCloudRepo, isValidCloudRef } = await import('./tmux-create.js')
    for (const valid of ['acme/widget', 'https://github.com/acme/widget.git', 'ssh://git@github.com/acme/widget.git', 'git@github.com:acme/widget.git']) {
      expect(isValidCloudRepo(valid)).toBe(true)
    }
    for (const bad of ['', 'acme', '../evil', 'acme/..', '-flag/repo', 'javascript:alert(1)', 'file:///etc/passwd', 'https://github.com/acme/repo\nfoo', 'https://github.com/acme/repo bad', `https://github.com/${'a'.repeat(512)}`]) {
      expect(isValidCloudRepo(bad)).toBe(false)
    }
    for (const valid of ['main', 'feature/cloud-agents', 'release-1.2.3', 'v1.0.0+build']) {
      expect(isValidCloudRef(valid)).toBe(true)
    }
    for (const bad of ['', '-flag', '/leading', 'trailing/', 'a..b', 'a//b', 'a@{0}', 'branch.lock', 'bad branch', 'bad\nbranch', 'a'.repeat(257)]) {
      expect(isValidCloudRef(bad)).toBe(false)
    }
  })
})


it('launches DeepSeek without inheriting Claude profile or readable-directory flags', () => {
  expect(sessionAgentArgv({ provider: 'deepseek-chat', configDir: '/unused', readableDir: '/unused', permissionMode: 'plan', resume: 'session-1234', prompt: 'hello' }))
    .toEqual(['commando-agent', 'deepseek', '--permission-mode', 'plan', '--resume', 'session-1234', '--prompt', 'hello'])
})
