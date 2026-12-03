// Literal canonical record presentation, with liveness supplied by the scoped
// credential reader. Legacy agents-service readers and native guards are unchanged.
import type { AgentInstanceRecord, AgentInstanceRow } from '../agents-service.js'
import { agentEndState } from '../agent-end-state.js'
import { AGENT_ROLES, type AgentRole } from '../../agents.js'
import { resolveOperatorCallsign } from '../callsign.js'
import { readStringValue, parseJsonObject } from '../metadata-utils.js'

function parseJsonArray(input: string | null): unknown[] {
  if (!input) return []
  try {
    const parsed = JSON.parse(input)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function presentCredentialAgentRecord(row: AgentInstanceRow, liveness: Pick<AgentInstanceRecord, 'isLive' | 'livenessSignal'>): AgentInstanceRecord {
  const parsedRoles = parseJsonArray(row.roleJson)
  const roles = parsedRoles
    .filter((value): value is string => typeof value === 'string' && AGENT_ROLES.includes(value as AgentRole))
    .map((value) => value as AgentRole)
  const metadata = parseJsonObject(row.metadataJson)
  const model = row.model || (typeof metadata?.model === 'string' ? metadata.model : undefined)
  const worktreePath = typeof metadata?.worktreePath === 'string' ? metadata.worktreePath : undefined
  const { isLive, livenessSignal } = liveness
  // Authority, decided deliberately (task 432158ef, finding 6282c7ed) because two live captures
  // read these as contradicting each other when they are in fact different things:
  //   operatorLabel / displayName -> ALWAYS the callsign ('cx-codorq-alpha'). Operator-facing.
  //   logicalName                 -> ALWAYS the logical id ('codex-codorq-695'). Internal.
  // They cannot disagree about which agent they describe: operatorLabel is DERIVED from
  // logicalName just below, not resolved independently. The record deliberately surfaces the
  // callsign as `displayName` even though the display_name COLUMN stores the logical form, so any
  // reader that goes to the column or to metadata.displayName instead of the record gets the
  // internal shape - that is the one way the raw id can still reach a human, and it is what the
  // reported "divergence" actually was.
  const logicalName = readStringValue(metadata?.logicalDisplayName) || row.displayName
  const operatorLabel = resolveOperatorCallsign({
    family: row.family,
    workspaceId: row.workspaceId,
    logicalName,
    metadata
  })
  return {
    id: row.id,
    agentInstanceId: row.id,
    workspaceId: row.workspaceId,
    family: row.family,
    displayName: operatorLabel,
    logicalName,
    operatorLabel,
    roles,
    sessionId: row.sessionId || undefined,
    isLead: row.isLead === 1 || (row.isLead as unknown) === true,
    isLive,
    livenessSignal,
    leadState: row.leadState || undefined,
    status: row.status,
    registeredAt: row.registeredAt,
    lastHeartbeatAt: row.sessionUpdatedAt || row.agentUpdatedAt || undefined,
    expiresAt: row.expiresAt || undefined,
    exitReason: row.exit_reason || undefined,
    endState: agentEndState({ status: row.status, exitReason: row.exit_reason }),
    metadata,
    model: model || undefined,
    worktreePath
  }
}

