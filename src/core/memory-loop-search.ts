import type { StorageAdapter } from '../db/adapter.js'
import { assertLoopVector } from '../semantic/memory-loop-provider.js'

export type MemoryLoopRetrievalMode = 'lexical' | 'vector' | 'hybrid'
export interface LoopSearchHit { path?: string; score: number; snippet: string }
export interface LoopVectorRequest {
  projectPath: string
  paths: string[]
  model: string
  dims: number
  vector: number[]
  limit: number
}
/** Strict database-side ranking; an injected fake is fixture evidence only. */
export interface MemoryDocVectorStore {
  search(request: LoopVectorRequest): Promise<LoopSearchHit[]>
}
export interface MemoryLoopVectorConfig {
  model: string
  nativeDims: number
  configuredDims: number
  embed(text: string): Promise<number[]>
  store: MemoryDocVectorStore
}
export async function searchMemoryLoop(
  lexical: (query: string, projectPath: string, paths: string[]) => Promise<LoopSearchHit[]>,
  config: MemoryLoopVectorConfig | undefined,
  query: string, projectPath: string, limit: number, paths: string[], mode: MemoryLoopRetrievalMode
): Promise<LoopSearchHit[]> {
  if (paths.length > 200 || new Set(paths).size !== paths.length || !Number.isInteger(limit) || limit < 0 || limit > paths.length) {
    throw new Error('MEMORY_LOOP_SEARCH_BOUNDS')
  }
  const lexicalArm = async () => {
    const hits = paths.length ? await lexical(query, projectPath, paths) : []
    if (hits.some(hit => !hit.path || !paths.includes(hit.path) || !Number.isFinite(hit.score)) ||
      new Set(hits.map(hit => hit.path)).size !== hits.length) throw new Error('MEMORY_LOOP_LEXICAL_SCOPE')
    return hits.sort((a, b) => b.score - a.score || String(a.path).localeCompare(String(b.path)))
  }
  if (mode === 'lexical') return (await lexicalArm()).slice(0, limit)
  if (!config || !config.model || config.configuredDims !== config.nativeDims) throw new Error('MEMORY_LOOP_VECTOR_CONFIG_REQUIRED')
  // Exact dimension/value assertion is required even for injected providers/stores.
  if (!Number.isInteger(config.nativeDims) || config.nativeDims < 1 || config.nativeDims > 16000) throw new Error('MEMORY_LOOP_VECTOR_DIMENSION_OR_VALUE')
  if (!paths.length) return []
  const vector = await config.embed(query)
  assertLoopVector(vector, config.nativeDims)
  const vectorHits = await config.store.search({ projectPath, paths, model: config.model, dims: config.nativeDims, vector, limit: paths.length })
  if (vectorHits.some(hit => !hit.path || !paths.includes(hit.path) || !Number.isFinite(hit.score)) ||
    new Set(vectorHits.map(hit => hit.path)).size !== vectorHits.length) throw new Error('MEMORY_LOOP_VECTOR_STORE_SCOPE')
  if (mode === 'vector') return vectorHits.slice(0, limit)
  // Rank both arms over the SAME complete eligible corpus. No catch/degrade-to-lexical path.
  const lexicalHits = await lexicalArm()
  const combined = new Map<string, LoopSearchHit>()
  for (const hits of [lexicalHits, vectorHits]) hits.forEach((hit, rank) => {
    if (!hit.path || !paths.includes(hit.path)) throw new Error('MEMORY_LOOP_LEXICAL_SCOPE')
    const old = combined.get(hit.path)
    combined.set(hit.path, { ...hit, score: (old?.score ?? 0) + 1 / (60 + rank + 1) })
  })
  return [...combined.values()].sort((a, b) => b.score - a.score || String(a.path).localeCompare(String(b.path))).slice(0, limit)
}

/**
 * Read-only PG seam over EXISTING product memory_docs + memory_doc_vectors, not a toy corpus.
 * vector_json::vector requires a separately admitted pgvector extension; no schema/setup here.
 * JSON storage has no native ANN index: report actual plan, never infer index-backed performance.
 */
export function postgresMemoryDocVectorStore(adapter: StorageAdapter): MemoryDocVectorStore {
  return {
    async search(request) {
      if (adapter.engine !== 'postgres') throw new Error('MEMORY_LOOP_PGVECTOR_BACKEND_REQUIRED')
      assertLoopVector(request.vector, request.dims)
      if (!request.paths.length) return []
      if (request.paths.length > 200 || new Set(request.paths).size !== request.paths.length || !request.model ||
        !Number.isInteger(request.limit) || request.limit < 1 || request.limit > request.paths.length) throw new Error('MEMORY_LOOP_SEARCH_BOUNDS')
      const pool = adapter.requirePostgres()
      const where = `d.path = ANY($1::text[]) AND d.project_path = $2 AND d.scope = 'workspace' AND d.archived = 0`
      // Validate every selected product row before ranking. Missing/mismatched embeddings refuse.
      const rows = await pool.query(`SELECT d.path, v.model, v.dims, v.vector_json AS "vectorJson", v.updated_at >= d.updated_at AS fresh
        FROM memory_docs d LEFT JOIN memory_doc_vectors v ON v.doc_id = d.id WHERE ${where}`,
      [request.paths, request.projectPath])
      if (rows.rows.length !== request.paths.length) throw new Error('MEMORY_LOOP_VECTOR_CORPUS_CHANGED')
      for (const row of rows.rows) {
        if (row.model !== request.model || row.dims !== request.dims || row.fresh !== true) throw new Error('MEMORY_LOOP_STORED_VECTOR_STALE_OR_DIMENSION')
        assertLoopVector(JSON.parse(row.vectorJson), request.dims)
      }
      const result = await pool.query(`SELECT d.path, LEFT(d.content, 220) AS snippet,
        1 - (v.vector_json::vector <=> $3::vector) AS score
        FROM memory_docs d JOIN memory_doc_vectors v ON v.doc_id = d.id
        WHERE ${where} AND v.model = $4 AND v.dims = $5 AND v.updated_at >= d.updated_at
        ORDER BY v.vector_json::vector <=> $3::vector, d.path LIMIT $6`,
      [request.paths, request.projectPath, JSON.stringify(request.vector), request.model, request.dims, request.limit])
      if (result.rows.length !== request.limit) throw new Error('MEMORY_LOOP_VECTOR_CORPUS_CHANGED')
      return result.rows.map(row => ({ path: row.path, score: Number(row.score), snippet: row.snippet }))
    }
  }
}
