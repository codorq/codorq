import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Reads self-reported live-pane claims from the channel-state directory (one JSON
// file per active agent, refreshed by the presence heartbeat). Shape matches what
// pane-identity.mjs's resolvePaneIdentity expects: { agentId, workspaceId, family,
// tmuxPane, watchPid, mtime }, freshest first.
export function readChannelStateCandidates({ stateDir, familyHint, workspaceIdHint }) {
  if (!stateDir || !existsSync(stateDir)) return []

  let names
  try {
    names = readdirSync(stateDir).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }

  const family = typeof familyHint === 'string' && familyHint.trim() ? familyHint.trim() : null
  const workspace = typeof workspaceIdHint === 'string' && workspaceIdHint.trim() ? workspaceIdHint.trim() : null
  const candidates = []

  for (const name of names) {
    const path = join(stateDir, name)
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf-8'))
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const candidateAgentId = typeof parsed.agentId === 'string' && parsed.agentId.trim()
      ? parsed.agentId.trim()
      : null
    const candidateWorkspaceId = typeof parsed.workspaceId === 'string' && parsed.workspaceId.trim()
      ? parsed.workspaceId.trim()
      : null
    const candidateFamily = typeof parsed.agent === 'string' && parsed.agent.trim()
      ? parsed.agent.trim()
      : null
    const candidateTmuxPane = typeof parsed.tmuxPane === 'string' && parsed.tmuxPane.trim()
      ? parsed.tmuxPane.trim()
      : null
    if (!candidateAgentId || !candidateWorkspaceId) continue
    if (family && candidateFamily !== family) continue
    if (workspace && candidateWorkspaceId !== workspace) continue

    let mtime = 0
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      mtime = 0
    }
    candidates.push({
      agentId: candidateAgentId,
      workspaceId: candidateWorkspaceId,
      family: candidateFamily,
      tmuxPane: candidateTmuxPane,
      watchPid: parsePositiveInt(parsed.watchPid),
      mtime
    })
  }

  candidates.sort((a, b) => b.mtime - a.mtime)
  return candidates
}

function parsePositiveInt(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return Math.floor(parsed)
}
