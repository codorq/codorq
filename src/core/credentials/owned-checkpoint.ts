import { randomUUID } from 'node:crypto'
import { redactSensitiveText } from '../../security.js'
import { canonicalHash, canonicalJson } from './canonical-json.js'
import { CoreAuthError, type CorePrincipal, type CredentialTransaction } from './types.js'
import { PostgresCredentialTransaction } from './postgres-store.js'
import { boundedCorePostgresRows } from './bounded-query.js'
import { resolveCorePostgresTarget } from './postgres-targets.js'

export const CORE_CHECKPOINT_TRIGGERS = ['session_end', 'pre_compact', 'stale_recovery', 'manual_clear', 'context_overflow', 'operator'] as const
export type CoreCheckpointTrigger = typeof CORE_CHECKPOINT_TRIGGERS[number]
export const CORE_CHECKPOINT_MAX_BYTES = 16 * 1024
const MAX_LIST_ENTRIES = 32
const MAX_ENTRY_BYTES = 1000
const MAX_STATUS_BYTES = 2000
const MAX_TASK_ID_BYTES = 128
const LISTS = ['touchedFiles', 'nextSteps', 'openQuestions'] as const
// Digest, lifecycle and project selectors are absent on purpose: the shared
// workspace digest and pane lifecycle are not principal-owned continuation.
const INPUT_KEYS = new Set(['workspaceId', 'namespace', 'actorAgentId', 'agentId', 'trigger', 'activeTaskId', 'status', ...LISTS, 'detail'])
const PAYLOAD_KEYS = new Set(['activeTaskId', 'status', ...LISTS])

export interface CoreCheckpointPayload {
  activeTaskId?: string
  status?: string
  touchedFiles: string[]
  nextSteps: string[]
  openQuestions: string[]
}
export interface OwnedCoreCheckpoint {
  recordId: string
  workspaceId: string
  namespace: string
  agentId: string
  originSessionId: string
  trigger: CoreCheckpointTrigger
  payload: CoreCheckpointPayload
  contentHash: string
  updatedAt: string
}

function deny(): never { throw new CoreAuthError('scope_denied') }
function corrupt(): never { throw new CoreAuthError('policy_denied') }

function boundedText(value: unknown, maximum: number, fail: () => never): string {
  if (typeof value !== 'string') fail()
  const text = value.trim()
  if (!text || Buffer.byteLength(text) > maximum) fail()
  return text
}
function boundedList(value: unknown, fail: () => never, entryText = (entry: unknown) => boundedText(entry, MAX_ENTRY_BYTES, fail)): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) fail()
  // Array.from visits holes, so a sparse array cannot hide an undefined entry.
  return Array.from(value, entryText)
}
// Redaction can lengthen text, so bounds apply to the stored form: anything
// accepted here must also pass the reader's decode bounds.
function redactedText(value: unknown, maximum: number): string {
  if (typeof value !== 'string') deny()
  return boundedText(redactSensitiveText(value.trim()), maximum, deny)
}
function boundedPayload(payload: CoreCheckpointPayload, fail: () => never): CoreCheckpointPayload {
  if (Buffer.byteLength(canonicalJson(payload)) > CORE_CHECKPOINT_MAX_BYTES) fail()
  return payload
}
function isTrigger(value: unknown): value is CoreCheckpointTrigger {
  return typeof value === 'string' && (CORE_CHECKPOINT_TRIGGERS as readonly string[]).includes(value)
}

// Pure: runs before any checkpoint SQL or audit. Nothing is stripped, defaulted
// or silently normalized; a present undefined value refuses like any other.
export function assertCoreCheckpointInput(principal: CorePrincipal, args: unknown): { trigger: CoreCheckpointTrigger; detail: 'compact' | 'full'; payload: CoreCheckpointPayload } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) deny()
  const input = args as Record<string, unknown>
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !INPUT_KEYS.has(key)) || Object.values(input).some(value => value === undefined)) deny()
  const actor = principal.actor
  for (const [key, expected] of [['workspaceId', actor.workspaceId], ['namespace', actor.namespace], ['actorAgentId', actor.agentId], ['agentId', actor.agentId]] as const) {
    if (Object.hasOwn(input, key) && input[key] !== expected) deny()
  }
  const trigger = input.trigger
  if (!isTrigger(trigger) || input.detail !== undefined && input.detail !== 'compact' && input.detail !== 'full') deny()
  const payload: CoreCheckpointPayload = { touchedFiles: [], nextSteps: [], openQuestions: [] }
  for (const key of LISTS) payload[key] = boundedList(input[key], deny, entry => redactedText(entry, MAX_ENTRY_BYTES))
  if (Object.hasOwn(input, 'activeTaskId')) {
    const id = boundedText(input.activeTaskId, MAX_TASK_ID_BYTES, deny)
    if (id !== input.activeTaskId || /[\u0000-\u001f\u007f]/.test(id)) deny()
    payload.activeTaskId = id
  }
  if (Object.hasOwn(input, 'status')) payload.status = redactedText(input.status, MAX_STATUS_BYTES)
  if (payload.activeTaskId === undefined && payload.status === undefined && LISTS.every(key => payload[key].length === 0)) throw new CoreAuthError('policy_denied')
  return { trigger, detail: input.detail === 'full' ? 'full' : 'compact', payload: boundedPayload(payload, deny) }
}

function decodePayload(value: unknown): CoreCheckpointPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Reflect.ownKeys(value).some(key => typeof key !== 'string' || !PAYLOAD_KEYS.has(key))) corrupt()
  const stored = value as Record<string, unknown>
  const payload: CoreCheckpointPayload = { touchedFiles: [], nextSteps: [], openQuestions: [] }
  for (const key of LISTS) {
    if (!Array.isArray(stored[key])) corrupt()
    payload[key] = boundedList(stored[key], corrupt)
  }
  if (stored.activeTaskId !== undefined) payload.activeTaskId = boundedText(stored.activeTaskId, MAX_TASK_ID_BYTES, corrupt)
  if (stored.status !== undefined) payload.status = boundedText(stored.status, MAX_STATUS_BYTES, corrupt)
  // Stored text was trimmed before hashing; any drift is corruption, not input.
  if (canonicalJson(payload) !== canonicalJson(stored)) corrupt()
  return boundedPayload(payload, corrupt)
}

function ownership(checkpoint: Pick<OwnedCoreCheckpoint, 'recordId' | 'workspaceId' | 'namespace' | 'agentId' | 'originSessionId' | 'contentHash'>, installationId: string): string {
  return canonicalHash({ installationId, recordId: checkpoint.recordId, workspaceId: checkpoint.workspaceId, namespace: checkpoint.namespace,
    agentId: checkpoint.agentId, originSessionId: checkpoint.originSessionId, contentHash: checkpoint.contentHash })
}
function isoTime(value: unknown, fail: () => never): string {
  const at = new Date(value as string)
  if (typeof value !== 'string' && !(value instanceof Date) || Number.isNaN(at.getTime())) fail()
  return at.toISOString()
}
function queryPort(transaction: CredentialTransaction): PostgresCredentialTransaction {
  if (!(transaction instanceof PostgresCredentialTransaction)) deny()
  return transaction
}

const READ_COLUMNS = ['installationId', 'workspaceId', 'namespace', 'agentId', 'recordId', 'originSessionId', 'checkpointTrigger', 'payload', 'contentHash', 'ownershipHash', 'updatedAt'] as const

// One current continuation row per authenticated actor. Every key comes from the
// principal; it never reads or writes the legacy agent_checkpoint row, the shared
// digest or a lifecycle cycle, and it confers no claim, liveness or ACK.
export class OwnedCoreCheckpointStore {
  async capture(transaction: CredentialTransaction, principal: CorePrincipal, args: unknown): Promise<{ checkpoint: OwnedCoreCheckpoint; detail: 'compact' | 'full' }> {
    if (!principal.scopes.includes('continuation:write')) deny()
    const { trigger, detail, payload } = assertCoreCheckpointInput(principal, args)
    const tx = queryPort(transaction)
    if (payload.activeTaskId !== undefined) {
      // Defence in depth: authorization already resolved activeTaskId as a task
      // target; recheck inside the writer transaction. Scope only, never claim authority.
      const target = await resolveCorePostgresTarget(tx, 'task', payload.activeTaskId)
      if (!target || target.workspaceId !== principal.actor.workspaceId || target.namespace !== principal.actor.namespace) deny()
    }
    const actor = principal.actor
    const base = { recordId: randomUUID(), workspaceId: actor.workspaceId, namespace: actor.namespace, agentId: actor.agentId,
      originSessionId: actor.runtimeSessionId, trigger, payload, contentHash: canonicalHash(payload) }
    const ownershipHash = ownership(base, actor.installationId)
    const rows = (await tx.query(`INSERT INTO core_auth_checkpoints (installation_id, workspace_id, namespace, agent_id, record_id, origin_session_id,
        actor_generation, credential_id, trigger, payload, content_hash, ownership_hash, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, NOW())
      ON CONFLICT (installation_id, workspace_id, namespace, agent_id) DO UPDATE SET record_id = EXCLUDED.record_id,
        origin_session_id = EXCLUDED.origin_session_id, actor_generation = EXCLUDED.actor_generation, credential_id = EXCLUDED.credential_id,
        trigger = EXCLUDED.trigger, payload = EXCLUDED.payload, content_hash = EXCLUDED.content_hash,
        ownership_hash = EXCLUDED.ownership_hash, updated_at = EXCLUDED.updated_at
      RETURNING record_id, updated_at`, [actor.installationId, base.workspaceId, base.namespace, base.agentId, base.recordId, base.originSessionId,
      actor.generation, principal.credentialId, trigger, JSON.stringify(payload), base.contentHash, ownershipHash])).rows
    if (rows.length !== 1 || rows[0].record_id !== base.recordId) corrupt()
    const checkpoint: OwnedCoreCheckpoint = { ...base, updatedAt: isoTime(rows[0].updated_at, corrupt) }
    await tx.audit({ action: `checkpoint_captured:${base.recordId}:${base.contentHash}`, agentId: actor.agentId, credentialId: principal.credentialId, generation: actor.generation, at: Date.now() })
    return { checkpoint, detail }
  }

  async read(transaction: CredentialTransaction, principal: CorePrincipal): Promise<OwnedCoreCheckpoint | null> {
    if (!principal.scopes.includes('work:read')) deny()
    queryPort(transaction)
    const actor = principal.actor
    const rows = await boundedCorePostgresRows<Record<string, unknown>>(`SELECT installation_id AS "installationId", workspace_id AS "workspaceId",
        namespace AS "namespace", agent_id AS "agentId", record_id AS "recordId", origin_session_id AS "originSessionId",
        trigger AS "checkpointTrigger", payload AS "payload", content_hash AS "contentHash", ownership_hash AS "ownershipHash", updated_at AS "updatedAt"
      FROM core_auth_checkpoints WHERE installation_id = $1 AND workspace_id = $2 AND namespace = $3 AND agent_id = $4 LIMIT 2`,
    [actor.installationId, actor.workspaceId, actor.namespace, actor.agentId], READ_COLUMNS)
    if (rows.length === 0) return null
    const row = rows[0]
    const { recordId, originSessionId, checkpointTrigger, contentHash, ownershipHash } = row
    // Corrupt, duplicate or foreign rows refuse the whole view; they are never absent.
    if (rows.length !== 1 || Reflect.ownKeys(row).length !== READ_COLUMNS.length || row.installationId !== actor.installationId ||
      row.workspaceId !== actor.workspaceId || row.namespace !== actor.namespace || row.agentId !== actor.agentId ||
      typeof recordId !== 'string' || !recordId || typeof originSessionId !== 'string' || !originSessionId ||
      !isTrigger(checkpointTrigger) || typeof contentHash !== 'string' || typeof ownershipHash !== 'string') corrupt()
    const payload = decodePayload(row.payload)
    const checkpoint: OwnedCoreCheckpoint = { recordId, workspaceId: actor.workspaceId, namespace: actor.namespace, agentId: actor.agentId,
      originSessionId, trigger: checkpointTrigger, payload, contentHash, updatedAt: isoTime(row.updatedAt, corrupt) }
    if (canonicalHash(payload) !== contentHash || ownership(checkpoint, actor.installationId) !== ownershipHash) corrupt()
    return checkpoint
  }
}
