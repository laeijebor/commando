const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'login'])

/** tmux reports a login shell as `-zsh`; a version string is a running agent (Claude sets its title). */
export function isShellCommand(command: string | undefined): boolean {
  return Boolean(command) && SHELLS.has(command!.trim().replace(/^-/, '').split('/').pop() ?? '')
}
