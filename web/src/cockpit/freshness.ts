// Three missed 30-second refreshes. Retained data older than this, or retained after a failed
// refresh, is shown as last-successful data and never presented as current.
export const PROGRESS_STALE_AFTER_MS = 90_000

export type Freshness = 'loading' | 'error' | 'ready' | 'stale'

export function resourceFreshness(input: {
  hasData: boolean
  error?: Error | null
  updatedAt: string
  nowMs: number
}): Freshness {
  if (!input.hasData) return input.error ? 'error' : 'loading'
  if (input.error) return 'stale'
  const updatedMs = Date.parse(input.updatedAt)
  return Number.isFinite(updatedMs) && input.nowMs - updatedMs <= PROGRESS_STALE_AFTER_MS ? 'ready' : 'stale'
}
