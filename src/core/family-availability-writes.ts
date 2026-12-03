import { AllowedAgentSchema } from '../agents.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { LiveEventType } from './event-bus.js'
import {
  buildProviderCapacitySuppression,
  detectProviderCapacityResponse,
  providerCapacityKey,
  type ProviderCapacityReportSource,
  type ProviderCapacitySuppression
} from './provider-capacity.js'
import type { WorkspaceFamilyPauseRecord } from './workspace-view-types.js'
import { writeWorkspaceMetadataPreservingPrReviewPolicy, type WorkspaceRecord } from './workspaces.js'

export interface FamilyAvailabilityWritesDeps {
  getAdapter(): StorageAdapter
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  updateWorkspaceMetadataAsync(workspaceId: string, metadata: Record<string, unknown>): Promise<WorkspaceRecord>
  readWorkspaceFamilyPauses(workspace: WorkspaceRecord): WorkspaceFamilyPauseRecord[]
  invalidateCaches(workspaceId: string): void
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
  logEvent(event: { action: string; entity: string; entityId?: string; metadata?: Record<string, unknown> }): void
}

export interface ProviderCapacityReportInput {
  workspaceId: string
  agentId: string
  output: string
  // Required, so every present and future call site has to state where its text came from
  // instead of inheriting trust by accident. Only 'bound_pane_capture' may write durable state.
  source: ProviderCapacityReportSource
  detectedAtMs?: number
}

export interface ProviderCapacityReportResult {
  detected: boolean
  suppression?: ProviderCapacitySuppression
  workspace?: WorkspaceRecord
  refusedReason?: 'untrusted_source'
}

export interface WorkspaceFamilyPauseInput {
  workspaceId: string
  family: string
  paused: boolean
  reason?: string
  until?: string
  updatedBy?: string
}

export async function reportProviderCapacityAsync(
  deps: FamilyAvailabilityWritesDeps,
  input: ProviderCapacityReportInput
): Promise<ProviderCapacityReportResult> {
  const agent = await deps.getAgentInstanceByIdAsync(input.agentId)
  if (!agent || agent.workspaceId !== input.workspaceId) {
    throw new Error(`Agent ${input.agentId} does not belong to workspace ${input.workspaceId}`)
  }
  // The provenance boundary. Caller-supplied text cannot become a family-wide suppression no
  // matter what it says, because the caller controls what it says. Placed before detection so no
  // untrusted path can even learn whether its text would have matched.
  if (input.source !== 'bound_pane_capture') {
    return { detected: false, refusedReason: 'untrusted_source' }
  }
  const detection = detectProviderCapacityResponse({ family: agent.family, text: input.output })
  if (!detection) return { detected: false }
  const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${input.workspaceId}`)
  const suppression = buildProviderCapacitySuppression({
    agent,
    detection,
    detectedAtMs: input.detectedAtMs ?? Date.now()
  })
  const current = workspace.metadata?.capacitySuppressions
  const records = current && typeof current === 'object' && !Array.isArray(current)
    ? { ...(current as Record<string, unknown>) }
    : {}
  const key = providerCapacityKey(suppression.scope, agent)
  const previous = records[key] as ProviderCapacitySuppression | undefined
  // Repeated provider output updates the retry window but does not create a second attention
  // identity. The stable scope key is the durable dedupe boundary consumed by Cockpit.
  records[key] = previous?.fingerprint === suppression.fingerprint
    ? {
      ...previous,
      nextRetryAt: suppression.nextRetryAt,
      clearRequired: suppression.clearRequired,
      reason: suppression.reason,
      sourceClass: suppression.sourceClass,
      evidenceHash: suppression.evidenceHash
    }
    : suppression
  // An operator clearance records the evidence it dismissed. The same pane text scrolling past
  // again - a resume, a replay, a re-poll of an unchanged pane - must not re-arm what was just
  // cleared, so identical evidence after a clearance is refused rather than believed twice.
  const clearances = readProviderCapacityClearances(workspace)
  if (clearances[key]?.evidenceHash === suppression.evidenceHash) {
    return { detected: false }
  }
  const updated = await deps.updateWorkspaceMetadataAsync(input.workspaceId, {
    ...(workspace.metadata || {}),
    capacitySuppressions: records
  })
  return { detected: true, suppression: records[key] as ProviderCapacitySuppression, workspace: updated }
}

function readProviderCapacityClearances(
  workspace: Pick<WorkspaceRecord, 'metadata'>
): Record<string, { clearedAt: string; evidenceHash: string }> {
  const value = workspace.metadata?.capacityClearances
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, { clearedAt: string; evidenceHash: string }> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    if (typeof record.clearedAt === 'string' && typeof record.evidenceHash === 'string') {
      out[key] = { clearedAt: record.clearedAt, evidenceHash: record.evidenceHash }
    }
  }
  return out
}

export async function clearProviderCapacitySuppressionAsync(
  deps: FamilyAvailabilityWritesDeps,
  input: {
    workspaceId: string
    agentId: string
  }
): Promise<{ workspace: WorkspaceRecord; cleared: boolean }> {
  const agent = await deps.getAgentInstanceByIdAsync(input.agentId)
  if (!agent || agent.workspaceId !== input.workspaceId) {
    throw new Error(`Agent ${input.agentId} does not belong to workspace ${input.workspaceId}`)
  }
  const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${input.workspaceId}`)
  const current = workspace.metadata?.capacitySuppressions
  const records = current && typeof current === 'object' && !Array.isArray(current)
    ? { ...(current as Record<string, unknown>) }
    : {}
  let cleared = false
  const clearances = { ...readProviderCapacityClearances(workspace) }
  const clearedAt = new Date().toISOString()
  for (const key of [`agent:${agent.id}`, `family:${agent.family}`]) {
    if (Object.prototype.hasOwnProperty.call(records, key)) {
      const dismissed = records[key] as { evidenceHash?: unknown } | undefined
      if (dismissed && typeof dismissed.evidenceHash === 'string') {
        clearances[key] = { clearedAt, evidenceHash: dismissed.evidenceHash }
      }
      delete records[key]
      cleared = true
    }
  }
  if (!cleared) return { workspace, cleared: false }
  const metadata = { ...(workspace.metadata || {}) }
  if (Object.keys(clearances).length > 0) metadata.capacityClearances = clearances
  if (Object.keys(records).length > 0) metadata.capacitySuppressions = records
  else delete metadata.capacitySuppressions
  const updated = await deps.updateWorkspaceMetadataAsync(input.workspaceId, metadata)
  return { workspace: updated, cleared: true }
}

export async function setWorkspaceFamilyPauseAsync(
  deps: FamilyAvailabilityWritesDeps,
  input: WorkspaceFamilyPauseInput
): Promise<{ workspace: WorkspaceRecord; familyPauses: WorkspaceFamilyPauseRecord[] }> {
  const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${input.workspaceId}`)
  const family = AllowedAgentSchema.parse(input.family)
  const metadata: Record<string, unknown> = { ...(workspace.metadata || {}) }
  const current = metadata.familyPauses && typeof metadata.familyPauses === 'object' && !Array.isArray(metadata.familyPauses)
    ? { ...(metadata.familyPauses as Record<string, unknown>) }
    : {}
  if (input.paused) {
    current[family] = {
      paused: true,
      reason: input.reason?.trim() || undefined,
      until: input.until?.trim() || undefined,
      updatedAt: new Date().toISOString(),
      updatedBy: input.updatedBy?.trim() || undefined
    }
  } else {
    delete current[family]
  }
  if (Object.keys(current).length > 0) {
    metadata.familyPauses = current
  } else {
    delete metadata.familyPauses
  }

  const now = new Date().toISOString()
  await writeWorkspaceMetadataPreservingPrReviewPolicy(deps.getAdapter(), input.workspaceId, metadata, now)

  const updated = await deps.getWorkspaceByIdAsync(input.workspaceId)
  if (!updated) throw new Error(`Unable to load updated workspace: ${input.workspaceId}`)
  deps.invalidateCaches(input.workspaceId)
  deps.publishLiveEvent('workspace.updated', input.workspaceId, {
    workspaceId: input.workspaceId,
    title: updated.title,
    status: updated.status,
    familyPauses: deps.readWorkspaceFamilyPauses(updated)
  })
  deps.logEvent({
    action: input.paused ? 'pause_family' : 'resume_family',
    entity: 'workspace',
    entityId: input.workspaceId,
    metadata: { family, reason: input.reason, until: input.until }
  })
  return { workspace: updated, familyPauses: deps.readWorkspaceFamilyPauses(updated) }
}
