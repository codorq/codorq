import { z } from 'zod'
import { canonicalHash, canonicalJson } from './canonical-json.js'
import { CoreAuthError, type CorePrincipal, type CredentialTransaction } from './types.js'
import { PostgresCredentialTransaction } from './postgres-store.js'
import type { CoreChannelIntent } from './outbox.js'

const id = z.string().min(1).max(200)
const intentSchema = z.object({
  effectId: z.string().uuid(), installationId: id, workspaceId: id, namespace: id,
  actorId: id, credentialId: id, actorGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  queuedAt: z.string().datetime(), topic: z.string().min(1).max(2000), message: z.string(),
  userMetadata: z.record(z.unknown()).optional(), sourceTool: z.enum(['task_create', 'task_update', 'task_activity_ping', 'review_finding_create', 'review_finding_update', 'qa_result_add']).optional()
}).strict()

export interface CommittedCoreChannelRow {
  id: string; installation_id: string; workspace_id: string; namespace: string
  actor_id: string; actor_generation: string | number; credential_id: string
  payload: unknown; content_hash: string
}

// Hash integrity alone does not prove ownership. Every immutable scope/author
// column must agree with the previously authorized outbox payload.
export function readCommittedCoreChannelIntent(row: CommittedCoreChannelRow | undefined, installationId: string): { intent: CoreChannelIntent; contentHash: string } {
  try {
    const intent = intentSchema.parse(row?.payload)
    if (!row || intent.installationId !== installationId || row.installation_id !== installationId ||
      row.id !== intent.effectId || row.workspace_id !== intent.workspaceId || row.namespace !== intent.namespace ||
      row.actor_id !== intent.actorId || Number(row.actor_generation) !== intent.actorGeneration || row.credential_id !== intent.credentialId ||
      !intent.topic.startsWith(`workspace/${intent.workspaceId}/`) || /\*|\.\./.test(intent.topic) ||
      Buffer.byteLength(intent.message) > 65_536 || Buffer.byteLength(canonicalJson(intent)) > 70_000 || canonicalHash(intent) !== row.content_hash) throw new Error()
    return { intent, contentHash: row.content_hash }
  } catch { throw new CoreAuthError('scope_denied') }
}

const sequence = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n)
const cursorSchema = z.object({ format: z.literal(1), scope: z.string().regex(/^[a-f0-9]{64}$/), beforeSequence: sequence }).strict()

export class OwnedCoreChannelStore {
  async read(transaction: CredentialTransaction, principal: CorePrincipal, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!(transaction instanceof PostgresCredentialTransaction) || !principal.scopes.includes('channel:read')) throw new CoreAuthError('scope_denied')
    const supported = new Set(['workspaceId', 'namespace', 'topic', 'limit', 'before', 'cursor'])
    if (Object.keys(args).some(key => !supported.has(key)) || args.workspaceId !== undefined && args.workspaceId !== principal.actor.workspaceId || args.namespace !== undefined && args.namespace !== principal.actor.namespace) throw new CoreAuthError('scope_denied')
    const topic = args.topic
    if (topic !== undefined && (typeof topic !== 'string' || !topic.startsWith(`workspace/${principal.actor.workspaceId}/`) || topic.length > 2000 || /\*|\.\./.test(topic))) throw new CoreAuthError('scope_denied')
    const limit = args.limit === undefined ? 5 : args.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new CoreAuthError('scope_denied')
    // Each intent is at most70KB; five messages also fit the private serialized
    // SDK envelope budget. Larger requested limits remain upper bounds, with an
    // explicit continuation rather than silent truncation or file-cache spill.
    const pageSize = Math.min(limit, 5)
    let before: string | null = null
    if (args.before !== undefined) {
      const parsed = z.string().datetime().safeParse(args.before)
      if (!parsed.success) throw new CoreAuthError('scope_denied')
      before = parsed.data
    }
    const { installationId, workspaceId, namespace } = principal.actor
    const scope = canonicalHash({ installationId, workspaceId, namespace, topic: topic ?? null, before })
    let beforeSequence: string | null = null
    if (args.cursor !== undefined) {
      try {
        if (typeof args.cursor !== 'string' || args.cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(args.cursor)) throw new Error()
        const cursor = cursorSchema.parse(JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8')))
        if (cursor.scope !== scope) throw new Error()
        beforeSequence = cursor.beforeSequence
      } catch { throw new CoreAuthError('scope_denied') }
    }
    const rows = (await transaction.query<CommittedCoreChannelRow & { sequence: string; canonical_hash: string }>(`SELECT c.sequence::text AS sequence,
      o.id, o.installation_id, o.workspace_id, o.namespace, o.actor_id, o.actor_generation, o.credential_id,
      c.payload, o.content_hash, c.content_hash AS canonical_hash
      FROM core_auth_channel_messages c JOIN core_auth_outbox o ON o.id = c.effect_id
        AND o.installation_id = c.installation_id AND o.workspace_id = c.workspace_id
        AND o.namespace = c.namespace AND o.actor_id = c.actor_id
      WHERE c.installation_id = $1 AND c.workspace_id = $2 AND c.namespace = $3
        AND ($4::text IS NULL OR c.topic = $4) AND ($5::bigint IS NULL OR c.sequence < $5)
        AND ($6::timestamptz IS NULL OR c.intent_queued_at < $6)
      ORDER BY c.sequence DESC LIMIT $7`, [installationId, workspaceId, namespace, topic ?? null, beforeSequence, before, pageSize + 1])).rows
    const hasMore = rows.length > pageSize
    const selected = rows.slice(0, pageSize)
    const messages = selected.map(row => {
      const { intent, contentHash } = readCommittedCoreChannelIntent(row, installationId)
      if (row.canonical_hash !== contentHash || intent.workspaceId !== workspaceId || intent.namespace !== namespace || topic !== undefined && intent.topic !== topic || !sequence.safeParse(row.sequence).success) throw new CoreAuthError('scope_denied')
      return { type: 'message', topic: intent.topic, sender: intent.actorId, message: intent.message, timestamp: intent.queuedAt,
        messageId: intent.effectId, ...(intent.userMetadata ? { metadata: intent.userMetadata } : {}),
        provenance: { identityMode: 'core-credential', authorAgentId: intent.actorId, contentHash, ...(intent.sourceTool ? { sourceTool: intent.sourceTool } : {}) },
        persisted: true, delivered: false }
    })
    const nextCursor = hasMore && selected.length ? Buffer.from(JSON.stringify({ format: 1, scope, beforeSequence: selected.at(-1)!.sequence })).toString('base64url') : null
    return { ok: true, workspaceId, topic: topic ?? null, ownership: 'core-workspace', messages, count: messages.length, pageSize, hasMore, nextCursor }
  }
}
