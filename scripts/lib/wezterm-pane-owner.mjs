import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Direct WezTerm titles need a live physical endpoint and a process-backed claim.
// Read all workspaces/families: inherited writer hints must not hide another owner.
export function resolveWeztermPaneOwner({ paneId, stateDir, weztermBin, psBin, spawnSync, isProcessAlive }) {
  try {
    if (!paneId || !/^\d+$/.test(paneId) || !existsSync(stateDir)) return null
    const result = spawnSync(weztermBin, ['cli', 'list', '--format', 'json'], { encoding: 'utf-8', timeout: 2000 })
    if (result?.status !== 0) return null
    const panes = JSON.parse(result.stdout)
    if (!Array.isArray(panes)) return null
    const matches = panes.filter((pane) => String(pane?.pane_id) === paneId)
    if (matches.length !== 1 || typeof matches[0].tty_name !== 'string' || !matches[0].tty_name.trim()) return null
    const tty = normalizeTty(matches[0].tty_name)
    if (!tty || tty === '?' || tty === '??') return null
    const owners = new Map()
    for (const name of readdirSync(stateDir).filter((name) => name.endsWith('.json'))) {
      const claim = JSON.parse(readFileSync(join(stateDir, name), 'utf-8'))
      if (String(claim?.weztermPane) !== paneId) continue
      const pid = Number(claim.watchPid)
      if (!Number.isSafeInteger(pid) || pid <= 0 || !isProcessAlive(pid)) continue
      // A tmux host tab is shared, and is not a direct agent-owned WezTerm pane.
      if (claim.tmuxPane) return null
      const process = spawnSync(psBin, ['-p', String(pid), '-o', 'tty='], { encoding: 'utf-8', timeout: 2000 })
      if (process?.status !== 0 || !String(process.stdout || '').trim()) return null
      if (normalizeTty(process.stdout) !== tty) continue
      if (typeof claim.agentId !== 'string' || !claim.agentId.trim() || typeof claim.workspaceId !== 'string' || !claim.workspaceId.trim()) return null
      owners.set(`${claim.workspaceId}\n${claim.agentId}`, { agentId: claim.agentId, workspaceId: claim.workspaceId })
    }
    return owners.size === 1 ? [...owners.values()][0] : null
  } catch {
    return null
  }
}

function normalizeTty(value) {
  return String(value).trim().replace(/^\/dev\//, '')
}
