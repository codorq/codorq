import type pg from 'pg'
import { randomUUID } from 'node:crypto'
import { redactSensitiveText } from '../../security.js'
import { canonicalHash, canonicalJson } from './canonical-json.js'
import { CoreAuthError, type CorePrincipal, type CredentialTransaction } from './types.js'
import { PostgresCredentialTransaction } from './postgres-store.js'
import { assertOutsidePostgresTransaction } from '../../db/postgres-transaction-context.js'
import { currentCorePrincipal, currentCoreTool } from './execution-context.js'
import { coreToolScope } from './tool-policy.js'

export interface CoreChannelIntent {
  effectId: string
  installationId: string
  workspaceId: string
  namespace: string
  actorId: string
  credentialId: string
  actorGeneration: number
  queuedAt: string
  topic: string
  message: string
  userMetadata?: Record<string, unknown>
  sourceTool?: string
}

export interface CoreEffectReceipt {
  effectId: string
  state: 'queued' | 'persisted' | 'delivered' | 'failed'
  queued: boolean
  persisted: boolean
  delivered: boolean
  attempts?: number
  error?: 'delivery_unverified' | 'payload_integrity_failed' | 'attempt_replaced'
}

export interface CoreJournalAck { effectId: string; contentHash: string; persisted: boolean; delivered: boolean }

function redactedMetadata(value: unknown, depth = 0): unknown {
  if (depth > 8) throw new CoreAuthError('scope_denied')
  if (typeof value === 'string') return redactSensitiveText(value)
  if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value) && value.length <= 100) return value.map(item => redactedMetadata(item, depth + 1))
  if (value && typeof value === 'object' && Object.keys(value).length <= 100) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /^(?:token|access_token|api_key|password|secret|capability)$/i.test(key) ? '[REDACTED]' : redactedMetadata(item, depth + 1)]))
  throw new CoreAuthError('scope_denied')
}

export async function stageCoreChannelIntent(transaction: CredentialTransaction, principal: CorePrincipal, input: { topic: string; message: string; metadata?: Record<string, unknown> }): Promise<CoreEffectReceipt> {
  if (!principal.scopes.includes('channel:write')) throw new CoreAuthError('scope_denied')
  return stageIntent(transaction, principal, input)
}

// Trusted domain notices are part of the authorized mutation, not an arbitrary
// channel-post privilege. Only the host's current mutation tool can reach this
// port; public channel_post still requires its own channel:write scope.
export async function stageCoreServiceChannelIntent(input: { topic: string; message: string; metadata?: Record<string, unknown>; workspaceId?: string }): Promise<CoreEffectReceipt> {
  const principal = currentCorePrincipal()
  const tool = currentCoreTool()
  if (!principal || !tool || !['task_create', 'task_update', 'task_transition', 'task_activity_ping', 'review_finding_create', 'review_finding_update', 'qa_result_add'].includes(tool) || !principal.scopes.includes(coreToolScope(tool)) || input.workspaceId !== undefined && input.workspaceId !== principal.actor.workspaceId) throw new CoreAuthError('scope_denied')
  return stageIntent(new PostgresCredentialTransaction(principal.actor.installationId, 'request'), principal, input, tool)
}

async function stageIntent(transaction: CredentialTransaction, principal: CorePrincipal, input: { topic: string; message: string; metadata?: Record<string, unknown> }, sourceTool?: string): Promise<CoreEffectReceipt> {
  if (!(transaction instanceof PostgresCredentialTransaction) || typeof input.topic !== 'string' || input.topic.length > 2000 || typeof input.message !== 'string' || !input.topic.startsWith(`workspace/${principal.actor.workspaceId}/`) || /\*|\.\./.test(input.topic) || Buffer.byteLength(input.message) > 65_536) throw new CoreAuthError('scope_denied')
  const effectId = randomUUID()
  const intent: CoreChannelIntent = { effectId, installationId: principal.actor.installationId, workspaceId: principal.actor.workspaceId, namespace: principal.actor.namespace, actorId: principal.actor.agentId, credentialId: principal.credentialId, actorGeneration: principal.actor.generation, queuedAt: new Date().toISOString(), topic: input.topic, message: redactSensitiveText(input.message), ...(sourceTool ? { sourceTool } : {}), ...(input.metadata ? { userMetadata: redactedMetadata(input.metadata) as Record<string, unknown> } : {}) }
  if (Buffer.byteLength(canonicalJson(intent)) > 70_000) throw new CoreAuthError('scope_denied')
  await transaction.query(`INSERT INTO core_auth_outbox (id, installation_id, workspace_id, namespace, actor_id, actor_generation, credential_id, payload, content_hash, state, queued_at, attempts, retry_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, 'queued', NOW(), 0, NOW())`, [effectId, intent.installationId, intent.workspaceId, intent.namespace, intent.actorId, intent.actorGeneration, intent.credentialId, JSON.stringify(intent), canonicalHash(intent)])
  await transaction.audit({ action: `channel_intent_queued:${effectId}`, agentId: intent.actorId, credentialId: intent.credentialId, generation: intent.actorGeneration, at: Date.now() })
  return { effectId, state: 'queued', queued: true, persisted: false, delivered: false }
}

interface Claim { effectId: string; intent: CoreChannelIntent; contentHash: string; attemptId: string; attempts: number }

// An outbox intent committed before revocation is prior authorized work. Its
// delivery does not borrow a model credential or hold registry/policy SQL locks
// during IPC. Private response disclosure is a separate fresh-auth boundary.
export class CoreChannelOutbox {
  constructor(private readonly pool: pg.Pool, private readonly installationId: string, private readonly deliver: (effectId: string) => Promise<CoreJournalAck>) {}

  private async claim(effectId?: string): Promise<Claim | null> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const row = (await client.query(`SELECT id, payload, content_hash, attempts FROM core_auth_outbox
        WHERE installation_id = $1 AND ($2::text IS NULL OR id = $2)
        AND attempts < 8 AND retry_at <= NOW() AND (state IN ('queued', 'failed') OR (state = 'in_flight' AND lease_until < NOW()))
        ORDER BY queued_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [this.installationId, effectId ?? null])).rows[0]
      if (!row) { await client.query('COMMIT'); return null }
      const attemptId = randomUUID()
      await client.query("UPDATE core_auth_outbox SET state = 'in_flight', attempt_id = $2, attempts = attempts + 1, lease_until = NOW() + INTERVAL '30 seconds' WHERE id = $1", [row.id, attemptId])
      await client.query("INSERT INTO core_auth_outbox_attempts (effect_id, attempt_id, started_at, state) VALUES ($1, $2, NOW(), 'in_flight')", [row.id, attemptId])
      await client.query('COMMIT')
      return { effectId: row.id, intent: row.payload, contentHash: row.content_hash, attemptId, attempts: Number(row.attempts) + 1 }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  async drainOne(effectId?: string): Promise<CoreEffectReceipt | null> {
    assertOutsidePostgresTransaction()
    const claim = await this.claim(effectId)
    if (!claim) return null
    let error: CoreEffectReceipt['error'] = 'delivery_unverified'
    let ack: CoreJournalAck | undefined
    let intact = false
    try { intact = claim.intent.effectId === claim.effectId && claim.intent.installationId === this.installationId && canonicalHash(claim.intent) === claim.contentHash } catch { /* Invalid payload remains failed, never forwarded. */ }
    if (intact) {
      try {
        const result = await this.deliver(claim.effectId)
        if (result.effectId === claim.effectId && result.contentHash === claim.contentHash && result.persisted === true && typeof result.delivered === 'boolean') ack = result
      } catch { /* Lost ACK/IPC failure remains unverified and retryable. */ }
    } else { error = 'payload_integrity_failed' }
    const state = ack ? ack.delivered ? 'delivered' : 'persisted' : 'failed'
    const client = await this.pool.connect()
    let currentAttempt = false
    try {
      await client.query('BEGIN')
      const changed = await client.query(`UPDATE core_auth_outbox SET state = $3, persisted_at = CASE WHEN $4 THEN NOW() ELSE persisted_at END,
        delivered_at = CASE WHEN $5 THEN NOW() ELSE delivered_at END, last_error = $6, lease_until = NULL,
        retry_at = NOW() + INTERVAL '1 second' * LEAST(60, POWER(2, attempts))
        WHERE installation_id = $1 AND id = $2 AND attempt_id = $7 RETURNING id`, [this.installationId, claim.effectId, state, Boolean(ack), ack?.delivered === true, ack ? null : error, claim.attemptId])
      currentAttempt = Boolean(changed.rowCount)
      await client.query('UPDATE core_auth_outbox_attempts SET finished_at = NOW(), state = $3, error = $4 WHERE effect_id = $1 AND attempt_id = $2', [claim.effectId, claim.attemptId, currentAttempt ? state : 'attempt_replaced', currentAttempt ? ack ? null : error : 'attempt_replaced'])
      await client.query('COMMIT')
    } catch (failure) {
      await client.query('ROLLBACK')
      throw failure
    } finally { client.release() }
    if (!currentAttempt) return { effectId: claim.effectId, state: 'failed', queued: true, persisted: false, delivered: false, attempts: claim.attempts, error: 'attempt_replaced' }
    return { effectId: claim.effectId, state, queued: true, persisted: Boolean(ack), delivered: ack?.delivered === true, attempts: claim.attempts, ...(ack ? {} : { error }) }
  }

  // Called by the trusted journal consumer. IPC supplies ONLY the public effect
  // ID; actor, scope and content come from this committed authoritative record.
  async loadCommittedIntent(effectId: string): Promise<{ intent: CoreChannelIntent; contentHash: string } | null> {
    assertOutsidePostgresTransaction()
    const row = (await this.pool.query('SELECT payload, content_hash FROM core_auth_outbox WHERE installation_id = $1 AND id = $2', [this.installationId, effectId])).rows[0]
    try {
      if (!row || row.payload.effectId !== effectId || row.payload.installationId !== this.installationId || canonicalHash(row.payload) !== row.content_hash) return null
    } catch { return null }
    return { intent: row.payload, contentHash: row.content_hash }
  }
}
