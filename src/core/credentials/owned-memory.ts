import { createHash, randomUUID } from 'node:crypto'
import { redactSensitiveText } from '../../security.js'
import { canonicalHash } from './canonical-json.js'
import { CoreAuthError, type CorePrincipal, type CredentialTransaction } from './types.js'
import { PostgresCredentialTransaction } from './postgres-store.js'

export interface OwnedCoreMemory {
  id: string
  reference: string
  workspaceId: string
  namespace: string
  authorAgentId: string
  originSessionId: string
  kind: 'capture' | 'document' | 'candidate'
  state: 'captured' | 'draft'
  content: string
  contentHash: string
  version: number
}

function queryPort(tx: CredentialTransaction): PostgresCredentialTransaction {
  if (!(tx instanceof PostgresCredentialTransaction)) throw new CoreAuthError('scope_denied')
  return tx
}
function textHash(content: string): string { return createHash('sha256').update(content).digest('hex') }
function ownership(object: Pick<OwnedCoreMemory, 'id' | 'workspaceId' | 'namespace' | 'authorAgentId' | 'originSessionId' | 'kind' | 'contentHash'>, installationId: string): string {
  return canonicalHash({ installationId, id: object.id, workspaceId: object.workspaceId, namespace: object.namespace, authorAgentId: object.authorAgentId, originSessionId: object.originSessionId, kind: object.kind, contentHash: object.contentHash })
}
function readRow(row: Record<string, any>, principal: CorePrincipal): OwnedCoreMemory {
  const object: OwnedCoreMemory = { id: row.id, reference: `core-memory:${row.id}@${row.content_hash}`, workspaceId: row.workspace_id, namespace: row.namespace, authorAgentId: row.author_agent_id, originSessionId: row.origin_session_id, kind: row.kind, state: row.kind === 'candidate' ? 'draft' : 'captured', content: row.content, contentHash: row.content_hash, version: Number(row.version) }
  if (row.installation_id !== principal.actor.installationId || object.workspaceId !== principal.actor.workspaceId || object.namespace !== principal.actor.namespace || typeof object.originSessionId !== 'string' || !object.originSessionId || !['capture', 'document', 'candidate'].includes(object.kind) || typeof object.content !== 'string' || object.contentHash !== textHash(object.content) || row.ownership_hash !== ownership(object, principal.actor.installationId) || !Number.isSafeInteger(object.version) || object.version < 1) throw new CoreAuthError('scope_denied')
  return object
}

// Only new authenticated core objects are owned here. This does not authorize,
// import or rewrite a legacy/global/shared file, even with a matching projectPath.
// A future reviewed mapping/extraction must bind canonical object AND content.
export class OwnedCoreMemoryStore {
  async capture(transaction: CredentialTransaction, principal: CorePrincipal, input: { content: string; kind?: OwnedCoreMemory['kind'] }): Promise<OwnedCoreMemory> {
    if (!principal.scopes.includes('memory:write') || typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content) > 65_536 || input.kind && !['capture', 'document', 'candidate'].includes(input.kind)) throw new CoreAuthError('scope_denied')
    const tx = queryPort(transaction)
    const content = redactSensitiveText(input.content)
    const object: OwnedCoreMemory = { id: randomUUID(), reference: '', workspaceId: principal.actor.workspaceId, namespace: principal.actor.namespace, authorAgentId: principal.actor.agentId, originSessionId: principal.actor.runtimeSessionId, kind: input.kind ?? 'capture', state: input.kind === 'candidate' ? 'draft' : 'captured', content, contentHash: textHash(content), version: 1 }
    object.reference = `core-memory:${object.id}@${object.contentHash}`
    const ownedHash = ownership(object, principal.actor.installationId)
    await tx.query(`INSERT INTO core_auth_memory_objects (installation_id, id, workspace_id, namespace, author_agent_id, kind, content, content_hash, ownership_hash, origin_session_id, version, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, NOW(), NOW())`, [principal.actor.installationId, object.id, object.workspaceId, object.namespace, object.authorAgentId, object.kind, object.content, object.contentHash, ownedHash, object.originSessionId])
    await tx.query(`INSERT INTO core_auth_memory_versions (installation_id, object_id, version, content, content_hash, ownership_hash, created_at)
      VALUES ($1, $2, 1, $3, $4, $5, NOW())`, [principal.actor.installationId, object.id, object.content, object.contentHash, ownedHash])
    await tx.audit({ action: `memory_captured:${object.id}:${object.contentHash}`, agentId: principal.actor.agentId, credentialId: principal.credentialId, generation: principal.actor.generation, at: Date.now() })
    return object
  }

  async get(transaction: CredentialTransaction, principal: CorePrincipal, reference: string): Promise<OwnedCoreMemory> {
    if (!principal.scopes.includes('memory:read')) throw new CoreAuthError('scope_denied')
    const match = /^core-memory:([0-9a-f-]{36})(?:@([0-9a-f]{64}))?$/.exec(reference)
    if (!match) throw new CoreAuthError('scope_denied')
    const row = (await queryPort(transaction).query(`SELECT * FROM core_auth_memory_objects
      WHERE installation_id = $1 AND workspace_id = $2 AND namespace = $3 AND id = $4`, [principal.actor.installationId, principal.actor.workspaceId, principal.actor.namespace, match[1]])).rows[0]
    if (!row) throw new CoreAuthError('scope_denied')
    const object = readRow(row, principal)
    if (match[2] && match[2] !== object.contentHash) throw new CoreAuthError('scope_denied')
    return object
  }

  async search(transaction: CredentialTransaction, principal: CorePrincipal, input: { query?: string; limit?: number; kind?: OwnedCoreMemory['kind']; sessionId?: string } = {}): Promise<OwnedCoreMemory[]> {
    if (!principal.scopes.includes('memory:read') || input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 2000)) throw new CoreAuthError('scope_denied')
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)))
    if (!Number.isFinite(limit) || input.kind && !['capture', 'document', 'candidate'].includes(input.kind)) throw new CoreAuthError('scope_denied')
    const rows = (await queryPort(transaction).query(`SELECT * FROM core_auth_memory_objects
      WHERE installation_id = $1 AND workspace_id = $2 AND namespace = $3
      AND ($4::text IS NULL OR kind = $4) AND content ILIKE $5 AND ($7::text IS NULL OR origin_session_id = $7)
      ORDER BY updated_at DESC, id LIMIT $6`, [principal.actor.installationId, principal.actor.workspaceId, principal.actor.namespace, input.kind ?? null, `%${input.query ?? ''}%`, limit, input.sessionId ?? null])).rows
    return rows.map(row => readRow(row, principal))
  }

  async updateDraftCandidate(transaction: CredentialTransaction, principal: CorePrincipal, reference: string, content: string): Promise<OwnedCoreMemory> {
    if (!principal.scopes.includes('memory:write') || !principal.scopes.includes('memory:read') || typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 65_536) throw new CoreAuthError('scope_denied')
    const tx = queryPort(transaction)
    const current = await this.get(tx, principal, reference)
    if (current.kind !== 'candidate' || current.authorAgentId !== principal.actor.agentId) throw new CoreAuthError('policy_denied')
    const next = { ...current, content: redactSensitiveText(content), version: current.version + 1 }
    next.contentHash = textHash(next.content)
    next.reference = `core-memory:${next.id}@${next.contentHash}`
    const hash = ownership(next, principal.actor.installationId)
    const result = await tx.query(`UPDATE core_auth_memory_objects SET content = $5, content_hash = $6, ownership_hash = $7, version = version + 1, updated_at = NOW()
      WHERE installation_id = $1 AND workspace_id = $2 AND namespace = $3 AND id = $4 AND version = $8 RETURNING id`, [principal.actor.installationId, principal.actor.workspaceId, principal.actor.namespace, next.id, next.content, next.contentHash, hash, current.version])
    if (!result.rowCount) throw new CoreAuthError('binding_conflict')
    await tx.query(`INSERT INTO core_auth_memory_versions (installation_id, object_id, version, content, content_hash, ownership_hash, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())`, [principal.actor.installationId, next.id, next.version, next.content, next.contentHash, hash])
    await tx.audit({ action: `memory_candidate_updated:${next.id}:${next.contentHash}`, agentId: principal.actor.agentId, credentialId: principal.credentialId, generation: principal.actor.generation, at: Date.now() })
    return next
  }
}
