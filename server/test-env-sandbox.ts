/**
 * Agent profile paths resolve from the environment, so an inherited CLAUDE_CONFIG_DIR,
 * CODEX_HOME or COMMANDO_AGENT_HOOK_TOKEN_PATH makes a test that stubs only HOME write into
 * the developer's real profile: hook settings get rewritten to point at a temporary bridge
 * the test then deletes, and every later agent session fails the hook with MODULE_NOT_FOUND.
 * Scrubbing the variables keeps resolution on the test's own HOME.
 */
export const SANDBOXED_AGENT_PROFILE_ENV = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'CURSOR_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'COMMANDO_AGENT_HOOK_TOKEN_PATH',
  // Settings' labels, default and hidden profiles.
  'COMMANDO_AGENT_PROFILES_PATH',
  // Chat hosts and the daemon share this image folder.
  'COMMANDO_CHAT_IMAGES_DIR',
  // Set inside a Commando chat; it would replace every resume command a bridge reports.
  'COMMANDO_CHAT_RESUME',
  'COMMANDO_CHAT_RESUME_B64',
  'COMMANDO_ASIDE',
  'COMMANDO_ASIDE_PANE',
  'COMMANDO_ASIDES_DIR',
] as const

for (const name of SANDBOXED_AGENT_PROFILE_ENV) delete process.env[name]
