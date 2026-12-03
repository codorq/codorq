import { readSodException, sodExceptionFor } from '../../../src/core/sod-exception.js'
import { taskIntegrationPlan } from '../../../src/core/integration-plan.js'
export type CompletionPolicy = 'git' | 'non_git' | ''
export type DeliveryGate = 'push' | 'ci' | 'deploy' | 'package'

export const DEFAULT_DELIVERY_GATES: DeliveryGate[] = ['push', 'ci']
export const DEFAULT_DELIVERY_TARGET = 'refs/heads/main'

export function completionPolicyChanges(
  currentMetadata: Record<string, unknown> | undefined,
  draft: { completionPolicy: CompletionPolicy; deliveryRequires: DeliveryGate[]; deliveryTargetRef: string }
): Partial<Record<'completionPolicy' | 'deliveryPolicy', unknown>> {
  const current = readCompletionDraft(currentMetadata)
  const policyChanged = draft.completionPolicy !== current.completionPolicy
  const requiresChanged = draft.deliveryRequires.length !== current.deliveryRequires.length ||
    draft.deliveryRequires.some((gate, index) => gate !== current.deliveryRequires[index])
  const targetRef = draft.deliveryTargetRef.trim() || DEFAULT_DELIVERY_TARGET
  const targetChanged = targetRef !== current.deliveryTargetRef
  if (!policyChanged && !requiresChanged && !targetChanged) return {}

  const changes: Partial<Record<'completionPolicy' | 'deliveryPolicy', unknown>> = {}
  if (policyChanged) changes.completionPolicy = draft.completionPolicy || null
  if (policyChanged || requiresChanged || targetChanged) {
    changes.deliveryPolicy = draft.completionPolicy === 'git'
      ? { repository: 'workspace', requires: [...draft.deliveryRequires], targetRef }
      : null
  }
  return changes
}

export function readCompletionDraft(metadata: Record<string, unknown> | undefined): {
  completionPolicy: CompletionPolicy
  deliveryRequires: DeliveryGate[]
  deliveryTargetRef: string
} {
  const policy = metadata?.completionPolicy
  const delivery = metadata?.deliveryPolicy && typeof metadata.deliveryPolicy === 'object' && !Array.isArray(metadata.deliveryPolicy)
    ? metadata.deliveryPolicy as Record<string, unknown>
    : undefined
  const requires = Array.isArray(delivery?.requires)
    ? delivery.requires.filter((gate): gate is DeliveryGate => gate === 'push' || gate === 'ci' || gate === 'deploy' || gate === 'package')
    : [...DEFAULT_DELIVERY_GATES]
  return {
    completionPolicy: policy === 'git' || policy === 'non_git' ? policy : '',
    deliveryRequires: requires,
    deliveryTargetRef: typeof delivery?.targetRef === 'string' && delivery.targetRef.trim() ? delivery.targetRef : DEFAULT_DELIVERY_TARGET
  }
}

export function taskCompletionSummary(metadata: Record<string, unknown> | undefined, status = 'ready', dependsOn: readonly string[] = [], assignedAgentId?: string | null, workspaceId?: string, blockedBy: readonly string[] = [], laneHeldByTaskId?: string): {
  destination: string; completion: string; gates: string; plan?: ReturnType<typeof taskIntegrationPlan>
} {
  const draft = readCompletionDraft(metadata)
  const exception = readSodException(metadata)
  const accepted = metadata?.acceptedCandidate as { independent?: boolean } | undefined
  const qaPass = (exception && sodExceptionFor(metadata, 'qa_in_progress', exception.agentId)) || accepted?.independent === false
    ? 'A current-round QA PASS under an explicit exception (not independent)'
    : 'An independent current-round QA PASS'

  const evidence = metadata?.evidence && typeof metadata.evidence === 'object' && !Array.isArray(metadata.evidence)
    ? metadata.evidence as Record<string, unknown>
    : undefined
  const policy = draft.completionPolicy || (typeof evidence?.commit === 'string' ? 'git' : '')
  if (policy === 'non_git') {
    return {
      destination: 'Local or non-repository result',
      completion: `${qaPass} with an accepted result for this task closes it at done.`,
      gates: 'No Git integration, push, CI, deployment, or package receipt is required.'
    }
  }
  if (policy === 'git') {
    const gates = draft.deliveryRequires.length > 0 ? draft.deliveryRequires.join(', ') : 'none beyond local integration'
    return {
      destination: 'Repository delivery',
      completion: `${qaPass} moves it to tested. The assigned developer integrates the accepted candidate into ${draft.deliveryTargetRef} on the serial lane and records delivery receipts. The lead verifies the final evidence.`,
      gates: `Required after integration: ${gates}.`,
      plan: taskIntegrationPlan({ status, metadata, dependsOn, blockedBy, laneHeldByTaskId, assignedAgentId, workspaceId })
    }
  }
  return {
    destination: 'Not selected',
    completion: 'The lead must set the destination before QA. The runtime does not guess whether a task is complete.',
    gates: typeof evidence?.commit === 'string' ? 'A Git candidate is present, so QA PASS requires an explicit Git policy or valid candidate evidence.' : 'Choose local/non-repository completion or repository delivery before QA.'
  }
}
