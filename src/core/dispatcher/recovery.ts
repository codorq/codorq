/**
 * Stage A — stale / dead-assignment recovery (spec §3.A).
 *
 * Pure, stage-preserving recovery. When a task's pinned agent is no longer
 * retained (dead, expired, or over its heartbeat TTL), the pin is released and
 * the status demoted to the matching ready-stage so the normal eligibility and
 * scoring stages (B–E) can re-select an agent through the SoD/role gates.
 *
 * Recovery deliberately never selects a replacement itself. In particular it
 * does NOT reassign to a same-family agent the way the legacy
 * `selectDeterministicAssignmentRecoveryTarget` path in service.ts does; agent
 * selection is the dispatcher's job, not recovery's. This keeps recovery a pure
 * status/pin transform and avoids broadening it into arbitrary same-family
 * reassignment.
 */

import type { TaskStatus } from '../../tasks/status.js'

/**
 * Active working stages that carry an assigned agent and can be demoted back to
 * their ready-stage when that agent is lost. Mirrors the stage-preserving
 * assignment recovery behavior in task-stage-routing.ts.
 */
const STAGE_PRESERVING_RECOVERY: Partial<Record<TaskStatus, TaskStatus>> = {
  in_progress: 'ready',
  review_in_progress: 'ready_for_review',
  qa_in_progress: 'ready_for_qa'
}

/**
 * Map an active working status back to its ready-stage, preserving the workflow
 * stage. Any non-active status (`ready`, `ready_for_review`, `ready_for_qa`,
 * `changes_required`, `blocked`) and any terminal status (`done`, `cancelled`)
 * is returned unchanged, which makes this map idempotent: applying it to its own
 * output is a no-op.
 */
export function remapStatusForStagePreservingRecovery(status: TaskStatus): TaskStatus {
  return STAGE_PRESERVING_RECOVERY[status] ?? status
}

export interface AssignmentRecoveryInput {
  taskId: string
  status: TaskStatus
  /** Current direct-assignment pin, if any. */
  assignedAgentId?: string
  /**
   * Whether the pinned agent still retains its queue pin (live and within TTL).
   * `false` triggers recovery; `true` is a no-op.
   */
  agentRetained: boolean
}

export interface AssignmentRecoveryPlan {
  taskId: string
  /** True only when recovery actually changes the task. */
  changed: boolean
  /** Whether the direct-assignment pin should be cleared. */
  clearPin: boolean
  fromStatus: TaskStatus
  toStatus: TaskStatus
  /** The lost agent id, stamped to `metadata.assignmentRecoveredFrom` by the caller. */
  recoveredFromAgentId?: string
}

/**
 * Decide the recovery action for one task. Pure — emits a plan, performs no I/O,
 * and selects no replacement agent.
 *
 * Idempotent at the apply level: once the caller applies the plan (pin cleared,
 * status demoted), a re-run sees `assignedAgentId === undefined` and returns a
 * no-op, so `assignmentRecoveredFrom` is never double-written.
 */
export function planAssignmentRecovery(input: AssignmentRecoveryInput): AssignmentRecoveryPlan {
  const { taskId, status, assignedAgentId, agentRetained } = input

  if (agentRetained || !assignedAgentId) {
    return { taskId, changed: false, clearPin: false, fromStatus: status, toStatus: status }
  }

  const toStatus = remapStatusForStagePreservingRecovery(status)
  return {
    taskId,
    changed: true,
    clearPin: true,
    fromStatus: status,
    toStatus,
    recoveredFromAgentId: assignedAgentId
  }
}
