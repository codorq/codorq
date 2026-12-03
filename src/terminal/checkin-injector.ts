export interface CheckinInjectionBinding {
  agentId: string
  status: string
  tmuxSessionName: string | null | undefined
  tmuxWindowIndex: number | null | undefined
  tmuxPaneIndex: number | null | undefined
  lastHeartbeatAt: string | null | undefined
}

export interface CheckinInjectionOptions {
  recentActivityWindowMs: number
  minInjectionIntervalMs: number
  staleHeartbeatMs: number
  allowOverride: boolean
}

export const DEFAULT_CHECKIN_INJECTION_OPTIONS: CheckinInjectionOptions = {
  recentActivityWindowMs: 60_000,
  minInjectionIntervalMs: 90_000,
  staleHeartbeatMs: 180_000,
  allowOverride: false
}

export type CheckinInjectionSkipReason =
  | 'no_binding'
  | 'binding_status_not_live'
  | 'binding_stale'
  | 'no_pane_binding'
  | 'ambiguous_binding'
  | 'rate_limited'
  | 'recent_activity'
  | 'duplicate_agent_request'

export interface CheckinInjectionEvaluationInput {
  agentId: string
  binding: CheckinInjectionBinding | null | undefined
  lastTaskActivityAt: string | null | undefined
  lastInjectionAt: string | null | undefined
  now: number
  options?: Partial<CheckinInjectionOptions>
}

export type CheckinInjectionDecision =
  | {
      agentId: string
      ok: true
      target: string
      tmuxSessionName: string
      tmuxWindowIndex: number
      tmuxPaneIndex: number
      heartbeatAgeMs: number | null
    }
  | {
      agentId: string
      ok: false
      reason: CheckinInjectionSkipReason
      detail: string
    }

export function evaluateCheckinInjection(input: CheckinInjectionEvaluationInput): CheckinInjectionDecision {
  const options = { ...DEFAULT_CHECKIN_INJECTION_OPTIONS, ...(input.options || {}) }
  const binding = input.binding
  if (!binding) {
    return {
      agentId: input.agentId,
      ok: false,
      reason: 'no_binding',
      detail: `No terminal binding recorded for agent ${input.agentId}.`
    }
  }
  if (binding.status !== 'live') {
    return {
      agentId: input.agentId,
      ok: false,
      reason: 'binding_status_not_live',
      detail: `Terminal binding for agent ${input.agentId} has status '${binding.status}', expected 'live'.`
    }
  }
  if (
    !binding.tmuxSessionName ||
    binding.tmuxWindowIndex === null ||
    binding.tmuxWindowIndex === undefined ||
    binding.tmuxPaneIndex === null ||
    binding.tmuxPaneIndex === undefined
  ) {
    return {
      agentId: input.agentId,
      ok: false,
      reason: 'no_pane_binding',
      detail: `Terminal binding for agent ${input.agentId} is missing tmux session/window/pane coordinates.`
    }
  }
  const heartbeatAgeMs = parseAgeMs(binding.lastHeartbeatAt, input.now)
  if (heartbeatAgeMs !== null && heartbeatAgeMs > options.staleHeartbeatMs) {
    return {
      agentId: input.agentId,
      ok: false,
      reason: 'binding_stale',
      detail: `Terminal binding heartbeat for agent ${input.agentId} is ${Math.round(heartbeatAgeMs / 1000)}s old; older than ${Math.round(options.staleHeartbeatMs / 1000)}s threshold.`
    }
  }
  if (!options.allowOverride) {
    const lastInjectionAgeMs = parseAgeMs(input.lastInjectionAt, input.now)
    if (lastInjectionAgeMs !== null && lastInjectionAgeMs < options.minInjectionIntervalMs) {
      return {
        agentId: input.agentId,
        ok: false,
        reason: 'rate_limited',
        detail: `Last injection for agent ${input.agentId} was ${Math.round(lastInjectionAgeMs / 1000)}s ago; minimum interval is ${Math.round(options.minInjectionIntervalMs / 1000)}s.`
      }
    }
    const lastActivityAgeMs = parseAgeMs(input.lastTaskActivityAt, input.now)
    if (lastActivityAgeMs !== null && lastActivityAgeMs < options.recentActivityWindowMs) {
      return {
        agentId: input.agentId,
        ok: false,
        reason: 'recent_activity',
        detail: `Agent ${input.agentId} had task activity ${Math.round(lastActivityAgeMs / 1000)}s ago; skipping to avoid duplicate tick.`
      }
    }
  }
  const target = `${binding.tmuxSessionName}:${binding.tmuxWindowIndex}.${binding.tmuxPaneIndex}`
  return {
    agentId: input.agentId,
    ok: true,
    target,
    tmuxSessionName: binding.tmuxSessionName,
    tmuxWindowIndex: binding.tmuxWindowIndex,
    tmuxPaneIndex: binding.tmuxPaneIndex,
    heartbeatAgeMs
  }
}

export interface CheckinInjectionPlanInput {
  agentIds: ReadonlyArray<string>
  bindingsByAgentId: ReadonlyMap<string, CheckinInjectionBinding>
  lastTaskActivityByAgentId: ReadonlyMap<string, string | null | undefined>
  lastInjectionByAgentId: ReadonlyMap<string, string | null | undefined>
  ambiguousAgentDetails?: ReadonlyMap<string, string>
  now: number
  options?: Partial<CheckinInjectionOptions>
}

export interface CheckinInjectionPlan {
  decisions: CheckinInjectionDecision[]
  summary: {
    totalRequested: number
    ready: number
    skipped: number
    skippedByReason: Record<CheckinInjectionSkipReason, number>
  }
}

export function buildCheckinInjectionPlan(input: CheckinInjectionPlanInput): CheckinInjectionPlan {
  const ambiguous = input.ambiguousAgentDetails
  const seenAgentIds = new Set<string>()
  const duplicateOccurrenceCounts = new Map<string, number>()
  const decisions = input.agentIds.map<CheckinInjectionDecision>(agentId => {
    if (seenAgentIds.has(agentId)) {
      const occurrence = (duplicateOccurrenceCounts.get(agentId) ?? 1) + 1
      duplicateOccurrenceCounts.set(agentId, occurrence)
      return {
        agentId,
        ok: false,
        reason: 'duplicate_agent_request',
        detail: `Agent ${agentId} appeared ${occurrence} times in the request; only the first occurrence is processed to prevent duplicate ticks to the same pane.`
      }
    }
    seenAgentIds.add(agentId)
    if (ambiguous && ambiguous.has(agentId)) {
      return {
        agentId,
        ok: false,
        reason: 'ambiguous_binding',
        detail: ambiguous.get(agentId) || `Multiple terminal bindings recorded for agent ${agentId}; refusing injection until ambiguity is resolved.`
      }
    }
    return evaluateCheckinInjection({
      agentId,
      binding: input.bindingsByAgentId.get(agentId),
      lastTaskActivityAt: input.lastTaskActivityByAgentId.get(agentId),
      lastInjectionAt: input.lastInjectionByAgentId.get(agentId),
      now: input.now,
      options: input.options
    })
  })
  const skippedByReason: Record<CheckinInjectionSkipReason, number> = {
    no_binding: 0,
    binding_status_not_live: 0,
    binding_stale: 0,
    no_pane_binding: 0,
    ambiguous_binding: 0,
    rate_limited: 0,
    recent_activity: 0,
    duplicate_agent_request: 0
  }
  let ready = 0
  let skipped = 0
  for (const decision of decisions) {
    if (decision.ok) {
      ready += 1
    } else {
      skipped += 1
      skippedByReason[decision.reason] += 1
    }
  }
  return {
    decisions,
    summary: {
      totalRequested: input.agentIds.length,
      ready,
      skipped,
      skippedByReason
    }
  }
}

function parseAgeMs(timestamp: string | null | undefined, now: number): number | null {
  if (!timestamp) return null
  const parsed = Date.parse(timestamp)
  if (Number.isNaN(parsed)) return null
  return Math.max(0, now - parsed)
}
