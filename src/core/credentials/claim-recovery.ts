import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { CoreCredentialAuthority } from './authority.js'
import { canonicalHash } from './canonical-json.js'
import { PostgresCredentialTransaction } from './postgres-store.js'
import { readCurrentCoreActorPolicy } from './postgres-policy.js'
import { CoreAuthError, type CoreActor, type CredentialTransaction } from './types.js'

export const CORE_CLAIM_MANIFEST_MAX_BYTES = 1024 * 1024
const MANIFEST_TTL_MS = 5 * 60 * 1000
const MAX_CLAIMS = 512
const id = z.string().min(1).max(200)
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const claimSchema = z.object({ taskId: id, listId: z.string().min(1).max(450), status: id, updatedAt: id, metadataHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export const coreClaimManifestSchema = z.object({
  format: z.literal(1), recoveryId: z.string().uuid(), installationGeneration: positive,
  actor: z.object({ installationId: id, workspaceId: id, namespace: id, agentId: id, runtimeSessionId: id, previousRuntimeSessionId: id, family: id, generation: positive }).strict(),
  issuedAt: positive, expiresAt: positive, claims: z.array(claimSchema).max(MAX_CLAIMS)
}).strict()
export type CoreClaimRecoveryManifest = z.infer<typeof coreClaimManifestSchema>
interface ClaimRow { id: string; list_id: string; status: string; updated_at: string; metadata_json: string; list_metadata: string | null; workspace_id: string | null; namespace: string | null }

function record(raw: string | null): Record<string, unknown> {
  try {
    const result = JSON.parse(raw ?? '{}')
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error()
    return result
  } catch { throw new CoreAuthError('policy_denied') }
}
function hashMetadata(raw: string): string { return createHash('sha256').update(raw).digest('hex') }
function actorSnapshot(actor: Readonly<CoreActor>): CoreClaimRecoveryManifest['actor'] {
  if (!actor.previousRuntimeSessionId) throw new CoreAuthError('policy_denied')
  return { installationId: actor.installationId, workspaceId: actor.workspaceId, namespace: actor.namespace, agentId: actor.agentId, runtimeSessionId: actor.runtimeSessionId, previousRuntimeSessionId: actor.previousRuntimeSessionId, family: actor.family, generation: actor.generation }
}

async function currentClaims(transaction: CredentialTransaction, actor: Readonly<CoreActor>, membershipBarrier = false): Promise<{ tx: PostgresCredentialTransaction; rows: ClaimRow[]; claims: CoreClaimRecoveryManifest['claims'] }> {
  if (!(transaction instanceof PostgresCredentialTransaction)) throw new CoreAuthError('policy_denied')
  const tx = transaction
  // Bound policy/row-lock and inventory scans for this private maintenance
  // operation even when the surrounding pool has no statement timeout.
  await tx.query("SET LOCAL statement_timeout = '5s'")
  const policy = await readCurrentCoreActorPolicy(tx, actor)
  if (!policy.active || !policy.familyEnabled || !policy.workspaceAvailable || policy.agentId !== actor.agentId || policy.runtimeSessionId !== actor.runtimeSessionId || policy.workspaceId !== actor.workspaceId || policy.namespace !== actor.namespace || policy.family !== actor.family) throw new CoreAuthError('policy_denied')
  // Only explicit private recovery takes this short membership barrier; ordinary
  // requests never do. It closes scheduler INSERT/assignment phantoms without
  // changing the global request path. NOWAIT refuses contention while actor
  // locks are held. There is no file, SDK, channel/IPC or native work under it.
  if (membershipBarrier) await tx.query('LOCK TABLE tasks IN SHARE ROW EXCLUSIVE MODE NOWAIT')
  // Conservative inventory: include retained nonterminal routing pins too. A foreign
  // or orphaned task naming this actor must not disappear through an inner join
  // and become an implicitly recovered claim when the global fence is cleared.
  const rows = (await tx.query<ClaimRow>(`SELECT t.id, t.list_id, t.status,
      to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at, t.metadata_json,
      l.metadata_json AS list_metadata, w.id AS workspace_id, w.namespace
    FROM tasks t LEFT JOIN task_lists l ON l.id = t.list_id
    LEFT JOIN workspaces w ON l.id = w.namespace || '::workspace-' || w.id
    WHERE t.status NOT IN ('tested', 'done', 'cancelled') AND
      (t.metadata_json::jsonb ->> 'assignedAgentId' = $1
       OR t.metadata_json::jsonb #>> '{routing,assignedAgentId}' = $1)
    ORDER BY t.id LIMIT $2 FOR UPDATE OF t`, [actor.agentId, MAX_CLAIMS + 1])).rows
  if (rows.length > MAX_CLAIMS) throw new CoreAuthError('policy_denied')
  const seen = new Set<string>()
  const claims = rows.map(row => {
    if (seen.has(row.id) || row.workspace_id !== actor.workspaceId || row.namespace !== actor.namespace || row.list_id !== `${actor.namespace}::workspace-${actor.workspaceId}` || typeof row.metadata_json !== 'string' || typeof row.updated_at !== 'string' || !Number.isFinite(Date.parse(row.updated_at))) throw new CoreAuthError('policy_denied')
    seen.add(row.id)
    const metadata = record(row.metadata_json)
    const routing = metadata.routing === undefined ? {} : record(JSON.stringify(metadata.routing))
    for (const scope of [metadata, record(row.list_metadata)]) {
      if (scope.workspaceId !== undefined && scope.workspaceId !== actor.workspaceId || scope.namespace !== undefined && scope.namespace !== actor.namespace) throw new CoreAuthError('policy_denied')
    }
    const owners = [metadata.assignedAgentId, routing.assignedAgentId].filter(value => value !== undefined && value !== null && value !== '')
    if (!owners.length || owners.some(value => value !== actor.agentId)) throw new CoreAuthError('policy_denied')
    return { taskId: row.id, listId: row.list_id, status: row.status, updatedAt: row.updated_at, metadataHash: hashMetadata(row.metadata_json) }
  })
  return { tx, rows, claims }
}

// Source executor behind the private capability/FD issuer only. It never uses
// the generic stale-assignment helper (which changes owners and phases), never
// touches a terminal, and cannot act through a model's task/continuation scope.
export class PostgresCoreClaimRecovery {
  constructor(private readonly authority: CoreCredentialAuthority, private readonly now: () => number = Date.now) {}

  async inspect(agentId: string): Promise<CoreClaimRecoveryManifest> {
    return this.authority.inspectClaimRecovery(agentId, async (tx, actor) => {
      const { claims } = await currentClaims(tx, actor)
      const issuedAt = this.now()
      return coreClaimManifestSchema.parse({ format: 1, recoveryId: randomUUID(), installationGeneration: tx.installationGeneration, actor: actorSnapshot(actor), issuedAt, expiresAt: issuedAt + MANIFEST_TTL_MS, claims })
    })
  }

  async recover(raw: unknown, approvedHash: string): Promise<number> {
    const manifest = coreClaimManifestSchema.parse(raw)
    if (canonicalHash(manifest) !== approvedHash || manifest.expiresAt <= this.now() || manifest.issuedAt > this.now() || manifest.expiresAt - manifest.issuedAt !== MANIFEST_TTL_MS) throw new CoreAuthError('policy_denied')
    let recovered = 0
    await this.authority.recoverClaims(manifest.actor.agentId, async (transaction, actor) => {
      if (!(transaction instanceof PostgresCredentialTransaction) || transaction.installationGeneration !== manifest.installationGeneration || canonicalHash(actorSnapshot(actor)) !== canonicalHash(manifest.actor)) throw new CoreAuthError('policy_denied')
      const { tx, rows, claims } = await currentClaims(transaction, actor, true)
      if (canonicalHash(claims) !== canonicalHash(manifest.claims)) throw new CoreAuthError('policy_denied')
      if (manifest.expiresAt <= this.now()) throw new CoreAuthError('policy_denied')
      const expected: CoreClaimRecoveryManifest['claims'] = []
      for (const row of rows) {
        const metadata = record(row.metadata_json)
        const priorRecovery = metadata.coreClaimRecovery
        const at = this.now()
        if (manifest.expiresAt <= at) throw new CoreAuthError('policy_denied')
        const next = { ...metadata, coreClaimRecovery: { recoveryId: manifest.recoveryId, manifestHash: approvedHash, installationId: actor.installationId, generation: actor.generation, fromSessionId: actor.previousRuntimeSessionId, toSessionId: actor.runtimeSessionId, recoveredAt: new Date(at).toISOString(), ...(priorRecovery === undefined ? {} : { previousRecordHash: canonicalHash(priorRecovery) }) } }
        // Preserve the original PostgreSQL microsecond version in the CAS;
        // normalize our new millisecond timestamp to that same six-digit form
        // so the post-write inventory matches the database projection exactly.
        const updatedAt = new Date(Math.max(at, Date.parse(row.updated_at) + 1)).toISOString().replace('Z', '000Z')
        const metadataJson = JSON.stringify(next)
        const changed = await tx.query(`UPDATE tasks SET metadata_json = $2, updated_at = $3
          WHERE id = $1 AND list_id = $4 AND status = $5 AND updated_at = $6 AND metadata_json IS NOT DISTINCT FROM $7 RETURNING id`, [row.id, metadataJson, updatedAt, row.list_id, row.status, row.updated_at, row.metadata_json])
        if (changed.rowCount !== 1) throw new CoreAuthError('policy_denied')
        expected.push({ taskId: row.id, listId: row.list_id, status: row.status, updatedAt, metadataHash: hashMetadata(metadataJson) })
        await tx.query(`INSERT INTO task_events (list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at)
          VALUES ($1, $2, 'core_claim_recovered', 'system', NULL, $3, $4)`, [row.list_id, row.id, JSON.stringify({ namespace: actor.namespace, recoveryId: manifest.recoveryId, manifestHash: approvedHash, fromSessionId: actor.previousRuntimeSessionId, toSessionId: actor.runtimeSessionId, generation: actor.generation }), new Date(at).toISOString()])
        recovered++
      }
      // Verify the post-write set too (including any DB-derived mutation), not
      // merely the row count returned by individual UPDATE statements.
      const current = await currentClaims(transaction, actor)
      if (canonicalHash(current.claims) !== canonicalHash(expected)) throw new CoreAuthError('policy_denied')
      // Expiry during a long batch rolls back every row and keeps the global
      // fence. The registry store also rechecks the external host generation.
      if (manifest.expiresAt <= this.now()) throw new CoreAuthError('policy_denied')
      return { recoveryId: manifest.recoveryId, manifestHash: approvedHash, claimCount: recovered, installationGeneration: transaction.installationGeneration, actorGeneration: actor.generation, fromRuntimeSessionId: actor.previousRuntimeSessionId!, toRuntimeSessionId: actor.runtimeSessionId }
    })
    return recovered
  }
}
