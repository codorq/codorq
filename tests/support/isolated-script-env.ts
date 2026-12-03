import { join } from 'node:path'

/**
 * Build a child-process environment for hook/presence/title script tests that cannot leak into
 * the test runner's real tmux server or WezTerm window/tab.
 */
export function buildIsolatedScriptEnv(
  root: string,
  overrides: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.TMUX
  delete env.TMUX_PANE
  delete env.WEZTERM_PANE
  delete env.CODORQ_AGENT_ID
  delete env.CODORQ_AGENT_MODEL
  delete env.ASSISTANT_AGENT_MODEL
  delete env.CODORQ_AGENT_WARM_START_FROM
  for (const key of Object.keys(env)) {
    if (/^CODORQ_[A-Z0-9_]+_AGENT_MODEL$/.test(key)) {
      delete env[key]
    }
  }

  env.TMUX_TMPDIR = join(root, 'no-tmux-tmp')
  env.CODORQ_SESSION_PRESENCE_TMUX = join(root, 'no-tmux')
  env.CODORQ_AGENT_TAB_TITLE_TMUX = join(root, 'no-tmux')
  env.CODORQ_AGENT_TAB_TITLE_WEZTERM = join(root, 'no-wezterm')

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}
