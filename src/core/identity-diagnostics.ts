import type { RuntimeLogger } from '../runtime/logger.js'
import { agentOperatorIdentityValues } from './scheduler-assignment.js'
import { readStringValue } from './metadata-utils.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { WorkspaceRecord } from './workspaces.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import type {
  WorkspaceIdleReportDiagnostic,
  WorkspaceMyWorkResponse,
  WorkspaceMyWorkUnavailableResponse
} from './workspace-view-types.js'

export interface IdentityGateDeps {
  listTerminalBindings(workspaceId: string): Promise<TerminalBindingRecord[]>
  getActiveChannelStateFiles(): Array<{ agentId: string; sessionId: string | null }>
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  runtimeLogger?: RuntimeLogger
}

export const PANE_BINDING_REQUIRED_ACTION = 'Discover current process-owned tmux pane evidence with terminal-evidence in your client tool shell. On genuinely fresh registration, pass primaryPaneId and tmuxSessionName as TOP-LEVEL agent_register arguments — agent_register binds the pane at register time, no separate session_start needed; pane coordinates placed inside metadata are ignored for binding. If already registered on the original authenticated transport, run session_start with its returned runtime sessionId and native process-owned primaryPaneId. Reconnected identities require in-pane identity-proof-mint then identity_adopt. Public pane IDs, focused panes, missing bindings and stale session errors never authorize replacement registration.'

export function buildPresenceRemediationForDispatchDiagnostic(
  agent: AgentInstanceRecord,
  agents: AgentInstanceRecord[],
  diagnostic: WorkspaceIdleReportDiagnostic
): NonNullable<WorkspaceMyWorkResponse['presenceRemediation']> {
  let requiredAction = PANE_BINDING_REQUIRED_ACTION
  if (diagnostic.reason === 'duplicate_identity') {
    const myIdentityValues = agentOperatorIdentityValues(agent)
    const duplicateAgents = agents.filter((other) => {
      if (other.id === agent.id || other.status !== 'active') return false
      const otherValues = agentOperatorIdentityValues(other)
      return [...myIdentityValues].some((value) => otherValues.has(value))
    })
    const duplicateText = duplicateAgents.length > 0
      ? duplicateAgents
          .map((other) => `${other.displayName || other.id} (${other.id})`)
          .join(', ')
      : diagnostic.details || 'the stale duplicate channel-state or terminal binding claim'
    requiredAction = `Resolve duplicate_identity before retrying workspace_my_work: inspect and retire the stale duplicate identity ${duplicateText}, or re-register this pane with a distinct operator label. Current pane evidence is already present.`
  }
  return {
    status: 'needs_rebind',
    reason: diagnostic.reason,
    details: diagnostic.details,
    message: `Agent ${agent.displayName || agent.id} is live but not dispatchable: ${diagnostic.reason}.`,
    requiredAction
  }
}

export async function evaluateStaleSelfIdentityGate(
  deps: IdentityGateDeps,
  input: {
    workspaceId: string
    agentId: string
    me: AgentInstanceRecord
    agents: AgentInstanceRecord[]
  }
): Promise<WorkspaceMyWorkUnavailableResponse | null> {
  const { workspaceId, agentId, me, agents } = input
  const myBindings = (await deps.listTerminalBindings(workspaceId))
    .filter((binding) => binding.agentId === agentId)
    .sort((left, right) => {
      if (left.status === 'live' && right.status !== 'live') return -1
      if (right.status === 'live' && left.status !== 'live') return 1
      const cmp = String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''))
      if (cmp !== 0) return cmp
      return String(right.createdAt || '').localeCompare(String(left.createdAt || ''))
    })
  const selfBinding = myBindings[0]
  const replacementAgentId = readStringValue(selfBinding?.replacedByAgentId)
  if (selfBinding?.status === 'replaced' && replacementAgentId && replacementAgentId !== agentId) {
    const channelStateFiles = deps.getActiveChannelStateFiles()
    const hasCurrentSelfPresence = channelStateFiles.some((state) =>
      state.agentId === agentId &&
      (
        !state.sessionId ||
        !me.sessionId ||
        state.sessionId === me.sessionId
      )
    )
    if (hasCurrentSelfPresence) {
      deps.runtimeLogger?.debug('memory-service', 'workspace-my-work-ignore-historical-replaced-binding', {
        agentId,
        replacementAgentId,
        hasCurrentSelfPresence
      })
    } else {
      const replacement = agents.find((agent) => agent.id === replacementAgentId)
        || await deps.getAgentInstanceByIdAsync(replacementAgentId)
      if (replacement?.workspaceId === workspaceId && replacement.status === 'active') {
        return {
          ok: false,
          workspaceId,
          agentId,
          reconnectRequired: true,
          errorCode: 'stale_self_identity',
          currentStatus: me.status,
          suggestedAgentId: replacement.id,
          message: `Agent ${agentId} has been replaced on its terminal pane by ${replacement.displayName || replacement.id} (${replacement.id}). Re-register or resume workspace_my_work with ${replacement.id}; do not continue with the stale identity.`
        }
      }
    }
  }
  return null
}

export function evaluateLeadIdentityCollisionGate(input: {
  workspaceId: string
  workspace: WorkspaceRecord
  me: AgentInstanceRecord
  agents: AgentInstanceRecord[]
  runtimeLogger?: RuntimeLogger
}): WorkspaceMyWorkUnavailableResponse | null {
  const { workspaceId, workspace, me, agents } = input
  if (!me.isLead && workspace.leadState === 'locked' && workspace.leadAgentId && workspace.leadAgentId !== me.id) {
    const leadAgent = agents.find((agent) => agent.id === workspace.leadAgentId)
    if (leadAgent) {
      const leadValues = new Set<string>([leadAgent.operatorLabel, leadAgent.displayName, leadAgent.logicalName].filter((v): v is string => Boolean(v && v.trim())))
      const myValues = [me.operatorLabel, me.displayName, me.logicalName].filter((v): v is string => Boolean(v && v.trim()))
      const collides = myValues.some((value) => leadValues.has(value))
      if (collides) {
        input.runtimeLogger?.warn('memory-service', 'workspace-my-work-identity-conflict', {
          workspaceId,
          agentId: me.id,
          leadAgentId: leadAgent.id,
          myOperatorLabel: me.operatorLabel,
          leadOperatorLabel: leadAgent.operatorLabel
        })
        return {
          ok: false,
          workspaceId,
          agentId: me.id,
          reconnectRequired: true,
          errorCode: 'identity_conflict',
          currentStatus: me.status,
          message: `Agent ${me.id} shares identity '${me.operatorLabel}' with the active lead (${leadAgent.id}). Re-register this session with a non-lead label before continuing.`
        }
      }
    }
  }
  return null
}
