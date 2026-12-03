import { spawnSync } from 'node:child_process'
import { resolveCurrentTmuxPaneEvidence } from '../../scripts/lib/current-tmux-pane.mjs'
import type { TmuxProbe } from '../terminal/manual-tmux-binding.js'

// Discovery only. Never treats a focused pane, public id or inherited hint as ownership.
export function resolveTerminalEvidence(runtime: {
  env: NodeJS.ProcessEnv
  pid: number
  ppid: number
  probe: TmuxProbe
} = { env: process.env, pid: process.pid, ppid: process.ppid, probe: spawnSync as TmuxProbe }) {
  const verified = resolveCurrentTmuxPaneEvidence({
    // No environment fallback: a restored or shared tool process can inherit foreign hints.
    env: {}, pid: runtime.pid, ppid: runtime.ppid, allowMissingTmuxEnv: true,
    spawnSync: (command, args, options) => {
      try { return runtime.probe(command, args, { encoding: 'utf-8', timeout: options?.timeout }) }
      catch { return { status: 1, stdout: '' } }
    }
  })
  if (!verified.paneId || verified.reason || !/^%\d+$/.test(verified.paneId)) {
    return { ok: false as const, reason: verified.reason || 'no_owned_pane' }
  }
  return {
    ok: true as const,
    primaryPaneId: verified.paneId,
    source: 'process-ancestry' as const,
    note: 'Read-only ownership discovery, not transport authority. Use on the original registration transport. Reconnects require identity-proof-mint and identity_adopt; no replacement registration.'
  }
}
