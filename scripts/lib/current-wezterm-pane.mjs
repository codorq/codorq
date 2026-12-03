import { readlinkSync as fsReadlinkSync } from 'node:fs'

// Resolve the outer WezTerm pane that owns the current process.
//
// WEZTERM_PANE is only a hint under tmux: verify its tty belongs to a client
// attached to the process-owned session. Never target an inherited foreign pane.
// Outside tmux it remains the direct terminal signal. When tmux was started
// before the shell, that variable may be
// absent; in that case match the tmux client's tty (or, outside tmux, the
// process tty) against `wezterm cli list` rather than retitling whichever tab
// happens to be focused.

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   weztermBin?: string,
 *   tmuxBin?: string,
 *   tmuxPane?: string | null,
 *   spawnSync?: (command: string, args: string[], options?: Record<string, unknown>) => { status?: number | null, stdout?: string },
 *   ttyPath?: string | null,
 *   readlinkSync?: (path: string) => string
 * }} [options]
 * @returns {{ paneId: string, tmuxSessionId: string } | null}
 */
export function resolveCurrentWeztermPaneTarget({
  env = process.env,
  weztermBin = 'wezterm',
  tmuxBin = 'tmux',
  tmuxPane,
  spawnSync,
  ttyPath,
  readlinkSync = fsReadlinkSync
} = {}) {
  const explicit = readNonEmpty(env.WEZTERM_PANE)
  if (explicit && !tmuxPane) return { paneId: explicit, tmuxSessionId: '' }
  if (typeof spawnSync !== 'function') return null

  const session = tmuxPane ? resolveTmuxClientTtys({ tmuxBin, tmuxPane, spawnSync }) : null
  const currentTty = tmuxPane ? '' : readNonEmpty(ttyPath) || readCurrentTty({ env, readlinkSync })
  if (tmuxPane ? !session?.clientTtys.length : !currentTty) return null

  const result = spawnSync(
    weztermBin,
    ['cli', 'list', '--format', 'json'],
    { encoding: 'utf-8', timeout: 2000 }
  )
  if ((result?.status ?? 1) !== 0) return null

  let panes
  try {
    panes = JSON.parse(String(result.stdout || ''))
  } catch {
    return null
  }
  if (!Array.isArray(panes)) return null

  const matches = panes.filter((pane) => {
    if (!pane || typeof pane !== 'object') return false
    const tty = readNonEmpty(pane.tty_name)
    return session ? session.clientTtys.includes(tty) : tty === currentTty
  }).filter((pane) => typeof pane.pane_id === 'number' || typeof pane.pane_id === 'string')
  const target = matches.find((pane) => String(pane.pane_id) === explicit) ||
    (matches.length === 1 ? matches[0] : null)
  return target ? { paneId: String(target.pane_id), tmuxSessionId: session?.id || '' } : null
}

/** @param {Parameters<typeof resolveCurrentWeztermPaneTarget>[0]} [options] */
export function resolveCurrentWeztermPane(options) {
  return resolveCurrentWeztermPaneTarget(options)?.paneId || ''
}

function resolveTmuxClientTtys({ tmuxBin, tmuxPane, spawnSync }) {
  const pane = readNonEmpty(tmuxPane)
  if (!pane) return null
  const session = spawnSync(tmuxBin, ['display-message', '-t', pane, '-p', '#{session_id}'], { encoding: 'utf-8', timeout: 2000 })
  const id = readNonEmpty(session?.stdout)
  if (session?.status !== 0 || !/^\$\d+$/.test(id)) return null
  const result = spawnSync(tmuxBin, ['list-clients', '-t', id, '-F', '#{client_tty}'], { encoding: 'utf-8', timeout: 2000 })
  if (result?.status !== 0) return null
  return { id, clientTtys: String(result.stdout || '').split('\n').map(readNonEmpty).filter(Boolean) }
}

function readCurrentTty({ env, readlinkSync }) {
  const hinted = readNonEmpty(env.CODORQ_AGENT_TAB_TITLE_TTY)
  if (hinted) return hinted

  // Prefer stdin because it remains the shell's controlling tty even when
  // stdout is redirected by a hook.  Fall back through stdout/stderr for
  // callers that launch the helper with stdin detached.
  for (const fd of [0, 1, 2]) {
    try {
      const target = readlinkSync(`/dev/fd/${fd}`)
      if (target.startsWith('/dev/tty') || target.startsWith('/dev/pts/')) return target
    } catch {
      // The descriptor may be a pipe or unavailable in a test/daemon.
    }
  }
  return ''
}

function readNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}
