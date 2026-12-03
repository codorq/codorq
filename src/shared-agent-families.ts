export const AGENT_FAMILIES = ['codex', 'claude', 'antigravity', 'opencode', 'human', 'system'] as const
export type AgentFamily = (typeof AGENT_FAMILIES)[number]

export const EXECUTION_AGENT_FAMILIES = ['codex', 'claude', 'antigravity', 'opencode'] as const
export type ExecutionAgentFamily = (typeof EXECUTION_AGENT_FAMILIES)[number]

export function normalizeAgentFamily(value: unknown): AgentFamily | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase() === 'operator'
    ? 'human'
    : value.trim().toLowerCase()
  return (AGENT_FAMILIES as readonly string[]).includes(normalized)
    ? normalized as AgentFamily
    : null
}

export function normalizeExecutionAgentFamily(value: unknown): ExecutionAgentFamily {
  if (typeof value !== 'string') return 'codex'
  const normalized = value.trim().toLowerCase()
  return (EXECUTION_AGENT_FAMILIES as readonly string[]).includes(normalized)
    ? normalized as ExecutionAgentFamily
    : 'codex'
}
