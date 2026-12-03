import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PANE_IDENTITY_REASONS, resolvePaneIdentity } from './pane-identity.mjs'

const sanitize = (s) => String(s).replace(/[^a-zA-Z0-9._-]/g, '_')

export function resolveAgentId(envAgentId, agentFamily, workspaceId, sessionId, opts = {}) {
  if (envAgentId) return envAgentId
  const stateDir = opts.stateDir
    || process.env.CODORQ_CHANNEL_STATE_DIR
    || join(homedir(), '.codorq', 'channel-state')

  // The workspace identity file is family-wide, carries no session or pane, and can name an
  // expired predecessor; callers presenting a per-session identity opt out of it.
  if (workspaceId && opts.workspaceCache !== false) {
    const identityPath = join(stateDir, `${sanitize(agentFamily)}-identity-${sanitize(workspaceId)}.json`)
    try {
      const cached = JSON.parse(readFileSync(identityPath, 'utf-8'))
      if (typeof cached?.agentId === 'string' && cached.agentId.trim()) return cached.agentId.trim()
    } catch {}
  }

  if (sessionId) {
    const sessionPath = join(stateDir, `${sanitize(`${agentFamily}-${sessionId}`)}.json`)
    try {
      const cached = JSON.parse(readFileSync(sessionPath, 'utf-8'))
      if (typeof cached?.agentId === 'string' && cached.agentId.trim()) return cached.agentId.trim()
    } catch {}
  }

  return null
}

// Reconciles an env/cache-derived agent id (envAgentId — trusted for identity but NOT
// for pane ownership; a tmux pane's env can carry a prior occupant's CODORQ_AGENT_ID
// across a same-pane agent reclaim, since `tmux set-environment` never propagates into
// an already-running shell) against live channel-state self-reports for the CURRENT
// pane. A live, unambiguous occupant for this pane wins over a stale envAgentId; two
// distinct live claimants for the same pane refuse to guess and report ambiguous
// instead of asserting either identity. No live evidence for this pane at all leaves
// envAgentId unchanged (absence of evidence is not evidence of conflict).
export function reconcileAgentIdWithPaneEvidence(envAgentId, candidates, { tmuxPane } = {}) {
  if (!tmuxPane || !Array.isArray(candidates)) return { agentId: envAgentId || null, ambiguous: false }
  const paneScoped = candidates.filter((c) => c && c.tmuxPane === tmuxPane)
  if (paneScoped.length === 0) return { agentId: envAgentId || null, ambiguous: false }

  const { identity, reason } = resolvePaneIdentity(paneScoped, { tmuxPane })
  if (identity) return { agentId: identity.agentId, ambiguous: false }
  if (reason === PANE_IDENTITY_REASONS.AMBIGUOUS_SAME_PANE) return { agentId: null, ambiguous: true }
  return { agentId: envAgentId || null, ambiguous: false }
}
