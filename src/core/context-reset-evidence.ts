// Native compact records can contain a large replacement history on one JSONL line.
export const MAX_CONTEXT_RESET_SCAN_BYTES = 32 * 1024 * 1024

// A low usage sample is not a reset. Only explicit client boundaries with source identity
// and an event timestamp can reconcile a lifecycle cycle (task 318e7cab).
export function parseContextResetBoundary(input: {
  head: string
  tail: string
  family: string
  sessionId: string
}): { action: 'compact'; observedAt: string } | null {
  let identity: string | undefined
  if (input.family === 'codex') {
    try {
      const first = JSON.parse(input.head.split('\n')[0])
      if (first.type !== 'session_meta') return null
      identity = first.payload?.id ?? first.payload?.session_id
    } catch { return null }
    if (identity !== input.sessionId) return null
  }
  const lines = input.tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const entry = JSON.parse(lines[i])
      const boundary = input.family === 'codex'
        ? entry.type === 'compacted'
        : input.family === 'claude' && entry.type === 'system' && entry.subtype === 'compact_boundary' && entry.sessionId === input.sessionId
      if (!boundary) continue
      const at = Date.parse(entry.timestamp)
      if (!Number.isFinite(at)) return null
      return { action: 'compact', observedAt: new Date(at).toISOString() }
    } catch { /* Incomplete live JSONL lines are not evidence. */ }
  }
  return null
}
