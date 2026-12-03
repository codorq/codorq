import type { TmuxPaneSnapshot } from '../terminal/tmux-orchestrator.js'
import { listAllPaneSnapshots, paneRunsBoundAgentFamilyCli } from '../terminal/tmux-orchestrator.js'
import type { EffectiveAgentFamilyPolicy } from './agent-family-policy.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS, isProcessAlive } from './agent-liveness.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { resolveWorkspaceHold } from './operator-holds.js'
import { getAgentDispatchDiagnostics, paneOwnershipKey, readWorkspaceFamilyPause } from './scheduler-assignment.js'
import { buildTerminalBindingWakeTarget } from './scheduler-wake.js'
import type { MemoryServiceOptions } from './service-options.js'
import type { TaskRecord } from './task-record-types.js'
import type { RuntimeSessionRecord, TerminalBindingRecord } from './terminal-binding-types.js'
import type { WorkspaceIdleReportDiagnostic } from './workspace-view-types.js'
import type { WorkspaceRecord } from './workspaces.js'

export interface DispatchAvailabilityDeps {
  options: Pick<MemoryServiceOptions, 'namespace' | 'agentHeartbeatTtlMs' | 'tmuxRunner' | 'processLister'>
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  updateWorkspaceMetadataAsync(workspaceId: string, metadata: Record<string, unknown>): Promise<WorkspaceRecord>
  listActiveAgentInstancesAsync(workspaceId: string, options: { includeHistoricalRoster?: boolean }): Promise<AgentInstanceRecord[]>
  listTerminalBindings(workspaceId: string): Promise<TerminalBindingRecord[]>
  getTerminalBinding(agentId: string, workspaceId: string): Promise<TerminalBindingRecord | null>
  healTerminalBindingFromStablePaneAsync(binding: TerminalBindingRecord): Promise<TerminalBindingRecord | null>
  retireStaleUnboundLabelDuplicatesAsync(input: { workspaceId: string; agentId: string; includeReplacementLinks?: boolean }): Promise<string[]>
  mergeLiveSamePaneDuplicatesAsync(workspaceId: string): Promise<Array<{ keptAgentId: string; retiredAgentId: string }>>
  getTaskGraphAsync(listId: string): Promise<{ tasks: TaskRecord[] }>
  getActiveChannelStateFiles(): Array<{ name: string; agentId: string; tmuxPane: string; watchPid: number | null; sessionId: string | null }>
  getRuntimeSessionByIdAsync(sessionId: string): Promise<RuntimeSessionRecord | null>
  getEffectiveAgentFamilyPolicyAsync(workspaceId: string): Promise<EffectiveAgentFamilyPolicy>
}

export async function getDispatchableAgentsAsync(
  deps: DispatchAvailabilityDeps,
  workspaceId: string,
  // `tasks` lets a caller that already holds the tasks the diagnostics read skip loading the graph.
  options?: { runSamePaneMerge?: boolean; tasks?: TaskRecord[] }
): Promise<{
  dispatchable: AgentInstanceRecord[]
  diagnostics: WorkspaceIdleReportDiagnostic[]
}> {
  let workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!workspace) {
    return { dispatchable: [], diagnostics: [] }
  }

  const capacitySuppressions = workspace.metadata?.capacitySuppressions
  if (capacitySuppressions && typeof capacitySuppressions === 'object' && !Array.isArray(capacitySuppressions)) {
    const activeRecords = Object.fromEntries(Object.entries(capacitySuppressions).filter(([, value]) => {
      const nextRetryAt = value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>).nextRetryAt
        : undefined
      if (typeof nextRetryAt !== 'string') return true
      const retryAtMs = Date.parse(nextRetryAt)
      // An unreadable retry timestamp is fail-closed: retain the suppression for explicit
      // operator clearance instead of accidentally turning malformed state into dispatchability.
      return !Number.isFinite(retryAtMs) || retryAtMs > Date.now()
    }))
    if (Object.keys(activeRecords).length !== Object.keys(capacitySuppressions).length) {
      const metadata = { ...(workspace.metadata || {}) }
      if (Object.keys(activeRecords).length > 0) metadata.capacitySuppressions = activeRecords
      else delete metadata.capacitySuppressions
      workspace = await deps.updateWorkspaceMetadataAsync(workspaceId, metadata)
    }
  }

  let activeAgents = await deps.listActiveAgentInstancesAsync(workspaceId, { includeHistoricalRoster: true })
  let bindings = await deps.listTerminalBindings(workspaceId)
  let retiredDuringReconciliation = 0
  for (const agent of activeAgents) {
    if (agent.status !== 'active' || agent.isLead) continue
    retiredDuringReconciliation += (await deps.retireStaleUnboundLabelDuplicatesAsync({
      workspaceId,
      agentId: agent.id,
      includeReplacementLinks: true
    })).length
  }
  // Same-pane duplicate merge is a write operation that retires live agents.
  // Running it on every idle-report/wake/dispatch query causes unconditional
  // retirement of legitimate same-pane-target agents (regression: 7 tests).
  // Gate it behind an explicit opt-in so only session_start and operator-
  // triggered reconciliation paths trigger the merge, not read-only queries.
  if (options?.runSamePaneMerge) {
    retiredDuringReconciliation += (await deps.mergeLiveSamePaneDuplicatesAsync(workspaceId)).length
  }
  if (retiredDuringReconciliation > 0) {
    ;[activeAgents, bindings] = await Promise.all([
      deps.listActiveAgentInstancesAsync(workspaceId, { includeHistoricalRoster: true }),
      deps.listTerminalBindings(workspaceId)
    ])
  }
  const listId = `${deps.options.namespace}::workspace-${workspaceId}`
  let tasks: TaskRecord[] = options?.tasks ?? []
  if (!options?.tasks) {
    try {
      const graph = await deps.getTaskGraphAsync(listId)
      tasks = graph.tasks
    } catch {
      // ignore
    }
  }

  const channelStateFiles = deps.getActiveChannelStateFiles()

  const ttlMs = deps.options.agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS

  // Sort agents descending by lastHeartbeatAt (newest first) to establish pane ownership
  const sortedAgents = [...activeAgents].sort((a, b) => {
    const aTime = a.lastHeartbeatAt ? Date.parse(a.lastHeartbeatAt) : 0
    const bTime = b.lastHeartbeatAt ? Date.parse(b.lastHeartbeatAt) : 0
    return bTime - aTime
  })
  const paneEvidenceAgents = (resolveWorkspaceHold(workspace))
    ? []
    : sortedAgents.filter((agent) =>
        agent.metadata?.paused !== true &&
        !readWorkspaceFamilyPause(workspace, agent.family) &&
        agent.metadata?.activityState !== 'waiting_for_human'
      )
  const paneEvidenceAgentIds = new Set(paneEvidenceAgents.map((agent) => agent.id))
  const activeAgentChannelStateFiles = channelStateFiles.filter((state) => paneEvidenceAgentIds.has(state.agentId))

  // Runtime sessions started via session_start are sufficient evidence that an
  // agent can do MCP-backed work even when there is no terminal pane to target.
  // primaryPaneId/tmuxSessionName add terminal-prompt evidence; absence of those
  // fields should degrade wake/title delivery, not task dispatchability.
  const liveSessionByAgentId = new Map<string, RuntimeSessionRecord>()
  const quietSessionByAgentId = new Map<string, RuntimeSessionRecord>()
  for (const agent of sortedAgents) {
    const isStale = !agent.lastHeartbeatAt || (Date.now() - Date.parse(agent.lastHeartbeatAt) > ttlMs)
    if (!agent.sessionId) continue
    let session: RuntimeSessionRecord | null = null
    try {
      session = await deps.getRuntimeSessionByIdAsync(agent.sessionId)
    } catch {
      // ignore
    }
    if (!session || session.status !== 'active' || session.workspaceId !== workspaceId || session.agentId !== agent.id) continue
    if (isStale) {
      if (!paneEvidenceAgentIds.has(agent.id)) continue
      // Quiet clocks are not identity proof. Reuse the durable session only with
      // the same stable pane, a live recorded process and current family evidence.
      // This read never refreshes heartbeat or acknowledges a wake.
      const owned = bindings.filter(binding => binding.agentId === agent.id && (binding.status === 'live' || binding.status === 'stale'))
      const binding = owned.length === 1 ? owned[0] : undefined
      if (!binding?.tmuxPaneId || binding.sessionId !== session.sessionId || session.primaryPaneId !== binding.tmuxPaneId || !isProcessAlive(session.pid)) continue
      if (bindings.some(peer => peer.id !== binding.id && peer.status !== 'replaced' && peer.status !== 'transport_dead' && peer.tmuxPaneId === binding.tmuxPaneId)) continue
      const target = buildTerminalBindingWakeTarget(binding)
      if (channelStateFiles.some(claim => (claim.tmuxPane === binding.tmuxPaneId || claim.tmuxPane === target) && (claim.agentId !== agent.id || (claim.sessionId && claim.sessionId !== session.sessionId)))) continue
      try {
        if (paneRunsBoundAgentFamilyCli(binding.tmuxPaneId, agent.family, deps.options.tmuxRunner, deps.options.processLister)) quietSessionByAgentId.set(agent.id, session)
      } catch {
        // Inconclusive process/pane evidence leaves the old identity refused.
      }
      continue
    }
    const freshnessCandidates = [session.lastHeartbeatAt, session.lastVerifiedAt, session.updatedAt]
      .map((value) => (value ? Date.parse(value) : Number.NaN))
      .filter((value) => Number.isFinite(value))
    const freshestAt = freshnessCandidates.length > 0 ? Math.max(...freshnessCandidates) : 0
    if (Date.now() - freshestAt > ttlMs) continue
    liveSessionByAgentId.set(agent.id, session)
  }

  let currentTmuxPanes: TmuxPaneSnapshot[] | undefined
  const needsCurrentPaneSnapshot =
    activeAgentChannelStateFiles.some((state) => Boolean(state.tmuxPane)) ||
    [...liveSessionByAgentId.values()].some((session) => paneEvidenceAgentIds.has(session.agentId) && Boolean(session.primaryPaneId)) ||
    bindings.some((binding) => (binding.status === 'live' || binding.status === 'stale') && Boolean(binding.tmuxPaneId) && paneEvidenceAgentIds.has(binding.agentId))
  if (needsCurrentPaneSnapshot) {
    try {
      const panes = listAllPaneSnapshots(deps.options.tmuxRunner)
      if (panes.length > 0) currentTmuxPanes = panes
    } catch {
      // tmux may be unavailable in non-terminal/test environments; keep the
      // existing channel-state/binding checks as the fallback signal.
    }
  }

  for (const [agentId, session] of quietSessionByAgentId) {
    if (!paneEvidenceAgentIds.has(agentId) || !currentTmuxPanes?.some(pane => pane.paneId === session.primaryPaneId && !pane.dead)) continue
    const original = bindings.find(binding => binding.agentId === agentId && binding.sessionId === session.sessionId)
    const current = await deps.getTerminalBinding(agentId, workspaceId)
    if (current?.id === original?.id && current?.sessionId === session.sessionId && current?.tmuxPaneId === session.primaryPaneId && (current.status === 'live' || current.status === 'stale')) liveSessionByAgentId.set(agentId, session)
  }

  // A pane that moved keeps its stable id while tmux renumbers its coordinates, and another agent
  // may now sit at the old ones. Reconcile the stored address before classifying, so neither the
  // moved agent nor the pane's new occupant is refused as a duplicate (task a6487326).
  if (currentTmuxPanes) {
    const snapshot = currentTmuxPanes
    const moved = bindings.filter((binding) => {
      if (binding.status !== 'live' || !binding.tmuxPaneId) return false
      const pane = snapshot.find((candidate) => candidate.paneId === binding.tmuxPaneId)
      return Boolean(pane) && (
        pane!.sessionName !== binding.tmuxSessionName
        || (pane!.windowIndex ?? null) !== (binding.tmuxWindowIndex ?? null)
        || pane!.paneIndex !== binding.tmuxPaneIndex
      )
    })
    for (const binding of moved) {
      try {
        const healed = await deps.healTerminalBindingFromStablePaneAsync(binding)
        if (healed) bindings = bindings.map((candidate) => candidate.id === healed.id ? healed : candidate)
      } catch {
        // A failed heal leaves the stored address; ownership is still keyed by the stable pane id.
      }
    }
  }

  const paneOwnerMap = new Map<string, string>()
  // First pass: populate paneOwnerMap for non-stale agents to prevent stale duplicate issues from hogging a pane
  for (const agent of sortedAgents) {
    const isStale = !agent.lastHeartbeatAt || (Date.now() - Date.parse(agent.lastHeartbeatAt) > ttlMs)
    if (isStale) continue
    const binding = bindings.find(b => b.agentId === agent.id && b.status === 'live')
    const claim = channelStateFiles.find(f => f.agentId === agent.id)
    const paneKey = paneOwnershipKey({ binding, claim, liveRuntimeSession: liveSessionByAgentId.get(agent.id), currentTmuxPanes })
    if (paneKey && !paneOwnerMap.has(paneKey)) {
      paneOwnerMap.set(paneKey, agent.id)
    }
  }

  const diagnostics: WorkspaceIdleReportDiagnostic[] = []
  const dispatchable: AgentInstanceRecord[] = []
  const effectivePolicy = await deps.getEffectiveAgentFamilyPolicyAsync(workspaceId)

  for (const agent of sortedAgents) {
    const binding = bindings.find(b => b.agentId === agent.id && (b.status === 'live' || (b.status === 'stale' && quietSessionByAgentId.has(agent.id) && liveSessionByAgentId.has(agent.id))))
    const diag = getAgentDispatchDiagnostics(
      agent,
      binding,
      workspace,
      channelStateFiles,
      bindings,
      activeAgents,
      paneOwnerMap,
      ttlMs,
      tasks,
      liveSessionByAgentId.get(agent.id),
      currentTmuxPanes,
      effectivePolicy
    )

    if (diag.reason) {
      diagnostics.push({
        agentId: agent.id,
        displayName: agent.displayName,
        family: agent.family,
        roles: agent.roles,
        reason: diag.reason,
        details: diag.details
      })
    } else {
      dispatchable.push(agent)
    }
  }

  // Keep chronological registration order for dispatchable agents to match historical behavior
  dispatchable.sort((a, b) => a.registeredAt.localeCompare(b.registeredAt))

  return { dispatchable, diagnostics }
}
