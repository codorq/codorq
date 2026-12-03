// Memory consistency diagnostics extracted from service.ts (task 6f832b52, design 052eb33b).
// Read-only workspace checks over tasks, agents, findings, QA, roster, sessions, bindings and
// memory docs. Every read goes through the explicit ports below; MemoryService keeps the public
// memoryConsistencyChecks facade unchanged.
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentCapabilityRow } from '../db/capability.js'
import { AGENT_ROLES, agentSatisfiesRequiredRoles, type AgentRole } from '../agents.js'
import { isPlanningPrerequisiteTaskKind } from '../shared-task-kinds.js'
import { readWorkflowState, sameWorkflowState } from '../shared-workflow-state.js'
import type { TaskStatus } from '../tasks/status.js'
import * as agentsService from './agents-service.js'
import type { AgentInstanceRecord, AgentsServiceDeps } from './agents-service.js'
import { capabilityTierMapFrom, resolveAgentTierFromMap, taskRequiredRolesForCapability, type RebalanceRecommendation } from './capability-router.js'
import * as contextLifecycle from './context-lifecycle.js'
import * as contextPolicy from './context-policy.js'
import type { QaResultRecord, ReviewFindingRecord } from './findings.js'
import { isStaleTimestamp, normalizeStringArray, readStringValue } from './metadata-utils.js'
import type { MemoryServiceOptions } from './service-options.js'
import type { TaskGraph } from './task-record-types.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import type { SummaryTaskRosterSlotRecord, SummaryTaskWorkflowRecord } from './summary-workflow.js'
import { detectStatusStageDrift } from './task-stage-routing.js'
import { occupiedAgentIdsFromGraph } from './task-visibility.js'
import type { WorkspaceRecord } from './workspaces.js'

export interface MemoryConsistencyCheck {
  id: string
  severity: 'high' | 'medium' | 'low'
  kind:
    | 'plan_approval_incomplete'
    | 'execution_released_without_approval'
    | 'qa_state_mismatch'
    | 'done_task_with_open_findings'
    | 'execution_phase_without_live_lead'
    | 'running_plan_without_active_execution'
    | 'duplicate_memory_key'
    | 'workflow_metadata_persistence_mismatch'
    | 'conflicting_memory_claims'
    | 'roster_slot_assignment_stale'
    | 'lead_failover_recommended'
    | 'lead_missing_threshold_exceeded'
    | 'task_assignment_role_mismatch'
    | 'task_capability_mismatch'
    | 'capability_over_allocation'
    | 'task_dependency_drift'
    | 'context_overflow_risk'
    | 'context_uncalibrated_coverage'
    | 'context_lifecycle_awaiting_operator'
    | 'agent_roster_visibility_mismatch'
    | 'agent_terminal_binding_missing'
    | 'diagnostic_error'
    | 'identity_prefix_collision'
    | 'identity_duplicate_displayname'
    | 'duplicate_session_binding'
    | 'task_stage_marker_drift'
  title: string
  detail: string
  taskId?: string
}

export type MemoryConsistencyCheckResult = MemoryConsistencyCheck[] & {
  checks: MemoryConsistencyCheck[]
  rebalanceRecommendations: RebalanceRecommendation[]
}

export interface MemoryConsistencyDeps {
  getAdapter: () => StorageAdapter
  options: Pick<MemoryServiceOptions, 'namespace' | 'runtimeLogger' | 'leadMissingAlertThresholdMs' | 'capabilityDownwardFenceDelta'>
  getWorkspaceByIdAsync: (workspaceId: string) => Promise<WorkspaceRecord | null>
  getTaskGraphAsync: (listId: string) => Promise<TaskGraph>
  listAgentInstancesAsync: (workspaceId: string) => Promise<AgentInstanceRecord[]>
  listActiveAgentInstancesAsync: (workspaceId: string, options?: { includeHistoricalRoster?: boolean }) => Promise<AgentInstanceRecord[]>
  listReviewFindingsAsync: (workspaceId: string, options?: { status?: ReviewFindingRecord['status'] }) => Promise<ReviewFindingRecord[]>
  listLatestQaResultsForTasksAsync: (workspaceId: string) => Promise<Map<string, QaResultRecord>>
  listActiveSessionsAsync: (workspaceId: string) => Promise<Array<{ id: string; agent: string; updatedAt: string; projectPath?: string; title?: string }>>
  listCapabilityMatrixAsync: () => Promise<AgentCapabilityRow[]>
  listSummaryWorkflowStatesAsync: (workspaceId: string) => Promise<SummaryTaskWorkflowRecord[]>
  listSummaryWorkflowRosterSlotsAsync: (workspaceId: string) => Promise<SummaryTaskRosterSlotRecord[]>
  listTerminalBindings: (workspaceId: string) => Promise<TerminalBindingRecord[]>
  getRunningPlansCountAsync: (workspaceId: string) => Promise<number>
  getRunningExecutionAgentsCountAsync: (workspaceId: string) => Promise<number>
  findLeadFallback: (
    rosterSlots: SummaryTaskRosterSlotRecord[],
    agentById: Map<string, AgentInstanceRecord>,
    sessionsById: Map<string, { updatedAt: string }>
  ) => SummaryTaskRosterSlotRecord | null
  findDuplicateMemoryKeysForWorkspaceAsync: (workspace: WorkspaceRecord) => Promise<Array<{ key: string; count: number; paths: string[] }>>
  findConflictingMemoryClaimsForWorkspaceAsync: (workspace: WorkspaceRecord) => Promise<Array<{ memoryType: string; topic: string; paths: string[] }>>
  getAgentsServiceDeps: () => AgentsServiceDeps
}

export async function memoryConsistencyChecks(deps: MemoryConsistencyDeps, workspaceId: string): Promise<MemoryConsistencyCheckResult> {
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!workspace) return withConsistencyCheckCompat([])
  const listId = `${deps.options.namespace}::workspace-${workspaceId}`
  const graph = await deps.getTaskGraphAsync(listId)
  const checks: MemoryConsistencyCheck[] = []
  const rebalanceRecommendations: RebalanceRecommendation[] = []

  // Batch fetch everything
  const [
    agents,
    openFindings,
    duplicateKeys,
    conflictingClaims,
    rosterAssignments,
    workflowStates,
    qaResults,
    activeSessions,
    capabilities,
    rosterVisibleAgents,
    freshActiveAgents,
  ] = await Promise.all([
    deps.listAgentInstancesAsync(workspaceId),
    deps.listReviewFindingsAsync(workspaceId, { status: 'open' }),
    deps.findDuplicateMemoryKeysForWorkspaceAsync(workspace),
    deps.findConflictingMemoryClaimsForWorkspaceAsync(workspace),
    deps.listSummaryWorkflowRosterSlotsAsync(workspaceId),
    deps.listSummaryWorkflowStatesAsync(workspaceId),
    deps.listLatestQaResultsForTasksAsync(workspaceId),
    deps.listActiveSessionsAsync(workspaceId),
    deps.listCapabilityMatrixAsync(),
    deps.listActiveAgentInstancesAsync(workspaceId),
    agentsService.listActiveAgentsWithFreshActivityAsync(deps.getAgentsServiceDeps(), workspaceId),
  ])

  const lead = agents.find((agent) => agent.isLead && agent.status === 'active')

  // d219b207: an active agent with fresh agent-level activity that the roster
  // liveness predicate still drops must be surfaced, not silently omitted.
  const rosterVisibleIds = new Set(rosterVisibleAgents.map((agent) => agent.id))
  for (const agent of freshActiveAgents) {
    if (rosterVisibleIds.has(agent.id)) continue
    checks.push({
      id: `agent-roster-visibility-${agent.id}`,
      severity: 'high',
      kind: 'agent_roster_visibility_mismatch',
      title: 'Active agent with fresh activity is missing from the roster',
      detail: `Agent "${agent.displayName}" (${agent.id}) is status=active with agent-level activity at ${agent.updatedAt}, but the roster liveness predicate excludes it (no fresh session heartbeat, no live pid, no live terminal binding). The lead view will not see this agent; work routed to it can stall.`
    })
  }

  // Leftover reviewer/QA stage markers on a task parked in ready/blocked used to be
  // "repaired" as a side effect of any unrelated metadata write. Status changes are now
  // explicit only, so the drift is reported here instead of being applied silently. This is observation, not mutation: nothing below changes state.
  for (const task of graph.tasks) {
    const drift = detectStatusStageDrift(task.status as TaskStatus, task.metadata)
    if (!drift) continue
    checks.push({
      id: `task-stage-marker-drift-${task.id}`,
      severity: 'low',
      kind: 'task_stage_marker_drift',
      taskId: task.id,
      title: 'Task carries stage markers that do not match its status',
      detail: `Task "${task.title}" is ${task.status} but ${drift.reason}, which suggests ${drift.suggestedStatus}. This is reported, not applied: routing it is an explicit decision for the lead or an authorized recovery sweep, never a side effect of a metadata write.`
    })
  }

  const sessionsById = new Map(activeSessions.map(s => [s.id, s]))
  const agentById = new Map(agents.map(a => [a.id, a]))
  const workflowByTaskId = new Map(workflowStates.map(w => [w.summaryTaskId, w]))

  // Pillar 2 Slice 5: surface a context_overflow_risk advisory for any live agent
  // at/above the hard threshold (derived, so it stays visible while the risk persists).
  try {
    const contextBindings = await deps.listTerminalBindings(workspaceId)
    checks.push(...contextPolicy.deriveContextOverflowRiskChecks({
      bindings: contextBindings,
      agents,
      policy: contextPolicy.resolveContextPolicy(workspace.metadata)
    }))
    checks.push(...contextPolicy.deriveContextLifecycleChecks({
      cycles: await contextLifecycle.listOpenCycles({ adapter: deps.getAdapter() }, workspaceId),
      agents,
      bindings: contextBindings,
      policy: contextPolicy.resolveContextPolicy(workspace.metadata),
      nowMs: Date.now()
    }))
    // 64b414b3: an unbound agent is invisible as a failure — wake refuses with
    // missing_binding_no_candidate_panes and the work simply never reaches the pane. Only agents
    // the runtime already bound once qualify, so a non-terminal participant is never flagged.
    const liveBoundAgentIds = new Set<string>()
    const lastBindingByAgentId = new Map<string, TerminalBindingRecord>()
    for (const binding of contextBindings) {
      if (binding.status === 'live') liveBoundAgentIds.add(binding.agentId)
      const previous = lastBindingByAgentId.get(binding.agentId)
      if (!previous || binding.updatedAt > previous.updatedAt) lastBindingByAgentId.set(binding.agentId, binding)
    }
    for (const agent of rosterVisibleAgents) {
      if (liveBoundAgentIds.has(agent.id)) continue
      const lastBinding = lastBindingByAgentId.get(agent.id)
      // 'stale' is not a loss: refreshTerminalBindingHeartbeat revives it on the agent's next
      // heartbeat. Only a pane taken over ('replaced') or a dead transport stays unbound until
      // the agent re-registers, and a never-bound participant has no binding row at all.
      if (!lastBinding || (lastBinding.status !== 'replaced' && lastBinding.status !== 'transport_dead')) continue
      const pane = [lastBinding.tmuxSessionName, lastBinding.tmuxWindowIndex, lastBinding.tmuxPaneIndex]
        .filter((part) => part !== undefined && part !== null)
        .join('.')
      checks.push({
        id: `agent-terminal-binding-missing-${agent.id}`,
        severity: 'high',
        kind: 'agent_terminal_binding_missing',
        title: 'Live agent lost its terminal binding',
        detail: `Agent "${agent.displayName}" (${agent.id}) is live, but its most recent terminal binding${pane ? ` (${pane})` : ''} is status=${lastBinding.status} and no live binding exists. Wake injection refuses with missing_binding_no_candidate_panes, so lead-routed work cannot reach this pane until the agent re-registers with primaryPaneId.`
      })
    }
  } catch {
    // Non-fatal: a binding read failure must not break the consistency report.
  }
  const capabilityTierMap = capabilityTierMapFrom(capabilities)

  const findingsByTask = new Map<string, ReviewFindingRecord[]>()
  for (const finding of openFindings) {
    const items = findingsByTask.get(finding.taskId) || []
    items.push(finding)
    findingsByTask.set(finding.taskId, items)
  }

  const leadSession = lead?.sessionId ? sessionsById.get(lead.sessionId) : null
  const liveLead = !!leadSession && !isStaleTimestamp(leadSession.updatedAt)
  const leadFallback = deps.findLeadFallback(rosterAssignments, agentById, sessionsById)

  // task 3b1f0317: a live agent whose displayName contains another live agent's displayName as
  // a prefix is the on-disk shape of identity-label pollution (a `<callsign>.<n>` label adopted by
  // an agent whose own callsign differs) — flag it so it cannot silently persist unnoticed.
  const activeIdentityAgents = agents.filter((agent) => agent.status === 'active')
  for (const agent of activeIdentityAgents) {
    const myDisplayName = agent.displayName || agent.id
    for (const other of activeIdentityAgents) {
      if (other.id === agent.id) continue
      const otherDisplayName = other.displayName || other.id
      if (myDisplayName.startsWith(`${otherDisplayName}.`) || myDisplayName.startsWith(`${otherDisplayName}-`)) {
        checks.push({
          id: `identity-prefix-collision-${agent.id}`,
          severity: 'medium',
          kind: 'identity_prefix_collision',
          title: 'Display-label prefix collision detected',
          detail: `Agent "${agent.id}" carries displayName "${myDisplayName}", which contains live agent "${other.id}"'s displayName "${otherDisplayName}" as a prefix — a likely composed/inherited label rather than one earned by this agent.`
        })
      }
    }
  }

  // task 3b1f0317, finding bdee33bd: a prefix collision is a WRONG label, recoverable by reading
  // the durable record. Two live agents sharing the exact same displayName is AMBIGUOUS instead —
  // the callsign resolves to more than one pane at once, which defeats the "route by displayName"
  // technique entirely rather than merely making one entry misleading.
  const displayNameGroups = new Map<string, typeof activeIdentityAgents>()
  for (const agent of activeIdentityAgents) {
    const name = agent.displayName || agent.id
    const group = displayNameGroups.get(name)
    if (group) group.push(agent)
    else displayNameGroups.set(name, [agent])
  }
  for (const [name, group] of displayNameGroups) {
    if (group.length < 2) continue
    const ids = group.map((agent) => agent.id).sort()
    checks.push({
      id: `identity-duplicate-displayname-${ids.join('-')}`,
      severity: 'medium',
      kind: 'identity_duplicate_displayname',
      title: 'Two live agents share the same displayName',
      detail: `Live agents ${ids.join(', ')} all carry displayName "${name}", so the callsign no longer identifies one agent — routing or resolving a pane by displayName cannot disambiguate between them.`
    })
  }

  // A refused duplicate binding is a moment, not a state: by the time anyone looks, the second
  // transport is gone and the incumbent looks perfectly healthy. Recording it on the row is what
  // lets the condition still be named afterwards, which is the whole point - an agent that
  // suspects a collision could previously neither confirm nor rule it out, so it became the
  // default explanation for unrelated faults (task b629f49a).
  const collisionWindowMs = 60 * 60 * 1000
  const collisionNowMs = Date.now()
  for (const agent of activeIdentityAgents) {
    const collision = agent.metadata?.lastIdentityCollision
    if (!collision || typeof collision !== 'object' || Array.isArray(collision)) continue
    const record = collision as Record<string, unknown>
    const at = typeof record.at === 'string' ? Date.parse(record.at) : NaN
    if (!Number.isFinite(at) || collisionNowMs - at > collisionWindowMs) continue
    const attempted = typeof record.attemptedSessionId === 'string' && record.attemptedSessionId
      ? `session ${record.attemptedSessionId}`
      : typeof record.attemptedPaneId === 'string' && record.attemptedPaneId
        ? `pane ${record.attemptedPaneId}`
        : 'an unidentified transport'
    checks.push({
      id: `duplicate-session-binding-${agent.id}`,
      severity: 'medium',
      kind: 'duplicate_session_binding',
      title: 'A second transport recently tried to bind a live agent identity',
      detail: `Agent "${agent.displayName || agent.id}" (${agent.id}) is live on session ${String(record.incumbentSessionId ?? 'unknown')}, and ${attempted} attempted to operate as the same identity at ${String(record.at)}. The attempt was refused and the live session kept the identity, so no state was shared - but if two panes are genuinely running as this agent, their work will be attributed to one id. Confirm which pane owns it before reading anything else into duplicated or contradictory records.`
    })
  }

  for (const task of graph.tasks) {
    const metadata = task.metadata || {}
    let workflowState = workflowByTaskId.get(task.id)
    if (!workflowState) {
      // Fallback to metadata-inferred state if not found in typed persistence
      const fallback = readWorkflowState(metadata)
      if (fallback) {
        const now = new Date().toISOString()
        workflowState = {
          summaryTaskId: task.id,
          workspaceId,
          ...fallback,
          createdAt: now,
          updatedAt: now
        }
      }
    }
    const parentTaskId = readStringValue(metadata.parentTaskId)

    // --- ALWAYS DETECT STALE STATUS BLOCKERS ---
    if (task.status === 'blocked') {
      for (const blockerId of task.blockedBy) {
        const blockerTask = graph.tasks.find(t => t.id === blockerId)
        if (blockerTask && (blockerTask.status === 'draft' || blockerTask.status === 'cancelled')) {
           checks.push({
             id: `dependency-drift-stale-status-${task.id}-${blockerId}`,
             severity: 'medium',
             kind: 'task_dependency_drift',
             title: 'Task blocked by draft or cancelled task',
             detail: `Task "${task.title}" is blocked by "${blockerTask.title}" which is in state "${blockerTask.status}". Blocked tasks will never become ready if their blockers are not actionable.`,
             taskId: task.id
           })
        }
      }
    }

    if (workflowState && !parentTaskId && workflowState.workflow === 'delivery') {
      const children = graph.tasks.filter((candidate) => readStringValue(candidate.metadata?.parentTaskId) === task.id)
      const incompletePlanning = children.filter(
        (child) => isPlanningPrerequisiteTaskKind(child.metadata?.kind) && child.status !== 'done' && child.status !== 'cancelled'
      )
      if (workflowState.planStatus === 'approved' && incompletePlanning.length > 0) {
        checks.push({
          id: `plan-approval-${task.id}`,
          severity: 'high',
          kind: 'plan_approval_incomplete',
          title: 'Plan approved while planning tasks are incomplete',
          detail: `Summary task "${task.title}" is marked approved, but these planning tasks are still incomplete: ${incompletePlanning.map((child) => child.title).join(', ')}.`,
          taskId: task.id
        })
      }
      if (workflowState.executionReady === true && workflowState.planStatus !== 'approved') {
        checks.push({
          id: `execution-release-${task.id}`,
          severity: 'high',
          kind: 'execution_released_without_approval',
          title: 'Execution released before plan approval',
          detail: `Summary task "${task.title}" has executionReady=true, but planStatus is not approved.`,
          taskId: task.id
        })
      }
      const metadataState = readWorkflowState(metadata)
      if (metadataState && !sameWorkflowState(metadataState, workflowState)) {
        checks.push({
          id: `workflow-persistence-mismatch-${task.id}`,
          severity: 'medium',
          kind: 'workflow_metadata_persistence_mismatch',
          title: 'Typed workflow state and task metadata disagree',
          detail: `Summary task "${task.title}" has different workflow gate values in typed persistence and task metadata. Update the summary task to re-sync workflow state.`,
          taskId: task.id
        })
      }
      if (workflowState.phase === 'execution' || workflowState.executionReady === true) {
        const leadSessionConnected = !!leadSession && !isStaleTimestamp(leadSession.updatedAt)
        if (!leadSessionConnected && workflowState.phase === 'execution') {
          checks.push({
            id: `execution-no-live-lead-${task.id}`,
            severity: 'medium',
            kind: 'execution_phase_without_live_lead',
            title: 'Execution phase without a live lead session',
            detail: `Summary task "${task.title}" is in execution phase, but the workspace lead does not have a live terminal-backed session.`,
            taskId: task.id
          })
        }

        // --- DEPENDENCY DRIFT DETECTION ---
        // If a summary is in execution phase, children should not be blocked by
        // tasks that are NOT listed in the summary's prerequisites (if defined).
        const children = graph.tasks.filter((candidate) => readStringValue(candidate.metadata?.parentTaskId) === task.id)

        for (const child of children) {
          if (child.status !== 'blocked') continue

          for (const blockerId of child.blockedBy) {
            const blockerTask = graph.tasks.find(t => t.id === blockerId)
            if (!blockerTask) continue

            // Case A: Blocker is from a DIFFERENT summary task
            const blockerParentId = readStringValue(blockerTask.metadata?.parentTaskId)
            if (blockerParentId && blockerParentId !== task.id) {
               checks.push({
                 id: `dependency-drift-cross-summary-${child.id}-${blockerId}`,
                 severity: 'medium',
                 kind: 'task_dependency_drift',
                 title: 'Child task blocked by unrelated summary task',
                 detail: `Task "${child.title}" (under "${task.title}") is blocked by "${blockerTask.title}", which belongs to a different summary task "${graph.tasks.find(t => t.id === blockerParentId)?.title || blockerParentId}". This often indicates a stale dependency edge.`,
                 taskId: child.id
               })
            }
          }
        }
      }
    }

    const latestQa = qaResults.get(task.id)
    const requiredRoles = normalizeStringArray(metadata.requiredRoles)
      .filter((value): value is AgentRole => AGENT_ROLES.includes(value as AgentRole))
    const assignedAgentId = readStringValue(metadata.assignedAgentId)
    if (assignedAgentId && requiredRoles.length > 0) {
      const assignedAgent = agentById.get(assignedAgentId)
      if (assignedAgent && !agentSatisfiesRequiredRoles(assignedAgent.roles, requiredRoles)) {
        checks.push({
          id: `task-role-mismatch-${task.id}`,
          severity: 'medium',
          kind: 'task_assignment_role_mismatch',
          title: task.status === 'in_progress'
            ? 'In-progress task is assigned to an incompatible role'
            : 'Task is assigned to an incompatible role',
          detail: task.status === 'in_progress'
            ? `Task "${task.title}" is already in_progress, but assigned agent ${assignedAgent.displayName} has roles ${assignedAgent.roles.join(', ') || 'none'} and does not satisfy requiredRoles ${requiredRoles.join(', ')}. Reassign the task or move it back out of in_progress before continuing.`
            : `Task "${task.title}" is assigned to ${assignedAgent.displayName}, but that agent does not satisfy requiredRoles ${requiredRoles.join(', ')}.`,
          taskId: task.id
        })
      }
    }
    if (assignedAgentId && task.complexity > 0) {
      const assignedAgent = agentById.get(assignedAgentId)
      if (assignedAgent) {
        const agentTier = resolveAgentTierFromMap(assignedAgent, capabilityTierMap)
        if (task.complexity > agentTier) {
          checks.push({
            id: `task-capability-mismatch-${task.id}`,
            severity: 'medium',
            kind: 'task_capability_mismatch',
            title: 'Task complexity exceeds assigned agent capability tier',
            detail: `Task "${task.title}" (complexity ${task.complexity}) is assigned to ${assignedAgent.displayName} (model: ${assignedAgent.model || 'unknown'}, tier ${agentTier}). Consider routing to a higher-capability agent.`,
            taskId: task.id
          })
        }
        const overAllocationDelta = agentTier - task.complexity
        const fenceDelta = deps.options.capabilityDownwardFenceDelta ?? 2
        if (task.status === 'in_progress' && overAllocationDelta >= fenceDelta) {
          checks.push({
            id: `capability-over-allocation-${task.id}`,
            severity: 'low',
            kind: 'capability_over_allocation',
            title: 'Task is using a higher-tier agent than needed',
            detail: `Task "${task.title}" has complexity ${task.complexity}, but assigned agent ${assignedAgent.displayName} is tier ${agentTier}. Consider rebalancing if lower-tier idle agents are available.`,
            taskId: task.id
          })
          const requiredRolesForTask = taskRequiredRolesForCapability(task)
          const occupiedAgentIds = occupiedAgentIdsFromGraph(graph)
          const suggestedAgents = agents
            .filter((candidate) =>
              candidate.id !== assignedAgent.id &&
              candidate.workspaceId === workspaceId &&
              candidate.status === 'active' &&
              !occupiedAgentIds.has(candidate.id) &&
              agentSatisfiesRequiredRoles(candidate.roles, requiredRolesForTask)
            )
            .map((candidate) => ({
              agentId: candidate.id,
              displayName: candidate.displayName,
              tier: resolveAgentTierFromMap(candidate, capabilityTierMap)
            }))
            .filter((candidate) => candidate.tier >= task.complexity && candidate.tier < agentTier)
          if (suggestedAgents.length > 0) {
            rebalanceRecommendations.push({
              taskId: task.id,
              taskTitle: task.title,
              taskComplexity: task.complexity,
              assignedAgentId: assignedAgent.id,
              assignedAgentDisplayName: assignedAgent.displayName,
              assignedAgentTier: agentTier,
              suggestedAgents
            })
          }
        }
      }
    }
    if (task.status === 'qa_failed' && latestQa?.outcome === 'pass') {
      checks.push({
        id: `qa-mismatch-${task.id}`,
        severity: 'medium',
        kind: 'qa_state_mismatch',
        title: 'Task status disagrees with latest QA result',
        detail: `Task "${task.title}" is qa_failed, but the latest QA result is PASS.`,
        taskId: task.id
      })
    }
    if (task.status === 'done') {
      const severeOpenFindings = (findingsByTask.get(task.id) || []).filter((finding) =>
        finding.severity === 'high' || finding.severity === 'critical'
      )
      if (severeOpenFindings.length > 0) {
        checks.push({
          id: `done-open-findings-${task.id}`,
          severity: 'high',
          kind: 'done_task_with_open_findings',
          title: 'Done task still has open high-severity findings',
          detail: `Task "${task.title}" is done, but these findings remain open: ${severeOpenFindings.map((finding) => finding.title).join(', ')}.`,
          taskId: task.id
        })
      }
    }
  }

  const runningPlansCount = await deps.getRunningPlansCountAsync(workspaceId)
  const runningExecutionAgentsCount = await deps.getRunningExecutionAgentsCountAsync(workspaceId)
  const connectedSessionsCount = Array.from(sessionsById.values()).filter(s => !isStaleTimestamp(s.updatedAt)).length

  if (runningPlansCount > 0 && runningExecutionAgentsCount === 0 && connectedSessionsCount === 0) {
    checks.push({
      id: `execution-running-without-activity-${workspaceId}`,
      severity: 'medium',
      kind: 'running_plan_without_active_execution',
      title: 'Running execution plan without active execution participants',
      detail: `Workspace "${workspace.title}" has running execution plans, but no running execution agents and no live terminal sessions were detected.`
    })
  }

  for (const entry of duplicateKeys) {
    checks.push({
      id: `memory-key-${entry.key}`,
      severity: 'medium',
      kind: 'duplicate_memory_key',
      title: 'Multiple active memory docs share the same key',
      detail: `Memory key "${entry.key}" has ${entry.count} active docs (${entry.paths.join(', ')}). This weakens durable recall until older entries are superseded or archived.`
    })
  }
  for (const entry of conflictingClaims) {
    checks.push({
      id: `memory-claim-${entry.memoryType}-${entry.topic}`,
      severity: 'medium',
      kind: 'conflicting_memory_claims',
      title: 'Conflicting memory claims detected for the same topic',
      detail: `Active ${entry.memoryType} memories for topic "${entry.topic}" appear to disagree (${entry.paths.join(', ')}). Review and supersede stale claims.`
    })
  }
  for (const slot of rosterAssignments) {
    const agent = agentById.get(slot.assignedAgentId || '')
    const session = agent?.sessionId ? sessionsById.get(agent.sessionId) : null
    if (!agent || agent.status !== 'active' || !session || isStaleTimestamp(session.updatedAt)) {
      checks.push({
        id: `roster-slot-stale-${slot.id}`,
        severity: 'medium',
        kind: 'roster_slot_assignment_stale',
        title: 'Workflow roster slot is assigned to a stale or inactive agent',
        detail: `Roster slot "${slot.label || slot.role}" for phase "${slot.phase}" is assigned to ${slot.assignedAgentId}, but that agent does not currently have a live terminal session.`,
        taskId: slot.summaryTaskId
      })
    }
  }
  if (!liveLead && leadFallback) {
    checks.push({
      id: `lead-failover-${workspaceId}`,
      severity: 'medium',
      kind: 'lead_failover_recommended',
      title: 'Lead failover candidate is available',
      detail: `Workspace lead is not currently live, but roster slot "${leadFallback.label || 'lead'}" is assigned to active agent ${leadFallback.assignedAgentId}. Promote that agent if you want to continue execution without waiting for the original lead.`,
      taskId: leadFallback.summaryTaskId
    })
  }

  // AC2 (task eafa8256): alert when leadState has been 'missing' beyond a
  // threshold so the gap is surfaced rather than silently degrading autonomy.
  // Default threshold: 10 minutes. Configurable via leadMissingAlertThresholdMs.
  if (workspace.leadState === 'missing') {
    const thresholdMs = deps.options.leadMissingAlertThresholdMs ?? 10 * 60 * 1000
    const gateOpenedAt = workspace.leadGateOpenedAt
    const sinceMs = gateOpenedAt ? Date.now() - Date.parse(gateOpenedAt) : 0
    if (sinceMs >= thresholdMs) {
      const sinceMinutes = Math.round(sinceMs / 60_000)
      checks.push({
        id: `lead-missing-threshold-${workspaceId}`,
        severity: 'high',
        kind: 'lead_missing_threshold_exceeded',
        title: `Workspace has been lead-less for ${sinceMinutes} minutes`,
        detail: `Workspace "${workspace.title}" has leadState='missing' since ${gateOpenedAt || 'unknown'} (${sinceMinutes} min). Lead-governed autonomy (idle-wake targeting lead, stale-task sweeps, backlog promotion, dispatch) is dormant. An eligible agent must claim the lead role or workspace_claim_lead must be called.`
      })
    }
  }

  if (checks.length > 0) {
    deps.options.runtimeLogger?.warn(
      'memory-service',
      'consistency-checks',
      {
        workspaceId,
        count: checks.length,
        high: checks.filter((check) => check.severity === 'high').length,
        kinds: Array.from(new Set(checks.map((check) => check.kind)))
      },
      'Workspace consistency issues detected.'
    )
  } else {
    deps.options.runtimeLogger?.debug('memory-service', 'consistency-checks', {
      workspaceId,
      count: 0
    })
  }
  return withConsistencyCheckCompat(checks, rebalanceRecommendations)
}

function withConsistencyCheckCompat(
  checks: MemoryConsistencyCheck[],
  rebalanceRecommendations: RebalanceRecommendation[] = []
): MemoryConsistencyCheckResult {
  return Object.assign(checks, {
    checks,
    rebalanceRecommendations
  })
}
