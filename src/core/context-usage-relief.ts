import { createHash } from 'node:crypto'
import { ContextUsageSourceSchema, type ContextUsage, type ContextUsageSource } from './context-measurement.js'
import { TERMINAL_BINDING_STALE_WINDOW_MS } from './sessions.js'

// Usage relief (task dfc1d1b4). An acknowledged manual cycle waits for the operator until a verified
// reset arrives. When that reset is never observed but the pane's own usage has plainly fallen, the
// advisory is obsolete. Two fresh, comparable samples far enough apart and well below the sample that
// issued the cycle release it as superseded. That is a statement about observed pressure only: it
// never claims a /clear or /compact ran, so it sets no completedAt and is never a reset fence.

export const USAGE_RELIEF_OUTCOME = 'superseded:usage_relief_observed'
export const RELIEF_SAMPLE_SPACING_MS = 180_000
export const RELIEF_MIN_DROP_POINTS = 15

export interface ContextUsageBaseline {
  v: 1
  source: ContextUsageSource
  windowTokens: number
  usedTokens: number
  pct: number
  calibrated: true
  sourceEventAt: string
  modelHash: string
}

export type ContextUsageReliefState =
  | { v: 1; state: 'cleared'; clearedSourceEventAt: string }
  | { v: 1; state: 'first'; firstSourceEventAt: string; firstPct: number }
  | { v: 1; state: 'released'; firstSourceEventAt: string; firstPct: number; secondSourceEventAt: string; secondPct: number; watermarkAt: string }

// The released prefix is fixed by the key order below, which lets a store select released rows
// without parsing JSON in SQL. Keep both in step.
export const RELEASED_USAGE_RELIEF_PREFIX = '{"v":1,"state":"released",'

export function usageModelHash(model: string | null | undefined): string | null {
  const trimmed = model?.trim()
  return trimmed ? createHash('sha256').update(trimmed).digest('hex').slice(0, 8) : null
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isPct(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
}

function isTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

// Calibrated producers omit the field (context-measurement.ts), so absent counts; a status-line
// percentage is measured against the client's effective window and never does.
export function usageSampleIsCalibrated(sample: ContextUsage | null | undefined): sample is ContextUsage & { usedTokens: number; windowTokens: number; sourceEventAt: string } {
  return !!sample && sample.calibrated !== false && sample.source !== 'status-line' && sample.overWindow !== true &&
    isTokens(sample.usedTokens) && isTokens(sample.windowTokens) && sample.windowTokens > 0 &&
    isPct(sample.pct) && isTimestamp(sample.sourceEventAt)
}

/** The issuing sample, or null when it cannot be compared with later samples. Null is never guessed. */
export function buildUsageBaseline(sample: ContextUsage | null | undefined, model: string | null | undefined): ContextUsageBaseline | null {
  const modelHash = usageModelHash(model)
  if (!modelHash || !usageSampleIsCalibrated(sample)) return null
  return {
    v: 1, source: sample.source, windowTokens: sample.windowTokens, usedTokens: sample.usedTokens,
    pct: sample.pct, calibrated: true, sourceEventAt: sample.sourceEventAt, modelHash
  }
}

function parseObject(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || !text) return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function parseUsageBaseline(text: unknown): ContextUsageBaseline | undefined {
  const value = parseObject(text)
  if (!value || value.v !== 1 || value.calibrated !== true || !ContextUsageSourceSchema.safeParse(value.source).success ||
    value.source === 'status-line' || !isTokens(value.windowTokens) || (value.windowTokens as number) <= 0 ||
    !isTokens(value.usedTokens) || !isPct(value.pct) || !isTimestamp(value.sourceEventAt) ||
    typeof value.modelHash !== 'string' || !/^[0-9a-f]{8}$/.test(value.modelHash)) return undefined
  return value as unknown as ContextUsageBaseline
}

export function parseUsageReliefState(text: unknown): ContextUsageReliefState | undefined {
  const value = parseObject(text)
  if (value?.v === 1 && value.state === 'cleared' && isTimestamp(value.clearedSourceEventAt)) return value as unknown as ContextUsageReliefState
  if (!value || value.v !== 1 || !isTimestamp(value.firstSourceEventAt) || !isPct(value.firstPct)) return undefined
  if (value.state === 'first') return value as unknown as ContextUsageReliefState
  if (value.state === 'released' && isTimestamp(value.secondSourceEventAt) && isPct(value.secondPct) &&
    value.watermarkAt === value.secondSourceEventAt) return value as unknown as ContextUsageReliefState
  return undefined
}

export function serializeUsageReliefState(state: ContextUsageReliefState): string {
  if (state.state === 'cleared') return JSON.stringify({ v: 1, state: 'cleared', clearedSourceEventAt: state.clearedSourceEventAt })
  return state.state === 'first'
    ? JSON.stringify({ v: 1, state: 'first', firstSourceEventAt: state.firstSourceEventAt, firstPct: state.firstPct })
    : JSON.stringify({
      v: 1, state: 'released', firstSourceEventAt: state.firstSourceEventAt, firstPct: state.firstPct,
      secondSourceEventAt: state.secondSourceEventAt, secondPct: state.secondPct, watermarkAt: state.watermarkAt
    })
}

/** The released watermark in ms, or NaN for anything that is not a valid released state. */
export function usageReliefWatermarkMs(state: ContextUsageReliefState | undefined): number {
  return state?.state === 'released' ? Date.parse(state.watermarkAt) : NaN
}

export type UsageReliefStep =
  | { kind: 'none' }
  | { kind: 'record_first'; state: ContextUsageReliefState }
  | { kind: 'clear'; state: ContextUsageReliefState }
  | { kind: 'release'; state: ContextUsageReliefState }

/**
 * One awaiting cycle against the binding's latest sample. Stale, future, fenced, duplicate or
 * out-of-order samples change nothing, so reordered data can never count as relief. A fresh
 * sample that does not qualify, including one that is no longer comparable, restarts the sequence
 * and its time is kept as a fence: binding writes are not ordered, so a late older low sample could
 * otherwise start a new sequence that spans the high it arrived behind.
 */
export function evaluateUsageRelief(input: {
  baseline: ContextUsageBaseline | undefined
  relief: ContextUsageReliefState | undefined
  sample: ContextUsage | null | undefined
  model: string | null | undefined
  boundaryClearPct: number
  /** Latest of checkpoint, acknowledgement, verified reset and earlier relief watermark. */
  fenceAtMs: number
  nowMs: number
}): UsageReliefStep {
  const { baseline, relief, sample, nowMs } = input
  if (!baseline || relief?.state === 'released' || !sample) return { kind: 'none' }
  const sampleAt = Date.parse(sample.sourceEventAt ?? '')
  if (!Number.isFinite(sampleAt) || sampleAt > nowMs || nowMs - sampleAt > TERMINAL_BINDING_STALE_WINDOW_MS) return { kind: 'none' }
  if (Number.isFinite(input.fenceAtMs) && sampleAt <= input.fenceAtMs) return { kind: 'none' }
  const clearedAt = relief?.state === 'cleared' ? Date.parse(relief.clearedSourceEventAt) : NaN
  if (Number.isFinite(clearedAt) && sampleAt <= clearedAt) return { kind: 'none' }
  const first = relief?.state === 'first' ? relief : undefined
  const firstAt = first ? Date.parse(first.firstSourceEventAt) : NaN
  if (Number.isFinite(firstAt) && sampleAt <= firstAt) return { kind: 'none' }

  const comparable = usageSampleIsCalibrated(sample) && sample.source === baseline.source &&
    sample.windowTokens === baseline.windowTokens && usageModelHash(input.model) === baseline.modelHash
  const qualifies = comparable && sample.pct <= Math.min(input.boundaryClearPct, baseline.pct - RELIEF_MIN_DROP_POINTS) &&
    sample.usedTokens! < baseline.usedTokens
  if (!qualifies) return { kind: 'clear', state: { v: 1, state: 'cleared', clearedSourceEventAt: sample.sourceEventAt! } }
  if (!first) return { kind: 'record_first', state: { v: 1, state: 'first', firstSourceEventAt: sample.sourceEventAt!, firstPct: sample.pct } }
  if (sampleAt - firstAt < RELIEF_SAMPLE_SPACING_MS) return { kind: 'none' }
  return {
    kind: 'release',
    state: {
      v: 1, state: 'released', firstSourceEventAt: first.firstSourceEventAt, firstPct: first.firstPct,
      secondSourceEventAt: sample.sourceEventAt!, secondPct: sample.pct, watermarkAt: sample.sourceEventAt!
    }
  }
}
