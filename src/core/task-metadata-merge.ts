import { readStringValue, parseJsonObject } from './metadata-utils.js'
import { DeliveryPhaseStatusSchema } from '../tasks/delivery.js'
import { normalizeSensitivity, type MemorySensitivity } from '../memory/sensitivity.js'
import type { TaskRecord } from './task-record-types.js'
import { isGitCandidateMetadata } from './delivery-receipt.js'

export function mergeMetadata(
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!base && !extra) return undefined
  const merged = { ...(base || {}), ...(extra || {}) }
  for (const [key, value] of Object.entries(extra || {})) {
    if (value === null || value === undefined) {
      delete merged[key]
    }
  }

  if (isPlainRecord(extra?.routing)) {
    merged.routing = mergeNestedMetadataObject(
      isPlainRecord(base?.routing) ? base.routing : undefined,
      extra.routing
    )
  }

  // The acting agent records only its outcome evidence; the structured requirement written by the
  // in_progress transition (ticket/instruction/requestedAt) must survive that partial write.
  if (isPlainRecord(extra?.jiraSync)) {
    merged.jiraSync = mergeNestedMetadataObject(
      isPlainRecord(base?.jiraSync) ? base.jiraSync : undefined,
      extra.jiraSync
    )
  }

  // Evidence reports replace their own payload, but omitted Git identity fields are augmentation,
  // not a candidate change. Explicit null/invalid/changed identities stay visible to write guards.
  // Preserve only identity: carrying old test/report claims into a new candidate would be unsafe.
  if (isPlainRecord(extra?.evidence) && (isGitCandidateMetadata(base) || isGitCandidateMetadata(merged))) {
    const evidence = { ...extra.evidence }
    for (const key of ['commit', 'branch']) {
      if (!Object.prototype.hasOwnProperty.call(evidence, key) && isPlainRecord(base?.evidence) && Object.prototype.hasOwnProperty.call(base.evidence, key)) {
        evidence[key] = base.evidence[key]
      }
    }
    merged.evidence = evidence
  }

  if (extra?.delivery) {
    const baseDelivery = base?.delivery as any
    const extraDelivery = extra.delivery as any
    merged.delivery = mergeDeliveryMetadata(baseDelivery, extraDelivery)
  }

  return merged
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function mergeNestedMetadataObject(
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown>
): Record<string, unknown> {
  const merged = { ...(base || {}), ...extra }
  for (const [key, value] of Object.entries(extra)) {
    if (value === null || value === undefined) {
      delete merged[key]
    }
  }
  return merged
}

function mergeDeliveryMetadata(base: any, extra: any): any {
  if (!base) return normalizeDeliveryWrite({ ...extra })
  if (!extra) return base

  const out = { ...base, ...extra }

  // 1. Phases: merge by id
  if (extra.phases) {
    const basePhases = (base.phases || []) as any[]
    const extraPhases = extra.phases as any[]
    const phaseById = new Map(basePhases.map(p => [p.id, p]))
    for (const p of extraPhases) {
      const existing = phaseById.get(p.id)
      phaseById.set(p.id, existing ? { ...existing, ...p } : p)
    }
    out.phases = Array.from(phaseById.values())
  }

  // 2. Operator Notes: append
  if (extra.operatorNotes) {
    const baseNotes = (base.operatorNotes || []) as any[]
    const extraNotes = extra.operatorNotes as any[]
    out.operatorNotes = [...baseNotes, ...extraNotes]
  }

  // 3. Strategic Context: extra wins (already handled by spread)

  return normalizeDeliveryWrite(out)
}

function normalizeDeliveryWrite(delivery: any): any {
  // healthSnapshot is computed on read; never accept it as a write input
  delete delivery.healthSnapshot
  if (Array.isArray(delivery.phases)) {
    delivery.phases = delivery.phases.map((p: any) =>
      p && typeof p === 'object' && !DeliveryPhaseStatusSchema.safeParse(p.status).success
        ? { ...p, status: 'pending' }
        : p
    )
  }
  return delivery
}

export function withNamespace(
  metadata: Record<string, unknown> | undefined,
  namespace: string
): Record<string, unknown> {
  return { ...(metadata || {}), namespace }
}

// Detects a completed implementation handoff on a task: either an explicit
// review handoff note (metadata.reviewInstructions) or a handoff object carrying
// completion evidence (completedAt / summary / changedFiles). Used to gate the
// lead/system recovery release of a stuck completed task straight to review.
export function hasCompletedImplementationHandoffEvidence(
  metadata: Record<string, unknown> | undefined
): boolean {
  if (!metadata) return false
  if (readStringValue(metadata.reviewInstructions)) return true
  const handoff = metadata.handoff
  if (handoff && typeof handoff === 'object' && !Array.isArray(handoff)) {
    const record = handoff as Record<string, unknown>
    if (readStringValue(record.completedAt)) return true
    if (readStringValue(record.summary)) return true
    if (Array.isArray(record.changedFiles) && record.changedFiles.length > 0) return true
  }
  return false
}

export function namespaceFromMetadata(
  metadata: Record<string, unknown> | undefined,
  fallback: string
): string {
  const raw = metadata?.namespace
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  return normalized || fallback
}

export function namespaceFromMetadataJson(input: string | null, fallback: string): string {
  return namespaceFromMetadata(parseJsonObject(input), fallback)
}

export function sensitivityFromMetadata(
  metadata: Record<string, unknown> | undefined,
  fallback: MemorySensitivity
): MemorySensitivity {
  const raw = metadata?.sensitivity
  if (typeof raw !== 'string') return fallback
  return normalizeSensitivity(raw, fallback)
}

export function validateExecutionHint(metadata: Record<string, unknown> | undefined): void {
  const hint = metadata?.executionHint
  if (hint === undefined || hint === null) return
  if (hint !== 'deep' && hint !== 'quick') {
    throw new Error(`Invalid executionHint: "${hint}". Allowed values: 'deep' | 'quick'.`)
  }
}

export function formatTaskClaimConflictMessage(task: TaskRecord, ownerDisplayName?: string): string {
  const metadata = task.metadata || {}
  const routing = metadata.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
    ? metadata.routing as Record<string, unknown>
    : {}
  const ownerId = readStringValue(metadata.assignedAgentId)
  const displayName =
    ownerDisplayName ||
    readStringValue(metadata.assignedDisplayName) ||
    readStringValue(routing.assignedDisplayName)
  const owner = ownerId
    ? `${displayName || ownerId}${displayName && displayName !== ownerId ? ` (${ownerId})` : ''}`
    : 'unassigned'
  return `Task ${task.id} claim rejected: current status is ${task.status}; current owner is ${owner}. Refresh workspace_my_work before continuing, or use assignmentRecovery for an explicit lead reassignment.`
}
