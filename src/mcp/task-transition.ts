import { z } from 'zod'
import type { TaskRecord } from '../core/service.js'
import { TaskUpdateConflictError } from '../core/task-update-conflict.js'
import { isSummaryTaskMetadata } from '../core/task-stage-routing.js'
import type { WorkflowPhase } from '../tasks/workflow-compatibility.js'
import type { TaskStatus } from '../tasks/status.js'

// Classification before registration: authenticated, workspace-scoped task-write. Profile
// discovery grants no authority. Reconcile the held credential inventory before its activation.
export const TASK_TRANSITION_CLASSIFICATION = 'authenticated_task_write' as const

export const TASK_TRANSITION_ACTIONS = [
  'claim_implementation', 'handoff_review', 'claim_review', 'approve_review',
  'request_changes', 'claim_qa', 'fail_qa', 'pass_qa'
] as const

export const taskTransitionInputSchema = z.object({
  taskId: z.string().min(1),
  // Existing task.updatedAt, not a new opaque revision or a guarantee against timestamp reuse.
  expectedVersion: z.string().min(1),
  action: z.enum(TASK_TRANSITION_ACTIONS)
}).strict()

export const taskTransitionTool = {
  name: 'task_transition',
  description: 'Claim or hand off an ordinary task through the existing guarded lifecycle. Requires its observed updatedAt. Claims and handoffs are separate actions. Existing evidence must already be durable; Git completion with unlinked delivery is refused.',
  inputSchema: {
    type: 'object',
    properties: {
      taskId: { type: 'string', minLength: 1 },
      expectedVersion: { type: 'string', minLength: 1, description: 'The observed task.updatedAt; a timestamp equality condition, not a monotonic revision.' },
      action: { type: 'string', enum: [...TASK_TRANSITION_ACTIONS] }
    },
    required: ['taskId', 'expectedVersion', 'action'],
    additionalProperties: false
  }
}

export class TaskTransitionRefusal extends Error {
  constructor(readonly code: string, readonly nextAction: string) {
    super(`${code}: ${nextAction}`)
    this.name = 'TaskTransitionRefusal'
  }
}

// This table translates intent only. The central writer remains the sole lifecycle/claim,
// role, SoD, findings, result, candidate, hold, dependency and delivery authority.
const ACTION_TRANSITIONS: Readonly<Record<z.infer<typeof taskTransitionInputSchema>['action'], {
  from: readonly TaskStatus[]; to: TaskStatus
}>> = Object.freeze({
  claim_implementation: { from: ['ready', 'changes_required', 'qa_failed'], to: 'in_progress' },
  handoff_review: { from: ['in_progress'], to: 'ready_for_review' },
  claim_review: { from: ['ready_for_review'], to: 'review_in_progress' },
  approve_review: { from: ['review_in_progress'], to: 'ready_for_qa' },
  request_changes: { from: ['review_in_progress'], to: 'changes_required' },
  claim_qa: { from: ['ready_for_qa'], to: 'qa_in_progress' },
  fail_qa: { from: ['qa_in_progress'], to: 'qa_failed' },
  pass_qa: { from: ['qa_in_progress'], to: 'done' }
})

export function taskTransitionTargetStatus(action: unknown): TaskStatus | null {
  return typeof action === 'string' && Object.hasOwn(ACTION_TRANSITIONS, action)
    ? ACTION_TRANSITIONS[action as keyof typeof ACTION_TRANSITIONS].to : null
}

export interface TaskTransitionDeps {
  namespace: string
  // Supplied only by the server after resolving its current transport, never by request data.
  actor: { id: string; workspaceId: string } | undefined
  getTask: (id: string) => Promise<TaskRecord | null>
  updateTask: (input: { id: string; status: TaskStatus; expectedVersion: string; actorAgentId: string }) => Promise<TaskRecord>
}

export async function transitionTask(deps: TaskTransitionDeps, rawInput: unknown) {
  const parsed = taskTransitionInputSchema.safeParse(rawInput)
  if (!parsed.success) throw new TaskTransitionRefusal('invalid_transition_input', 'Use only taskId, expectedVersion and a supported action; record evidence through its existing named tools.')
  if (!deps.actor) throw new TaskTransitionRefusal('unbound_caller', 'Restore this transport using its own trusted identity proof before claiming work.')
  const input = parsed.data
  const task = await deps.getTask(input.taskId)
  if (!task) throw new TaskTransitionRefusal('task_not_found', 'Use an existing task visible in this workspace.')
  // Never infer or repair scope from request arguments. Legacy scope-ambiguous rows stay refused.
  if (task.metadata?.workspaceId !== deps.actor.workspaceId || task.listId !== `${deps.namespace}::workspace-${deps.actor.workspaceId}`) {
    throw new TaskTransitionRefusal('task_scope_mismatch', 'Use a task in the verified transport workspace; reconcile legacy scope through the existing administrative path.')
  }
  if (task.updatedAt !== input.expectedVersion) throw new TaskUpdateConflictError(task.id)
  // Ordinary graph rows may also carry workflow projections. Use the same explicit summary
  // flags as the central actor/transition guards, not the presence of a workflow object.
  if (isSummaryTaskMetadata(task.metadata)) {
    throw new TaskTransitionRefusal('summary_transition_unsupported', 'Use the separate summary coordination workflow.')
  }
  if (input.action === 'request_changes' || input.action === 'fail_qa') {
    throw new TaskTransitionRefusal('outcome_mapping_unavailable', 'Record review findings or the failed QA result through their named tools and use the existing guarded rework path; this adapter cannot atomically bind a failure outcome reference yet.')
  }
  const mapping = ACTION_TRANSITIONS[input.action]
  if (!mapping.from.includes(task.status)) {
    throw new TaskTransitionRefusal('unsupported_transition', 'Reconcile the current task stage and choose its explicit claim or handoff action; parking, recovery, cancellation and QA addenda retain their dedicated paths.')
  }
  // Current legacy tested is not a linked-delivery completion. Do not synthesize a delivery task,
  // close Git work as done, or claim the five-phase completion invariant has been implemented.
  if (input.action === 'pass_qa' && task.metadata?.completionPolicy !== 'non_git') {
    throw new TaskTransitionRefusal('delivery_link_mapping_unavailable', 'Complete Git QA through the existing qa_result_add/task_update tested path; linked-delivery phase completion needs its separately reviewed central implementation.')
  }
  const updated = await deps.updateTask({
    id: task.id, status: mapping.to, expectedVersion: input.expectedVersion, actorAgentId: deps.actor.id
  })
  if (updated.status !== mapping.to) {
    throw new TaskTransitionRefusal('transition_resolved_by_guard', `The central guard resolved the task to ${updated.status}; reconcile that durable result before taking another action.`)
  }
  const phase: WorkflowPhase = input.action === 'claim_implementation'
    ? 'in_progress' : input.action === 'handoff_review' || input.action === 'claim_review'
      ? 'review' : input.action === 'pass_qa' ? 'done' : 'testing'
  return {
    taskId: updated.id, status: updated.status, phase, action: input.action,
    expectedVersion: updated.updatedAt,
    // A legacy status is not fabricated into a durable canonical claim record.
    claimAction: ['claim_implementation', 'claim_review', 'claim_qa'].includes(input.action)
  }
}
