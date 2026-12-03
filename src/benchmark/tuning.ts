import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { z } from 'zod'
import { MemoryScopeSchema, type MemoryScope } from '../memory/scopes.js'
import type { MemoryService } from '../core/service.js'

const DatasetEntrySchema = z.object({
  query: z.string().min(1),
  expectedPath: z.string().min(1).optional(),
  expectedScope: MemoryScopeSchema.optional(),
  projectPath: z.string().optional(),
  scope: MemoryScopeSchema.optional()
})

export interface BenchmarkDatasetEntry {
  query: string
  expectedPath?: string
  expectedScope?: MemoryScope
  projectPath?: string
  scope?: MemoryScope
}

export interface BenchmarkGridResult {
  minScore: number
  scoreWeight: number
  totalQueries: number
  labeledQueries: number
  hitsAtLimit: number
  hitRate: number
  mrr: number
  avgResults: number
}

export function loadBenchmarkDataset(datasetPath: string): BenchmarkDatasetEntry[] {
  if (!existsSync(datasetPath)) {
    throw new Error(`Benchmark dataset file not found: ${datasetPath}`)
  }
  const raw = readFileSync(datasetPath, 'utf-8')
  const ext = extname(datasetPath).toLowerCase()
  const parsedRows = ext === '.json'
    ? parseJsonArray(raw)
    : parseJsonl(raw)

  return parsedRows.map((row) => {
    const parsed = DatasetEntrySchema.parse(row)
    return {
      query: parsed.query,
      expectedPath: parsed.expectedPath,
      expectedScope: parsed.expectedScope,
      projectPath: parsed.projectPath,
      scope: parsed.scope
    }
  }).filter((entry) => entry.query.trim().length > 0)
}

export async function runSemanticBenchmark(
  service: MemoryService,
  dataset: BenchmarkDatasetEntry[],
  grid: { minScores: number[]; scoreWeights: number[]; limit: number }
): Promise<BenchmarkGridResult[]> {
  const rows: BenchmarkGridResult[] = []

  for (const minScore of grid.minScores) {
    for (const scoreWeight of grid.scoreWeights) {
      let labeledQueries = 0
      let hitsAtLimit = 0
      let reciprocalRankSum = 0
      let resultCountSum = 0

      for (const entry of dataset) {
        const results = await service.searchMemory(entry.query, {
          limit: grid.limit,
          projectPath: entry.projectPath,
          scope: entry.scope,
          semanticMinScore: minScore,
          semanticScoreWeight: scoreWeight
        })
        resultCountSum += results.length
        const rank = rankOfExpectation(results, entry)
        if (rank > 0) {
          labeledQueries += 1
          hitsAtLimit += 1
          reciprocalRankSum += 1 / rank
          continue
        }
        if (hasExpectation(entry)) {
          labeledQueries += 1
        }
      }

      rows.push({
        minScore,
        scoreWeight,
        totalQueries: dataset.length,
        labeledQueries,
        hitsAtLimit,
        hitRate: labeledQueries > 0 ? hitsAtLimit / labeledQueries : 0,
        mrr: labeledQueries > 0 ? reciprocalRankSum / labeledQueries : 0,
        avgResults: dataset.length > 0 ? resultCountSum / dataset.length : 0
      })
    }
  }

  rows.sort((a, b) =>
    b.hitRate - a.hitRate ||
    b.mrr - a.mrr ||
    b.avgResults - a.avgResults
  )
  return rows
}

function parseJsonArray(raw: string): unknown[] {
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed)) {
    throw new Error('JSON dataset must be an array.')
  }
  return parsed
}

function parseJsonl(raw: string): unknown[] {
  const out: unknown[] = []
  const lines = raw.split(/\r?\n/g)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    out.push(JSON.parse(trimmed))
  }
  return out
}

function hasExpectation(entry: BenchmarkDatasetEntry): boolean {
  return Boolean(entry.expectedPath || entry.expectedScope)
}

function rankOfExpectation(
  results: Array<{ path?: string; scope?: MemoryScope }>,
  entry: BenchmarkDatasetEntry
): number {
  if (!hasExpectation(entry)) return 0
  for (let i = 0; i < results.length; i += 1) {
    const row = results[i]
    const pathMatch = entry.expectedPath ? row.path === entry.expectedPath : false
    const scopeMatch = entry.expectedScope ? row.scope === entry.expectedScope : false
    if (pathMatch || scopeMatch) {
      return i + 1
    }
  }
  return 0
}
