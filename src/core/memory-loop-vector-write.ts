import { createHash } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'
import { assertLoopVector } from '../semantic/memory-loop-provider.js'
import type { MemoryLoopVectorConfig } from './memory-loop-search.js'
import { hashMemoryDocSyncLockKey } from './memory-doc-sync.js'

export async function prepareMemoryLoopVector(content: string, config: MemoryLoopVectorConfig): Promise<number[]> {
  if (!config.model || config.configuredDims !== config.nativeDims ||
    !Number.isInteger(config.nativeDims) || config.nativeDims < 1 || config.nativeDims > 16000) {
    throw new Error('MEMORY_LOOP_VECTOR_CONFIG_REQUIRED')
  }
  const vector = await config.embed(content)
  assertLoopVector(vector, config.nativeDims)
  return vector
}
export interface LoopVectorWrite {
  path: string
  projectPath: string
  digest: string
  model: string
  dims: number
  vector: number[]
}
/** Write only to an exact current product document. No embedding/provider/setup effects here. */
export async function writeMemoryLoopVector(adapter: StorageAdapter, input: LoopVectorWrite): Promise<void> {
  assertLoopVector(input.vector, input.dims)
  if (!input.model || !input.path || !input.projectPath) throw new Error('MEMORY_LOOP_VECTOR_WRITE_SCOPE')
  const validate = (row: { id: number; content: string; updatedAt: string | Date } | undefined) => {
    if (!row || createHash('sha256').update(row.content).digest('hex') !== input.digest) throw new Error('MEMORY_LOOP_VECTOR_WRITE_CONTENT_CHANGED')
    return row
  }
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    db.transaction(() => {
      const row = validate(db.prepare(`SELECT id, content, updated_at AS updatedAt FROM memory_docs
        WHERE path = ? AND project_path = ? AND scope = 'workspace' AND archived = 0`).get(input.path, input.projectPath) as any)
      db.prepare(`INSERT INTO memory_doc_vectors (doc_id, model, dims, vector_json, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET model = excluded.model, dims = excluded.dims, vector_json = excluded.vector_json, updated_at = excluded.updated_at`)
        .run(row.id, input.model, input.dims, JSON.stringify(input.vector), row.updatedAt as string)
    })()
    return
  }
  const client = await adapter.requirePostgres().connect()
  try {
    await client.query('BEGIN')
    // Serialize with full-corpus replacement so doc IDs cannot change mid-write.
    await client.query('SELECT pg_advisory_xact_lock($1)', [hashMemoryDocSyncLockKey()])
    const selected = await client.query(`SELECT id, content, updated_at AS "updatedAt" FROM memory_docs
      WHERE path = $1 AND project_path = $2 AND scope = 'workspace' AND archived = 0 FOR UPDATE`, [input.path, input.projectPath])
    const row = validate(selected.rows[0])
    await client.query(`INSERT INTO memory_doc_vectors (doc_id, model, dims, vector_json, updated_at) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT(doc_id) DO UPDATE SET model = excluded.model, dims = excluded.dims, vector_json = excluded.vector_json, updated_at = excluded.updated_at`,
    [row.id, input.model, input.dims, JSON.stringify(input.vector), row.updatedAt])
    await client.query('COMMIT')
  } catch (error) {
    try { await client.query('ROLLBACK') } catch { /* Keep original write failure. */ }
    throw error
  } finally { client.release() }
}
