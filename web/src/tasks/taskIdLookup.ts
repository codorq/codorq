import type { TaskIdLookupCandidate } from '../types'

export type TaskIdLookupState = {
  query: string
  status: 'loading' | 'found' | 'ambiguous' | 'not_found' | 'error'
  candidates: TaskIdLookupCandidate[]
  error?: string
}

/**
 * An explicit candidate choice resolves an ambiguous lookup without changing the
 * operator's query or triage filters. Keeping the selected candidate in state
 * makes the chooser disappear while cross-list navigation finishes loading.
 */
export function selectTaskIdLookupCandidate(
  current: TaskIdLookupState | null,
  candidate: TaskIdLookupCandidate
): TaskIdLookupState | null {
  if (!current) return null
  return {
    query: current.query,
    status: 'found',
    candidates: [candidate]
  }
}
