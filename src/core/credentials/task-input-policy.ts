import { CoreAuthError } from './types.js'

// These fields control workflow release, separation of duties or recorded source
// identity. A task-write scope cannot delegate the administrative tools that the
// core policy denies by spelling their controls inside generic task metadata.
// Existing operator-approved state is retained when these fields are omitted.
const CONTROL_FIELDS = new Set([
  'isSummaryTask', 'summaryTask', 'workflow', 'phase', 'planStatus', 'reviewStatus',
  'analysisStatus', 'executionReady', 'starterSpec', 'starterTitle', 'starterRoster',
  'livingBrief', 'workflowMode', 'soloMode', 'sodOverride', 'sourceSodActors', 'sodActors',
  'implementerAgentId', 'lastImplementerAgentId', 'lastReviewerAgentId', 'lastQaAgentId',
  'forceAssignment', 'capabilityFloorOverride',
  // Audit exemptions and correction generations are interpreted by derived
  // finding workflows. Ordinary task evidence cannot mint their authority.
  'designOnly', 'implementationForbidden', 'deliverableFindingIds',
  'openFindingRouting', 'openFindingVerification'
])
const ROUTING_CONTROLS = new Set([
  'allowSodRelaxation', 'sodRelaxationReason', 'sodOverride', 'sodOverrideReason',
  'workflowMode', 'executionMode', 'sodException',
  // Domain SoD readers use these historical aliases before assignment pins.
  // They are recorded authority, including the failed-review exclusion marker.
  'implementerAgentId', 'lastImplementerAgentId', 'lastReviewerAgentId',
  'lastQaAgentId', 'qaFailureCorrection'
])

export function assertCoreTaskControlMetadata(value: unknown): void {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CoreAuthError('scope_denied')
  const metadata = value as Record<string, unknown>
  if (Object.keys(metadata).some(key => CONTROL_FIELDS.has(key))) throw new CoreAuthError('policy_denied')
  if (metadata.routing === undefined) return
  if (!metadata.routing || typeof metadata.routing !== 'object' || Array.isArray(metadata.routing)) throw new CoreAuthError('scope_denied')
  if (Object.keys(metadata.routing).some(key => ROUTING_CONTROLS.has(key))) throw new CoreAuthError('policy_denied')
}


// Enumerate the typed reference envelopes consumed by task routing and release
// inheritance. Do not recursively interpret arbitrary evidence/notes as authority.
export function coreTaskMetadataTargets(metadata: Record<string, unknown> | undefined): [string, unknown][] {
  if (!metadata) return []
  const targets: [string, unknown][] = [
    ['task', metadata.parentTaskId], ['summary', metadata.summaryTaskId],
    ['summary', metadata.parentSummaryTaskId]
  ]
  if (metadata.sourceTaskIds !== undefined) {
    const sources = metadata.sourceTaskIds
    if (!Array.isArray(sources) || !sources.length || sources.length > 32 || sources.some(id => typeof id !== 'string' || !id.trim())) throw new CoreAuthError('scope_denied')
    const ids = sources.map(id => (id as string).trim())
    if (new Set(ids).size !== ids.length) throw new CoreAuthError('scope_denied')
    targets.push(...ids.map(id => ['task', id] as [string, unknown]))
  }
  for (const envelope of [metadata, metadata.routing, metadata.reviewRouting]) {
    if (envelope === undefined) continue
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new CoreAuthError('scope_denied')
    const record = envelope as Record<string, unknown>
    for (const key of ['assignedAgentId', 'implementationAssignedAgentId', 'reviewAssignedAgentId', 'reviewerAgentId', 'qaAssignedAgentId', 'qaAgentId', 'integrationOwnerAgentId', 'preferredReviewerAgentId', 'lastImplementerAgentId', 'lastReviewerAgentId', 'lastQaAgentId', 'implementerAgentId']) {
      const id = record[key]
      // Assignment clear is data, not a reference to an actor.
      if (id === undefined || id === null || typeof id === 'string' && !id.trim()) continue
      targets.push(['agent', id])
    }
  }
  return targets
}
