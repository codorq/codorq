// Pure delivery-policy rules shared by the server close gate and the browser plan projection.
// Repository and remote checks stay in delivery-receipt.ts, where Git is available.
export const DELIVERY_GATES = ['push', 'ci', 'deploy', 'package'] as const
export type DeliveryGate = typeof DELIVERY_GATES[number]
export const DEFAULT_DELIVERY_POLICY: { requires: DeliveryGate[]; targetRef: string } = { requires: ['push', 'ci'], targetRef: 'refs/heads/main' }

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const readStringValue = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined

/** Receipt commits may be abbreviated; the repository check resolves them before close. */
export function sameCommit(left: string, right: string): boolean {
  const a = left.trim().toLowerCase()
  const b = right.trim().toLowerCase()
  const length = Math.min(a.length, b.length)
  return length >= 7 && a.slice(0, length) === b.slice(0, length)
}

/** A recorded object ID may be abbreviated but must still be a hexadecimal commit reference. */
export function isCommitReference(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{7,64}$/i.test(value)
}

export function isFullCommitId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
}

/**
 * Integration evidence reported by the lead or an external system (a merged PR, a pipeline run)
 * instead of re-read from a workspace repository (task 1ca6dc5d). `reportedBy`/`reportedAt` name
 * who made the observation and when; `recordedBy`/`recordedAt` are stamped by the runtime for the
 * agent that wrote it into Codorq. A legacy record without `verification` was repository-checked.
 */
export interface ReportedIntegrationVerification {
  mode: 'reported'
  reportedBy: string
  reportedAt: string
  refs: string[]
  recordedBy?: string
  recordedAt?: string
}

export function readReportedVerification(value: unknown): ReportedIntegrationVerification | undefined {
  const row = record(value)
  if (row?.mode !== 'reported') return undefined
  const refs = Array.isArray(row.refs) ? row.refs.filter((ref): ref is string => typeof ref === 'string' && !!ref.trim()) : []
  return {
    mode: 'reported',
    reportedBy: readStringValue(row.reportedBy) ?? '',
    reportedAt: readStringValue(row.reportedAt) ?? '',
    refs,
    ...(readStringValue(row.recordedBy) ? { recordedBy: readStringValue(row.recordedBy) } : {}),
    ...(readStringValue(row.recordedAt) ? { recordedAt: readStringValue(row.recordedAt) } : {})
  }
}

/** Shape problems of a reported verification; an implementer never attests their own integration. */
export function reportedVerificationProblems(value: unknown, field: string, implementerIds: string[]): string[] {
  const row = record(value)
  if (!row) return [`${field} must be an object {mode: 'reported', reportedBy, reportedAt, refs}`]
  if (row.mode !== 'reported') return [`${field}.mode must be 'reported'`]
  const verification = readReportedVerification(row)!
  const problems: string[] = []
  if (!verification.reportedBy) problems.push(`${field}.reportedBy must name the lead or external system that observed the integration`)
  else if (implementerIds.includes(verification.reportedBy)) problems.push(`${field}.reportedBy ${verification.reportedBy} implemented this task and cannot attest its own integration`)
  if (!Number.isFinite(Date.parse(verification.reportedAt))) problems.push(`${field}.reportedAt must be an ISO timestamp`)
  if (verification.refs.length === 0) problems.push(`${field}.refs must name at least one PR, merge or pipeline reference`)
  return problems
}

export function normalizeBranchRef(ref: string): string {
  const trimmed = ref.trim()
  return trimmed.startsWith('refs/') ? trimmed : `refs/heads/${trimmed}`
}

/** Shape problems of a lead-written metadata.deliveryPolicy, or an empty list. */
export function deliveryPolicyProblems(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const policy = record(value)
  if (!policy) return ['deliveryPolicy must be an object {requires, targetRef}']
  const problems: string[] = []
  if (policy.requires !== undefined && (!Array.isArray(policy.requires) || policy.requires.some((gate) => !DELIVERY_GATES.includes(gate as DeliveryGate)))) {
    problems.push(`deliveryPolicy.requires must list only ${DELIVERY_GATES.join(', ')}`)
  }
  if (Array.isArray(policy.requires) && new Set(policy.requires).size !== policy.requires.length) {
    problems.push('deliveryPolicy.requires must not repeat a delivery step')
  }
  if (policy.repository !== undefined && policy.repository !== 'workspace') {
    problems.push("deliveryPolicy.repository must be 'workspace'; the runtime resolves its path from the task workspace")
  }
  if (policy.targetRef !== undefined && !readStringValue(policy.targetRef)) problems.push('deliveryPolicy.targetRef must be a non-empty ref')
  return problems
}

export function readDeliveryPolicy(metadata: Record<string, unknown> | undefined): { requires: Set<DeliveryGate>; targetRef: string } {
  const policy = record(metadata?.deliveryPolicy)
  const requires = Array.isArray(policy?.requires)
    ? policy.requires.filter((gate): gate is DeliveryGate => DELIVERY_GATES.includes(gate as DeliveryGate))
    : DEFAULT_DELIVERY_POLICY.requires
  const targetRef = readStringValue(policy?.targetRef) || DEFAULT_DELIVERY_POLICY.targetRef
  return { requires: new Set(requires), targetRef: normalizeBranchRef(targetRef) }
}

/** Receipt shape checks shared by the close gate and the read-only task plan. */
export function deliveryGateShapeProblems(
  gate: DeliveryGate | 'cleanup',
  value: unknown,
  targetRef: string,
  targetCommit: string | undefined,
  closingLeadId?: string
): string[] {
  const row = record(value)
  const state = readStringValue(row?.state)
  if (gate === 'push') {
    if (state !== 'verified') return ["push.state must be 'verified'"]
    const remote = readStringValue(row?.remote)
    const ref = readStringValue(row?.ref)
    const oid = readStringValue(row?.oid)
    if (!remote || !ref || !oid) return ['a verified push needs remote, ref and oid']
    const problems: string[] = []
    if (normalizeBranchRef(ref) !== targetRef) problems.push('push.ref is not the approved target')
    if (targetCommit && !sameCommit(oid, targetCommit)) problems.push('push.oid does not match integration.targetCommit')
    return problems
  }
  if (gate === 'ci') {
    const runRefs = Array.isArray(row?.runRefs) ? row.runRefs.filter((ref) => typeof ref === 'string' && ref.trim()) : []
    if (state !== 'passed') return ["ci.state must be 'passed'"]
    if (runRefs.length === 0) return ['a passed CI result needs runRefs']
    if (!readStringValue(row?.commit) || !targetCommit || !sameCommit(readStringValue(row!.commit)!, targetCommit)) return ['ci.commit must be integration.targetCommit']
    return []
  }
  if (gate === 'deploy') {
    if (state !== 'verified' || !readStringValue(row?.target) || !readStringValue(row?.commit)) return ["deploy must be { state: 'verified', target, commit }"]
    if (!targetCommit || !sameCommit(readStringValue(row!.commit)!, targetCommit)) return ['deploy.commit must be integration.targetCommit']
    return []
  }
  if (gate === 'package') {
    return state === 'verified' && readStringValue(row?.version) && readStringValue(row?.digest)
      ? [] : ["package must be { state: 'verified', version, digest }"]
  }
  if (state === 'retired') return readStringValue(row?.worktreePath) ? [] : ['a retired cleanup needs worktreePath']
  if (state === 'no_worktree') {
    const problems: string[] = []
    if (!readStringValue(row?.reason)) problems.push('a no_worktree cleanup needs a reason')
    if (!readStringValue(row?.approvedBy) || (closingLeadId && readStringValue(row?.approvedBy) !== closingLeadId)) {
      problems.push('a no_worktree cleanup must be approved (cleanup.approvedBy) by the lead closing the task')
    }
    return problems
  }
  if (state === 'retained') {
    const problems: string[] = []
    for (const key of ['worktreePath', 'reason', 'ownerAgentId', 'nextAction', 'sourceCommit', 'sourceBranch']) {
      if (!readStringValue(row?.[key])) problems.push(`a retained cleanup needs ${key}`)
    }
    if (typeof row?.sourceCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(row.sourceCommit)) problems.push('retained sourceCommit must be a full commit object ID')
    if (!readStringValue(row?.approvedBy) || (closingLeadId && row?.approvedBy !== closingLeadId)) problems.push('a retained cleanup must be approved by the current closing lead')
    return problems
  }
  return ["cleanup.state must be 'retired', 'no_worktree' or 'retained'"]
}
