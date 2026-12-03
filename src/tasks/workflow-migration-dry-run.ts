import { z } from 'zod'
import { TaskStatusSchema, type TaskStatus } from './status.js'
import { translateLegacyStatus, type LegacyOutcomeEvidence, type WorkflowPhase, type WorkflowTranslation } from './workflow-compatibility.js'

const workflowPhaseSchema = z.enum(['ready', 'in_progress', 'review', 'testing', 'done'])
const outcomeEvidenceSchema = z.object({
  reviewFindingIds: z.array(z.string()).optional(),
  qaResultIds: z.array(z.string()).optional(),
  reviewOutcome: z.enum(['changes_required', 'approved']).optional(),
  qaOutcome: z.enum(['failed', 'passed']).optional(),
  candidateId: z.string().optional(),
  deliveryTaskId: z.string().optional(),
  deliveryReceiptIds: z.array(z.string()).optional(),
  cancellationReason: z.string().optional()
})
type WorkflowLane = 'implementation' | 'reviewer' | 'qa' | 'terminal'

export interface WorkflowMigrationSnapshot {
  sourceId: string
  sourceVersion: string
  tasks: readonly {
    id: string
    status: TaskStatus
    blockedPhase?: WorkflowPhase
    blockedReason?: string
    wait?: { reason: string; owner?: string; referenceId?: string; nextAction?: string; since?: string }
    claim?: { agentId: string; actorSessionId?: string; claimedAt?: string; leaseUntil?: string }
    activeSessionId?: string
    terminalBindingId?: string
    /** Captured from the source runtime queue calculation, including its owning policy gates. */
    queueContext?: { role: 'implementation' | 'reviewer' | 'qa'; dispatchable: boolean }
    queue?: string | null
    currentMapping?: { phase: string | null; claim?: unknown; claimRecovery?: string; wait?: unknown; deliveryTaskId?: string | null }
    outcomeEvidence?: LegacyOutcomeEvidence
  }[]
}

export const WorkflowMigrationSnapshotSchema = z.object({
  sourceId: z.string().min(1),
  sourceVersion: z.string().min(1),
  tasks: z.array(z.object({
    id: z.string().min(1),
    status: TaskStatusSchema,
    blockedPhase: workflowPhaseSchema.optional(),
    blockedReason: z.string().optional(),
    wait: z.object({ reason: z.string().min(1), owner: z.string().optional(), referenceId: z.string().optional(), nextAction: z.string().optional(), since: z.string().optional() }).optional(),
    claim: z.object({ agentId: z.string().min(1), actorSessionId: z.string().optional(), claimedAt: z.string().optional(), leaseUntil: z.string().optional() }).strict().optional(),
    activeSessionId: z.string().optional(),
    terminalBindingId: z.string().optional(),
    queueContext: z.object({ role: z.enum(['implementation', 'reviewer', 'qa']), dispatchable: z.boolean() }).optional(),
    queue: z.string().nullable().optional(),
    currentMapping: z.object({ phase: z.string().nullable(), claim: z.unknown().optional(), claimRecovery: z.string().optional(), wait: z.unknown().optional(), deliveryTaskId: z.string().nullable().optional() }).optional(),
    outcomeEvidence: outcomeEvidenceSchema.optional()
  }))
})

export interface WorkflowMigrationDryRun {
  mode: 'read_only_dry_run'
  source: { id: string; version: string }
  rows: Array<{
    id: string
    currentStatus: TaskStatus
    currentQueue: string | null
    proposed: WorkflowTranslation
    phaseLane: WorkflowLane | null
    proposedQueue: string | null
    queueEligibility: 'eligible' | 'waiting' | 'claimed' | 'active' | 'planning' | 'terminal' | 'ambiguous' | 'recovery_required' | 'blocked' | 'unknown'
    ambiguity: string | null
    mappingChanged: boolean | null
    queueChanged: boolean | null
  }>
  ambiguities: Array<{ id: string; reason: string }>
  differences: { mapping: number; queue: number; mappingNotCompared: number; queueNotCompared: number }
}

/** Deterministic planning over supplied snapshots; it performs no database or filesystem access. */
export function buildWorkflowMigrationDryRun(snapshot: WorkflowMigrationSnapshot): WorkflowMigrationDryRun {
  const rows = [...snapshot.tasks]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(task => {
      const proposed = translateLegacyStatus(task.status, {
        blockedPhase: task.blockedPhase,
        blockedReason: task.blockedReason,
        wait: task.wait,
        claim: task.claim,
        activeSessionId: task.activeSessionId,
        terminalBindingId: task.terminalBindingId,
        outcomeEvidence: task.outcomeEvidence
      })
      const phaseLane: WorkflowLane | null = task.status === 'cancelled' || proposed.phase === 'done' ? 'terminal'
        : proposed.phase === 'ready' || proposed.phase === 'in_progress' ? 'implementation'
        : proposed.phase === 'review' ? 'reviewer'
          : proposed.phase === 'testing' ? 'qa'
            : null
      const roleForStatus = task.status === 'ready' || task.status === 'changes_required' || task.status === 'qa_failed' ? 'implementation'
        : task.status === 'ready_for_review' ? 'reviewer'
          : task.status === 'ready_for_qa' ? 'qa' : null
      let queueEligibility: WorkflowMigrationDryRun['rows'][number]['queueEligibility']
      let proposedQueue: string | null = null
      if (proposed.ambiguity) queueEligibility = proposed.claimRecovery === 'explicit_successor_recovery_required' ? 'recovery_required' : 'ambiguous'
      else if (task.status === 'cancelled' || proposed.phase === 'done') queueEligibility = 'terminal'
      else if (proposed.wait) queueEligibility = 'waiting'
      else if (proposed.claim) queueEligibility = 'claimed'
      else if (task.status === 'draft') queueEligibility = 'planning'
      else if (proposed.phase === null) queueEligibility = 'ambiguous'
      else if (!roleForStatus) queueEligibility = 'active'
      else if (!task.queueContext) queueEligibility = 'unknown'
      else if (!task.queueContext.dispatchable || task.queueContext.role !== roleForStatus) queueEligibility = 'blocked'
      else {
        queueEligibility = 'eligible'
        proposedQueue = task.queueContext.role
      }
      const currentQueue = task.queue === undefined ? null : task.queue
      const current = task.currentMapping
      const mappingChanged = current
        ? proposed.ambiguity !== null || proposed.phase !== current.phase ||
          JSON.stringify(proposed.claim) !== JSON.stringify(current.claim ?? null) ||
          proposed.claimRecovery !== (current.claimRecovery ?? 'none') ||
          JSON.stringify(proposed.wait) !== JSON.stringify(current.wait ?? null) ||
          proposed.delivery.taskId !== (current.deliveryTaskId ?? null)
        : null
      return {
        id: task.id,
        currentStatus: task.status,
        currentQueue,
        proposed,
        phaseLane,
        proposedQueue,
        queueEligibility,
        ambiguity: proposed.ambiguity,
        mappingChanged,
        queueChanged: task.queue === undefined || ['unknown', 'ambiguous', 'recovery_required'].includes(queueEligibility)
          ? null : currentQueue !== proposedQueue
      }
    })
  const ambiguities = rows.flatMap(row => row.ambiguity ? [{ id: row.id, reason: row.ambiguity }] : [])
  return {
    mode: 'read_only_dry_run',
    source: { id: snapshot.sourceId, version: snapshot.sourceVersion },
    rows,
    ambiguities,
    differences: {
      mapping: rows.filter(row => row.mappingChanged === true).length,
      queue: rows.filter(row => row.queueChanged === true).length,
      mappingNotCompared: rows.filter(row => row.mappingChanged === null).length,
      queueNotCompared: rows.filter(row => row.queueChanged === null).length
    }
  }
}
