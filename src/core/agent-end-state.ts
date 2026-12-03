// A dead transport proves reachability, never the operator's intent.
export const CLOSED_AGENT_EXIT_REASONS = ['exit', 'operator', 'rotate', 'pane-rotation', 'session-superseded', 'bindings-replaced', 'registration-refused'] as const
export const TERMINAL_AGENT_EXIT_REASONS = [...CLOSED_AGENT_EXIT_REASONS, 'crash', 'unknown', 'process-lost'] as const
export type AgentEndState = 'open' | 'closed' | 'lost' | 'unknown'

export function agentEndState(agent: { status: string; exitReason?: string | null }): AgentEndState {
  if (agent.status === 'active' || agent.status === 'idle') return 'open'
  if ((CLOSED_AGENT_EXIT_REASONS as readonly string[]).includes(agent.exitReason || '')) return 'closed'
  if (!agent.exitReason || agent.exitReason === 'unknown') return 'unknown'
  return 'lost'
}
