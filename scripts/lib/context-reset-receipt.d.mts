export interface ContextResetReceipt {
  trigger: 'session_start_reset'
  family: string | null
  action: 'compact' | 'clear' | null
  status: 'observed' | 'refused' | 'unavailable'
  reason: string | null
  completedCount: number
  agentId: string | null
  sessionId: string | null
  tmuxPane: string | null
}

export function buildContextResetReceipt(input: {
  family?: unknown
  action?: unknown
  agentId?: unknown
  sessionId?: unknown
  tmuxPane?: unknown
  result?: { ok?: unknown; reason?: unknown; completedCycleIds?: unknown } | null
  failure?: 'missing_session_or_pane' | 'evidence_unavailable'
}): ContextResetReceipt
