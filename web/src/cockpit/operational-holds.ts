import type { OperatorHoldRecord } from '../../../src/core/operator-holds.js'
import type { OperationalScopeData } from './report-scope-data.js'

export type ReportHold = { id: string; title: string; status: string; next: string; agentId?: string; taskId?: string }

export function operationalHolds(scopes: readonly OperationalScopeData[], taskIds?: ReadonlySet<string> | null, now = Date.now()) {
  const holds = new Map<string, ReportHold>(), agents = new Map<string, ReportHold>()
  for (const scope of scopes) {
    const workspace = scope.bootstrap.workspace
    const tasks = scope.graph.graph.tasks.filter(task => !taskIds || taskIds.has(task.id))
    const assigned = new Set(tasks.map(task => task.metadata?.assignedAgentId).filter(Boolean))
    const records = (workspace as typeof workspace & { operatorHolds?: OperatorHoldRecord[] }).operatorHolds || []
    for (const hold of records) {
      if (hold.endedAt || (hold.expiresAt && Date.parse(hold.expiresAt) <= now)) continue
      if (hold.scope === 'workspace' && hold.scopeId !== workspace.id) continue
      const families = hold.families?.length ? ` · ${hold.families.join(', ')} families only` : ' · all families'
      const title = `${hold.scope === 'runtime' ? 'Runtime' : hold.scope === 'group' ? 'Group' : workspace.title} hold${families}`
      holds.set(hold.id, { id: hold.id, title, status: hold.state,
        next: hold.state === 'draining' ? 'Lead to finish owned work; new dispatch is held' : hold.expiresAt ? `Runtime to lift this hold at ${hold.expiresAt}` : 'Operator to resume this hold when ready' })
    }
    for (const family of scope.families.families) {
      if (family.effective !== 'disabled') continue
      // The API explicitly distinguishes an enforced expiry from a stored operator note.
      if (family.untilEnforced && family.until && Date.parse(family.until) <= now) continue
      const id = `family:${family.source === 'global' ? 'global' : workspace.id}:${family.family}`
      holds.set(id, { id, title: `${family.family} family · ${family.source === 'global' ? 'global policy' : workspace.title}`, status: 'disabled for future dispatch',
        next: family.untilEnforced && family.until ? `Runtime to lift the pause at ${family.until}` : `Operator to enable this family${family.until ? '; stored until note does not lift it automatically' : ''}` })
    }
    // Legacy workspace family pauses remain a separate live scheduler control. The effective
    // policy feed does not clear them, even when the inherited policy says enabled.
    const pauses = workspace.metadata?.familyPauses
    if (pauses && typeof pauses === 'object' && !Array.isArray(pauses)) for (const [family, value] of Object.entries(pauses)) {
      const pause = value === true ? {}
        : value && typeof value === 'object' && !Array.isArray(value) && (value as { paused?: unknown }).paused === true
          ? value as { until?: unknown } : null
      if (!pause) continue
      const until = 'until' in pause && typeof pause.until === 'string' && pause.until.trim() ? pause.until.trim() : undefined
      const id = `family:${workspace.id}:${family}`
      holds.set(id, { id, title: `${family} family · ${workspace.title}`, status: 'paused for future dispatch',
        next: `Operator to resume this family${until ? '; stored until note does not lift it automatically' : ''}` })
    }
    if (!scope.attention || !Array.isArray(scope.attention.signals)) {
      const id = `attention:unavailable:${workspace.id}`
      holds.set(id, {
        id,
        title: `${workspace.title} · attention signals unavailable`,
        status: 'unknown (fail-closed)',
        next: 'Attention check timed out or failed; operational holds and agent dispatch state are unknown. Do not treat absence of signals as execution permission.'
      })
    } else {
      for (const signal of scope.attention.signals) {
        if (signal.workspaceId !== workspace.id || !['agent_blocked', 'agent_waiting_for_human', 'transport_dead', 'stale_agent', 'provider_capacity'].includes(signal.category)) continue
        if (signal.taskId && taskIds && !taskIds.has(signal.taskId)) continue
        const capacity = signal.capacity
        if (capacity && !capacity.clearRequired && capacity.nextRetryAt && Date.parse(capacity.nextRetryAt) <= now) continue
        const familyWide = capacity?.scope === 'family'
        const agentId = capacity?.agentId || signal.subject.id
        if (!familyWide && taskIds && !signal.taskId && !assigned.has(agentId)) continue
        const id = `${workspace.id}:${signal.id}`
        const next = capacity?.clearRequired ? 'Operator to clear the provider hold when ready'
          : capacity?.nextRetryAt ? `Lead/runtime to retry at ${capacity.nextRetryAt}`
            : signal.requiresOperator ? 'Operator to answer the agent-specific request' : 'Lead to recover or reroute this agent'
        const name = scope.bootstrap.agents.find(agent => agent.id === agentId)?.displayName || signal.subject.label
        const entry = { id, agentId: familyWide ? undefined : agentId, taskId: signal.taskId, title: familyWide ? `${capacity.family} family · ${workspace.title}` : `${name} · ${workspace.title}`, status: capacity ? 'provider capacity hold' : signal.category.replaceAll('_', ' '), next }
        if (familyWide) holds.set(id, entry)
        else agents.set(id, entry)
      }
    }
  }
  return { operational: [...holds.values()], agents: [...agents.values()] }
}
