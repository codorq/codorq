import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { z } from 'zod'
import { ensurePrivateDirectory, ensurePrivateFile, PRIVATE_FILE_MODE } from '../runtime/file-permissions.js'
import { PAYLOAD_TTL_SECONDS, RESPONSE_BUDGET, deliverLargePayload, type DeliveryEnvelope } from './response-budget.js'

/**
 * How a tool result reaches the caller.
 *
 * `receipt` returns bounded semantics and keeps the full payload as durable evidence
 * outside the transcript. `inline` forces the whole payload back for diagnosis.
 * `file-ref` is the pre-existing overflow path. Omitting the mode keeps today's
 * behaviour exactly, which is what makes this opt-in rather than a migration.
 */
export const RESPONSE_MODE_VALUES = ['receipt', 'inline', 'file-ref'] as const
export type ResponseMode = typeof RESPONSE_MODE_VALUES[number]
export const ResponseModeSchema = z.enum(RESPONSE_MODE_VALUES)

export const RECEIPT_SCHEMA_VERSION = 1

// The accepted design targets 200-600 bytes for the common case and requires a hard
// upper bound. The target is guidance; the ceiling is enforced, because a receipt that
// can grow without limit recreates the context blow-up it exists to prevent — a single
// pathological title is enough.
export const RECEIPT_COMMON_TARGET_BYTES = 600
export const RECEIPT_HARD_CEILING_BYTES = 2000

// Long free text inside a bounded row is the usual way a cap by row count still lets a
// receipt grow without limit, so every row string is clipped before the envelope is measured.
export const RECEIPT_ROW_TEXT_LIMIT = 80

export interface ReceiptEvidence {
  /** Opaque handle. Never an absolute path: a remote client must not receive one. */
  payloadId: string
  tool: string
  bytes: number
  expiresAt: string
}

export interface ToolReceipt {
  schemaVersion: number
  id: string
  tool: string
  generatedAt: string
  headline: string
  /** Caller identity as an operator-facing callsign, when the runtime knows it. */
  operatorLabel?: string
  displayName?: string
  /** Small durable instruction that must survive quiet delivery for already-running agents. */
  operatorOutputReminder?: string
  changed?: boolean
  // Delta-read continuation contract. These are carried explicitly rather than left to
  // the payload because acting on their absence is unsafe: a caller that cannot see
  // moreChanges stops early on a full page, and one that cannot see fullResyncRequired
  // keeps paging from a cursor the server already refused.
  moreChanges?: boolean
  noChange?: boolean
  cursorExpired?: boolean
  fullResyncRequired?: boolean
  outstanding?: Record<string, unknown>
  refs?: Record<string, unknown>
  evidence?: ReceiptEvidence
  /** UTF-8 bytes of this receipt as serialized, so the bound is observable, not claimed. */
  receiptBytes?: number
  /** Set when the byte ceiling forced rows to be clipped or dropped. */
  truncatedForCeiling?: boolean
  expiresAt: string
}

export interface ReceiptEnvelope {
  kind: 'receipt'
  receipt: ToolReceipt
}

export type ResponseEnvelope<TSummary, TFull> = DeliveryEnvelope<TSummary, TFull> | ReceiptEnvelope

/**
 * Writes the full payload to the private cache and returns an opaque handle.
 *
 * A receipt is only honest if the thing it summarises still exists, so evidence is
 * stored before the receipt is returned, not lazily. The handle is a uuid plus the
 * tool name: enough for local tooling to find the file, and nothing a caller could
 * mistake for a filesystem path.
 */
export function storeReceiptEvidence(
  full: unknown,
  opts: { toolName: string; cacheDir: string; ttlSeconds?: number; now?: Date }
): ReceiptEvidence {
  const prepared = prepareReceiptEvidence(full, opts)
  writeReceiptEvidence(prepared, opts.cacheDir)
  return prepared.evidence
}

/**
 * The evidence block exactly as it will appear in the returned receipt, plus the bytes that
 * back it, without touching the filesystem.
 *
 * Splitting the metadata from the write is what lets the never-inflate decision be made on
 * the real envelope: the deciding receipt and the returned receipt are then the same object,
 * so the comparison cannot be defeated by a field that grows between the two (finding
 * 242b2c87 — a `tool: 'placeholder'` / `bytes: 0` stand-in measured smaller than the real
 * tool name and payload size it stood for).
 */
export function prepareReceiptEvidence(
  full: unknown,
  opts: { toolName: string; ttlSeconds?: number; now?: Date }
): { evidence: ReceiptEvidence; serialized: string } {
  const ttlSeconds = opts.ttlSeconds ?? PAYLOAD_TTL_SECONDS
  const now = opts.now ?? new Date()
  const serialized = JSON.stringify(full)
  return {
    serialized,
    evidence: {
      payloadId: randomUUID(),
      tool: opts.toolName,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString()
    }
  }
}

export function writeReceiptEvidence(
  prepared: { evidence: ReceiptEvidence; serialized: string },
  cacheDir: string
): ReceiptEvidence {
  const toolDir = join(cacheDir, sanitizeToolName(prepared.evidence.tool))
  ensurePrivateDirectory(toolDir)
  const cachedPath = join(toolDir, `${prepared.evidence.payloadId}.json`)
  writeFileSync(cachedPath, prepared.serialized, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE })
  ensurePrivateFile(cachedPath)
  return prepared.evidence
}

function sanitizeToolName(toolName: string): string {
  const trimmed = toolName.trim()
  if (!trimmed) return 'unknown'
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/**
 * A response that must never be reduced to a receipt.
 *
 * Failures, authorization refusals and warnings are the responses an agent most needs
 * to read in full, and they are also the smallest. Summarising them is all cost and no
 * saving, and a hidden refusal is how an agent ends up retrying a call it is not
 * allowed to make. Anything that is not a plain successful object is passed through.
 */
export function mustBypassReceipt(full: unknown): boolean {
  if (!full || typeof full !== 'object' || Array.isArray(full)) return true
  const record = full as Record<string, unknown>
  if (record.ok === false) return true
  if (record.error !== undefined || record.errorCode !== undefined) return true
  if (Array.isArray(record.warnings) && record.warnings.length > 0) return true
  if (record.reconnectRequired === true) return true
  // A refused cursor is answered with a full baseline, and the caller is required to
  // resync from it. Summarising that response would withhold the very snapshot the
  // resync depends on, so recovery-shaped reads are always returned whole.
  if (record.cursorExpired === true || record.fullResyncRequired === true) return true
  return false
}

export interface ReceiptBuildInput {
  toolName: string
  headline: string
  operatorLabel?: string
  displayName?: string
  operatorOutputReminder?: string
  changed?: boolean
  moreChanges?: boolean
  noChange?: boolean
  cursorExpired?: boolean
  fullResyncRequired?: boolean
  outstanding?: Record<string, unknown>
  refs?: Record<string, unknown>
  evidence?: ReceiptEvidence
  now?: Date
  ttlSeconds?: number
  ceilingBytes?: number
}

export function buildToolReceipt(input: ReceiptBuildInput): ToolReceipt {
  const now = input.now ?? new Date()
  const ttlSeconds = input.ttlSeconds ?? PAYLOAD_TTL_SECONDS
  const receipt: ToolReceipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    id: `${sanitizeToolName(input.toolName)}_${randomUUID().slice(0, 8)}`,
    tool: input.toolName,
    generatedAt: now.toISOString(),
    headline: clipText(input.headline, RECEIPT_HEADLINE_LIMIT),
    ...(input.operatorLabel ? { operatorLabel: clipText(input.operatorLabel, RECEIPT_ROW_TEXT_LIMIT) } : {}),
    ...(input.displayName ? { displayName: clipText(input.displayName, RECEIPT_ROW_TEXT_LIMIT) } : {}),
    ...(input.operatorOutputReminder ? { operatorOutputReminder: clipText(input.operatorOutputReminder, 180) } : {}),
    ...(input.changed === undefined ? {} : { changed: input.changed }),
    ...(input.noChange === undefined ? {} : { noChange: input.noChange }),
    ...(input.moreChanges === undefined ? {} : { moreChanges: input.moreChanges }),
    ...(input.cursorExpired === undefined ? {} : { cursorExpired: input.cursorExpired }),
    ...(input.fullResyncRequired === undefined ? {} : { fullResyncRequired: input.fullResyncRequired }),
    ...(input.outstanding ? { outstanding: input.outstanding } : {}),
    ...(input.refs ? { refs: input.refs } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString()
  }
  return enforceReceiptByteCeiling(receipt, input.ceilingBytes ?? RECEIPT_HARD_CEILING_BYTES)
}

const RECEIPT_HEADLINE_LIMIT = 240

export function clipText(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}\u2026`
}

function receiptBytes(receipt: ToolReceipt): number {
  return Buffer.byteLength(JSON.stringify(receipt), 'utf8')
}

/**
 * Brings a receipt under its hard ceiling, measured on the serialized envelope rather
 * than on the fields that went into it.
 *
 * Counts, the headline and the continuation flags are never sacrificed: they are the
 * part a caller decides on, and they are bounded by construction. Only the convenience
 * rows are reduced — first by clipping their free text, then by dropping rows from the
 * end — and any reduction flips topRowsComplete to false, so a shortened list can never
 * be mistaken for the whole queue.
 */
export function enforceReceiptByteCeiling(receipt: ToolReceipt, ceiling: number): ToolReceipt {
  let current: ToolReceipt = { ...receipt, receiptBytes: 0 }
  const rows = current.outstanding?.topRows
  if (Array.isArray(rows) && rows.length > 0) {
    let working = rows.map((row) => clipRowText(row))
    let truncated = JSON.stringify(working) !== JSON.stringify(rows)
    current = withRows(current, working, truncated)
    while (receiptBytes(current) > ceiling && working.length > 0) {
      working = working.slice(0, working.length - 1)
      truncated = true
      current = withRows(current, working, truncated)
    }
  }
  return withStableByteCount(current)
}

/**
 * Writes the measured size into the receipt that carries it.
 *
 * Stating its own size makes a receipt self-referential: adding the number changes the
 * length, which changes the number. Two or three passes settle it (only the digit count
 * can still move), and the loop is bounded so a pathological oscillation degrades to a
 * slightly stale count rather than spinning.
 */
function withStableByteCount(receipt: ToolReceipt): ToolReceipt {
  let candidate: ToolReceipt = { ...receipt, receiptBytes: receiptBytes(receipt) }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = receiptBytes(candidate)
    if (candidate.receiptBytes === actual) return candidate
    candidate = { ...candidate, receiptBytes: actual }
  }
  return candidate
}

function withRows(receipt: ToolReceipt, rows: unknown[], truncated: boolean): ToolReceipt {
  return {
    ...receipt,
    outstanding: {
      ...(receipt.outstanding || {}),
      topRows: rows,
      ...(truncated ? { topRowsComplete: false } : {})
    },
    ...(truncated ? { truncatedForCeiling: true } : {})
  }
}

function clipRowText(row: unknown): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = clipText(value, RECEIPT_ROW_TEXT_LIMIT)
    else if (Array.isArray(value)) {
      out[key] = value
        .slice(0, RECEIPT_ROW_ARRAY_LIMIT)
        .map((entry) => (typeof entry === 'string' ? clipText(entry, RECEIPT_ROW_TEXT_LIMIT) : entry))
    } else out[key] = value
  }
  return out
}

const RECEIPT_ROW_ARRAY_LIMIT = 3

export interface DeliverWithModeOptions<TFull> {
  toolName: string
  cacheDir: string
  responseMode?: ResponseMode
  ttlSeconds?: number
  budget?: number
  now?: Date
  /** Pure projection from the full payload to the receipt's semantic fields. */
  describe: (full: TFull) => Omit<ReceiptBuildInput, 'toolName' | 'evidence' | 'now' | 'ttlSeconds'>
}

/**
 * The single place the response mode is decided.
 *
 * Default (no mode) is the existing summary-or-file-ref behaviour, so every current
 * integration keeps byte-for-byte what it gets today. `inline` is the diagnosis escape
 * hatch and deliberately skips the budget. `receipt` is the quiet path, and it still
 * falls back to passing the payload through whenever the response is one an agent must
 * read in full.
 */
export function deliverWithResponseMode<TSummary, TFull>(
  summary: TSummary,
  full: TFull,
  opts: DeliverWithModeOptions<TFull>
): ResponseEnvelope<TSummary, TFull> {
  if (opts.responseMode === 'inline') return { kind: 'inline', data: full }

  const baseline = deliverLargePayload(summary, full, {
    toolName: opts.toolName,
    cacheDir: opts.cacheDir,
    budget: opts.budget ?? RESPONSE_BUDGET,
    ttlSeconds: opts.ttlSeconds
  })
  if (opts.responseMode !== 'receipt' || mustBypassReceipt(full)) return baseline

  // A receipt has fixed overhead — identity, timestamps, expiry, the evidence block — and
  // on a small response that overhead is larger than the response itself. Measured: an
  // unchanged check-in went from 264 bytes to 790, and a board that already spills to a
  // file-ref returns a 222-byte envelope no receipt can beat. A quiet path that inflates
  // the quiet cases is worse than no quiet path, so the receipt has to earn its place
  // against the very bytes it claims to replace, and fall back silently when it cannot.
  // The evidence metadata is computed first and in full, so the receipt measured here is
  // byte-for-byte the receipt returned below. Only the file write is deferred: the fallback
  // path must not leave a cache file behind for a receipt it never returned.
  const prepared = prepareReceiptEvidence(full, {
    toolName: opts.toolName,
    ttlSeconds: opts.ttlSeconds,
    now: opts.now
  })
  const candidate = buildToolReceipt({
    ...opts.describe(full),
    toolName: opts.toolName,
    evidence: prepared.evidence,
    now: opts.now,
    ttlSeconds: opts.ttlSeconds
  })
  const baselineBytes = Buffer.byteLength(JSON.stringify(baseline), 'utf8')
  if (Buffer.byteLength(JSON.stringify({ kind: 'receipt', receipt: candidate }), 'utf8') >= baselineBytes) {
    return baseline
  }

  writeReceiptEvidence(prepared, opts.cacheDir)
  return { kind: 'receipt', receipt: candidate }
}
