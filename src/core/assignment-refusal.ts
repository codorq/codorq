import type { TaskStatus } from '../tasks/status.js'
import { isRecoverableAssignmentStatus } from './task-stage-routing.js'
import { readStringValue } from './metadata-utils.js'

/**
 * Explains, truthfully, why a requested assignment is not the one now stored.
 *
 * The previous receipt blamed a routing pin unconditionally and named `assignmentRecovery` as the
 * remedy, for every cause. That was right occasionally and wrong the rest of the time, so two
 * competent responders inferred two different false mechanisms during an incident. Worse, the real
 * reason was already computed and durably written to `routing.assignmentRejected` and simply never
 * read. This reads it, and only proposes a remedy the authenticated caller can actually perform
 * (task 0e0916d4, defect A).
 */

export type RoutingAssignmentRejection = {
  agentId?: string
  reason?: string
  stage?: string
  at?: string
}

export function readRoutingAssignmentRejection(
  metadata: Record<string, unknown> | undefined | null
): RoutingAssignmentRejection | undefined {
  const routing = metadata?.routing
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return undefined
  const rejected = (routing as Record<string, unknown>).assignmentRejected
  if (!rejected || typeof rejected !== 'object' || Array.isArray(rejected)) return undefined
  const record = rejected as Record<string, unknown>
  return {
    agentId: readStringValue(record.agentId),
    reason: readStringValue(record.reason),
    stage: readStringValue(record.stage),
    at: readStringValue(record.at)
  }
}

export type AssignmentRefusalInput = {
  requestedAgentId: string
  resultingAgentId?: string
  status: TaskStatus
  rejection?: RoutingAssignmentRejection
  actorIsLead: boolean
}

export function describeAssignmentRefusal(input: AssignmentRefusalInput): string {
  const target = input.resultingAgentId ? `"${input.resultingAgentId}"` : 'nobody'
  const head = `Requested assignedAgentId "${input.requestedAgentId}" was NOT applied; the task is assigned to ${target}.`
  const rejection = input.rejection?.agentId === input.requestedAgentId ? input.rejection : undefined
  // assignmentRecovery needs a lead actor, a status that still carries a claim, and an existing
  // top-level assignee to recover from. Offering it outside those conditions is what made the old
  // remedy unusable for the person reading it.
  const recoveryAvailable =
    input.actorIsLead &&
    isRecoverableAssignmentStatus(input.status) &&
    Boolean(input.resultingAgentId)

  if (rejection?.reason === 'sod_violation') {
    const where = rejection.stage ? ` at the ${rejection.stage} stage` : ''
    const when = rejection.at ? ` (recorded ${rejection.at})` : ''
    return `${head} Separation of duties rejected that agent${where}${when}: it already acted in a conflicting role on this task. ` +
      'Assign an independent agent; assignmentRecovery does not bypass it and routine assignment is not authorization. A verified operator or active workspace lead can deliberately authorize this named actor, queued stage and candidate with metadata.routing.sodException = { authorize: true, stage, agentId, reason }. ' +
      'The durable reason is metadata.routing.assignmentRejected.'
  }

  if (rejection?.reason) {
    const where = rejection.stage ? ` at the ${rejection.stage} stage` : ''
    const when = rejection.at ? ` (recorded ${rejection.at})` : ''
    return `${head} Routing rejected that agent${where}${when} with reason "${rejection.reason}", recorded in metadata.routing.assignmentRejected. ` +
      (recoveryAvailable
        ? 'As lead you can force the assignment with assignmentRecovery on this task.'
        : 'Resolve that reason, or ask the workspace lead to reassign.')
  }

  if (input.resultingAgentId) {
    return `${head} The ${input.status} stage router chose the stored assignee instead. ` +
      (recoveryAvailable
        ? 'As lead you can force the assignment with assignmentRecovery on this task.'
        : 'Ask the workspace lead to reassign; assignmentRecovery requires a lead actor.')
  }

  return `${head} No assignment resulted from this write. ` +
    (isRecoverableAssignmentStatus(input.status)
      ? 'Set the assignment together with the status transition that owns this stage, or ask the workspace lead to route it.'
      : `The ${input.status} stage assigns from its own routing rules, so set the assignment on the transition into a stage that carries a claim.`)
}
