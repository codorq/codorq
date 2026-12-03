// Memory residual domain extracted from service.ts (split slice 6).
// Covers preference/digest reads, workspace memory highlights, memory-docs
// consistency helpers (duplicate keys / conflicting claims), and the curated
// memory layer (bootstrap read, upsert, candidate apply orchestration).
// memoryConsistencyChecks lives in memory-consistency.ts; it aggregates tasks,
// agents, findings, QA, and roster state (cross-domain) and reaches the
// memory-docs helpers here through MemoryService delegators. The
// workspace-briefs aggregators also stay (last slice).
import type { StorageAdapter } from '../db/adapter.js'
import {
  classifyMemoryClaimPolarity,
  clip,
  dedupeAndRankResults,
  normalizeTerms,
  pickSnippet
} from './memory-search.js'
import { buildMemoryDigests, parseMemoryDocMeta, type MemoryDigests } from './memory.js'
import {
  readCuratedMemoryLayer,
  upsertCuratedMemoryEntry,
  type CuratedMemoryLayer
} from '../memory/files.js'
import * as memoryCandidates from './memory-candidates.js'
import type { MemoryCandidateRecord, MemoryCandidatesDeps } from './memory-candidates.js'
import type { MemoryScope } from '../memory/scopes.js'
import type { MemorySensitivity } from '../memory/sensitivity.js'
import type { SearchOptions, SearchResult } from './memory-search.js'
import type { WorkspaceRecord } from './workspaces.js'

export interface MemoryServiceDeps {
  getAdapter: () => StorageAdapter
  getSqliteDb: () => any
  searchMarkdownDocs: (query: string, options: SearchOptions) => Promise<SearchResult[]>
  getMemoryDir: () => string | undefined
  getConfiguredCuratedMemoryBudgetChars: () => number | undefined
  getMemoryCandidateAsync: (id: string) => Promise<MemoryCandidateRecord | null>
  getMemoryCandidatesDeps: () => MemoryCandidatesDeps
}

export function listGlobalPreferences(deps: MemoryServiceDeps): SearchResult[] {
  const rows = deps.getSqliteDb()
    .prepare(
      `
      SELECT
        path,
        scope,
        project_path as projectPath,
        updated_at as updatedAt,
        content,
        sensitivity,
        importance,
        archived,
        access_count as accessCount,
        key,
        supersedes_id as supersedesId,
        memory_type as memoryType,
        topic,
        source_type as sourceType,
        source_id as sourceId,
        source_path as sourcePath,
        source_line as sourceLine,
        confidence
      FROM memory_docs
      WHERE (scope = 'preferences' OR memory_type = 'preference') AND archived = 0
      ORDER BY updated_at DESC
      LIMIT 100
      `
    )
    .all() as any[]

  const results: SearchResult[] = rows.map((row) => ({
    source: 'memory_doc',
    path: row.path,
    scope: row.scope,
    projectPath: row.projectPath || undefined,
    updatedAt: row.updatedAt,
    score: 1, // Base score for preference retrieval
    snippet: clip(row.content, 300),
    sensitivity: row.sensitivity,
    key: row.key || undefined,
    supersedesId: row.supersedesId || undefined,
    memoryType: row.memoryType || undefined,
    topic: row.topic || undefined,
    confidence: row.confidence || undefined
  }))

  // Use the existing deduplication logic to ensure latest-wins for the same key
  return dedupeAndRankResults(results, 50)
}

export async function listScopedMemoryAsync(deps: MemoryServiceDeps, scope: MemoryScope, projectPath?: string, agentFamily?: string): Promise<SearchResult[]> {
  return deps.searchMarkdownDocs('', {
    scope,
    projectPath,
    agentFamily,
    limit: 100
  })
}

export async function listGlobalPreferencesAsync(deps: MemoryServiceDeps): Promise<SearchResult[]> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return listGlobalPreferences(deps)
  }
  const pool = adapter.requirePostgres()
  const result = await pool.query<any>(
    `
    SELECT
      path,
      scope,
      project_path as "projectPath",
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
      content,
      sensitivity,
      importance,
      archived,
      access_count as "accessCount",
      key,
      supersedes_id as "supersedesId",
      memory_type as "memoryType",
      topic,
      source_type as "sourceType",
      source_id as "sourceId",
      source_path as "sourcePath",
      source_line as "sourceLine",
      confidence
    FROM memory_docs
    WHERE (scope = 'preferences' OR memory_type = 'preference') AND archived = 0
    ORDER BY updated_at DESC
    LIMIT 100
    `
  )
  const results: SearchResult[] = result.rows.map((row: any) => ({
    source: 'memory_doc',
    path: row.path,
    scope: row.scope as MemoryScope,
    projectPath: row.projectPath || undefined,
    updatedAt: row.updatedAt,
    score: 1,
    snippet: clip(row.content, 300),
    sensitivity: row.sensitivity as MemorySensitivity,
    key: row.key || undefined,
    supersedesId: row.supersedesId || undefined,
    memoryType: row.memoryType || undefined,
    topic: row.topic || undefined,
    confidence: row.confidence || undefined
  }))

  // Use the existing deduplication logic to ensure latest-wins for the same key
  return dedupeAndRankResults(results, 50)
}

export async function buildMemoryDigestsForWorkspace(
  deps: MemoryServiceDeps,
  workspace: WorkspaceRecord,
  preferenceResults?: SearchResult[]
): Promise<MemoryDigests> {
  const preferences = preferenceResults ?? await listGlobalPreferencesAsync(deps)
  const rows = await listWorkspaceDigestMemoryAsync(deps, workspace)
  return buildMemoryDigests(preferences, rows)
}

export async function listWorkspaceDigestMemoryAsync(deps: MemoryServiceDeps, workspace: WorkspaceRecord): Promise<SearchResult[]> {
  const adapter = deps.getAdapter()
  const pathPrefixes = workspace.paths.filter(Boolean)
  const isInWorkspace = (projectPath?: string | null) =>
    !projectPath || pathPrefixes.some((prefix) => projectPath.startsWith(prefix))

  if (adapter.engine === 'sqlite') {
    const rows = adapter.requireSqlite().prepare(`
      SELECT path, scope, project_path as projectPath, updated_at as updatedAt, content,
             sensitivity, importance, archived, access_count as accessCount, key,
             supersedes_id as supersedesId, memory_type as memoryType, topic, confidence
      FROM memory_docs
      WHERE archived = 0
        AND scope IN ('preferences', 'global', 'repo', 'lessons', 'collaboration')
      ORDER BY updated_at DESC
      LIMIT 120
    `).all() as any[]

    return rows
      .filter((row) => isInWorkspace(row.projectPath))
      .map((row) => ({
        source: 'memory_doc' as const,
        path: row.path,
        scope: row.scope,
        projectPath: row.projectPath || undefined,
        updatedAt: row.updatedAt,
        score: 1,
        snippet: clip(row.content, 260),
        sensitivity: row.sensitivity,
        importance: row.importance,
        archived: Boolean(row.archived),
        accessCount: row.accessCount,
        key: row.key || undefined,
        supersedesId: row.supersedesId || undefined,
        memoryType: row.memoryType || undefined,
        topic: row.topic || undefined,
        confidence: row.confidence || undefined
      }))
  }

  const pool = adapter.requirePostgres()
  const result = await pool.query<any>(`
    SELECT path, scope, project_path as "projectPath",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           content, sensitivity, importance, archived, access_count as "accessCount",
           key, supersedes_id as "supersedesId", memory_type as "memoryType", topic, confidence
    FROM memory_docs
    WHERE archived = 0
      AND scope IN ('preferences', 'global', 'repo', 'lessons', 'collaboration')
    ORDER BY updated_at DESC
    LIMIT 120
  `)

  return (result.rows as any[])
    .filter((row: any) => isInWorkspace(row.projectPath))
    .map((row: any) => ({
      source: 'memory_doc' as const,
      path: row.path,
      scope: row.scope as MemoryScope,
      projectPath: row.projectPath || undefined,
      updatedAt: row.updatedAt,
      score: 1,
      snippet: clip(row.content, 260),
      sensitivity: row.sensitivity as MemorySensitivity,
      importance: row.importance,
      archived: Boolean(row.archived),
      accessCount: row.accessCount,
      key: row.key || undefined,
      supersedesId: row.supersedesId || undefined,
      memoryType: row.memoryType || undefined,
      topic: row.topic || undefined,
      confidence: row.confidence || undefined
    }))
}

export function listWorkspaceMemoryHighlights(deps: MemoryServiceDeps, workspace: WorkspaceRecord): string[] {
  const rows = deps.getSqliteDb().prepare(`
    SELECT content, scope, topic, updated_at as updatedAt, project_path as projectPath,
           confidence, source_type as sourceType, source_id as sourceId, source_path as sourcePath
    FROM memory_docs
    WHERE archived = 0
    ORDER BY updated_at DESC
    LIMIT 80
  `).all() as Array<{
    content: string
    scope: MemoryScope
    topic: string | null
    updatedAt: string
    projectPath: string | null
    confidence: string | null
    sourceType: string | null
    sourceId: string | null
    sourcePath: string | null
  }>

  const matches = rows.filter((row) => {
    if (
      row.scope === 'global' ||
      row.scope === 'lessons' ||
      row.scope === 'insights' ||
      row.scope === 'preferences'
    ) {
      return true
    }
    if (!row.projectPath) return false
    return workspace.paths.some((path) => row.projectPath?.startsWith(path))
  })

  return matches
    .sort((left, right) => scoreWorkspaceHighlight(right) - scoreWorkspaceHighlight(left))
    .slice(0, 3)
    .map((row) => {
    const meta = parseMemoryDocMeta(row.content)
    const label = row.topic || meta.topic || row.scope
    return `${label}: ${pickSnippet(row.content, normalizeTerms(label), 120)}`
    })
}

export function findDuplicateMemoryKeysForWorkspace(deps: MemoryServiceDeps, workspace: WorkspaceRecord): Array<{ key: string; count: number; paths: string[] }> {
  const pathPrefixes = workspace.paths.filter(Boolean)
  const rows = deps.getSqliteDb().prepare(
    `
    SELECT key, path, project_path as projectPath, archived, supersedes_id as supersedesId
    FROM memory_docs
    WHERE key IS NOT NULL AND key != '' AND archived = 0
    ORDER BY updated_at DESC
    `
  ).all() as Array<{
    key: string
    path: string
    projectPath: string | null
    archived: number
    supersedesId: string | null
  }>
  const byKey = new Map<string, string[]>()
  for (const row of rows) {
    if (row.supersedesId) continue
    const inWorkspace =
      !row.projectPath ||
      pathPrefixes.some((prefix) => row.projectPath?.startsWith(prefix))
    if (!inWorkspace) continue
    const items = byKey.get(row.key) || []
    items.push(row.path)
    byKey.set(row.key, items)
  }
  return Array.from(byKey.entries())
    .filter(([, paths]) => paths.length > 1)
    .map(([key, paths]) => ({ key, count: paths.length, paths: paths.slice(0, 4) }))
}

export function findConflictingMemoryClaimsForWorkspace(deps: MemoryServiceDeps, workspace: WorkspaceRecord): Array<{
  memoryType: string
  topic: string
  paths: string[]
}> {
  const pathPrefixes = workspace.paths.filter(Boolean)
  const rows = deps.getSqliteDb().prepare(
    `
    SELECT memory_type as memoryType, topic, path, project_path as projectPath, content, confidence, archived
           , source_type as sourceType, source_id as sourceId, source_path as sourcePath, source_line as sourceLine
    FROM memory_docs
    WHERE
      archived = 0
      AND memory_type IN ('decision', 'preference', 'status')
      AND topic IS NOT NULL
      AND topic != ''
    ORDER BY updated_at DESC
    `
  ).all() as Array<{
    memoryType: string | null
    topic: string | null
    path: string
    projectPath: string | null
    content: string
    confidence: string | null
    archived: number
    sourceType: string | null
    sourceId: string | null
    sourcePath: string | null
    sourceLine: number | null
  }>
  const groups = new Map<string, Array<{ path: string; polarity: 'positive' | 'negative' | 'neutral'; sourceRef: string }>>()
  for (const row of rows) {
    const inWorkspace =
      !row.projectPath ||
      pathPrefixes.some((prefix) => row.projectPath?.startsWith(prefix))
    if (!inWorkspace) continue
    const memoryType = row.memoryType || ''
    const topic = row.topic || ''
    const key = `${memoryType}::${topic}`
    const items = groups.get(key) || []
    items.push({
      path: row.path,
      polarity: classifyMemoryClaimPolarity(row.content),
      sourceRef: [
        row.sourceType || '',
        row.sourceId || '',
        row.sourcePath || '',
        row.sourceLine != null ? String(row.sourceLine) : ''
      ].join(':')
    })
    groups.set(key, items)
  }
  const conflicts: Array<{ memoryType: string; topic: string; paths: string[] }> = []
  for (const [key, items] of groups.entries()) {
    const polarities = new Set(items.map((item) => item.polarity))
    const distinctSources = new Set(items.map((item) => item.sourceRef).filter(Boolean))
    const hasSourceCoverage = distinctSources.size > 0
    if (polarities.has('positive') && polarities.has('negative') && (hasSourceCoverage || items.length > 1)) {
      const [memoryType, topic] = key.split('::')
      conflicts.push({
        memoryType,
        topic,
        paths: items.map((item) => item.path).slice(0, 4)
      })
    }
  }
  return conflicts
}

export async function findDuplicateMemoryKeysForWorkspaceAsync(deps: MemoryServiceDeps, workspace: WorkspaceRecord): Promise<Array<{ key: string; count: number; paths: string[] }>> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return findDuplicateMemoryKeysForWorkspace(deps, workspace)
  }
  const pool = adapter.requirePostgres()
  const pathPrefixes = workspace.paths.filter(Boolean)
  const result = await pool.query<{
    key: string
    path: string
    projectPath: string | null
    archived: number
    supersedesId: string | null
  }>(
    `
    SELECT key, path, project_path as "projectPath", archived, supersedes_id as "supersedesId"
    FROM memory_docs
    WHERE key IS NOT NULL AND key != '' AND archived = 0
    ORDER BY updated_at DESC
    `
  )
  const rows = result.rows
  const byKey = new Map<string, string[]>()
  for (const row of rows) {
    if (row.supersedesId) continue
    const inWorkspace =
      !row.projectPath ||
      pathPrefixes.some((prefix) => row.projectPath?.startsWith(prefix))
    if (!inWorkspace) continue
    const items = byKey.get(row.key) || []
    items.push(row.path)
    byKey.set(row.key, items)
  }
  return Array.from(byKey.entries())
    .filter(([, paths]) => paths.length > 1)
    .map(([key, paths]) => ({ key, count: paths.length, paths: paths.slice(0, 4) }))
}

export async function findConflictingMemoryClaimsForWorkspaceAsync(deps: MemoryServiceDeps, workspace: WorkspaceRecord): Promise<Array<{
  memoryType: string
  topic: string
  paths: string[]
}>> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    return findConflictingMemoryClaimsForWorkspace(deps, workspace)
  }
  const pool = adapter.requirePostgres()
  const pathPrefixes = workspace.paths.filter(Boolean)
  const result = await pool.query<{
    memoryType: string | null
    topic: string | null
    path: string
    projectPath: string | null
    content: string
    confidence: string | null
    archived: number
    sourceType: string | null
    sourceId: string | null
    sourcePath: string | null
    sourceLine: number | null
  }>(
    `
    SELECT memory_type as "memoryType", topic, path, project_path as "projectPath", content, confidence, archived
           , source_type as "sourceType", source_id as "sourceId", source_path as "sourcePath", source_line as "sourceLine"
    FROM memory_docs
    WHERE
      archived = 0
      AND memory_type IN ('decision', 'preference', 'status')
      AND topic IS NOT NULL
      AND topic != ''
    ORDER BY updated_at DESC
    `
  )
  const rows = result.rows
  const groups = new Map<string, Array<{ path: string; polarity: 'positive' | 'negative' | 'neutral'; sourceRef: string }>>()
  for (const row of rows) {
    const inWorkspace =
      !row.projectPath ||
      pathPrefixes.some((prefix) => row.projectPath?.startsWith(prefix))
    if (!inWorkspace) continue
    const memoryType = row.memoryType || ''
    const topic = row.topic || ''
    const key = `${memoryType}::${topic}`
    const items = groups.get(key) || []
    items.push({
      path: row.path,
      polarity: classifyMemoryClaimPolarity(row.content),
      sourceRef: [
        row.sourceType || '',
        row.sourceId || '',
        row.sourcePath || '',
        row.sourceLine != null ? String(row.sourceLine) : ''
      ].join(':')
    })
    groups.set(key, items)
  }
  const conflicts: Array<{ memoryType: string; topic: string; paths: string[] }> = []
  for (const [key, items] of groups.entries()) {
    const polarities = new Set(items.map((item) => item.polarity))
    const distinctSources = new Set(items.map((item) => item.sourceRef).filter(Boolean))
    const hasSourceCoverage = distinctSources.size > 0
    if (polarities.has('positive') && polarities.has('negative') && (hasSourceCoverage || items.length > 1)) {
      const [memoryType, topic] = key.split('::')
      conflicts.push({
        memoryType,
        topic,
        paths: items.map((item) => item.path).slice(0, 4)
      })
    }
  }
  return conflicts
}

export async function updateMemoryCandidateAsync(deps: MemoryServiceDeps, id: string, updates: any): Promise<MemoryCandidateRecord> {
  const existing = await deps.getMemoryCandidateAsync(id)
  const target = readCuratedCandidateTarget(updates?.curatedTarget) || readCuratedCandidateTarget(existing?.metadata?.curatedTarget)
  if (existing?.status !== 'accepted' && updates?.status === 'accepted' && existing && target) {
    const layer = writeCuratedMemoryCandidate(deps, existing, target, { summary: updates.summary })
    return memoryCandidates.updateMemoryCandidate(deps.getMemoryCandidatesDeps(), id, {
      ...updates,
      appliedMemoryRefs: [...(existing.appliedMemoryRefs || []), layer.path],
      metadata: {
        ...(existing.metadata || {}),
        ...(updates.metadata || {}),
        curatedApplied: {
          path: layer.path,
          scope: layer.scope,
          budgetChars: layer.budgetChars,
          usedChars: layer.usedChars,
          utilizationPercent: layer.utilizationPercent
        }
      }
    })
  }
  return memoryCandidates.updateMemoryCandidate(deps.getMemoryCandidatesDeps(), id, updates)
}

export async function applyAcceptedMemoryCandidateToCuratedAsync(deps: MemoryServiceDeps, id: string, expected?: {
  scope?: 'global' | 'workspace'
  projectPath?: string
  key?: string
  value?: string
  topic?: string
}): Promise<{ candidate: MemoryCandidateRecord; layer: CuratedMemoryLayer }> {
  const existing = await deps.getMemoryCandidateAsync(id)
  if (!existing || existing.status !== 'accepted') {
    throw new Error('curated_memory_requires_review')
  }
  if ((existing.appliedMemoryRefs || []).length > 0 || existing.metadata?.curatedApplied) {
    throw new Error('curated_memory_candidate_already_applied')
  }
  const target = readCuratedCandidateTarget(existing.metadata?.curatedTarget)
  if (!target) {
    throw new Error('curated_memory_candidate_missing_target')
  }
  const resolved = resolveCuratedCandidateTarget(existing, target)
  if (expected && !curatedCandidateTargetMatches(resolved, expected)) {
    throw new Error('curated_memory_candidate_mismatch')
  }
  const layer = writeCuratedMemoryCandidate(deps, existing, target)
  const candidate = await memoryCandidates.updateMemoryCandidate(deps.getMemoryCandidatesDeps(), id, {
    appliedMemoryRefs: [...(existing.appliedMemoryRefs || []), layer.path],
    metadata: {
      ...(existing.metadata || {}),
      curatedApplied: {
        path: layer.path,
        scope: layer.scope,
        budgetChars: layer.budgetChars,
        usedChars: layer.usedChars,
        utilizationPercent: layer.utilizationPercent
      }
    }
  })
  return { candidate, layer }
}

export function readBootstrapCuratedMemory(deps: MemoryServiceDeps, workspace?: WorkspaceRecord): { global?: CuratedMemoryLayer; workspace?: CuratedMemoryLayer } | undefined {
  const memoryDir = deps.getMemoryDir()
  if (!memoryDir) return undefined
  const budgetChars = getCuratedMemoryBudgetChars(deps)
  const global = readCuratedMemoryLayer(memoryDir, { scope: 'global', budgetChars }) || undefined
  const workspaceLayer = workspace?.primaryPath
    ? readCuratedMemoryLayer(memoryDir, {
        scope: 'workspace',
        projectPath: workspace.primaryPath,
        budgetChars
      }) || undefined
    : undefined
  if (!global && !workspaceLayer) return undefined
  return { global, workspace: workspaceLayer }
}

export function upsertCuratedMemory(deps: MemoryServiceDeps, input: {
  scope: 'global' | 'workspace'
  projectPath?: string
  key: string
  value: string
  topic?: string
  sourceRef?: { kind: string; id?: string; path?: string; line?: number }
}): CuratedMemoryLayer {
  const memoryDir = deps.getMemoryDir()
  if (!memoryDir) {
    throw new Error('Curated memory requires MemoryServiceOptions.memoryDir.')
  }
  return upsertCuratedMemoryEntry(memoryDir, {
    ...input,
    budgetChars: getCuratedMemoryBudgetChars(deps)
  })
}

function writeCuratedMemoryCandidate(
  deps: MemoryServiceDeps,
  candidate: MemoryCandidateRecord,
  target: NonNullable<ReturnType<typeof readCuratedCandidateTarget>>,
  overrides?: { summary?: string }
): CuratedMemoryLayer {
  const resolved = resolveCuratedCandidateTarget(candidate, target, overrides)
  return upsertCuratedMemory(deps, {
    ...resolved,
    sourceRef: { kind: 'memory_candidate', id: candidate.id }
  })
}

function getCuratedMemoryBudgetChars(deps: MemoryServiceDeps): number {
  const configured = deps.getConfiguredCuratedMemoryBudgetChars()
  if (Number.isFinite(configured) && configured && configured > 0) return Math.floor(configured)
  const env = Number(process.env.CODORQ_CURATED_MEMORY_BUDGET_CHARS)
  if (Number.isFinite(env) && env > 0) return Math.floor(env)
  return 8000
}

function resolveCuratedCandidateTarget(
  candidate: MemoryCandidateRecord,
  target: NonNullable<ReturnType<typeof readCuratedCandidateTarget>>,
  overrides?: { summary?: string }
): {
  scope: 'global' | 'workspace'
  projectPath?: string
  key: string
  value: string
  topic?: string
} {
  return {
    scope: target.scope,
    projectPath: target.projectPath,
    key: target.key || candidate.candidateType || candidate.id,
    value: target.value || overrides?.summary || candidate.summary,
    topic: target.topic || candidate.candidateType
  }
}

function curatedCandidateTargetMatches(
  resolved: ReturnType<typeof resolveCuratedCandidateTarget>,
  expected: {
    scope?: 'global' | 'workspace'
    projectPath?: string
    key?: string
    value?: string
    topic?: string
  }
): boolean {
  return (!expected.scope || expected.scope === resolved.scope) &&
    (!expected.projectPath || expected.projectPath === resolved.projectPath) &&
    (!expected.key || expected.key === resolved.key) &&
    (!expected.value || expected.value === resolved.value) &&
    (!expected.topic || expected.topic === resolved.topic)
}

function readCuratedCandidateTarget(value: unknown): {
  scope: 'global' | 'workspace'
  projectPath?: string
  key?: string
  value?: string
  topic?: string
} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const scope = record.scope === 'global' || record.scope === 'workspace' ? record.scope : undefined
  if (!scope) return null
  return {
    scope,
    projectPath: typeof record.projectPath === 'string' ? record.projectPath : undefined,
    key: typeof record.key === 'string' ? record.key : undefined,
    value: typeof record.value === 'string' ? record.value : undefined,
    topic: typeof record.topic === 'string' ? record.topic : undefined
  }
}

function scoreWorkspaceHighlight(row: {
  updatedAt: string
  confidence: string | null
  sourceType: string | null
  sourceId: string | null
  sourcePath: string | null
}): number {
  const recency = Date.parse(row.updatedAt)
  const confidenceBoost = row.confidence === 'high' ? 3 : row.confidence === 'medium' ? 1.5 : 0
  const sourceBoost = row.sourceType ? 1 : 0
  const sourceDetailBoost = row.sourceId || row.sourcePath ? 0.5 : 0
  return (Number.isFinite(recency) ? recency / 1_000_000_000_000 : 0) + confidenceBoost + sourceBoost + sourceDetailBoost
}
