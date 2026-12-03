import {
  buildIndexableMemoryBlocks,
  loadMemoryDocStats,
  loadMemoryDocStatsPostgres,
  loadMemoryDocVectorsByPath
} from './memory.js'
import {
  embedSemanticTextAsync,
  isRealSemanticProvider,
  type SemanticRuntimeConfig
} from '../semantic/provider.js'
import type { MarkdownMemoryDoc } from '../memory/files.js'
import type { StorageAdapter } from '../db/adapter.js'

export interface MemoryVectorBackfillProgress {
  batch: number
  processed: number
  embedded: number
  failed: number
  total: number
}

export interface MemoryVectorBackfillOptions {
  batchSize?: number
  limit?: number
  dryRun?: boolean
  onProgress?: (progress: MemoryVectorBackfillProgress) => void
}

export interface MemoryVectorBackfillResult extends MemoryVectorBackfillProgress {
  provider: SemanticRuntimeConfig['provider']
  model: string
  dims: number
  dryRun: boolean
}

export interface MemoryDocSyncDeps {
  getAdapter: () => StorageAdapter
  getSqliteDb: () => any
  semantic: SemanticRuntimeConfig
  logEvent: (event: { action: string; entity: string; metadata?: Record<string, unknown> }) => void
  formatErrorMessage: (error: unknown) => string
}

export async function syncMarkdownDocs(deps: MemoryDocSyncDeps, docs: MarkdownMemoryDoc[]): Promise<{ docsSynced: number }> {
  const engine = deps.getAdapter().engine
  if (engine !== 'sqlite') {
    const pool = deps.getAdapter().requirePostgres()
    let entriesSynced = 0
    const client = await pool.connect()

    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock($1)', [hashMemoryDocSyncLockKey()])

      const statsByPath = await loadMemoryDocStatsPostgres(client)
      const blocks = buildIndexableMemoryBlocks(docs, statsByPath)
      const existingVectorRows = await client.query(
        `
        SELECT
          d.path as path,
          d.updated_at as "docUpdatedAt",
          d.content as "docContent",
          v.model as model,
          v.dims as dims,
          v.vector_json as "vectorJson",
          v.updated_at as "vectorUpdatedAt"
        FROM memory_doc_vectors v
        JOIN memory_docs d ON d.id = v.doc_id
        `
      )
      const vectorsByPath = new Map<string, {
        docUpdatedAt: string | Date
        docContent: string
        model: string
        dims: number
        vectorJson: string
        vectorUpdatedAt: string
      }>()
      for (const row of existingVectorRows.rows as Array<{
        path: string
        docUpdatedAt: string | Date
        docContent: string
        model: string
        dims: number
        vectorJson: string
        vectorUpdatedAt: string
      }>) {
        vectorsByPath.set(row.path, row)
      }

      await client.query('DELETE FROM memory_doc_vectors')
      await client.query('DELETE FROM memory_docs')

      for (const block of blocks) {
        const inserted = await client.query(
          `
          INSERT INTO memory_docs (
            path, scope, project_path, content, updated_at,
            sensitivity, importance, memory_type, topic, source_type, source_id, source_path, source_line, confidence,
            archived, access_count, last_accessed_at,
            key, supersedes_id, dream_run_id, evidence_refs_json, generation
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10, $11, $12, $13, $14,
            $15, $16, $17,
            $18, $19, $20, $21, $22
          )
          ON CONFLICT (path) DO UPDATE SET
            scope = EXCLUDED.scope,
            project_path = EXCLUDED.project_path,
            content = EXCLUDED.content,
            updated_at = EXCLUDED.updated_at,
            sensitivity = EXCLUDED.sensitivity,
            importance = EXCLUDED.importance,
            memory_type = EXCLUDED.memory_type,
            topic = EXCLUDED.topic,
            source_type = EXCLUDED.source_type,
            source_id = EXCLUDED.source_id,
            source_path = EXCLUDED.source_path,
            source_line = EXCLUDED.source_line,
            confidence = EXCLUDED.confidence,
            archived = EXCLUDED.archived,
            access_count = EXCLUDED.access_count,
            last_accessed_at = EXCLUDED.last_accessed_at,
            key = EXCLUDED.key,
            supersedes_id = EXCLUDED.supersedes_id,
            dream_run_id = EXCLUDED.dream_run_id,
            evidence_refs_json = EXCLUDED.evidence_refs_json,
            generation = EXCLUDED.generation
          RETURNING id
          `,
          [
            block.blockPath,
            block.doc.scope,
            block.doc.projectPath || null,
            block.content,
            block.updatedAt,
            block.meta.sensitivity,
            block.meta.importance,
            block.meta.memoryType || null,
            block.meta.topic || null,
            block.meta.sourceRef?.kind || null,
            block.meta.sourceRef?.id || null,
            block.meta.sourceRef?.path || null,
            block.meta.sourceRef?.line ?? null,
            block.meta.confidence || null,
            block.archived ? 1 : 0,
            block.stats?.accessCount ?? 0,
            block.stats?.lastAccessedAt ?? null,
            block.meta.key || null,
            block.meta.supersedesId || null,
            block.meta.distillRunId || null,
            block.meta.evidenceRefs ? JSON.stringify(block.meta.evidenceRefs) : null,
            block.meta.generation ?? 0
          ]
        )
        const preservedVector = vectorsByPath.get(block.blockPath)
        if (preservedVector && preservedVector.docContent === block.content &&
          sameMemoryDocTimestamp(preservedVector.docUpdatedAt, block.updatedAt)) {
          await client.query(
            `
            INSERT INTO memory_doc_vectors (doc_id, model, dims, vector_json, updated_at)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (doc_id) DO UPDATE SET
              model = EXCLUDED.model,
              dims = EXCLUDED.dims,
              vector_json = EXCLUDED.vector_json,
              updated_at = EXCLUDED.updated_at
            `,
            [
              inserted.rows[0]?.id,
              preservedVector.model,
              preservedVector.dims,
              preservedVector.vectorJson,
              preservedVector.vectorUpdatedAt
            ]
          )
        }
        entriesSynced++
      }

      await client.query('COMMIT')
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        // Preserve the original sync failure.
      }
      throw error
    } finally {
      client.release()
    }

    deps.logEvent({
      action: 'index',
      entity: 'memory_docs',
      metadata: { docsSynced: entriesSynced, semanticFailures: 0, engine: 'postgres' }
    })
    return { docsSynced: entriesSynced }
  }

  const db = deps.getSqliteDb()
  const statsByPath = loadMemoryDocStats(db)
  const vectorsByPath = loadMemoryDocVectorsByPath(db)
  let entriesSynced = 0
  const transaction = db.transaction((items: MarkdownMemoryDoc[]) => {
    db.prepare('DELETE FROM memory_docs').run()
    db.prepare('DELETE FROM memory_docs_fts').run()
    db.prepare('DELETE FROM memory_doc_vectors').run()

    const insertDoc = db.prepare(`
      INSERT INTO memory_docs (
        path, scope, project_path, content, updated_at,
        sensitivity, importance, memory_type, topic, source_type, source_id, source_path, source_line, confidence,
        archived, access_count, last_accessed_at,
        key, supersedes_id, dream_run_id, evidence_refs_json, generation
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertFts = db.prepare(`
      INSERT INTO memory_docs_fts (rowid, path, content)
      VALUES (?, ?, ?)
    `)
    const insertVector = db.prepare(`
      INSERT INTO memory_doc_vectors (doc_id, model, dims, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)

    const allBlocks = buildIndexableMemoryBlocks(items, statsByPath)
    for (const b of allBlocks) {
      const result = insertDoc.run(
        b.blockPath,
        b.doc.scope,
        b.doc.projectPath || null,
        b.content,
        b.updatedAt,
        b.meta.sensitivity,
        b.meta.importance,
        b.meta.memoryType || null,
        b.meta.topic || null,
        b.meta.sourceRef?.kind || null,
        b.meta.sourceRef?.id || null,
        b.meta.sourceRef?.path || null,
        b.meta.sourceRef?.line ?? null,
        b.meta.confidence || null,
        b.archived ? 1 : 0,
        b.stats?.accessCount ?? 0,
        b.stats?.lastAccessedAt ?? null,
        b.meta.key || null,
        b.meta.supersedesId || null,
        b.meta.distillRunId || null,
        b.meta.evidenceRefs ? JSON.stringify(b.meta.evidenceRefs) : null,
        b.meta.generation ?? 0
      )
      const docId = Number(result.lastInsertRowid)
      insertFts.run(docId, b.blockPath, b.content)
      const preservedVector = vectorsByPath.get(b.blockPath)
      if (preservedVector && preservedVector.docContent === b.content && preservedVector.docUpdatedAt === b.updatedAt) {
        insertVector.run(
          docId,
          preservedVector.model,
          preservedVector.dims,
          preservedVector.vectorJson,
          preservedVector.vectorUpdatedAt
        )
      }
      entriesSynced++
    }
  })

  transaction(docs)
  deps.logEvent({
    action: 'index',
    entity: 'memory_docs',
    metadata: { docsSynced: entriesSynced, semanticFailures: 0 }
  })
  return { docsSynced: entriesSynced }
}

export async function backfillMemoryDocVectors(
  deps: MemoryDocSyncDeps,
  options: MemoryVectorBackfillOptions = {}
): Promise<MemoryVectorBackfillResult> {
  if (!deps.semantic.enabled) {
    throw new Error('Semantic embedding is disabled. Set CODORQ_SEMANTIC_ENABLED=true for backfill.')
  }
  if (!isRealSemanticProvider(deps.semantic.provider)) {
    throw new Error(
      'Semantic provider "local-hash" is non-semantic and is not allowed for vector backfill. Configure CODORQ_SEMANTIC_PROVIDER=ollama, openai-compatible, or external-cmd.'
    )
  }

  const adapter = deps.getAdapter()
  const batchSize = Math.max(1, Math.min(500, Math.floor(options.batchSize || 50)))
  const limit = Number.isFinite(options.limit ?? Number.NaN) && Number(options.limit) > 0
    ? Math.floor(Number(options.limit))
    : undefined
  const dryRun = Boolean(options.dryRun)
  let total = 0
  let processed = 0
  let embedded = 0
  let failed = 0
  let batch = 0

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const countResult = await pool.query('SELECT COUNT(*)::int as count FROM memory_docs')
    total = Number(countResult.rows[0]?.count || 0)
    if (limit !== undefined) total = Math.min(total, limit)
    let lastId = 0
    while (limit === undefined || processed < limit) {
      const remaining = limit === undefined ? batchSize : Math.min(batchSize, limit - processed)
      if (remaining <= 0) break
      const rowsResult = await pool.query(
        `
        SELECT id, path, content, updated_at as "updatedAt"
        FROM memory_docs
        WHERE id > $1
        ORDER BY id ASC
        LIMIT $2
        `,
        [lastId, remaining]
      )
      const rows = rowsResult.rows as Array<{
        id: number
        path: string
        content: string
        updatedAt: string
      }>
      if (rows.length === 0) break
      batch += 1
      for (const row of rows) {
        lastId = Math.max(lastId, Number(row.id))
        processed += 1
        if (dryRun) continue
        try {
          const vector = await embedSemanticTextAsync(row.content, deps.semantic)
          await pool.query(
            `
            INSERT INTO memory_doc_vectors (doc_id, model, dims, vector_json, updated_at)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (doc_id) DO UPDATE SET
              model = EXCLUDED.model,
              dims = EXCLUDED.dims,
              vector_json = EXCLUDED.vector_json,
              updated_at = EXCLUDED.updated_at
            `,
            [
              row.id,
              deps.semantic.model,
              deps.semantic.dims,
              JSON.stringify(vector),
              row.updatedAt
            ]
          )
          embedded += 1
        } catch (error) {
          failed += 1
          console.warn(`[codorq] semantic backfill skipped for ${row.path}: ${deps.formatErrorMessage(error)}`)
        }
      }
      options.onProgress?.({ batch, processed, embedded, failed, total })
    }
  } else {
    const db = deps.getSqliteDb()
    const countRow = db.prepare('SELECT COUNT(*) as count FROM memory_docs').get() as { count: number }
    total = Number(countRow.count || 0)
    if (limit !== undefined) total = Math.min(total, limit)
    const selectRows = db.prepare(`
      SELECT id, path, content, updated_at as updatedAt
      FROM memory_docs
      WHERE id > ?
      ORDER BY id ASC
      LIMIT ?
    `)
    const upsertVector = db.prepare(`
      INSERT OR REPLACE INTO memory_doc_vectors (doc_id, model, dims, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `)
    let lastId = 0
    while (limit === undefined || processed < limit) {
      const remaining = limit === undefined ? batchSize : Math.min(batchSize, limit - processed)
      if (remaining <= 0) break
      const rows = selectRows.all(lastId, remaining) as Array<{
        id: number
        path: string
        content: string
        updatedAt: string
      }>
      if (rows.length === 0) break
      batch += 1
      for (const row of rows) {
        lastId = Math.max(lastId, Number(row.id))
        processed += 1
        if (dryRun) continue
        try {
          const vector = await embedSemanticTextAsync(row.content, deps.semantic)
          upsertVector.run(
            row.id,
            deps.semantic.model,
            deps.semantic.dims,
            JSON.stringify(vector),
            row.updatedAt
          )
          embedded += 1
        } catch (error) {
          failed += 1
          console.warn(`[codorq] semantic backfill skipped for ${row.path}: ${deps.formatErrorMessage(error)}`)
        }
      }
      options.onProgress?.({ batch, processed, embedded, failed, total })
    }
  }

  const result = {
    batch,
    processed,
    embedded,
    failed,
    total,
    provider: deps.semantic.provider,
    model: deps.semantic.model,
    dims: deps.semantic.dims,
    dryRun
  }
  deps.logEvent({
    action: 'backfill',
    entity: 'memory_doc_vectors',
    metadata: result
  })
  return result
}

export function hashMemoryDocSyncLockKey(): number {
  return hashFnv1aInt32('memory-doc-sync')
}

export function sameMemoryDocTimestamp(left: string | Date, right: string | Date): boolean {
  const a = left instanceof Date ? left.getTime() : Date.parse(left)
  const b = right instanceof Date ? right.getTime() : Date.parse(right)
  return Number.isFinite(a) && Number.isFinite(b) && a === b
}

function hashFnv1aInt32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash | 0
}
