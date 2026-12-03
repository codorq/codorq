import type { AttentionCategory, AttentionResponse, AttentionSignal } from './types.js'

// Cockpit health has two separate questions (task d1b416c0):
// - Service: does the Codorq runtime answer? Only the attention probe itself decides this, so a
//   blocked or critical task can never make the runtime look broken.
// - Agents: which agents in the current scope cannot be reached or woken? Only agent signals
//   count: a dead transport, a heartbeat past its time-to-live, or a provider capacity pause.
// Operator decisions stay in Needs you; lead/runtime blockers stay in Lead is handling.

export const RUNTIME_PROBE_INTERVAL_MS = 30_000
// Three missed refreshes before the last answer is called old, so one slow probe is not an alarm.
const STALE_AFTER_PROBES = 3

export type ServiceHealthState = 'connected' | 'stale' | 'unreachable' | 'checking' | 'unknown'
export type AgentHealthState = 'ok' | 'attention' | 'unknown'
export type AgentIssueKind = 'transport_dead' | 'stale_agent' | 'provider_capacity'

// The cache keeps the previous answer after a failed refresh. It is useful for
// diagnostics, but cannot establish that current decision rows are actionable.
export function attentionBandState(data: AttentionResponse | undefined, error: Error | null, isFetching = false): 'loading' | 'ready' | 'error' {
  if (error) return 'error'
  if (isFetching) return 'loading'
  return data ? 'ready' : 'loading'
}

const AGENT_ISSUE_KINDS: readonly AttentionCategory[] = ['transport_dead', 'stale_agent', 'provider_capacity']

export const AGENT_ISSUE_TITLES: Record<AgentIssueKind, string> = {
  transport_dead: 'Connection lost',
  stale_agent: 'No recent heartbeat',
  provider_capacity: 'Provider capacity pause'
}

export const AGENT_ISSUE_IMPACT: Record<AgentIssueKind, string> = {
  transport_dead: 'Codorq can no longer reach this agent, so it cannot be woken. The lead recovers or retires it.',
  stale_agent: 'Its heartbeat is older than its time-to-live, so wakes may not reach it. It may still be working: look at its pane before acting.',
  provider_capacity: 'Its model provider refused capacity, so automated wakes are paused for it until the pause ends or is cleared.'
}

export type AgentIssue = {
  signal: AttentionSignal
  kind: AgentIssueKind
}

export type RuntimeHealth = {
  service: { state: ServiceHealthState; lastAnswerAt?: string; error?: string }
  agents: { state: AgentHealthState; issues: AgentIssue[] }
}

export function deriveRuntimeHealth(input: {
  data?: AttentionResponse
  error: Error | null
  nowMs: number
  probeIntervalMs?: number
}): RuntimeHealth {
  const { data, error, nowMs } = input
  const probeIntervalMs = input.probeIntervalMs ?? RUNTIME_PROBE_INTERVAL_MS
  const lastAnswerMs = data?.generatedAt ? Date.parse(data.generatedAt) : Number.NaN
  const validTimestamp = Number.isFinite(lastAnswerMs) && lastAnswerMs <= nowMs
  const lastAnswerAt = validTimestamp ? data?.generatedAt : undefined

  let service: RuntimeHealth['service']
  if (error) service = { state: 'unreachable', lastAnswerAt, error: error.message }
  else if (!data) service = { state: 'checking' }
  else if (!validTimestamp) service = { state: 'unknown' }
  else if (nowMs - lastAnswerMs > STALE_AFTER_PROBES * probeIntervalMs) service = { state: 'stale', lastAnswerAt }
  else service = { state: 'connected', lastAnswerAt }

  // Old or untrusted answers cannot establish current agent health.
  if (!data || service.state !== 'connected') return { service, agents: { state: 'unknown', issues: [] } }
  const issues = data.signals
    .filter((signal) => AGENT_ISSUE_KINDS.includes(signal.category))
    .map((signal) => ({ signal, kind: signal.category as AgentIssueKind }))
  return { service, agents: { state: issues.length > 0 ? 'attention' : 'ok', issues } }
}

export function serviceHealthLabel(state: ServiceHealthState): string {
  return { connected: 'connected', stale: 'not refreshed', unreachable: 'unreachable', checking: 'checking…', unknown: 'freshness unknown' }[state]
}

export function agentHealthLabel(health: RuntimeHealth['agents']): string {
  if (health.state === 'unknown') return 'unknown'
  if (health.state === 'ok') return 'no issues'
  const retained = health.issues.filter(issue => issue.kind === 'provider_capacity' && issue.signal.capacity?.subjectPresent === false).length
  if (retained) {
    const agents = health.issues.length - retained
    return `${agents ? `${agents} agent issue${agents === 1 ? '' : 's'} · ` : ''}${retained} retained capacity pause${retained === 1 ? '' : 's'}`
  }
  return `${health.issues.length} need${health.issues.length === 1 ? 's' : ''} attention`
}
