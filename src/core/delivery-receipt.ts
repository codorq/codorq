import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readStringValue } from './metadata-utils.js'
import { retainedSourceProblems, type RetainedSourceContext } from './retained-source.js'
import { DELIVERY_GATES, deliveryGateShapeProblems, isFullCommitId, normalizeBranchRef, readDeliveryPolicy, reportedVerificationProblems, sameCommit, type DeliveryGate } from './delivery-policy.js'
export { DELIVERY_GATES, DEFAULT_DELIVERY_POLICY, deliveryPolicyProblems, normalizeBranchRef, readDeliveryPolicy, sameCommit } from './delivery-policy.js'
export type { DeliveryGate } from './delivery-policy.js'

// Delivery receipt for closing tested Git work as done (task f83b1e7b). The receipt carries the
// integration owner's recorded observations; the runtime re-checks them read-only against the
// workspace repository and the lead-owned delivery policy. It never fetches, pushes, merges or
// deletes as a side effect of a status write, and an observation it cannot verify fails the close
// instead of being assumed.

export type GitRunner = (repoPath: string, args: string[]) => { status: number; stdout: string }

export const defaultGitRunner: GitRunner = (repoPath, args) => {
  try {
    const stdout = execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
    return { status: 0, stdout }
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : -1
    return { status, stdout: '' }
  }
}

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** Matches the completion contract: an explicit non-Git policy takes precedence over evidence. */
export function isGitCandidateMetadata(metadata: Record<string, unknown> | undefined): boolean {
  const policy = readStringValue(metadata?.completionPolicy)
  return policy === 'git' || (policy !== 'non_git' && !!readStringValue(record(metadata?.evidence)?.commit))
}

/** The agent that implemented the task, as the QA independence check reads it. */
export function taskImplementerId(metadata: Record<string, unknown> | undefined): string | undefined {
  return readStringValue(metadata?.implementerAgentId) || readStringValue(metadata?.lastImplementerAgentId) ||
    readStringValue(record(metadata?.routing)?.implementationAssignedAgentId)
}

/** The rework implementer proven by a commit-bound finding verification of the QA-accepted revision. */
export function verifiedRevisionImplementer(metadata: Record<string, unknown> | undefined): string | undefined {
  const acceptedCommit = readStringValue(record(metadata?.acceptedCandidate)?.commit)
  const verification = record(metadata?.openFindingVerification)
  const actor = readStringValue(verification?.implementerAgentId)
  const verifiedCommit = readStringValue(verification?.commit)
  // Candidate-less transitions and manifest-only / commit-less finding verifications never establish Git revision custody.
  if (!actor || !acceptedCommit || !verifiedCommit || !sameCommit(verifiedCommit, acceptedCommit)) return undefined
  return actor
}

/** Agents who cannot attest the integration of their own work: the original and the verified rework implementer. */
export function reportedIntegrationImplementerIds(metadata: Record<string, unknown> | undefined): string[] {
  return [...new Set([taskImplementerId(metadata), verifiedRevisionImplementer(metadata)].filter((id): id is string => Boolean(id)))]
}

/** A frozen candidate names an object ID, never a moving revision such as HEAD, and a branch ref. */
export function hasValidGitCandidateIdentity(candidate: { commit?: string; branch?: string }): boolean {
  const { commit, branch } = candidate
  if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit) || !branch) return false
  return branch !== '@' && !branch.startsWith('-') && !branch.includes('..') && !branch.includes('@{') &&
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(branch) &&
    branch.split('/').every((part) => !!part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'))
}

function resolveCommit(git: GitRunner, repo: string, rev: string): string | undefined {
  const result = git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`])
  const oid = result.stdout.trim()
  return result.status === 0 && oid ? oid : undefined
}

/**
 * Returns every reason the receipt cannot close the task, or an empty list. `repoPath` is the
 * workspace repository the runtime resolved (never a caller-chosen path), `closingLeadId` the lead
 * performing the close, and `qaResultIsPass` answers whether a QA result is a PASS for this task.
 */
export function deliveryReceiptProblems(input: {
  metadata: Record<string, unknown> | undefined
  repoPath: string | undefined
  closingLeadId: string
  qaResultIsPass: (qaResultId: string) => boolean
  git?: GitRunner
  retainedSource?: RetainedSourceContext
}): string[] {
  const git = input.git ?? defaultGitRunner
  const metadata = input.metadata
  const receipt = record(metadata?.deliveryReceipt)
  if (!receipt) return ['metadata.deliveryReceipt is missing']
  const problems: string[] = []
  const policy = readDeliveryPolicy(metadata)
  const accepted = record(metadata?.acceptedCandidate)
  const acceptedCommit = readStringValue(accepted?.commit)
  if (!acceptedCommit) problems.push('no accepted candidate: the task reached tested without a runtime-recorded QA PASS')
  if (!record(metadata?.integrationLane)) problems.push('the serial integration lane was never claimed for this task')
  const evidenceCommit = readStringValue(record(metadata?.evidence)?.commit)
  if (acceptedCommit && (!evidenceCommit || !sameCommit(evidenceCommit, acceptedCommit))) {
    problems.push('evidence.commit changed after QA accepted the candidate: rework needs review and QA again')
  }

  const candidate = record(receipt.candidate)
  const candidateCommit = readStringValue(candidate?.commit)
  if (!candidateCommit) problems.push('candidate.commit is missing')
  else if (acceptedCommit && !sameCommit(candidateCommit, acceptedCommit)) problems.push('candidate.commit is not the QA-accepted candidate')
  const qaResultId = readStringValue(candidate?.qaResultId)
  if (!qaResultId) problems.push('candidate.qaResultId is missing')
  else if (qaResultId !== readStringValue(accepted?.qaResultId)) problems.push(`candidate.qaResultId ${qaResultId} is not the QA PASS that accepted this candidate`)
  else if (!input.qaResultIsPass(qaResultId)) problems.push(`candidate.qaResultId ${qaResultId} is not a PASS result for this task`)

  const integration = record(receipt.integration)
  const targetRef = readStringValue(integration?.targetRef)
  const targetCommit = readStringValue(integration?.targetCommit)
  const method = readStringValue(integration?.method)
  if (!targetRef || !targetCommit) problems.push('integration.targetRef and integration.targetCommit are required')
  else if (normalizeBranchRef(targetRef) !== policy.targetRef) problems.push(`integration.targetRef ${targetRef} is not the approved target ${policy.targetRef}`)
  if (method !== 'ancestor' && method !== 'mapped_cherry_pick') problems.push("integration.method must be 'ancestor' or 'mapped_cherry_pick'")
  const mapping = record(integration?.mapping)
  let integratedCommit = method === 'ancestor' ? acceptedCommit : undefined
  if (method === 'mapped_cherry_pick') {
    integratedCommit = readStringValue(mapping?.integrationCommit)
    const mappedCandidate = readStringValue(mapping?.candidateCommit)
    if (!integratedCommit) problems.push('a mapped_cherry_pick integration needs mapping.integrationCommit')
    if (!mappedCandidate || !acceptedCommit || !sameCommit(mappedCandidate, acceptedCommit)) problems.push('mapping.candidateCommit must be the QA-accepted candidate')
    if (readStringValue(mapping?.approvedBy) !== input.closingLeadId) problems.push('a mapped_cherry_pick integration must be approved (mapping.approvedBy) by the lead closing the task')
  }
  // Reported integration (task 1ca6dc5d): the lead or an external system observed it, so the
  // runtime checks the evidence and its provenance and never runs Git for it.
  const reported = integration?.verification !== undefined
  if (reported) {
    problems.push(...reportedVerificationProblems(integration!.verification, 'integration.verification', reportedIntegrationImplementerIds(metadata)))
    if (!readStringValue(record(integration!.verification)?.recordedBy)) problems.push('integration.verification has no runtime recordedBy: write it through task_update')
    if (targetCommit && !isFullCommitId(targetCommit)) problems.push('a reported integration needs a full integration.targetCommit object ID')
    if (method === 'mapped_cherry_pick' && integratedCommit && !isFullCommitId(integratedCommit)) problems.push('a reported integration needs a full mapping.integrationCommit object ID')
  }

  const gateState = (gate: DeliveryGate): string | undefined => readStringValue(record(receipt[gate])?.state)
  for (const gate of DELIVERY_GATES) {
    if (gateState(gate) === 'not_required' && policy.requires.has(gate)) {
      problems.push(`${gate} is required by the delivery policy and cannot be not_required`)
    }
  }
  const push = record(receipt.push)
  if (policy.requires.has('push') || gateState('push') === 'verified') {
    problems.push(...deliveryGateShapeProblems('push', push, policy.targetRef, targetCommit))
  }
  const ci = record(receipt.ci)
  if (policy.requires.has('ci') || gateState('ci') === 'passed') {
    problems.push(...deliveryGateShapeProblems('ci', ci, policy.targetRef, targetCommit))
  }
  if (policy.requires.has('deploy')) {
    problems.push(...deliveryGateShapeProblems('deploy', receipt.deploy, policy.targetRef, targetCommit))
  }
  if (policy.requires.has('package')) {
    problems.push(...deliveryGateShapeProblems('package', receipt.package, policy.targetRef, targetCommit))
  }

  const cleanup = record(receipt.cleanup)
  const cleanupState = readStringValue(cleanup?.state)
  problems.push(...deliveryGateShapeProblems('cleanup', cleanup, policy.targetRef, targetCommit, input.closingLeadId))
  if (cleanupState === 'retained' && cleanup) {
    if (!input.retainedSource) problems.push('retained source needs trusted original task/workspace facts')
    else problems.push(...retainedSourceProblems(cleanup, input.retainedSource, input.git))
  }
  if (cleanupState === 'retired' && readStringValue(cleanup?.worktreePath) && existsSync(readStringValue(cleanup?.worktreePath)!)) {
    problems.push(`cleanup says retired but ${readStringValue(cleanup?.worktreePath)} still exists`)
  }

  // The target ref, the integrated commit and the push are re-read from the repository, never taken
  // on trust; an unverifiable repository fails the close.
  if (!reported && integratedCommit && targetCommit && targetRef) {
    const repo = input.repoPath
    if (!repo) {
      problems.push('cannot verify integration: the task has no workspace repository')
      return problems
    }
    const integratedOid = resolveCommit(git, repo, integratedCommit)
    const targetOid = resolveCommit(git, repo, targetCommit)
    const refOid = resolveCommit(git, repo, policy.targetRef)
    if (!integratedOid) problems.push(`cannot verify integration: commit ${integratedCommit} is not available in ${repo}`)
    if (!targetOid) problems.push(`cannot verify integration: commit ${targetCommit} is not available in ${repo}`)
    if (!refOid) problems.push(`cannot verify integration: ${policy.targetRef} does not resolve in ${repo}`)
    else if (targetOid && refOid !== targetOid) problems.push(`integration.targetCommit is not the current ${policy.targetRef} (${refOid})`)
    if (integratedOid && targetOid) {
      const ancestry = git(repo, ['merge-base', '--is-ancestor', integratedOid, targetOid]).status
      if (ancestry === 1) problems.push(`commit ${integratedCommit} is not an ancestor of integration.targetCommit ${targetCommit}`)
      else if (ancestry !== 0) problems.push('cannot verify integration: git ancestry check failed')
    }
    const remote = readStringValue(push?.remote)
    if (gateState('push') === 'verified' && remote && targetOid) {
      const trackingRef = `refs/remotes/${remote}/${policy.targetRef.replace(/^refs\/heads\//, '')}`
      const trackingOid = resolveCommit(git, repo, trackingRef)
      if (trackingOid !== targetOid) problems.push(`cannot verify push: ${trackingRef} is ${trackingOid ?? 'missing'}, not integration.targetCommit (fetch after pushing)`)
    }
  }
  return problems
}
