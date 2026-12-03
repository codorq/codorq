import type { RoundQaResult } from './delivery-guards.js'
import { readStringValue } from './metadata-utils.js'
import type { TaskRecord } from './task-record-types.js'

/** A verified current-round PASS may wait for the lead's completion decision.
 * Never infer this from free-form activity notes, and never treat a stale or peer PASS as proof.
 */
export function isQaPassAwaitingCompletionPolicy(task: TaskRecord, result: RoundQaResult | null): boolean {
  if (task.status !== 'qa_in_progress' || !result || result.outcome !== 'pass') return false
  const metadata = task.metadata || {}
  const owner = readStringValue(metadata.assignedAgentId)
  if (!owner || owner !== result.agentId || readStringValue(metadata.completionPolicy)) return false
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown> : {}
  const implementer = readStringValue(metadata.implementerAgentId) || readStringValue(metadata.lastImplementerAgentId) || readStringValue(routing.implementationAssignedAgentId)
  const reviewer = readStringValue(metadata.lastReviewerAgentId)
  if (!implementer || !reviewer || owner === implementer || owner === reviewer) return false
  const evidence = metadata.evidence
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence) &&
      readStringValue((evidence as Record<string, unknown>).commit)) return false
  return true
}
