// Classifies a refused task write (task 36c01e9f). Every refusal is recorded, because nothing was
// changed and the audit trail must say so, but most refusals are an agent using a tool wrongly and
// fixing it on the next call: an invalid transition, a missing field, a runtime-owned key, the wrong
// completion stage. Those belong to the agent and its lead, not to the operator's action feed.
//
// Integrity refusals stay visible to the operator: an agent trying to act outside its authority
// (separation of duties, roles, lead-only decisions) or under an identity that does not match.

export type WorkflowRefusalClass = 'integrity' | 'recoverable'

export interface WorkflowRefusal {
  class: WorkflowRefusalClass
  // A refused write never changes the task; recorded so a reader never has to infer it.
  mutated: false
}

const RECOVERABLE_PATTERNS: readonly RegExp[] = [
  /metadata\.[a-zA-Z]+ is written by the runtime, not by task_update/i,
  /Git-delivered work moves to tested on QA PASS/i,
  /Invalid task status transition:/i,
  /cannot move to ready without (testPlan|acceptanceCriteria)/i
]

const INTEGRITY_PATTERNS: readonly RegExp[] = [
  // Separation of duties.
  /cannot review (their own|integration task)/i,
  /cannot perform QA on (their own|integration task)/i,
  /cannot self-(approve|QA)/i,
  /ran QA on task .* cannot review/i,
  /reviewed the version of task .* cannot review/i,
  /predecessor .* (authored|reviewed)/i,
  // Roles and lead-only authority.
  /does not satisfy requiredRoles/i,
  /requires '[a-z_]+' or 'lead' role/i,
  /the lead owns the final done/i,
  /is a lead decision; only the lead/i,
  // Identity.
  /actor agent is not active in workspace/i,
  /identity_conflict/i
]

export function classifyWorkflowRefusal(error: string): WorkflowRefusal {
  return { class: INTEGRITY_PATTERNS.some((pattern) => pattern.test(error)) || !RECOVERABLE_PATTERNS.some((pattern) => pattern.test(error)) ? 'integrity' : 'recoverable', mutated: false }
}
