import type { AgentInstanceRecord } from '../core/agents-service.js'

export type RetirementSnapshot = Pick<AgentInstanceRecord,
  'id' | 'workspaceId' | 'sessionId' | 'status' | 'exitReason' | 'isLive'>

type Ports = {
  readAgent: (agentId: string) => Promise<RetirementSnapshot | null>
  unregister: (agentId: string, sessionId: RetirementSnapshot['sessionId'], status: RetirementSnapshot['status']) => Promise<boolean>
}

type Result = { kind: 'refused'; error: string } | { kind: 'attempted'; ok: boolean }

// Namespace ownership is validated by the route before calling this internal guard.
// A fresh canonical boolean is not an atomic fence on later external evidence.
export async function retireInactiveAgent(current: RetirementSnapshot, ports: Ports): Promise<Result> {
  let fresh: RetirementSnapshot | null
  try {
    fresh = await ports.readAgent(current.id)
  } catch {
    return { kind: 'refused', error: 'Current agent state is unavailable. Refresh before closing it.' }
  }
  if (!fresh || fresh.id !== current.id || fresh.workspaceId !== current.workspaceId ||
      fresh.sessionId !== current.sessionId || fresh.status !== current.status ||
      fresh.exitReason !== current.exitReason || fresh.isLive !== false ||
      (fresh.status !== 'expired' && fresh.status !== 'transport_dead')) {
    return { kind: 'refused', error: 'Agent is no longer consistently inactive. Refresh before closing it.' }
  }
  // Mutation errors retain the route's error handling; only read errors become refusals.
  return { kind: 'attempted', ok: await ports.unregister(fresh.id, fresh.sessionId, fresh.status) }
}
