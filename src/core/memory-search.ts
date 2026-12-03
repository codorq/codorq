import { allowedSensitivities } from '../memory/sensitivity.js'
import type { MemoryScope } from '../memory/scopes.js'
import type { MemoryPolicy } from '../memory/policy.js'
import type { MemorySensitivity } from '../memory/sensitivity.js'
import type { MemoryDocConfidence, MemorySourceRef } from './memory.js'

export interface ClippedText {
  text: string
  truncated: boolean
  originalLength: number
  fetchRef?: string
}

export interface SearchOptions {
  /** Internal memory-loop corpus constraint; never an authority supplied by tool bodies. */
  memoryDocPaths?: string[]
  limit?: number
  days?: number
  projectPath?: string
  agent?: string
  agentFamily?: string
  scope?: MemoryScope
  memoryType?: string
  topic?: string
  namespace?: string
  semanticMinScore?: number
  semanticScoreWeight?: number
  semanticVectorWeight?: number
  semanticFtsWeight?: number
  sensitivity?: MemorySensitivity
  policy?: MemoryPolicy
  includeArchived?: boolean
  excludeDistill?: boolean
  preferNonDistill?: boolean
  /** @deprecated Legacy alias for excludeDistill. */
  excludeDream?: boolean
  /** @deprecated Legacy alias for preferNonDistill. */
  preferNonDream?: boolean
}

export interface SearchResult {
  source: 'session' | 'memory_doc'
  sessionId?: string
  path?: string
  agent?: string
  title?: string
  projectPath?: string
  scope?: MemoryScope
  updatedAt: string
  score: number
  snippet: string
  sensitivity?: MemorySensitivity
  importance?: number
  archived?: boolean
  accessCount?: number
  key?: string
  supersedesId?: string
  memoryType?: string
  topic?: string
  sourceRef?: MemorySourceRef
  confidence?: MemoryDocConfidence
}

export function classifyMemoryClaimPolarity(content: string): 'positive' | 'negative' | 'neutral' {
  const lowered = content.toLowerCase()
  const positive = [' enable', ' enabled', ' allow', ' allowed', ' use ', ' using ', ' prefer', ' preferred', ' required', ' true', ' on ']
  const negative = [' disable', ' disabled', ' disallow', ' avoid', ' do not use', "don't use", ' not preferred', ' false', ' off ', ' legacy only']
  const hasPositive = positive.some((term) => lowered.includes(term.trim()) || lowered.includes(term))
  const hasNegative = negative.some((term) => lowered.includes(term.trim()) || lowered.includes(term))
  if (hasPositive && !hasNegative) return 'positive'
  if (hasNegative && !hasPositive) return 'negative'
  return 'neutral'
}

export function normalizeTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/g).map((s) => s.trim()).filter((s) => s.length > 1))]
}

export function smartClip(input: string, maxLen: number, fetchRef?: string): ClippedText {
  if (input.length <= maxLen) {
    return {
      text: input,
      truncated: false,
      originalLength: input.length
    }
  }
  return {
    text: `${input.slice(0, maxLen - 1)}…`,
    truncated: true,
    originalLength: input.length,
    fetchRef
  }
}

export function clip(input: string, maxLen: number): string {
  return smartClip(input, maxLen).text
}

export function pickSnippet(content: string, terms: string[], maxLen: number): string {
  const lowered = content.toLowerCase()
  let start = 0
  for (const term of terms) {
    const idx = lowered.indexOf(term)
    if (idx >= 0) {
      start = Math.max(0, idx - Math.floor(maxLen / 4))
      break
    }
  }
  return clip(content.slice(start), maxLen)
}

export function dedupeAndRankResults(results: SearchResult[], limit: number): SearchResult[] {
  const byKey = new Map<string, SearchResult>()
  const byUserKey = new Map<string, SearchResult>()
  const supersededIds = new Set<string>()

  for (const result of results) {
    if (result.supersedesId) {
      supersededIds.add(result.supersedesId)
    }

    // Agent/User-provided key (e.g. key=preference.style)
    if (result.key) {
      const existing = byUserKey.get(result.key)
      if (!existing || result.updatedAt > existing.updatedAt) {
        byUserKey.set(result.key, result)
      }
    }

    const key =
      result.source === 'session'
        ? `session:${result.sessionId || ''}`
        : `memory_doc:${result.path || ''}`
    const existing = byKey.get(key)
    if (!existing || result.score > existing.score) {
      byKey.set(key, result)
    }
  }

  // Topic-based latest-wins: when multiple results share memoryType+topic, keep only the most recent
  const byTopic = new Map<string, SearchResult>()
  for (const result of byKey.values()) {
    if (result.memoryType && result.topic) {
      const topicKey = `${result.memoryType}::${result.topic}`
      const existing = byTopic.get(topicKey)
      if (!existing || result.updatedAt > existing.updatedAt) {
        byTopic.set(topicKey, result)
      }
    }
  }

  // Filter:
  // 1. If an item has a user-key, only the latest for that key survives.
  // 2. If an item is superseded by any other result, it is removed.
  // 3. If an item has memoryType+topic, only the latest for that pair survives.
  const filtered = [...byKey.values()].filter((result) => {
    if (result.key) {
      const latest = byUserKey.get(result.key)
      if (latest && latest !== result) return false
    }
    if (result.memoryType && result.topic) {
      const topicKey = `${result.memoryType}::${result.topic}`
      const latest = byTopic.get(topicKey)
      if (latest && latest !== result) return false
    }
    // Note: session IDs or paths can be in supersededIds
    if (result.sessionId && supersededIds.has(result.sessionId)) return false
    if (result.path && supersededIds.has(result.path)) return false
    return true
  })

  return filtered
    .map((result) => {
      // Temporal Decay: Older session/repo logs lose score over time.
      // Exempt: global, preferences, lessons, collaboration and MEMORY.md
      const isExempt =
        !result.scope ||
        ['global', 'preferences', 'lessons', 'collaboration'].includes(result.scope) ||
        result.path === 'MEMORY.md'

      if (!isExempt) {
        const updatedAt = new Date(result.updatedAt).getTime()
        const now = Date.now()
        const daysOld = Math.max(0, (now - updatedAt) / (1000 * 60 * 60 * 24))
        // Half-life: 30 days. multiplier = 0.5 ^ (days / 30)
        const decayMultiplier = Math.pow(0.5, daysOld / 30)
        result.score *= decayMultiplier
      }

      // Recency Boost: Give a boost based on age to break ties or prefer fresh truth.
      // 0.1 max boost for current timestamp, decaying towards 0.
      const timestamp = new Date(result.updatedAt).getTime()
      if (Number.isFinite(timestamp)) {
        const now = Date.now()
        const msPerDay = 1000 * 60 * 60 * 24
        const ageInDays = Math.max(0, (now - timestamp) / msPerDay)
        // Max boost of 0.1 for identical content, decaying by half every 7 days.
        const recencyBoost = 0.1 * Math.pow(0.5, ageInDays / 7)
        result.score += recencyBoost
      }

      return result
    })
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit * 2) // Take more for MMR re-ranking
    .reduce((acc, result) => {
      // Basic Diversity Filter (MMR Lite):
      // If we already have a result with very similar snippet/content, skip it.
      const isRedundant = acc.some((existing) => {
        const overlap = overlapFactor(result.snippet, existing.snippet)
        return overlap > 0.75 // 75% similarity threshold
      })
      if (!isRedundant && acc.length < limit) {
        acc.push(result)
      }
      return acc
    }, [] as SearchResult[])
}

function overlapFactor(a: string, b: string): number {
  const setA = new Set(a.toLowerCase().split(/\s+/))
  const setB = new Set(b.toLowerCase().split(/\s+/))
  const intersection = new Set([...setA].filter(x => setB.has(x)))
  return intersection.size / Math.min(setA.size, setB.size)
}

export function buildMemoryDocFilters(
  options: SearchOptions,
  tableAlias: string
): { whereClause: string; params: Array<string | number> } {
  const filters: string[] = []
  const params: Array<string | number> = []

    if (options.scope) {
      filters.push(`${tableAlias}.scope = ?`)
      params.push(options.scope)
    }

    if (options.memoryType) {
      filters.push(`${tableAlias}.memory_type = ?`)
      params.push(options.memoryType)
    }

    if (options.topic) {
      filters.push(`LOWER(${tableAlias}.topic) LIKE ?`)
      params.push(`%${options.topic.toLowerCase()}%`)
    }

  if (options.projectPath) {
    filters.push(
      `(${tableAlias}.scope IN ('global', 'family') OR ${tableAlias}.project_path = ? OR ${tableAlias}.project_path LIKE ? OR ${tableAlias}.project_path LIKE ? OR (${tableAlias}.project_path IS NULL AND (${tableAlias}.content LIKE ? OR ${tableAlias}.content LIKE ?)))`
    )
    params.push(
      options.projectPath,
      projectPathChildPrefix(options.projectPath, '/'),
      projectPathChildPrefix(options.projectPath, '\\'),
      '%project=%',
      '%projectPath=%'
    )
  }

  if (options.days && options.days > 0) {
    filters.push(`${tableAlias}.updated_at > datetime('now', '-' || ? || ' days')`)
    params.push(options.days)
  }

  if (!options.includeArchived) {
    filters.push(`${tableAlias}.archived = 0`)
  }

  if (options.excludeDistill ?? options.excludeDream) {
    filters.push(`${tableAlias}.dream_run_id IS NULL`)
  }

  if (options.sensitivity) {
    const allowed = allowedSensitivities(options.sensitivity)
    const placeholders = allowed.map(() => '?').join(', ')
    filters.push(`${tableAlias}.sensitivity IN (${placeholders})`)
    params.push(...allowed)
  }

  const whereClause = filters.length > 0 ? `AND ${filters.join(' AND ')}` : ''
  return { whereClause, params }
}

function projectPathChildPrefix(projectPath: string, separator: '/' | '\\'): string {
  return `${projectPath.replace(/[\\/]+$/, '')}${separator}%`
}

export function scopeWeight(scope: MemoryScope): number {
  switch (scope) {
    case 'global':
      return 2.4
    case 'preferences':
      return 2.2
    case 'insights':
      return 2.2
    case 'lessons':
      return 2.1
    case 'repo':
      return 1.6
    case 'session':
      return 1.0
    default:
      return 1.0
  }
}

export function parseVectorJson(input: string): number[] | null {
  try {
    const parsed = JSON.parse(input)
    if (!Array.isArray(parsed)) return null
    const vector: number[] = []
    for (const value of parsed) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null
      vector.push(value)
    }
    return vector
  } catch {
    return null
  }
}
