import { deliveryGateShapeProblems, isCommitReference, normalizeBranchRef, readDeliveryPolicy, readReportedVerification, sameCommit, type ReportedIntegrationVerification } from './delivery-policy.js'

// A read-only projection of the existing delivery contract. The lead sets deliveryPolicy and
// semantic task dependencies before QA; the QA-accepted candidate and typed receipts determine
// which step is actionable. No second mutable plan can drift from those records.
export type IntegrationStepId = 'integrate' | 'push' | 'ci' | 'deploy' | 'package' | 'cleanup'
export type IntegrationStepState = 'recorded' | 'pending'

export interface IntegrationStep {
  id: IntegrationStepId
  state: IntegrationStepState
  receipt: string
}

export interface TaskIntegrationPlan {
  repository: string
  targetRef: string
  ownerAgentId?: string
  prerequisiteTaskIds: string[]
  blockingTaskIds: string[]
  acceptedCommit?: string
  qaResultId?: string
  steps: IntegrationStep[]
  nextStep?: IntegrationStepId
  blocker?: string
  recordedTargetCommit?: string
  verifiedTargetCommit?: string
  /** Provenance of each record whose integration was reported rather than re-read from a repository. */
  receiptReported?: ReportedIntegrationVerification
  sourceIntegrationReported?: ReportedIntegrationVerification
  retainedSource?: {
    worktreePath?: string; reason?: string; ownerAgentId?: string; nextAction?: string
    custodyMode?: string; acceptedSourceCommit?: string; observedHead?: string; observedTree?: string; observedAt?: string
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined
const same = (left: unknown, right: unknown): boolean => {
  const l = string(left)
  const r = string(right)
  return Boolean(l && r && sameCommit(l, r))
}

export function taskIntegrationPlan(task: {
  status: string
  metadata?: Record<string, unknown>
  dependsOn?: readonly string[]
  blockedBy?: readonly string[]
  laneHeldByTaskId?: string
  assignedAgentId?: string | null
  workspaceId?: string
}): TaskIntegrationPlan | undefined {
  const metadata = task.metadata
  if (metadata?.completionPolicy === 'non_git') return undefined
  const evidence = record(metadata?.evidence)
  if (metadata?.completionPolicy !== 'git' && !string(evidence.commit)) return undefined

  const policy = readDeliveryPolicy(metadata)
  const requires = [...policy.requires]
  const targetRef = policy.targetRef
  const accepted = record(metadata?.acceptedCandidate)
  const acceptedCommit = same(accepted.commit, evidence.commit) ? string(accepted.commit) : undefined
  const qaResultId = acceptedCommit ? string(accepted.qaResultId) : undefined
  const receipt = record(metadata?.deliveryReceipt)
  const cleanup = record(receipt.cleanup)
  const candidate = record(receipt.candidate)
  const integration = record(receipt.integration)
  const mapping = record(integration.mapping)
  const sourceIntegration = record(metadata?.sourceIntegration)
  const verifiedTargetCommit = acceptedCommit && qaResultId && same(sourceIntegration.candidateCommit, acceptedCommit) &&
    sourceIntegration.qaResultId === qaResultId && string(sourceIntegration.verifiedAt) &&
    string(sourceIntegration.targetRef) && normalizeBranchRef(string(sourceIntegration.targetRef)!) === targetRef &&
    isCommitReference(sourceIntegration.targetCommit)
    ? string(sourceIntegration.targetCommit) : undefined
  const recordedTargetCommit = acceptedCommit && qaResultId && same(candidate.commit, acceptedCommit) &&
    candidate.qaResultId === qaResultId && string(integration.targetRef) && normalizeBranchRef(string(integration.targetRef)!) === targetRef &&
    isCommitReference(integration.targetCommit) &&
    (integration.method === 'ancestor' || (integration.method === 'mapped_cherry_pick' &&
      same(mapping.candidateCommit, acceptedCommit) && isCommitReference(mapping.integrationCommit) && string(mapping.approvedBy)))
    ? string(integration.targetCommit) : undefined
  const complete = (id: IntegrationStepId): boolean => {
    if (id === 'integrate') return Boolean(recordedTargetCommit)
    if (id !== 'package' && id !== 'cleanup' && !recordedTargetCommit) return false
    return deliveryGateShapeProblems(id, receipt[id], targetRef, recordedTargetCommit).length === 0
  }
  // The lead's ordered `requires` array is the configured delivery order. Integration starts it
  // and cleanup ends it; no artificial task dependency is made from a shared target branch.
  const ordered: IntegrationStepId[] = ['integrate', ...new Set(requires), 'cleanup']
  const steps: IntegrationStep[] = ordered.map(id => ({ id, state: complete(id) ? 'recorded' : 'pending', receipt: id === 'integrate' ? 'deliveryReceipt.integration' : `deliveryReceipt.${id}` }))
  const ownerAgentId = string(metadata?.integrationOwnerAgentId) ||
    (task.status === 'tested' ? string(task.assignedAgentId) || string(metadata?.assignedAgentId) : undefined) ||
    string(metadata?.lastImplementerAgentId) || string(record(metadata?.routing).implementationAssignedAgentId)
  const nextStep = task.status === 'tested' ? steps.find(step => step.state === 'pending')?.id : undefined
  const blocker = task.status === 'tested' && !acceptedCommit ? 'No QA-accepted candidate is recorded.' :
    task.status === 'tested' && !ownerAgentId ? 'No integration owner is assigned.' :
    task.status === 'tested' && task.blockedBy?.length ? `Waiting for prerequisite task ${task.blockedBy[0]}.` :
    task.status === 'tested' && task.laneHeldByTaskId ? `Serial integration lane is held by task ${task.laneHeldByTaskId}.` :
    task.status !== 'tested' && task.status !== 'done' ? 'Awaiting QA acceptance.' : undefined
  return {
    repository: `workspace:${string(task.workspaceId) || string(metadata?.workspaceId) || 'unresolved'}`,
    targetRef,
    ownerAgentId,
    prerequisiteTaskIds: [...new Set(task.dependsOn || [])],
    blockingTaskIds: [...new Set(task.blockedBy || [])],
    acceptedCommit,
    qaResultId,
    steps,
    nextStep,
    blocker,
    recordedTargetCommit,
    verifiedTargetCommit,
    ...reportedField('receiptReported', recordedTargetCommit ? integration.verification : undefined),
    ...reportedField('sourceIntegrationReported', verifiedTargetCommit ? sourceIntegration.verification : undefined),
    ...(cleanup.state === 'retained' ? { retainedSource: {
      worktreePath: string(cleanup.worktreePath), reason: string(cleanup.reason),
      ownerAgentId: string(cleanup.ownerAgentId), nextAction: string(cleanup.nextAction),
      ...(cleanup.custodyMode === 'shared_serial_composition' ? {
        custodyMode: cleanup.custodyMode, acceptedSourceCommit: string(cleanup.sourceCommit),
        observedHead: string(cleanup.observedHead), observedTree: string(cleanup.observedTree), observedAt: string(cleanup.observedAt)
      } : {})
    } } : {})
  }
}

/** Human-facing provenance of a reported integration: who observed it, the references and who recorded it. */
export function reportedEvidenceText(reported: ReportedIntegrationVerification): string {
  return `Reported by ${reported.reportedBy} at ${reported.reportedAt} (${reported.refs.join(', ')}); recorded by ${reported.recordedBy ?? 'unknown'}. Not re-checked against a repository.`
}

function reportedField(key: 'receiptReported' | 'sourceIntegrationReported', value: unknown): Partial<TaskIntegrationPlan> {
  const reported = readReportedVerification(value)
  return reported ? { [key]: reported } : {}
}

/** Semantic delivery progress only: task notes/heartbeats must not reset delivery age or alerts. */
export function integrationProgressKey(metadata: Record<string, unknown> | undefined): string {
  const plan = taskIntegrationPlan({ status: 'tested', metadata })
  return JSON.stringify({
    accepted: plan?.acceptedCommit, qa: plan?.qaResultId,
    owner: string(metadata?.integrationOwnerAgentId) || string(metadata?.assignedAgentId),
    lane: { holder: string(record(metadata?.integrationLane).holderAgentId),
      candidate: string(record(metadata?.integrationLane).candidateCommit), at: string(record(metadata?.integrationLane).claimedAt) },
    target: plan?.recordedTargetCommit, verified: plan?.verifiedTargetCommit,
    steps: plan?.steps.map(step => [step.id, step.state])
  })
}
