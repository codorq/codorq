import type { MarkdownMemoryDoc } from '../memory/files.js'
import {
  allowsSensitivity,
  allowedSensitivities,
  maxSensitivity,
  normalizeSensitivity,
  type MemorySensitivity
} from '../memory/sensitivity.js'
import { normalizePolicy } from '../memory/policy.js'
import { normalizeAllowedAgent } from '../agents.js'
import { embedSemanticTextAsync, semanticCosine, type SemanticRuntimeConfig } from '../semantic/provider.js'
import { parseJsonObject } from './metadata-utils.js'
import { MEMORY_SCOPES, type MemoryScope } from '../memory/scopes.js'
import type { SearchOptions, SearchResult } from './memory-search.js'

export interface MemoryHierarchyRecordSummary {
  id: string
  title: string
  updatedAt: string
  preview: string
}

export interface MemoryHierarchyCategory {
  name: string
  lastUpdatedAt: string
  count: number
  recentRecords: MemoryHierarchyRecordSummary[]
}

export interface MemoryHierarchyNamespace {
  name: string
  lastUpdatedAt: string
  count: number
  categories: MemoryHierarchyCategory[]
}

export interface MemoryHierarchyWorkspace {
  id: string
  title: string
  namespaces: MemoryHierarchyNamespace[]
}

export interface MemoryHierarchyTree {
  workspaces: MemoryHierarchyWorkspace[]
  generatedAt: string
}

export interface MemoryHierarchyRecord extends MemoryHierarchyRecordSummary {
  workspaceId: string
  namespace: string
  category: string
  body: string
  frontmatter: Record<string, unknown>
  auditLog: Array<{ label: string; value: unknown }>
  relatedLinks: string[]
}

export interface MemoryRecordsPage {
  items: MemoryHierarchyRecord[]
  nextCursor?: string
  total: number
}

export interface MemoryHierarchyFilters {
  workspaceId?: string
  namespace?: string
  category?: string
}

export interface MemoryDigestBullet {
  text: string
  ref?: string
}

export interface MemoryDigests {
  preferencesDigest: MemoryDigestBullet[]
  workflowRulesDigest: MemoryDigestBullet[]
  repoRulesDigest: MemoryDigestBullet[]
  recentLessonsDigest: MemoryDigestBullet[]
  truncated?: boolean
  budgetBytes: number
}

interface MemoryDigestSourceResult {
  path?: string
  scope?: string
  updatedAt?: string
  snippet: string
  key?: string
  memoryType?: string
  topic?: string
}

export interface MemorySourceRef {
  kind: string
  id?: string
  path?: string
  line?: number
}

export type MemoryDocConfidence = 'low' | 'medium' | 'high'

export interface MemoryDocStats {
  accessCount: number
  lastAccessedAt: string | null
  archived: boolean
}

export interface MemoryDocVectorSnapshot {
  docContent: string
  docUpdatedAt: string
  model: string
  dims: number
  vectorJson: string
  vectorUpdatedAt: string
}

export type MemoryHierarchyRow = {
  id: string
  title: string
  namespace: string
  category: string
  updatedAt: string
  body: string
  projectPath?: string
  frontmatter: Record<string, unknown>
  audit: Record<string, unknown>
}

interface MemoryBlock {
  content: string
  updatedAt: string
}

interface IndexableMemoryBlock {
  blockPath: string
  doc: MarkdownMemoryDoc
  content: string
  updatedAt: string
  meta: ReturnType<typeof parseMemoryDocMeta>
  stats?: MemoryDocStats
  archived: boolean
}

export function splitIntoBlocks(doc: MarkdownMemoryDoc): MemoryBlock[] {
  if (!doc.content.includes('## ')) {
    return [{ content: doc.content, updatedAt: doc.updatedAt }]
  }

  const lines = doc.content.split('\n')
  const blocks: MemoryBlock[] = []
  let currentContent: string[] = []
  let currentUpdatedAt = doc.updatedAt

  const timestampRegex = /^## (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/

  for (const line of lines) {
    const match = line.match(timestampRegex)
    if (match) {
      if (currentContent.length > 0) {
        blocks.push({
          content: currentContent.join('\n').trim(),
          updatedAt: currentUpdatedAt
        })
      }
      currentContent = [line]
      currentUpdatedAt = match[1]
    } else if (line.startsWith('## ')) {
      if (currentContent.length > 0) {
        blocks.push({
          content: currentContent.join('\n').trim(),
          updatedAt: currentUpdatedAt
        })
      }
      currentContent = [line]
      currentUpdatedAt = doc.updatedAt
    } else {
      currentContent.push(line)
    }
  }

  if (currentContent.length > 0) {
    blocks.push({
      content: currentContent.join('\n').trim(),
      updatedAt: currentUpdatedAt
    })
  }

  return blocks.filter((block) => block.content.length > 0)
}

export function buildIndexableMemoryBlocks(
  docs: MarkdownMemoryDoc[],
  statsByPath: Map<string, MemoryDocStats>
): IndexableMemoryBlock[] {
  const allBlocks: Array<Omit<IndexableMemoryBlock, 'archived'>> = []

  for (const doc of docs) {
    const blocks = splitIntoBlocks(doc)
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]
      const blockPath = blocks.length > 1 ? `${doc.path}#${i}` : doc.path
      const meta = parseMemoryDocMeta(block.content)
      allBlocks.push({
        blockPath,
        doc: resolveBlockMemoryDoc(doc, meta),
        content: block.content,
        updatedAt: block.updatedAt,
        meta,
        stats: statsByPath.get(blockPath) || statsByPath.get(doc.path)
      })
    }
  }

  const newestByKey = new Map<string, string>()
  for (const block of allBlocks) {
    if (!block.meta.key) continue
    const existingPath = newestByKey.get(block.meta.key)
    if (!existingPath) {
      newestByKey.set(block.meta.key, block.blockPath)
      continue
    }
    const existing = allBlocks.find((item) => item.blockPath === existingPath)
    if (existing && block.updatedAt > existing.updatedAt) {
      newestByKey.set(block.meta.key, block.blockPath)
    }
  }

  return allBlocks.map((block) => ({
    ...block,
    archived: Boolean(block.stats?.archived) || Boolean(block.meta.key && newestByKey.get(block.meta.key) !== block.blockPath)
  }))
}

export function parseMemoryDocMeta(content: string): {
  scope?: MemoryScope
  projectPath?: string
  sensitivity: MemorySensitivity
  importance: number
  key?: string
  supersedesId?: string
  agentFamily?: string
  memoryType?: string
  topic?: string
  sourceRef?: MemorySourceRef
  confidence?: MemoryDocConfidence
  distillRunId?: string
  evidenceRefs?: string[]
  generation: number
} {
  let sensitivity: MemorySensitivity = 'public'
  let importance = 0
  let key: string | undefined
  let supersedesId: string | undefined
  let agentFamily: string | undefined
  let memoryType: string | undefined
  let scope: MemoryScope | undefined
  let rawScope: string | undefined
  let projectPath: string | undefined
  let entryType: string | undefined
  let topic: string | undefined
  let sourceType: string | undefined
  let sourceId: string | undefined
  let sourcePath: string | undefined
  let sourceLine: number | undefined
  let confidence: MemoryDocConfidence | undefined
  let distillRunId: string | undefined
  let evidenceRefs: string[] | undefined
  let generation = 0

  for (const match of content.matchAll(/(\w+)=([^\s|]+)/g)) {
    const raw = match[2]
    switch (match[1]) {
      case 'scope': {
        const s = decodeMetaValue(raw)
        rawScope ??= s
        scope ??= normalizeMemoryDocScope(s)
        if (s === 'preferences') memoryType ??= 'preference'
        sensitivity = maxSensitivity(sensitivity, normalizeSensitivity(s, 'public'))
        break
      }
      case 'project':
      case 'projectPath':
        projectPath ??= decodeMetaValue(raw)
        break
      case 'type':
        entryType ??= decodeMetaValue(raw)
        break
      case 'sensitivity':
        sensitivity = maxSensitivity(sensitivity, normalizeSensitivity(raw, 'public'))
        break
      case 'importance': {
        const n = Number(raw)
        if (Number.isFinite(n)) {
          importance = Math.max(importance, Math.max(0, Math.min(3, Math.floor(n))))
        }
        break
      }
      case 'key': key ??= raw; break
      case 'supersedes': supersedesId ??= raw; break
      case 'agentFamily': agentFamily = decodeMetaValue(raw); break
      case 'memoryType': memoryType = decodeMetaValue(raw); break
      case 'topic': topic = decodeMetaValue(raw); break
      case 'sourceType': sourceType = decodeMetaValue(raw); break
      case 'sourceId': sourceId = decodeMetaValue(raw); break
      case 'sourcePath': sourcePath = decodeMetaValue(raw); break
      case 'sourceLine': {
        const n = Number(raw)
        if (Number.isFinite(n) && n > 0) sourceLine = Math.floor(n)
        break
      }
      case 'confidence':
        confidence = normalizeMemoryDocConfidence(decodeMetaValue(raw))
        break
      case 'distill_run_id':
      case 'dream_run_id':
        distillRunId ??= raw
        break
      case 'generation': {
        if (generation !== 0) break
        const n = Number(raw)
        if (Number.isFinite(n)) generation = Math.floor(n)
        break
      }
      case 'evidence_refs': evidenceRefs ??= raw.split(','); break
    }
  }

  memoryType ??= inferMemoryTypeFromDocMeta(rawScope, entryType)

  return {
    scope,
    projectPath,
    sensitivity,
    importance,
    key,
    supersedesId,
    agentFamily,
    memoryType,
    topic,
    sourceRef: buildMemorySourceRef(sourceType, sourceId, sourcePath, sourceLine),
    confidence,
    distillRunId,
    evidenceRefs,
    generation
  }
}

function resolveBlockMemoryDoc(
  doc: MarkdownMemoryDoc,
  meta: ReturnType<typeof parseMemoryDocMeta>
): MarkdownMemoryDoc {
  if (!meta.projectPath) return doc
  const scope = meta.scope && meta.scope !== 'global' && meta.scope !== 'family'
    ? meta.scope
    : doc.scope
  return {
    ...doc,
    scope,
    projectPath: meta.projectPath
  }
}

function normalizeMemoryDocScope(value: string): MemoryScope | undefined {
  return MEMORY_SCOPES.includes(value as MemoryScope) ? value as MemoryScope : undefined
}

export function inferMemoryTypeFromDocMeta(scope?: string, type?: string): string | undefined {
  const normalizedType = type?.trim()
  if (normalizedType === 'upsert') return 'preference'
  if (normalizedType) return normalizedType

  switch (scope?.trim()) {
    case 'preferences':
      return 'preference'
    case 'lessons':
      return 'lesson'
    case 'insights':
      return 'insight'
    case 'collaboration':
      return 'status'
    case 'session':
      return 'session'
    case 'task':
      return 'task'
    case 'global':
    case 'family':
    case 'workspace':
    case 'repo':
      return 'note'
    default:
      return undefined
  }
}

export interface MemoryTypeBackfillAdapter {
  engine: string
  requireSqlite: () => { prepare: (sql: string) => any; transaction: (fn: (items: any[]) => void) => (items: any[]) => void }
  requirePostgres: () => { query: <T = any>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount?: number }> }
}

export interface MemoryTypeBackfillReport {
  dryRun: boolean
  totalUntyped: number
  inferredByType: Record<string, number>
  unresolved: number
  applied: number
}

/**
 * Operator-gated backfill of `memory_type` for legacy untyped `memory_docs` rows.
 * Inference reuses the same scope->type mapping the live write path uses
 * (inferMemoryTypeFromDocMeta), so the backfill cannot invent a type the runtime
 * would not assign. Defaults to a dry run that only reports counts; rows are mutated
 * only when `confirm` is true, and each UPDATE re-checks `memory_type IS NULL` so it
 * never overwrites an already-typed row or races a concurrent writer.
 */
export async function backfillUntypedMemoryType(
  adapter: MemoryTypeBackfillAdapter,
  options: { confirm?: boolean } = {}
): Promise<MemoryTypeBackfillReport> {
  const confirm = options.confirm === true
  const selectSql = `SELECT id, scope FROM memory_docs WHERE memory_type IS NULL AND archived = 0`

  let rows: Array<{ id: number | string; scope: string | null }>
  if (adapter.engine === 'sqlite') {
    rows = adapter.requireSqlite().prepare(selectSql).all() as Array<{ id: number; scope: string | null }>
  } else {
    rows = (await adapter.requirePostgres().query<{ id: string; scope: string | null }>(selectSql)).rows
  }

  const inferredByType: Record<string, number> = {}
  let unresolved = 0
  const updates: Array<{ id: number | string; memoryType: string }> = []
  for (const row of rows) {
    const inferred = inferMemoryTypeFromDocMeta(row.scope ?? undefined)
    if (!inferred) {
      unresolved++
      continue
    }
    inferredByType[inferred] = (inferredByType[inferred] ?? 0) + 1
    updates.push({ id: row.id, memoryType: inferred })
  }

  let applied = 0
  if (confirm && updates.length > 0) {
    if (adapter.engine === 'sqlite') {
      const db = adapter.requireSqlite()
      const stmt = db.prepare(`UPDATE memory_docs SET memory_type = ? WHERE id = ? AND memory_type IS NULL`)
      const run = db.transaction((items: Array<{ id: number | string; memoryType: string }>) => {
        for (const item of items) {
          applied += stmt.run(item.memoryType, item.id).changes
        }
      })
      run(updates)
    } else {
      const pool = adapter.requirePostgres()
      for (const item of updates) {
        const result = await pool.query(
          `UPDATE memory_docs SET memory_type = $1 WHERE id = $2 AND memory_type IS NULL`,
          [item.memoryType, item.id]
        )
        applied += result.rowCount ?? 0
      }
    }
  }

  return { dryRun: !confirm, totalUntyped: rows.length, inferredByType, unresolved, applied }
}

export function buildMemorySourceRef(
  kind: string | null | undefined,
  id?: string | null,
  path?: string | null,
  line?: number | null
): MemorySourceRef | undefined {
  const normalizedKind = kind?.trim()
  if (!normalizedKind) return undefined
  const out: MemorySourceRef = { kind: normalizedKind }
  if (id) out.id = id
  if (path) out.path = path
  if (typeof line === 'number' && Number.isFinite(line) && line > 0) {
    out.line = Math.floor(line)
  }
  return out
}

export function normalizeMemoryDocConfidence(value: string | null | undefined): MemoryDocConfidence | undefined {
  if (!value) return undefined
  if (value === 'low' || value === 'medium' || value === 'high') return value
  return undefined
}

function decodeMetaValue(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function loadMemoryDocStats(db: any): Map<string, MemoryDocStats> {
  const out = new Map<string, MemoryDocStats>()
  try {
    const rows = db
      .prepare(
        `
        SELECT path, access_count as accessCount, last_accessed_at as lastAccessedAt, archived
        FROM memory_docs
        `
      )
      .all() as Array<{
      path: string
      accessCount: number
      lastAccessedAt: string | null
      archived: number
    }>
    for (const row of rows) {
      out.set(row.path, {
        accessCount: row.accessCount || 0,
        lastAccessedAt: row.lastAccessedAt || null,
        archived: Boolean(row.archived)
      })
    }
  } catch {
    return out
  }
  return out
}

export function loadMemoryDocVectorsByPath(db: any): Map<string, MemoryDocVectorSnapshot> {
  const out = new Map<string, MemoryDocVectorSnapshot>()
  try {
    const rows = db
      .prepare(
        `
        SELECT
          d.path as path,
          d.updated_at as docUpdatedAt,
          d.content as docContent,
          v.model as model,
          v.dims as dims,
          v.vector_json as vectorJson,
          v.updated_at as vectorUpdatedAt
        FROM memory_doc_vectors v
        JOIN memory_docs d ON d.id = v.doc_id
        `
      )
      .all() as Array<{
      path: string
      docUpdatedAt: string
      docContent: string
      model: string
      dims: number
      vectorJson: string
      vectorUpdatedAt: string
    }>
    for (const row of rows) {
      out.set(row.path, {
        docUpdatedAt: row.docUpdatedAt,
        docContent: row.docContent,
        model: row.model,
        dims: row.dims,
        vectorJson: row.vectorJson,
        vectorUpdatedAt: row.vectorUpdatedAt
      })
    }
  } catch {
    return out
  }
  return out
}

export async function loadMemoryDocStatsPostgres(pool: {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<{
    path: string
    accessCount?: number | string | null
    access_count?: number | string | null
    lastAccessedAt?: string | null
    last_accessed_at?: string | null
    archived?: number | string | boolean | null
  }> }>
}): Promise<Map<string, MemoryDocStats>> {
  const out = new Map<string, MemoryDocStats>()
  try {
    const result = await pool.query(
      `
      SELECT
        path,
        access_count as "accessCount",
        to_char(last_accessed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastAccessedAt",
        archived
      FROM memory_docs
      `
    )
    for (const row of result.rows) {
      const accessCount = Number(row.accessCount ?? row.access_count ?? 0)
      out.set(row.path, {
        accessCount: Number.isFinite(accessCount) ? accessCount : 0,
        lastAccessedAt: row.lastAccessedAt ?? row.last_accessed_at ?? null,
        archived: row.archived === true || row.archived === 1 || row.archived === '1'
      })
    }
  } catch {
    return out
  }
  return out
}

const byKeyDesc = <T>(key: keyof T) =>
  (left: T, right: T) => String(right[key]).localeCompare(String(left[key]))

export const compareMemoryHierarchyRows = byKeyDesc<MemoryHierarchyRow>('updatedAt')
export const compareMemoryRecordRecency = byKeyDesc<MemoryHierarchyRecordSummary>('updatedAt')
export const compareMemoryCategoryRecency = byKeyDesc<MemoryHierarchyCategory>('lastUpdatedAt')
export const compareMemoryNamespaceRecency = byKeyDesc<MemoryHierarchyNamespace>('lastUpdatedAt')

function memoryTopicRoot(topic?: string | null): string | undefined {
  const normalized = (topic || '').trim()
  if (!normalized) return undefined
  return normalized.split(/[/:#]/)[0] || normalized
}

function memoryPathTitle(path?: string | null): string {
  const normalized = (path || '').trim()
  if (!normalized) return 'Untitled memory'
  return normalized.split('/').filter(Boolean).pop() || normalized
}

function memoryCategory(row: { memoryType?: string | null; topic?: string | null; scope?: string | null }): string {
  return (row.memoryType || memoryTopicRoot(row.topic) || row.scope || 'uncategorized').trim()
}

export function toMemoryDocHierarchyRow(row: any): MemoryHierarchyRow {
  const title = row.topic || row.key || memoryPathTitle(row.path)
  const frontmatter = {
    path: row.path,
    scope: row.scope,
    agentFamily: row.agentFamily || undefined,
    projectPath: row.projectPath || undefined,
    sensitivity: row.sensitivity,
    importance: row.importance,
    memoryType: row.memoryType || undefined,
    topic: row.topic || undefined,
    key: row.key || undefined,
    confidence: row.confidence || undefined,
    supersedesId: row.supersedesId || undefined
  }
  return {
    id: `doc:${row.id}`,
    title,
    namespace: row.scope || 'memory',
    category: memoryCategory(row),
    updatedAt: row.updatedAt,
    body: row.content || '',
    projectPath: row.projectPath || undefined,
    frontmatter,
    audit: {
      sourceType: row.sourceType || undefined,
      sourceId: row.sourceId || undefined,
      sourcePath: row.sourcePath || undefined,
      sourceLine: row.sourceLine || undefined,
      accessCount: row.accessCount || 0,
      lastAccessedAt: row.lastAccessedAt || undefined
    }
  }
}

export function toLessonHierarchyRow(lesson: {
  id: string
  sessionId?: string | null
  category: string
  title: string
  insight: string
  confidence: number
  importance: number
  sensitivity: string
  supersedesId?: string | null
  key?: string | null
  status?: string | null
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}): MemoryHierarchyRow {
  const frontmatter = {
    sessionId: lesson.sessionId,
    category: lesson.category,
    confidence: lesson.confidence,
    importance: lesson.importance,
    sensitivity: lesson.sensitivity,
    key: lesson.key,
    supersedesId: lesson.supersedesId,
    status: lesson.status,
    metadata: lesson.metadata
  }
  return {
    id: `lesson:${lesson.id}`,
    title: lesson.title,
    namespace: 'lessons',
    category: lesson.category || 'uncategorized',
    updatedAt: lesson.updatedAt,
    body: lesson.insight,
    frontmatter,
    audit: {
      createdAt: lesson.createdAt,
      updatedAt: lesson.updatedAt,
      sessionId: lesson.sessionId
    }
  }
}

export function extractMemoryLinks(body: string): string[] {
  const links = new Set<string>()
  for (const match of body.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const value = match[1]?.trim()
    if (value) links.add(value)
  }
  return [...links]
}

export function buildMemoryDigests(
  preferences: MemoryDigestSourceResult[],
  rows: MemoryDigestSourceResult[],
  budgetBytes = 8000
): MemoryDigests {
  const digest: MemoryDigests = {
    preferencesDigest: [],
    workflowRulesDigest: [],
    repoRulesDigest: [],
    recentLessonsDigest: [],
    budgetBytes
  }
  const seenByBucket = new Map<keyof Omit<MemoryDigests, 'truncated' | 'budgetBytes'>, Set<string>>([
    ['preferencesDigest', new Set()],
    ['workflowRulesDigest', new Set()],
    ['repoRulesDigest', new Set()],
    ['recentLessonsDigest', new Set()]
  ])

  const add = (
    bucket: keyof Omit<MemoryDigests, 'truncated' | 'budgetBytes'>,
    result: MemoryDigestSourceResult,
    maxItems: number
  ) => {
    if (digest[bucket].length >= maxItems) {
      digest.truncated = true
      return
    }
    const label = result.topic || result.key || result.memoryType || result.scope || 'memory'
    const key = `${label}:${result.key || result.path || result.updatedAt}`
    const seen = seenByBucket.get(bucket)!
    if (seen.has(key)) return
    seen.add(key)

    const text = `${label}: ${memoryDigestClip(cleanMemoryDigestText(result.snippet), 160)}`
    digest[bucket].push({
      text,
      ref: result.path
    })
  }

  for (const result of preferences) {
    add('preferencesDigest', result, 8)
  }

  for (const result of rows) {
    const target = classifyDigestBucket(result)
    if (target) add(target, result, target === 'repoRulesDigest' ? 8 : 6)
  }

  let encodedBytes = Buffer.byteLength(JSON.stringify(digest), 'utf8')
  while (encodedBytes > budgetBytes) {
    const bucket = ([
      'recentLessonsDigest',
      'repoRulesDigest',
      'workflowRulesDigest',
      'preferencesDigest'
    ] as const).find((name) => digest[name].length > 0)
    if (!bucket) break
    digest[bucket].pop()
    digest.truncated = true
    encodedBytes = Buffer.byteLength(JSON.stringify(digest), 'utf8')
  }

  return digest
}

function classifyDigestBucket(result: MemoryDigestSourceResult): keyof Omit<MemoryDigests, 'truncated' | 'budgetBytes'> | null {
  const haystack = `${result.scope || ''} ${result.memoryType || ''} ${result.topic || ''} ${result.key || ''}`.toLowerCase()
  if (result.scope === 'preferences') return 'preferencesDigest'
  if (result.scope === 'lessons' || haystack.includes('lesson')) return 'recentLessonsDigest'
  if (result.scope === 'repo' || haystack.includes('repo') || haystack.includes('coding') || haystack.includes('style')) {
    return 'repoRulesDigest'
  }
  if (haystack.includes('workflow') || haystack.includes('agent') || haystack.includes('codorq') || haystack.includes('mcp')) {
    return 'workflowRulesDigest'
  }
  if (result.scope === 'global' || result.scope === 'collaboration') return 'workflowRulesDigest'
  return null
}

function cleanMemoryDigestText(input: string): string {
  return input
    .split('\n')
    .filter((line) => !line.trim().startsWith('- scope='))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function memoryDigestClip(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input
  return `${input.slice(0, maxLen - 1)}…`
}

// Memory hierarchy/records read model extracted from MemoryService (service.ts split:
// memory-domain continuation). Builds the workspace/namespace/category tree and the
// paginated records view from memory_docs + active lessons. Driven by an explicit
// MemoryHierarchyDeps object (adapter + workspace list + the lesson row mapper + clip)
// so MemoryService stays a thin facade and memory.ts holds no service-runtime imports.

interface MemoryHierarchyAdapter {
  engine: 'sqlite' | 'postgres'
  requireSqlite: () => { prepare: (sql: string) => any }
  requirePostgres: () => { query: <T = any>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> }
}

interface MemoryHierarchyWorkspaceRef {
  id: string
  title: string
  paths: string[]
}

export interface MemoryHierarchyDeps {
  getAdapter: () => MemoryHierarchyAdapter
  listWorkspaces: () => Promise<MemoryHierarchyWorkspaceRef[]>
  toLessonRecord: (row: any) => Parameters<typeof toLessonHierarchyRow>[0]
  clip: (input: string, maxLen: number) => string
}

export async function listMemoryHierarchyRows(
  deps: MemoryHierarchyDeps,
  filters: MemoryHierarchyFilters = {}
): Promise<MemoryHierarchyRow[]> {
  const adapter = deps.getAdapter()
  const workspaces = await deps.listWorkspaces()

  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    let docsSql = `
      SELECT id, path, scope, project_path as projectPath, content, updated_at as updatedAt,
             sensitivity, importance, memory_type as memoryType, topic, source_type as sourceType,
             source_id as sourceId, source_path as sourcePath, source_line as sourceLine,
             confidence, key, supersedes_id as supersedesId, access_count as accessCount,
             last_accessed_at as lastAccessedAt
      FROM memory_docs
      WHERE archived = 0
    `
    const docsParams: any[] = []

    if (filters.namespace) {
      docsSql += ` AND scope = ?`
      docsParams.push(filters.namespace)
    }
    if (filters.category) {
      docsSql += ` AND (memory_type = ? OR topic LIKE ? OR scope = ?)`
      docsParams.push(filters.category, `${filters.category}%`, filters.category)
    }
    if (filters.workspaceId && filters.workspaceId !== 'global') {
      const workspace = workspaces.find((w) => w.id === filters.workspaceId)
      if (workspace && workspace.paths.length > 0) {
        const clauses = workspace.paths.map(() => `project_path LIKE ?`).join(' OR ')
        docsSql += ` AND (project_path IS NULL OR ${clauses})`
        for (const p of workspace.paths) {
          docsParams.push(`${p}%`)
        }
      } else {
        docsSql += ` AND project_path IS NULL`
      }
    }
    docsSql += ` ORDER BY updated_at DESC LIMIT 5000`
    const docs = db.prepare(docsSql).all(...docsParams) as any[]

    let lessons: any[] = []
    const fetchLessons = !filters.namespace || filters.namespace === 'lessons'
    if (fetchLessons) {
      let lessonsSql = `
        SELECT id, session_id as sessionId, category, title, insight, confidence, importance,
               sensitivity, supersedes_id as supersedesId, created_at as createdAt,
               updated_at as updatedAt, metadata_json as metadataJson, key
        FROM lessons
        WHERE status = 'active'
      `
      const lessonsParams: any[] = []
      if (filters.category) {
        lessonsSql += ` AND category = ?`
        lessonsParams.push(filters.category)
      }
      lessonsSql += ` ORDER BY updated_at DESC LIMIT 2000`
      lessons = db.prepare(lessonsSql).all(...lessonsParams) as any[]
    }

    return [
      ...docs.map((row) => toMemoryDocHierarchyRow(row)),
      ...lessons.map((row) => toLessonHierarchyRow(deps.toLessonRecord(row)))
    ]
  }

  const pool = adapter.requirePostgres()
  let docsSql = `
    SELECT id, path, scope, project_path as "projectPath", content,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           sensitivity, importance, memory_type as "memoryType", topic,
           source_type as "sourceType", source_id as "sourceId", source_path as "sourcePath",
           source_line as "sourceLine", confidence, key, supersedes_id as "supersedesId",
           access_count as "accessCount",
           to_char(last_accessed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastAccessedAt"
    FROM memory_docs
    WHERE archived = 0
  `
  const docsParams: any[] = []
  let paramIdx = 1

  if (filters.namespace) {
    docsSql += ` AND scope = $${paramIdx++}`
    docsParams.push(filters.namespace)
  }
  if (filters.category) {
    docsSql += ` AND (memory_type = $${paramIdx} OR topic LIKE $${paramIdx + 1} OR scope = $${paramIdx + 2})`
    docsParams.push(filters.category, `${filters.category}%`, filters.category)
    paramIdx += 3
  }
  if (filters.workspaceId && filters.workspaceId !== 'global') {
    const workspace = workspaces.find((w) => w.id === filters.workspaceId)
    if (workspace && workspace.paths.length > 0) {
      const clauses = workspace.paths.map(() => `project_path LIKE $${paramIdx++}`).join(' OR ')
      docsSql += ` AND (project_path IS NULL OR ${clauses})`
      for (const p of workspace.paths) {
        docsParams.push(`${p}%`)
      }
    } else {
      docsSql += ` AND project_path IS NULL`
    }
  }
  docsSql += ` ORDER BY updated_at DESC LIMIT 5000`
  const docs = await pool.query<any>(docsSql, docsParams)

  let lessonsRows: any[] = []
  const fetchLessons = !filters.namespace || filters.namespace === 'lessons'
  if (fetchLessons) {
    let lessonsSql = `
      SELECT id, session_id as "sessionId", category, title, insight, confidence, importance,
             sensitivity, supersedes_id as "supersedesId",
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
             metadata_json as "metadataJson", key
      FROM lessons
      WHERE status = 'active'
    `
    const lessonsParams: any[] = []
    let lIdx = 1
    if (filters.category) {
      lessonsSql += ` AND category = $${lIdx++}`
      lessonsParams.push(filters.category)
    }
    lessonsSql += ` ORDER BY updated_at DESC LIMIT 2000`
    const lessonsResult = await pool.query<any>(lessonsSql, lessonsParams)
    lessonsRows = lessonsResult.rows
  }

  return [
    ...docs.rows.map((row: any) => toMemoryDocHierarchyRow(row)),
    ...lessonsRows.map((row: any) => toLessonHierarchyRow(deps.toLessonRecord(row)))
  ]
}

export function resolveMemoryRowWorkspaceId(row: MemoryHierarchyRow, workspaces: MemoryHierarchyWorkspaceRef[]): string {
  if (!row.projectPath) return 'global'
  const workspace = workspaces.find((entry) => entry.paths.some((path) => row.projectPath?.startsWith(path)))
  return workspace?.id || 'global'
}

export function toMemoryHierarchyRecord(deps: MemoryHierarchyDeps, row: MemoryHierarchyRow, workspaceId: string): MemoryHierarchyRecord {
  return {
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt,
    preview: deps.clip(row.body.replace(/\s+/g, ' ').trim(), 120),
    workspaceId,
    namespace: row.namespace,
    category: row.category,
    body: row.body,
    frontmatter: row.frontmatter,
    auditLog: Object.entries(row.audit).map(([label, value]) => ({ label, value })),
    relatedLinks: extractMemoryLinks(row.body)
  }
}

export async function getMemoryTree(
  deps: MemoryHierarchyDeps,
  input: string | MemoryHierarchyFilters = {}
): Promise<MemoryHierarchyTree> {
  const filters = typeof input === 'string' ? { workspaceId: input } : input
  const { workspaceId } = filters
  const rows = await listMemoryHierarchyRows(deps, filters)
  const workspaces = await deps.listWorkspaces()
  const selectedWorkspaces = workspaceId
    ? workspaces.filter((workspace) => workspace.id === workspaceId)
    : workspaces
  const workspaceNodes: MemoryHierarchyWorkspace[] = [
    { id: 'global', title: 'Global', namespaces: [] },
    ...selectedWorkspaces.map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      namespaces: []
    }))
  ]

  const workspaceById = new Map(workspaceNodes.map((workspace) => [workspace.id, workspace]))
  const categoryMaps = new Map<string, Map<string, Map<string, MemoryHierarchyRecordSummary[]>>>()
  const ensureCategory = (wsId: string, namespaceName: string, categoryName: string) => {
    let namespaceMap = categoryMaps.get(wsId)
    if (!namespaceMap) {
      namespaceMap = new Map()
      categoryMaps.set(wsId, namespaceMap)
    }
    let categoryMap = namespaceMap.get(namespaceName)
    if (!categoryMap) {
      categoryMap = new Map()
      namespaceMap.set(namespaceName, categoryMap)
    }
    let records = categoryMap.get(categoryName)
    if (!records) {
      records = []
      categoryMap.set(categoryName, records)
    }
    return records
  }

  for (const row of rows) {
    const targetWorkspaceId = resolveMemoryRowWorkspaceId(row, selectedWorkspaces)
    if (!workspaceById.has(targetWorkspaceId)) continue
    ensureCategory(targetWorkspaceId, row.namespace, row.category).push({
      id: row.id,
      title: row.title,
      updatedAt: row.updatedAt,
      preview: deps.clip(row.body.replace(/\s+/g, ' ').trim(), 120)
    })
  }

  for (const workspace of workspaceNodes) {
    const namespaceMap = categoryMaps.get(workspace.id) || new Map()
    workspace.namespaces = [...namespaceMap.entries()]
      .map(([namespaceName, categoryMap]) => {
        const categories = [...categoryMap.entries()]
          .map(([categoryName, records]) => {
            const sortedRecords = records.sort(compareMemoryRecordRecency)
            return {
              name: categoryName,
              count: sortedRecords.length,
              lastUpdatedAt: sortedRecords[0]?.updatedAt || '',
              recentRecords: sortedRecords.slice(0, 10)
            }
          })
          .sort(compareMemoryCategoryRecency)
        return {
          name: namespaceName,
          count: categories.reduce((total, category) => total + category.count, 0),
          lastUpdatedAt: categories[0]?.lastUpdatedAt || '',
          categories
        }
      })
      .sort(compareMemoryNamespaceRecency)
  }

  return { workspaces: workspaceNodes, generatedAt: new Date().toISOString() }
}

export async function listMemoryRecords(deps: MemoryHierarchyDeps, input: {
  workspaceId?: string
  namespace?: string
  category?: string
  limit?: number
  cursor?: string
}): Promise<MemoryRecordsPage> {
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit || 50)))
  const rows = await listMemoryHierarchyRows(deps, {
    workspaceId: input.workspaceId,
    namespace: input.namespace,
    category: input.category
  })
  const workspaces = await deps.listWorkspaces()
  const selectedWorkspaces = input.workspaceId && input.workspaceId !== 'global'
    ? workspaces.filter((workspace) => workspace.id === input.workspaceId)
    : workspaces
  const filtered = rows
    .filter((row) => {
      const rowWorkspaceId = resolveMemoryRowWorkspaceId(row, selectedWorkspaces)
      if (input.workspaceId && rowWorkspaceId !== input.workspaceId) return false
      if (input.namespace && row.namespace !== input.namespace) return false
      if (input.category && row.category !== input.category) return false
      if (input.cursor && row.updatedAt >= input.cursor) return false
      return true
    })
    .sort(compareMemoryHierarchyRows)
  const pageRows = filtered.slice(0, limit)
  return {
    items: pageRows.map((row) => toMemoryHierarchyRecord(deps, row, resolveMemoryRowWorkspaceId(row, selectedWorkspaces))),
    nextCursor: filtered.length > limit ? pageRows[pageRows.length - 1]?.updatedAt : undefined,
    total: filtered.length
  }
}

// Memory search read path extracted from MemoryService (service.ts split). searchMemory
// orchestrates session-message + markdown + semantic markdown search; the markdown/semantic
// helpers and the access-count bump live here too. Cross-module pure helpers are imported
// directly; MemoryService-local helpers + instance state (sqlite handle, options, logEvent)
// are injected via MemorySearchDeps so MemoryService.searchMemory stays a thin facade.

interface MemorySearchSqlite {
  prepare: (sql: string) => any
  transaction: (fn: (items: any) => void) => (items: any) => void
}

interface MemorySearchAdapter {
  engine: 'sqlite' | 'postgres'
  searchMemoryDocsFullText: (input: any) => Promise<any[]>
  requirePostgres: () => { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }
}

export interface MemorySearchDeps {
  getAdapter: () => MemorySearchAdapter
  requireSqlite: () => MemorySearchSqlite
  sqliteOrNull: () => MemorySearchSqlite | null
  namespace: string
  policy: string
  sensitivity: MemorySensitivity
  semantic: SemanticRuntimeConfig
  logEvent: (event: { action: string; entity: string; metadata?: Record<string, unknown> }) => void
  normalizeTerms: (query: string) => string[]
  dedupeAndRankResults: (results: SearchResult[], limit: number) => SearchResult[]
  scopeWeight: (scope: any) => number
  pickSnippet: (content: string, terms: string[], maxLen: number) => string
  buildMemoryDocFilters: (options: SearchOptions, tableAlias: string) => { whereClause: string; params: Array<string | number> }
  parseVectorJson: (input: string) => number[] | null
  namespaceFromMetadata: (metadata: Record<string, unknown> | undefined, fallback: string) => string
  sensitivityFromMetadata: (metadata: Record<string, unknown> | undefined, fallback: MemorySensitivity) => MemorySensitivity
  clip: (input: string, maxLen: number) => string
  formatErrorMessage: (error: unknown) => string
}

export async function searchMemory(deps: MemorySearchDeps, query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
  const terms = deps.normalizeTerms(query)
  const effectiveNamespace = options.namespace || deps.namespace
  const policy = normalizePolicy(options.policy || deps.policy)
  const effectiveSensitivity = normalizeSensitivity(
    options.sensitivity,
    deps.sensitivity
  )
  const includeArchived = options.includeArchived ?? policy === 'wide'
  const limit = options.limit ?? 10

  const bySession = new Map<string, SearchResult>()
  if (policy !== 'strict' && (deps.getAdapter().engine === 'sqlite')) {
    const params: Array<string | number> = []
    const filters: string[] = []

    if (options.projectPath) {
      filters.push('s.project_path LIKE ?')
      params.push(`${options.projectPath}%`)
    }

    if (options.agent) {
      const normalized = normalizeAllowedAgent(options.agent)
      if (!normalized) {
        throw new Error(`Unsupported agent: ${options.agent}`)
      }
      filters.push('s.agent = ?')
      params.push(normalized)
    }

    if (options.days && options.days > 0) {
      filters.push("s.updated_at > datetime('now', '-' || ? || ' days')")
      params.push(options.days)
    }

    const termWhere = terms
      .map(() => '(LOWER(m.content) LIKE ? OR LOWER(COALESCE(s.title, \'\')) LIKE ?)')
      .join(' OR ')

    const termParams: string[] = []
    for (const term of terms) {
      const like = `%${term}%`
      termParams.push(like, like)
    }

    const whereParts = [termWhere, ...filters]
    const whereSql = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : ''

    const rows = deps.requireSqlite()
      .prepare(
        `
        SELECT
          s.id as sessionId,
          s.agent as agent,
          s.title as title,
          s.project_path as projectPath,
          s.updated_at as updatedAt,
          s.metadata_json as metadataJson,
          m.content as content
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        ${whereSql}
        ORDER BY s.updated_at DESC
        LIMIT 500
        `
      )
      .all(...termParams, ...params) as Array<{
      sessionId: string
      agent: string
      title: string | null
      projectPath: string | null
      updatedAt: string
      metadataJson: string | null
      content: string
    }>

    for (const row of rows) {
      const rowMetadata = parseJsonObject(row.metadataJson)
      const rowNamespace = deps.namespaceFromMetadata(rowMetadata, deps.namespace)
      if (rowNamespace !== effectiveNamespace) continue
      const rowSensitivity = deps.sensitivityFromMetadata(rowMetadata, deps.sensitivity)
      if (!allowsSensitivity(rowSensitivity, effectiveSensitivity)) continue
      const haystack = `${row.title || ''}\n${row.content}`.toLowerCase()
      let score = 0
      for (const term of terms) {
        if (haystack.includes(term)) score += 1
      }
      if (score === 0) continue

      const existing = bySession.get(row.sessionId)
      if (!existing || score > existing.score) {
        bySession.set(row.sessionId, {
          source: 'session',
          sessionId: row.sessionId,
          agent: row.agent,
          title: row.title || undefined,
          projectPath: row.projectPath || undefined,
          updatedAt: row.updatedAt,
          score,
          snippet: deps.clip(row.content, 220),
          sensitivity: rowSensitivity
        })
      }
    }
  }

  const searchOptions: SearchOptions = {
    ...options,
    sensitivity: effectiveSensitivity,
    includeArchived
  }
  const markdownResults =
    effectiveNamespace === deps.namespace
      ? await searchMarkdownDocs(deps, query, searchOptions)
      : []
  const markdownFtsScores = buildNormalizedMarkdownScoreByPath(markdownResults)
  const semanticMarkdownResults =
    effectiveNamespace === deps.namespace && policy !== 'strict'
      ? await searchMarkdownDocsSemantic(deps, query, searchOptions, markdownFtsScores)
      : []

  const out = deps.dedupeAndRankResults(
    [...bySession.values(), ...markdownResults, ...semanticMarkdownResults],
    limit
  )
  await bumpMemoryDocAccessAsync(
    deps,
    out
      .filter((result) => result.source === 'memory_doc' && result.path)
      .map((result) => result.path || '')
  )
  deps.logEvent({
    action: 'read',
    entity: 'memory_search',
    metadata: {
      query,
      limit,
      resultCount: out.length,
      namespace: effectiveNamespace,
      agent: options.agent || null,
      projectPath: options.projectPath || null,
      scope: options.scope || null,
      policy,
      sensitivity: effectiveSensitivity,
      includeArchived
    }
  })
  return out
}

export async function searchMarkdownDocs(
  deps: MemorySearchDeps,
  query: string,
  options: SearchOptions
): Promise<SearchResult[]> {
  const terms = deps.normalizeTerms(query)
  const excludeDistill = options.excludeDistill ?? options.excludeDream
  const preferNonDistill = options.preferNonDistill ?? options.preferNonDream

  const candidates = await deps.getAdapter().searchMemoryDocsFullText({
    terms,
    filters: {
      paths: options.memoryDocPaths,
      scope: options.scope,
      memoryType: options.memoryType,
      topic: options.topic,
      projectPath: options.projectPath,
      days: options.days,
      includeArchived: options.includeArchived,
      sensitivity: options.sensitivity,
      excludeDistill,
      preferNonDistill
    },
    limit: options.memoryDocPaths ? Math.max(1, options.memoryDocPaths.length) : 100
  })

  const visibleCandidates = candidates.filter((row) => memoryDocVisibleForSearch(row, options.projectPath))

  return visibleCandidates.map((row) => {
    const legacyProjectPath = row.projectPath || legacyProjectPathFromContent(row.content)
    const lowered = row.content.toLowerCase()
    let hitCount = 0
    for (const term of terms) {
      if (lowered.includes(term)) hitCount += 1
    }
    const rankBoost = Number.isFinite(row.rank) ? 1 / (1 + Math.abs(row.rank)) : 0
    const importanceBoost = (row.importance || 0) * 0.75
    const accessBoost = Math.min(1.5, Math.log1p(row.accessCount || 0) * 0.4)
    const scopeBoost = deps.scopeWeight(row.scope)
    const topicBoost = row.topic
      ? terms.some((term) => row.topic?.toLowerCase().includes(term)) ? 0.8 : 0
      : 0
    const confidenceBoost = row.confidence === 'high' ? 0.6 : row.confidence === 'medium' ? 0.3 : 0
    const provenanceBoost = (row.sourceType ? 0.25 : 0) + (row.distillRunId ? -2.0 : 0)
    const distillPenalty = preferNonDistill && row.distillRunId ? -2.0 : 0
    return {
      source: 'memory_doc' as const,
      path: row.path,
      scope: row.scope,
      projectPath: legacyProjectPath || undefined,
      updatedAt: row.updatedAt,
      score: hitCount + rankBoost + importanceBoost + accessBoost + scopeBoost + topicBoost + confidenceBoost + provenanceBoost + distillPenalty,
      snippet: deps.pickSnippet(row.content, terms, 220),
      sensitivity: row.sensitivity,
      importance: row.importance,
      archived: Boolean(row.archived),
      accessCount: row.accessCount,
      key: row.key || undefined,
      supersedesId: row.supersedesId || undefined,
      memoryType: row.memoryType || undefined,
      topic: row.topic || undefined,
      sourceRef: buildMemorySourceRef(row.sourceType, row.sourceId, row.sourcePath, row.sourceLine),
      confidence: normalizeMemoryDocConfidence(row.confidence)
    }
  })
}

function buildNormalizedMarkdownScoreByPath(results: SearchResult[]): Map<string, number> {
  const maxScore = results.reduce((max, result) => {
    if (!result.path) return max
    return Math.max(max, result.score)
  }, 0)
  const out = new Map<string, number>()
  if (maxScore <= 0) return out
  for (const result of results) {
    if (!result.path) continue
    out.set(result.path, Math.max(0, Math.min(1, result.score / maxScore)))
  }
  return out
}

export function combineHybridSemanticScore(
  cosine: number,
  normalizedFtsScore: number,
  config: SemanticRuntimeConfig,
  options: SearchOptions = {}
): number {
  const vectorWeight = Number.isFinite(options.semanticVectorWeight ?? Number.NaN)
    ? Math.max(0, Number(options.semanticVectorWeight))
    : Math.max(0, config.vectorWeight ?? 0.7)
  const ftsWeight = Number.isFinite(options.semanticFtsWeight ?? Number.NaN)
    ? Math.max(0, Number(options.semanticFtsWeight))
    : Math.max(0, config.ftsWeight ?? 0.3)
  const totalWeight = vectorWeight + ftsWeight
  if (totalWeight <= 0) return cosine
  const lexical = Math.max(0, Math.min(1, normalizedFtsScore))
  return ((cosine * vectorWeight) + (lexical * ftsWeight)) / totalWeight
}

export async function searchMarkdownDocsSemantic(
  deps: MemorySearchDeps,
  query: string,
  options: SearchOptions,
  normalizedFtsScores = new Map<string, number>()
): Promise<SearchResult[]> {
  if (!deps.semantic.enabled) return []

  const terms = deps.normalizeTerms(query)
  let queryVector: number[]
  try {
    queryVector = await embedSemanticTextAsync(query, deps.semantic)
  } catch (error) {
    console.warn(
      `[codorq] semantic query embedding skipped for "${deps.clip(query, 80)}": ${deps.formatErrorMessage(error)}`
    )
    return []
  }
  const minScore = Number.isFinite(options.semanticMinScore ?? Number.NaN)
    ? Number(options.semanticMinScore)
    : deps.semantic.minScore
  const scoreWeightValue = Number.isFinite(options.semanticScoreWeight ?? Number.NaN)
    ? Number(options.semanticScoreWeight)
    : deps.semantic.scoreWeight
  const excludeDistill = options.excludeDistill ?? options.excludeDream
  const preferNonDistill = options.preferNonDistill ?? options.preferNonDream
  const rows = await listSemanticMemoryDocRows(deps, {
    ...options,
    excludeDistill,
    preferNonDistill
  })

  const out: SearchResult[] = []
  for (const row of rows) {
    if (excludeDistill && row.distillRunId) continue
    if (!memoryDocVisibleForSearch(row, options.projectPath)) continue
    const legacyProjectPath = row.projectPath || legacyProjectPathFromContent(row.content)
    const docVector = deps.parseVectorJson(row.vectorJson)
    if (!docVector) continue
    const cosine = semanticCosine(queryVector, docVector)
    if (!Number.isFinite(cosine) || cosine < minScore) continue
    const importanceBoost = (row.importance || 0) * 0.5
    const accessBoost = Math.min(1, Math.log1p(row.accessCount || 0) * 0.25)
    const scopeBoost = deps.scopeWeight(row.scope) * 0.5
    const topicBoost = row.topic
      ? terms.some((term) => row.topic?.toLowerCase().includes(term)) ? 0.5 : 0
      : 0
    const confidenceBoost = row.confidence === 'high' ? 0.4 : row.confidence === 'medium' ? 0.2 : 0
    const provenanceBoost = row.sourceType ? 0.2 : 0
    const distillPenalty = preferNonDistill && row.distillRunId ? -1.5 : 0
    const normalizedFtsScore = normalizedFtsScores.get(row.path) || 0
    const hybridScore = combineHybridSemanticScore(
      cosine,
      normalizedFtsScore,
      deps.semantic,
      options
    )
    out.push({
      source: 'memory_doc',
      path: row.path,
      scope: row.scope,
      projectPath: legacyProjectPath || undefined,
      updatedAt: row.updatedAt,
      score: hybridScore * scoreWeightValue + importanceBoost + accessBoost + scopeBoost + topicBoost + confidenceBoost + provenanceBoost + distillPenalty,
      snippet: deps.pickSnippet(row.content, terms, 220),
      sensitivity: row.sensitivity,
      importance: row.importance,
      archived: Boolean(row.archived),
      accessCount: row.accessCount,
      key: row.key || undefined,
      supersedesId: row.supersedesId || undefined,
      memoryType: row.memoryType || undefined,
      topic: row.topic || undefined,
      sourceRef: buildMemorySourceRef(row.sourceType, row.sourceId, row.sourcePath, row.sourceLine),
      confidence: normalizeMemoryDocConfidence(row.confidence)
    })
  }

  return out
}

interface SemanticMemoryDocRow {
  path: string
  scope: MemoryScope
  projectPath: string | null
  updatedAt: string
  content: string
  sensitivity: MemorySensitivity
  importance: number
  archived: number
  accessCount: number
  key: string | null
  supersedesId: string | null
  memoryType: string | null
  topic: string | null
  sourceType: string | null
  sourceId: string | null
  sourcePath: string | null
  sourceLine: number | null
  confidence: string | null
  distillRunId: string | null
  evidenceRefsJson: string | null
  generation: number
  vectorJson: string
}

async function listSemanticMemoryDocRows(
  deps: MemorySearchDeps,
  options: SearchOptions
): Promise<SemanticMemoryDocRow[]> {
  const adapter = deps.getAdapter()
  if (adapter.engine === 'postgres') {
    const { whereClause, params } = buildPostgresSemanticFilters(options, 2)
    const limitParam = params.length + 2
    const result = await adapter.requirePostgres().query(
      `
      SELECT
        d.path as path,
        d.scope as scope,
        d.project_path as "projectPath",
        d.updated_at as "updatedAt",
        d.content as content,
        d.sensitivity as sensitivity,
        d.importance as importance,
        d.archived as archived,
        d.access_count as "accessCount",
        d.key as key,
        d.supersedes_id as "supersedesId",
        d.memory_type as "memoryType",
        d.topic as topic,
        d.source_type as "sourceType",
        d.source_id as "sourceId",
        d.source_path as "sourcePath",
        d.source_line as "sourceLine",
        d.confidence as confidence,
        d.dream_run_id as "distillRunId",
        d.evidence_refs_json as "evidenceRefsJson",
        d.generation as generation,
        v.vector_json as "vectorJson"
      FROM memory_doc_vectors v
      JOIN memory_docs d ON d.id = v.doc_id
      WHERE v.model = $1
      ${whereClause}
      ORDER BY d.updated_at DESC
      LIMIT $${limitParam}
      `,
      [deps.semantic.model, ...params, deps.semantic.maxCandidates]
    )
    return result.rows as SemanticMemoryDocRow[]
  }

  const db = deps.sqliteOrNull()
  if (!db) return []
  const { whereClause, params } = deps.buildMemoryDocFilters(options, 'd')
  return db
    .prepare(
      `
      SELECT
        d.path as path,
        d.scope as scope,
        d.project_path as projectPath,
        d.updated_at as updatedAt,
        d.content as content,
        d.sensitivity as sensitivity,
        d.importance as importance,
        d.archived as archived,
        d.access_count as accessCount,
        d.key as key,
        d.supersedes_id as supersedesId,
        d.memory_type as memoryType,
        d.topic as topic,
        d.source_type as sourceType,
        d.source_id as sourceId,
        d.source_path as sourcePath,
        d.source_line as sourceLine,
        d.confidence as confidence,
        d.dream_run_id as distillRunId,
        d.evidence_refs_json as evidenceRefsJson,
        d.generation as generation,
        v.vector_json as vectorJson
      FROM memory_doc_vectors v
      JOIN memory_docs d ON d.id = v.doc_id
      WHERE v.model = ?
      ${whereClause}
      ORDER BY d.updated_at DESC
      LIMIT ?
      `
    )
    .all(
      deps.semantic.model,
      ...params,
      deps.semantic.maxCandidates
    ) as SemanticMemoryDocRow[]
}

function buildPostgresSemanticFilters(
  options: SearchOptions,
  firstParamIndex: number
): { whereClause: string; params: Array<string | number> } {
  const filters: string[] = []
  const params: Array<string | number> = []
  const nextParam = () => `$${firstParamIndex + params.length}`

  if (options.scope) {
    filters.push(`d.scope = ${nextParam()}`)
    params.push(options.scope)
  }
  if (options.memoryType) {
    filters.push(`d.memory_type = ${nextParam()}`)
    params.push(options.memoryType)
  }
  if (options.topic) {
    filters.push(`LOWER(d.topic) LIKE ${nextParam()}`)
    params.push(`%${options.topic.toLowerCase()}%`)
  }
  if (options.projectPath) {
    const exactParam = nextParam()
    params.push(options.projectPath)
    const slashPrefixParam = nextParam()
    params.push(projectPathChildPrefix(options.projectPath, '/'))
    const backslashPrefixParam = nextParam()
    params.push(projectPathChildPrefix(options.projectPath, '\\'))
    const projectMetaParam = nextParam()
    params.push('%project=%')
    const projectPathMetaParam = nextParam()
    params.push('%projectPath=%')
    filters.push(`(d.scope IN ('global', 'family') OR d.project_path = ${exactParam} OR d.project_path LIKE ${slashPrefixParam} OR d.project_path LIKE ${backslashPrefixParam} OR (d.project_path IS NULL AND (d.content LIKE ${projectMetaParam} OR d.content LIKE ${projectPathMetaParam})))`)
  }
  if (options.days && options.days > 0) {
    filters.push(`d.updated_at > now() - (${nextParam()}::text || ' days')::interval`)
    params.push(options.days)
  }
  if (!options.includeArchived) {
    filters.push('d.archived = false')
  }
  if (options.excludeDistill ?? options.excludeDream) {
    filters.push('d.dream_run_id IS NULL')
  }
  if (options.sensitivity) {
    const allowed = allowedSensitivities(options.sensitivity)
    const placeholders: string[] = []
    for (const sensitivity of allowed) {
      placeholders.push(nextParam())
      params.push(sensitivity)
    }
    filters.push(`d.sensitivity IN (${placeholders.join(', ')})`)
  }

  return {
    whereClause: filters.length > 0 ? `AND ${filters.join(' AND ')}` : '',
    params
  }
}

function projectPathChildPrefix(projectPath: string, separator: '/' | '\\'): string {
  return `${projectPath.replace(/[\\/]+$/, '')}${separator}%`
}

function legacyProjectPathFromContent(content: string): string | undefined {
  return parseMemoryDocMeta(content).projectPath
}

function memoryDocVisibleForSearch(
  row: { scope?: string | null; projectPath?: string | null; content: string },
  projectPath?: string
): boolean {
  if (projectPath) return memoryDocVisibleForProject(row, projectPath)
  if (row.scope !== 'preferences' && row.scope !== 'lessons') return true
  return !row.projectPath && !legacyProjectPathFromContent(row.content)
}

function memoryDocVisibleForProject(row: { projectPath?: string | null; content: string }, projectPath: string): boolean {
  const explicitProjectPath = row.projectPath || legacyProjectPathFromContent(row.content)
  if (!explicitProjectPath) return true
  return projectPathIncludes(explicitProjectPath, projectPath)
}

function projectPathIncludes(candidate: string, projectPath: string): boolean {
  const normalizedCandidate = candidate.replace(/[\\/]+$/, '')
  const normalizedProject = projectPath.replace(/[\\/]+$/, '')
  return (
    normalizedCandidate === normalizedProject ||
    normalizedCandidate.startsWith(`${normalizedProject}/`) ||
    normalizedCandidate.startsWith(`${normalizedProject}\\`)
  )
}

export function bumpMemoryDocAccess(deps: MemorySearchDeps, paths: string[]): void {
  const unique = [...new Set(paths.filter((path) => path))]
  if (unique.length === 0) return
  const now = new Date().toISOString()
  const db = deps.requireSqlite()
  const update = db.prepare(
    `
    UPDATE memory_docs
    SET access_count = access_count + 1,
        last_accessed_at = ?
    WHERE path = ?
    `
  )
  const transaction = db.transaction((items: string[]) => {
    for (const path of items) {
      update.run(now, path)
    }
  })
  transaction(unique)
}

export async function bumpMemoryDocAccessAsync(deps: MemorySearchDeps, paths: string[]): Promise<void> {
  const unique = [...new Set(paths.filter((path) => path))]
  if (unique.length === 0) return
  const adapter = deps.getAdapter()
  if (adapter.engine === 'sqlite') {
    bumpMemoryDocAccess(deps, unique)
    return
  }
  const now = new Date().toISOString()
  const pool = adapter.requirePostgres()
  await pool.query(
    `
    UPDATE memory_docs
    SET access_count = access_count + 1,
        last_accessed_at = $1
    WHERE path = ANY($2::text[])
    `,
    [now, unique]
  )
}
