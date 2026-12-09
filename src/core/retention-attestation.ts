import { createHash } from 'node:crypto'
import { z } from 'zod'

export const RETENTION_ATTESTATION_REQUEST = 'shared_source_retention_v1'
export const SHARED_SOURCE_CUSTODY_MODE = 'shared_serial_composition'
export const CROSS_OWNER_CUSTODY_MODE = 'cross_owner_custodian_v1'

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/)
export const retentionObjectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
export const retentionDigest = z.string().regex(/^[0-9a-f]{64}$/)
export const retentionTimestamp = z.string().length(24).datetime({ precision: 3 })

const candidate = z.object({
  taskId: identifier,
  commit: retentionObjectId,
  tree: retentionObjectId,
  qaResultId: identifier
}).strict()

const payloadSchema = z.object({
  version: z.literal(1),
  basis: z.literal('independent_documentary_recovery'),
  workspaceId: identifier,
  reviewerAgentId: identifier,
  expiresAt: retentionTimestamp,
  target: candidate,
  peers: z.array(candidate).min(1).max(8),
  ownerAgentId: identifier,
  worktreePath: z.string().min(1).max(4096),
  sourceBranch: z.string().min(1).max(512),
  artifacts: z.array(z.object({
    taskId: identifier,
    path: z.string().min(1).max(1024),
    sha256: retentionDigest
  }).strict()).min(2).max(24)
}).strict()

const pendingFields = {
  version: z.literal(1),
  approvalId: identifier,
  requesterAgentId: identifier,
  payloadDigest: retentionDigest
}

const pendingSchema = z.object({
  ...pendingFields,
  state: z.literal('pending')
}).strict()

const decisionSchema = z.object({
  ...pendingFields,
  state: z.literal('approved'),
  reviewerAgentId: identifier
}).strict()

const observationSchema = z.object({
  state: z.literal('retained'),
  custodyMode: z.literal(SHARED_SOURCE_CUSTODY_MODE),
  worktreePath: z.string().min(1).max(4096),
  sourceCommit: retentionObjectId,
  sourceBranch: z.string().min(1).max(512),
  ownerAgentId: identifier,
  approvedBy: identifier,
  reason: z.string().min(1).max(2048),
  nextAction: z.string().min(1).max(2048),
  attestationId: identifier,
  attestationDigest: retentionDigest,
  observedHead: retentionObjectId,
  observedTree: retentionObjectId,
  observedAt: retentionTimestamp
}).strict()

export function readSharedRetentionObservation(value: unknown) {
  const parsed = observationSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

const crossOwnerArtifactSchema = z.object({
  path: z.string().min(1).max(1024),
  sha256: retentionDigest
}).strict()

const crossOwnerCleanupSchema = z.object({
  state: z.literal('retained'),
  custodyMode: z.literal(CROSS_OWNER_CUSTODY_MODE),
  worktreePath: z.string().min(1).max(4096),
  sourceCommit: retentionObjectId,
  sourceBranch: z.string().min(1).max(512),
  ownerAgentId: identifier,
  originalOwnerAgentId: identifier,
  approvedBy: identifier,
  reason: z.string().min(1).max(2048),
  nextAction: z.string().min(1).max(2048),
  custodianEvidence: z.object({
    basis: z.literal('independent_physical_custody'),
    artifacts: z.array(crossOwnerArtifactSchema).min(1).max(8),
    recordedAt: retentionTimestamp
  }).strict()
}).strict()

export function readCrossOwnerRetention(value: unknown) {
  const parsed = crossOwnerCleanupSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export type CrossOwnerRetentionCleanup = z.infer<typeof crossOwnerCleanupSchema>

export type RetentionAttestationPayload = z.infer<typeof payloadSchema>
export type RetentionAttestationPending = z.infer<typeof pendingSchema>
export type RetentionAttestationDecision = z.infer<typeof decisionSchema>

// Exact historical composition records. Extra contributors are pinned from the
// accepted 634bf2 QA exception and the independent composition source reports.
const historicalCompositions = new Map<string, {
  qaResultId: string
  commit: string
  additionalContributors?: readonly string[]
}>([
  ['e0534386-52ee-402b-a559-4fade25e73dc', {
    qaResultId: 'c9ba3e38-421b-4be7-aa7b-103b6e0eb7d8', commit: '29f86c0c00cb49ed96e0787e42514683131da8b3',
    additionalContributors: ['codex-codorq-runtime-397', 'codex-codorq-runtime-398']
  }],
  ['9ee6d96b-129d-49fb-8920-b548a54edc67', {
    qaResultId: '2607cb49-95e5-487d-b69f-0e5c9484ceae', commit: '634bf2cadc07c42d095705ad78d7b38cd637c047',
    additionalContributors: ['codex-codorq-runtime-397', 'codex-codorq-runtime-398']
  }],
  ['e24ff85a-cf60-48a2-9a05-0bc4f51ab88d', {
    qaResultId: '53c5f127-9c40-4a37-b094-d882f802f1d2', commit: '9cf37031b9204660935c347343c2f34b135599a8'
  }],
  ['321a770a-10e9-446d-a11b-72aa56130fcb', {
    qaResultId: '2bd60f23-506d-4e09-a6d3-e2cf065a6755', commit: 'e8ce84adbcfa2613b89e4ff2a34f6ac77ad6c340'
  }],
  ['a209b126-557a-4e42-9cc2-d328da17a5fd', {
    qaResultId: '9f829acc-60d5-41a3-b1e8-ec0cbf638690', commit: 'e75f8227944849f25aa64900dca5d5290b90a1cc',
    additionalContributors: ['codex-codorq-runtime-398']
  }]
])

export function historicalRetentionComposition(workspaceId: string, candidate: RetentionAttestationPayload['target']) {
  const historical = workspaceId === 'codorq-runtime' ? historicalCompositions.get(candidate.taskId) : undefined
  if (historical?.commit === candidate.commit && historical.qaResultId === candidate.qaResultId) return historical
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return null }
}

function isOrderedUnique(values: string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1] < value)
}

export function readRetentionPayload(text: string): RetentionAttestationPayload | null {
  if (Buffer.byteLength(text, 'utf8') > 32_768) return null
  const parsed = payloadSchema.safeParse(parseJson(text))
  if (!parsed.success || JSON.stringify(parsed.data) !== text) return null
  const payload = parsed.data
  const tasks = [payload.target, ...payload.peers]
  const ids = new Set(tasks.map(task => task.taskId))
  const commits = new Set(tasks.map(task => task.commit))
  const qaIds = new Set(tasks.map(task => task.qaResultId))
  const covered = new Set(payload.artifacts.map(artifact => artifact.taskId))
  if (ids.size !== tasks.length || commits.size !== tasks.length || qaIds.size !== tasks.length ||
      !isOrderedUnique(payload.peers.map(peer => peer.taskId)) ||
      !isOrderedUnique(payload.artifacts.map(artifact => artifact.path)) ||
      covered.size !== ids.size || [...covered].some(id => !ids.has(id))) return null
  return payload
}

export function readRetentionDecision(text: unknown): RetentionAttestationDecision | null {
  if (typeof text !== 'string' || text.length > 1024) return null
  const parsed = decisionSchema.safeParse(parseJson(text))
  return parsed.success && JSON.stringify(parsed.data) === text ? parsed.data : null
}

export function readRetentionPending(text: unknown): RetentionAttestationPending | null {
  if (typeof text !== 'string' || text.length > 1024) return null
  const parsed = pendingSchema.safeParse(parseJson(text))
  return parsed.success && JSON.stringify(parsed.data) === text ? parsed.data : null
}

export function retentionPayloadDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function hasCurrentRetentionExpiry(expiresAt: string, now: string): boolean {
  const expiry = Date.parse(expiresAt)
  const instant = Date.parse(now)
  return Number.isFinite(expiry) && new Date(expiry).toISOString() === expiresAt &&
    expiry > instant && expiry - instant <= 24 * 60 * 60 * 1000
}
