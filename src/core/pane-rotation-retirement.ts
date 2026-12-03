import type { AgentInstanceRecord } from './agents-service.js'
import type { RuntimeSessionRecord, TerminalBindingRecord } from './terminal-binding-types.js'

export interface PaneRotationRetirementEvidence {
  agent: Pick<AgentInstanceRecord, 'id' | 'workspaceId' | 'status' | 'sessionId'> | null
  binding: Pick<TerminalBindingRecord, 'id' | 'workspaceId' | 'agentId' | 'status' | 'tmuxPaneId' | 'weztermWindowId'> | null
  session: Pick<RuntimeSessionRecord, 'sessionId' | 'agentId' | 'workspaceId' | 'status' | 'primaryPaneId'> | null
  workspaceId: string
  cachedSessionId: string | null
  tmuxPane: string | null
  weztermPane: string | null
}

// A channel-state file is only a cache. It must not be allowed to expire an
// active identity unless authoritative runtime evidence still places that same
// session on the pane being replaced.
export function mayRetireRotatedPaneOccupant(input: PaneRotationRetirementEvidence): boolean {
  const { agent, binding, session, workspaceId, cachedSessionId, tmuxPane, weztermPane } = input
  if (!agent) return true
  if (agent.workspaceId !== workspaceId) return false
  if (agent.status !== 'active' && agent.status !== 'idle') return true
  if (!cachedSessionId || agent.sessionId !== cachedSessionId) return false

  const samePane = (boundTmux?: string, boundWezterm?: string): boolean =>
    Boolean((tmuxPane && boundTmux === tmuxPane) || (!tmuxPane && weztermPane && boundWezterm === weztermPane))

  if (binding && binding.status !== 'replaced') {
    if (!samePane(binding.tmuxPaneId, binding.weztermWindowId)) return false
  }
  if (session && session.status === 'active') {
    if (session.sessionId !== cachedSessionId || !samePane(session.primaryPaneId)) return false
  }
  return Boolean(
    (binding && binding.status !== 'replaced' && samePane(binding.tmuxPaneId, binding.weztermWindowId)) ||
    (session && session.status === 'active' && samePane(session.primaryPaneId))
  )
}
