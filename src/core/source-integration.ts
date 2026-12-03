import type { TaskStatus } from '../tasks/status.js'
import type { DeliveryActor } from './delivery-guards.js'
import { defaultGitRunner, normalizeBranchRef, readDeliveryPolicy, record, reportedIntegrationImplementerIds, sameCommit, type GitRunner } from './delivery-receipt.js'
import { isFullCommitId, readReportedVerification, reportedVerificationProblems } from './delivery-policy.js'
import { readStringValue } from './metadata-utils.js'

// The lead's record that a tested task's QA-accepted candidate is integrated into the approved
// target ref (task b1e30014). It is what opens `source_integrated` dependency edges before the
// task's delivery closes. The lead states {targetRef, targetCommit, method[, mapping]}; the runtime
// re-reads the repository and stores only what it verified, stamped with the accepted candidate it
// covers, so a reopened or re-accepted task no longer satisfies the edge.

const METHODS = ['ancestor', 'mapped_cherry_pick'] as const

function resolveCommit(git: GitRunner, repo: string, rev: string): string | undefined {
  const result = git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
  const oid = result.stdout.trim()
  return result.status === 0 && oid ? oid : undefined
}

function isAncestor(git: GitRunner, repo: string, ancestor: string, descendant: string): boolean | undefined {
  const status = git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]).status
  return status === 0 ? true : status === 1 ? false : undefined
}

export function applySourceIntegrationWrite(input: {
  taskId: string
  currentStatus: TaskStatus
  nextStatus: TaskStatus
  currentMetadata: Record<string, unknown> | undefined
  explicitMetadata: Record<string, unknown> | undefined
  nextMetadata: Record<string, unknown> | undefined
  actor: DeliveryActor | null
  repoPath: string | undefined
  now: string
  git?: GitRunner
}): Record<string, unknown> | undefined {
  const { taskId, explicitMetadata, currentMetadata } = input
  if (!input.nextMetadata || !explicitMetadata || !Object.prototype.hasOwnProperty.call(explicitMetadata, 'sourceIntegration')) return input.nextMetadata
  if (JSON.stringify(explicitMetadata.sourceIntegration ?? null) === JSON.stringify(currentMetadata?.sourceIntegration ?? null)) return input.nextMetadata
  const refuse = (reason: string): never => {
    throw new Error(`Task ${taskId}: metadata.sourceIntegration ${reason}.`)
  }
  if (!input.actor?.isLead) refuse('is recorded only by the lead')
  if (input.currentStatus !== 'tested' || input.nextStatus !== 'tested') refuse('is recorded on a tested task that stays tested')

  const next: Record<string, unknown> = { ...input.nextMetadata }
  const requested = record(explicitMetadata.sourceIntegration)
  if (explicitMetadata.sourceIntegration === null) {
    delete next.sourceIntegration
    return next
  }
  if (!requested) refuse('must be an object {targetRef, targetCommit, method}')

  const accepted = record(currentMetadata?.acceptedCandidate)
  const acceptedCommit = readStringValue(accepted?.commit)
  if (!acceptedCommit) refuse('needs a QA-accepted candidate')
  const evidenceCommit = readStringValue(record(currentMetadata?.evidence)?.commit)
  if (!evidenceCommit || !sameCommit(evidenceCommit, acceptedCommit!)) refuse('cannot cover evidence that changed after QA accepted the candidate')

  const policy = readDeliveryPolicy(currentMetadata)
  const targetRef = readStringValue(requested!.targetRef)
  const targetCommit = readStringValue(requested!.targetCommit)
  const method = readStringValue(requested!.method)
  if (!targetRef || !targetCommit) refuse('needs targetRef and targetCommit')
  if (normalizeBranchRef(targetRef!) !== policy.targetRef) refuse(`targetRef ${targetRef} is not the approved target ${policy.targetRef}`)
  if (!method || !(METHODS as readonly string[]).includes(method)) refuse(`method must be ${METHODS.join(' or ')}`)
  let integrated = acceptedCommit!
  const mapping = record(requested!.mapping)
  if (method === 'mapped_cherry_pick') {
    const integrationCommit = readStringValue(mapping?.integrationCommit)
    if (!integrationCommit) refuse('needs mapping.integrationCommit for a mapped_cherry_pick')
    if (!sameCommit(readStringValue(mapping?.candidateCommit) || '', acceptedCommit!)) refuse('mapping.candidateCommit must be the QA-accepted candidate')
    integrated = integrationCommit!
  }

  const stamped = {
    candidateCommit: acceptedCommit,
    qaResultId: readStringValue(accepted?.qaResultId),
    verifiedBy: input.actor!.id,
    verifiedAt: input.now
  }
  // Reported integration (task 1ca6dc5d): the lead records what it or an external system observed;
  // verifiedBy/verifiedAt then mean "recorded by", and no Git process runs.
  if (requested!.verification !== undefined) {
    const problems = reportedVerificationProblems(requested!.verification, 'verification', reportedIntegrationImplementerIds(currentMetadata))
    if (!isFullCommitId(targetCommit)) problems.push('a reported targetCommit must be a full object ID')
    if (method === 'mapped_cherry_pick' && !isFullCommitId(integrated)) problems.push('a reported mapping.integrationCommit must be a full object ID')
    if (problems.length > 0) refuse(problems.join('; '))
    const verification = readReportedVerification(requested!.verification)!
    next.sourceIntegration = {
      targetRef: policy.targetRef,
      targetCommit: targetCommit!.toLowerCase(),
      integratedCommit: integrated.toLowerCase(),
      method,
      ...(method === 'mapped_cherry_pick' ? { mapping: { candidateCommit: acceptedCommit, integrationCommit: integrated.toLowerCase() } } : {}),
      ...stamped,
      verification: { mode: 'reported', reportedBy: verification.reportedBy, reportedAt: verification.reportedAt, refs: verification.refs, recordedBy: input.actor!.id, recordedAt: input.now }
    }
    return next
  }

  const repo = input.repoPath
  if (!repo) refuse('cannot be verified: the task has no workspace repository; record a reported verification {mode: \'reported\', reportedBy, reportedAt, refs} instead')
  const git = input.git ?? defaultGitRunner
  const integratedOid = resolveCommit(git, repo!, integrated)
  const targetOid = resolveCommit(git, repo!, targetCommit!)
  const refOid = resolveCommit(git, repo!, policy.targetRef)
  if (!integratedOid) refuse(`cannot be verified: commit ${integrated} is not available`)
  if (!targetOid) refuse(`cannot be verified: commit ${targetCommit} is not available`)
  if (!refOid) refuse(`cannot be verified: ${policy.targetRef} does not resolve`)
  const integratedInTarget = isAncestor(git, repo!, integratedOid!, targetOid!)
  const targetInRef = isAncestor(git, repo!, targetOid!, refOid!)
  if (integratedInTarget === undefined || targetInRef === undefined) refuse('cannot be verified: git ancestry check failed')
  if (!integratedInTarget) refuse(`is wrong: ${integrated} is not contained in ${targetCommit}`)
  if (!targetInRef) refuse(`is wrong: ${targetCommit} is not on ${policy.targetRef}`)

  next.sourceIntegration = {
    targetRef: policy.targetRef,
    targetCommit: targetOid,
    integratedCommit: integratedOid,
    method,
    ...(method === 'mapped_cherry_pick' ? { mapping: { candidateCommit: acceptedCommit, integrationCommit: integratedOid } } : {}),
    ...stamped
  }
  return next
}
