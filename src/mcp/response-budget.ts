import { writeFileSync, readdirSync, statSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  PRIVATE_FILE_MODE
} from '../runtime/file-permissions.js'

// P1.5 token diet: lowered 20 kB -> 12 kB. Measured (heavy workspace) the hot-path
// tools stay inline (workspace_my_work compact 6.4 kB, task_get 0.8-5 kB) while the
// genuinely huge responses (my_work full 24 kB, bootstrap full 58 kB, task_graph full
// 41 kB, idle_report 30 kB) spill to a cached file-ref with a self-sufficient summary.
// 12 kB (vs the plan's 8 kB) keeps startup bootstrap-lite and the lead's list/graph
// tools inline too; the frequent drivers were already cut by P1.1/P1.2/P1.6.
// Override with CODORQ_MCP_RESPONSE_BUDGET.
/**
 * The one cache location, used by every writer and by the TTL sweep.
 *
 * These had drifted: the sweeps ran on `<dataDir>/payload-cache` while most writers used
 * `<dataDir>/.codorq/payload-cache`, one level deeper, so cached payloads were never
 * swept by the TTL they advertise. Deriving the path in one place is what keeps the
 * retention promise checkable rather than merely documented.
 */
export function payloadCacheDir(dataDir: string): string {
  return join(dataDir, 'payload-cache')
}

export const DEFAULT_RESPONSE_BUDGET = 12000
export const DEFAULT_PAYLOAD_TTL_SECONDS = 24 * 60 * 60

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export const RESPONSE_BUDGET = parsePositiveInt(
  process.env.CODORQ_MCP_RESPONSE_BUDGET,
  DEFAULT_RESPONSE_BUDGET
)

export const PAYLOAD_TTL_SECONDS = parsePositiveInt(
  process.env.CODORQ_MCP_PAYLOAD_TTL_SECONDS,
  DEFAULT_PAYLOAD_TTL_SECONDS
)

export interface DeliveryOptions {
  toolName: string
  cacheDir: string
  budget?: number
  ttlSeconds?: number
}

export type DeliveryEnvelope<TSummary, TFull> =
  | { kind: 'inline'; data: TFull }
  | {
      kind: 'file-ref'
      summary: TSummary
      cachedPath: string
      size: number
      ttlSeconds: number
    }

function sanitizeToolName(toolName: string): string {
  const trimmed = toolName.trim()
  if (!trimmed) return 'unknown'
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export function deliverLargePayload<TSummary, TFull>(
  summary: TSummary,
  full: TFull,
  opts: DeliveryOptions
): DeliveryEnvelope<TSummary, TFull> {
  const budget = opts.budget ?? RESPONSE_BUDGET
  const ttlSeconds = opts.ttlSeconds ?? PAYLOAD_TTL_SECONDS

  const serialized = JSON.stringify(full)
  if (serialized.length <= budget) {
    return { kind: 'inline', data: full }
  }

  const toolDir = join(opts.cacheDir, sanitizeToolName(opts.toolName))
  ensurePrivateDirectory(toolDir)

  const cachedPath = join(toolDir, `${randomUUID()}.json`)
  writeFileSync(cachedPath, serialized, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE })
  ensurePrivateFile(cachedPath)

  return {
    kind: 'file-ref',
    summary,
    cachedPath,
    size: serialized.length,
    ttlSeconds
  }
}

export interface SweepResult {
  swept: number
  kept: number
  errors: number
}

export function sweepPayloadCache(
  cacheDir: string,
  ttlSeconds: number = PAYLOAD_TTL_SECONDS
): SweepResult {
  const result: SweepResult = { swept: 0, kept: 0, errors: 0 }
  if (!existsSync(cacheDir)) return result

  const cutoffMs = Date.now() - ttlSeconds * 1000
  const toolDirs = readdirSync(cacheDir, { withFileTypes: true })

  for (const toolEntry of toolDirs) {
    if (!toolEntry.isDirectory()) continue
    const toolDir = join(cacheDir, toolEntry.name)
    const files = readdirSync(toolDir, { withFileTypes: true })
    for (const fileEntry of files) {
      if (!fileEntry.isFile()) continue
      const filePath = join(toolDir, fileEntry.name)
      try {
        const stat = statSync(filePath)
        if (stat.mtimeMs < cutoffMs) {
          unlinkSync(filePath)
          result.swept += 1
        } else {
          result.kept += 1
        }
      } catch {
        result.errors += 1
      }
    }
  }

  return result
}
