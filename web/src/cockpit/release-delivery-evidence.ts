import { deliveryGateShapeProblems, readReportedVerification } from '../../../src/core/delivery-policy.js'
import { hasRecordedDeliveryProof } from '../../../src/core/task-metrics.js'
import type { TaskNode } from '../types.js'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined
const commit = (value: unknown): string | undefined => {
  const oid = text(value)?.toLowerCase()
  return oid && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) ? oid : undefined
}
const ref = (value: unknown): string | undefined => {
  const branch = text(value)
  return branch ? branch.startsWith('refs/') ? branch : `refs/heads/${branch}` : undefined
}
const same = (left: unknown, right: unknown) => Boolean(commit(left) && commit(left) === commit(right))

/** Historical candidate-bound integration evidence, never a current/remote main probe. */
export function recordedTaskIntegration(task: TaskNode): { targetRef: string; targetCommit: string; source: 'delivery_receipt' | 'source_integration'; reportedBy?: string } | undefined {
  const metadata = task.metadata
  const accepted = record(metadata?.acceptedCandidate)
  if (!same(accepted.commit, record(metadata?.evidence).commit) || !text(accepted.qaResultId)) return
  const targetRef = ref(record(metadata?.deliveryPolicy).targetRef ?? 'main')
  if (!targetRef) return
  const receipt = record(metadata?.deliveryReceipt)
  const candidate = record(receipt.candidate)
  const integration = record(receipt.integration)
  const methodValid = (value: Record<string, unknown>, needsApproval: boolean): boolean => {
    if (value.method === 'ancestor') return true
    const mapping = record(value.mapping)
    return value.method === 'mapped_cherry_pick' && same(mapping.candidateCommit, accepted.commit) && Boolean(commit(mapping.integrationCommit)) &&
      (!needsApproval || Boolean(text(mapping.approvedBy)))
  }
  if (same(candidate.commit, accepted.commit) && candidate.qaResultId === accepted.qaResultId && ref(integration.targetRef) === targetRef &&
    commit(integration.targetCommit) && methodValid(integration, true)) {
    const reported = readReportedVerification(integration.verification)
    return { targetRef, targetCommit: commit(integration.targetCommit)!, source: 'delivery_receipt', ...(reported ? { reportedBy: reported.reportedBy } : {}) }
  }
  const source = record(metadata?.sourceIntegration)
  if (same(source.candidateCommit, accepted.commit) && source.qaResultId === accepted.qaResultId && ref(source.targetRef) === targetRef &&
    commit(source.targetCommit) && commit(source.integratedCommit) && text(source.verifiedBy) && Number.isFinite(Date.parse(text(source.verifiedAt) ?? '')) &&
    methodValid(source, false) && (source.method === 'ancestor' ? same(source.integratedCommit, accepted.commit) : same(source.integratedCommit, record(source.mapping).integrationCommit))) {
    const reported = readReportedVerification(source.verification)
    return { targetRef, targetCommit: commit(source.targetCommit)!, source: 'source_integration', ...(reported ? { reportedBy: reported.reportedBy } : {}) }
  }
}

export type DeliveryEvidenceRow = { task: TaskNode; integration?: ReturnType<typeof recordedTaskIntegration>; remaining: string[] }

export function deliveryEvidenceRow(task: TaskNode): DeliveryEvidenceRow {
  if (task.metadata?.completionPolicy === 'non_git') return { task, remaining: ['non-repository accepted-result evidence'] }
  if (!commit(record(task.metadata?.acceptedCandidate).commit) && task.metadata?.completionPolicy !== 'git') return { task, remaining: ['completion policy and delivery evidence'] }
  const integration = recordedTaskIntegration(task)
  const receipt = record(task.metadata?.deliveryReceipt)
  const policy = record(task.metadata?.deliveryPolicy)
  const required = policy.requires === undefined ? ['push', 'ci'] : policy.requires
  const remaining: string[] = integration ? [] : ['integration evidence']
  if (!Array.isArray(required) || required.some(gate => !['push', 'ci', 'deploy', 'package'].includes(String(gate)))) {
    remaining.push('delivery policy verification')
  } else for (const gate of required) {
    const proof = record(receipt[String(gate)])
    const valid = gate === 'push' ? proof.state === 'verified' && text(proof.remote) && ref(proof.ref) === integration?.targetRef && same(proof.oid, integration?.targetCommit)
      : gate === 'ci' ? proof.state === 'passed' && same(proof.commit, integration?.targetCommit) && Array.isArray(proof.runRefs) && proof.runRefs.some(text)
      : gate === 'deploy' ? proof.state === 'verified' && text(proof.target) && same(proof.commit, integration?.targetCommit)
      : proof.state === 'verified' && text(proof.version) && text(proof.digest)
    if (!valid) remaining.push(gate === 'ci' ? 'CI' : String(gate))
  }
  const cleanup = record(receipt.cleanup)
  if (deliveryGateShapeProblems('cleanup', cleanup, '', undefined).length) remaining.push('cleanup')
  if (task.status === 'tested' && remaining.length === 0) remaining.push('lead closure')
  return { task, integration, remaining }
}

export function releaseDeliveryEvidence(tasks: readonly TaskNode[]) {
  const tested = tasks.filter(task => task.status === 'tested').map(deliveryEvidenceRow)
  return {
    retainedSources: tasks.filter(task => record(record(task.metadata?.deliveryReceipt).cleanup).state === 'retained').map(task => {
      const cleanup = record(record(task.metadata?.deliveryReceipt).cleanup)
      return {
        task, worktreePath: text(cleanup.worktreePath), reason: text(cleanup.reason),
        ownerAgentId: text(cleanup.ownerAgentId), nextAction: text(cleanup.nextAction),
        shared: cleanup.custodyMode === 'shared_serial_composition' ? {
          acceptedSourceCommit: text(cleanup.sourceCommit), observedHead: text(cleanup.observedHead),
          observedTree: text(cleanup.observedTree), observedAt: text(cleanup.observedAt)
        } : undefined
      }
    }),
    integrated: tested.filter(row => row.integration),
    integrationUnverified: tested.filter(row => !row.integration),
    localCompleted: tasks.filter(task => task.status === 'done' && task.metadata?.completionPolicy === 'non_git'),
    historicalUnverified: tasks.filter(task => task.status === 'done' && task.metadata?.completionPolicy !== 'non_git' && !hasRecordedDeliveryProof(task)).map(deliveryEvidenceRow),
    recordedMainInclusions: tasks.filter(task => ['tested', 'done'].includes(task.status) && recordedTaskIntegration(task)?.targetRef === 'refs/heads/main').length
  }
}
