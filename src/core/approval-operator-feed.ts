import type { ApprovalAgentWake, ApprovalRequestRecord } from './approvals.js'
import { readStringValue } from './metadata-utils.js'

/**
 * Narrow ports required to emit approval resolution and wake-failure events
 * to the workspace operator feed.
 */
export interface ApprovalOperatorFeedPorts {
  upsertSessionAsync: (input: {
    id: string
    agent: string
    title: string
    metadata: Record<string, unknown>
  }) => Promise<void>
  addMessageAsync: (input: {
    sessionId: string
    role: 'system'
    content: string
    metadata: Record<string, unknown>
  }) => Promise<void>
  warn?: (scope: string, event: string, data?: Record<string, unknown>) => void
}

function approvalInstructionsTopic(workspaceId: string): string {
  return `workspace/${workspaceId}/instructions`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Best-effort append of an operator-feed row when an approval agent wake fails permanently.
 */
export async function recordApprovalWakeFailureForOperatorFeedAsync(
  ports: Pick<ApprovalOperatorFeedPorts, 'addMessageAsync' | 'warn'>,
  approval: ApprovalRequestRecord,
  wake: ApprovalAgentWake
): Promise<void> {
  const topic = approvalInstructionsTopic(approval.workspaceId)
  try {
    await ports.addMessageAsync({
      sessionId: topic,
      role: 'system',
      content: `Approval ${approval.status} for ${approval.agentId} was recorded, but the agent could not be woken after ${wake.attempts} attempt(s): ${wake.lastReason}. It will see the decision at its next check-in.`,
      metadata: {
        type: 'event',
        kind: 'approval_wake_failed',
        audience: 'operator',
        agentId: approval.agentId,
        approval: { id: approval.id, status: approval.status, wakeState: wake.state, wakeReason: wake.lastReason }
      }
    })
  } catch (error) {
    ports.warn?.('approvals', 'wake-failure-feed-row-failed', {
      approvalId: approval.id,
      error: errorMessage(error)
    })
  }
}

/**
 * Best-effort upsert of the instructions session and append of an operator-feed row
 * recording who resolved an approval request and how.
 */
export async function recordApprovalResolutionForOperatorFeedAsync(
  ports: ApprovalOperatorFeedPorts,
  approval: ApprovalRequestRecord
): Promise<void> {
  const topic = approvalInstructionsTopic(approval.workspaceId)
  const kind = approval.decidedByKind || 'system'
  const taskId = readStringValue(approval.metadata?.taskId)
  try {
    await ports.upsertSessionAsync({
      id: topic,
      agent: 'system',
      title: `Workspace Instructions: ${approval.workspaceId}`,
      metadata: { type: 'instructions', workspaceId: approval.workspaceId }
    })
    await ports.addMessageAsync({
      sessionId: topic,
      role: 'system',
      content: `Approval ${approval.status}: "${approval.description}" for ${approval.agentId}, decided by ${approval.decidedBy || 'unknown'} (${kind}).`,
      metadata: {
        type: 'event',
        kind: 'approval',
        audience: 'operator',
        agentId: approval.agentId,
        ...(taskId ? { taskId } : {}),
        approval: {
          id: approval.id,
          resolved: true,
          status: approval.status,
          decidedBy: approval.decidedBy,
          decidedByKind: kind
        }
      }
    })
  } catch (error) {
    ports.warn?.('approvals', 'resolution-feed-row-failed', {
      approvalId: approval.id,
      error: errorMessage(error)
    })
  }
}
