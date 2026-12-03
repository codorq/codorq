import { agentSatisfiesRequiredRoles, roleSatisfies } from '../agents.js'
import { agentFamilyAllowedForTask, taskAllowedAgentFamilies, describeReadyImplementationRoleMismatch, type TaskCriticalityDiagnostic } from './task-visibility.js'
import { comparePriority } from '../tasks/priority.js'
import { getImpliedRoleForReadyStatus } from '../tasks/status.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS, isProcessAlive } from './agent-liveness.js'
import { normalizeAgentRoles, readStringValue } from './metadata-utils.js'
import { describeWorkspaceHold, resolveWorkspaceHold } from './operator-holds.js'
import { buildTerminalBindingWakeTarget, hasLiveBindingFor, isAgentQuotaBlocked, isHeadlessOpenCodeAgent } from './scheduler-wake.js'
import { formatProviderCapacityStatus, readProviderCapacitySuppression } from './provider-capacity.js'
import { allowsSodRelaxation, violatesStageSeparationOfDuties } from './task-stage-routing.js'
import { SHELL_PANE_COMMANDS } from './terminal-identity-liveness.js'
import { isNonLeadExecutableTaskForAssignment } from './task-visibility.js'
import type { TmuxPaneSnapshot } from '../terminal/tmux-orchestrator.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { WorkspaceRecord } from './workspaces.js'
import type { TaskRecord } from './task-record-types.js'
import type { RuntimeSessionRecord, TerminalBindingRecord } from './terminal-binding-types.js'
import type { WorkspaceIdleReportAgent, WorkspaceIdleReportDiagnostic } from './workspace-view-types.js'
import type { EffectiveAgentFamilyPolicy, ExecutionAgentFamily } from './agent-family-policy.js'

export type DispatchSessionView = Pick<RuntimeSessionRecord, 'sessionId' | 'agentId' | 'workspaceId' | 'status' | 'primaryPaneId' | 'tmuxSessionName'>

/**
 * Dispatchability diagnostic reasons that block an automated wake of an already
 * assigned agent (strict AC2 ghost gate). Excludes `paused` and `duplicate_identity`,
 * which keep their dedicated suppression / target-dedupe paths in the wake flow.
 */
export const GHOST_WAKE_BLOCK_REASONS: ReadonlySet<string> = new Set([
  'dead_pane',
  'shell_pane_no_agent',
  'no_current_channel_state',
  'no_current_occupant_confirmation',
  'no_work_evidence_after_assignment'
])

// Re-exported so pane occupancy has exactly one definition: the reaper and the lead-facing
// stranded-pane signal read the same set through the pure liveness module, and a family added
// there can never be classified differently by the two sides.
export { SHELL_PANE_COMMANDS }

export function isGhostWakeBlocked(
  diagnostic: WorkspaceIdleReportDiagnostic | undefined
): diagnostic is WorkspaceIdleReportDiagnostic {
  return Boolean(diagnostic && GHOST_WAKE_BLOCK_REASONS.has(diagnostic.reason))
}

/**
 * Dispatchability reasons that make an explicit operator/agent-prompt target
 * undeliverable: the ghost-wake gate plus an expired agent identity. The explicit
 * prompt path must refuse stale/expired targets instead of pasting into a binding
 * row that may now point at a reassigned pane; legitimate recovery of a visible
 * pane happens through the missing-binding current-pane fallback, not stale durable
 * title/session rows. `missing_binding`, `duplicate_identity`, `paused`, and
 * `quota_blocked` are intentionally excluded: they keep their dedicated
 * fallback/dedupe/pre-check handling in the prompt flow.
 */
export const UNDELIVERABLE_WAKE_TARGET_REASONS: ReadonlySet<string> = new Set([
  ...GHOST_WAKE_BLOCK_REASONS,
  'stale_identity'
])

export function isUndeliverableWakeTarget(
  diagnostic: WorkspaceIdleReportDiagnostic | undefined
): diagnostic is WorkspaceIdleReportDiagnostic {
  return Boolean(diagnostic && UNDELIVERABLE_WAKE_TARGET_REASONS.has(diagnostic.reason))
}

export function formatNotDispatchableDetail(
  diagnostic: Pick<WorkspaceIdleReportDiagnostic, 'reason' | 'details'>
): string {
  return `not dispatchable: ${diagnostic.reason}${diagnostic.details ? ` (${diagnostic.details})` : ''}`
}

export interface WorkspaceFamilyPauseState {
  family: string
  paused: true
  reason?: string
  until?: string
  updatedAt?: string
  updatedBy?: string
}

export function readWorkspaceFamilyPause(
  workspace: Pick<WorkspaceRecord, 'metadata'> | null | undefined,
  family: string
): WorkspaceFamilyPauseState | null {
  const familyPauses = workspace?.metadata?.familyPauses
  if (familyPauses && typeof familyPauses === 'object' && !Array.isArray(familyPauses)) {
    const raw = (familyPauses as Record<string, unknown>)[family]
    if (raw === true) return { family, paused: true }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>
      if (record.paused === true) {
        return {
          family,
          paused: true,
          reason: readStringValue(record.reason),
          until: readStringValue(record.until),
          updatedAt: readStringValue(record.updatedAt),
          updatedBy: readStringValue(record.updatedBy)
        }
      }
    }
  }

  const agentFamilyPolicy = workspace?.metadata?.agentFamilyPolicy
  if (agentFamilyPolicy && typeof agentFamilyPolicy === 'object' && !Array.isArray(agentFamilyPolicy)) {
    const rawEntry = (agentFamilyPolicy as Record<string, unknown>)[family]
    if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
      const entry = rawEntry as Record<string, unknown>
      if (entry.mode === 'disabled') {
        return {
          family,
          paused: true,
          reason: readStringValue(entry.reason) || 'disabled by workspace policy',
          updatedAt: readStringValue(entry.updatedAt),
          updatedBy: readStringValue(entry.updatedBy)
        }
      }
    }
  }

  return null
}

export function describeSchedulerAssignmentRoleMismatch(
  task: Pick<TaskRecord, 'status' | 'metadata'>,
  agent: Pick<AgentInstanceRecord, 'roles' | 'family'>
): string | null {
  // A family allowlist is a harder constraint than any role match, so it is checked first: an
  // agent of the wrong family cannot execute the task however well its roles line up. Reported
  // through this same channel so an assignment that slipped past dispatch is unpinned and
  // returned to role-pull by the existing assigned-not-claimed recovery (task cf8c0779).
  const allowedFamilies = taskAllowedAgentFamilies(task.metadata)
  if (allowedFamilies.length > 0 && !agentFamilyAllowedForTask(task.metadata, agent.family)) {
    return `agent family ${agent.family || 'unknown'} is not in the task's allowed families ${allowedFamilies.join(', ')}`
  }

  const implementationMismatch = describeReadyImplementationRoleMismatch(task)
  if (implementationMismatch) return implementationMismatch

  const impliedRole = getImpliedRoleForReadyStatus(task.status)
  if (impliedRole) {
    return roleSatisfies(impliedRole, agent.roles)
      ? null
      : `agent roles ${agent.roles.join(', ') || 'none'} do not satisfy ${impliedRole} for ${task.status}`
  }

  const requiredRoles = normalizeAgentRoles(task.metadata?.requiredRoles)
  if (requiredRoles.length === 0) {
    return roleSatisfies('dev', agent.roles)
      ? null
      : `agent roles ${agent.roles.join(', ') || 'none'} do not satisfy default dev-ready work`
  }

  return agentSatisfiesRequiredRoles(agent.roles, requiredRoles)
    ? null
    : `agent roles ${agent.roles.join(', ') || 'none'} do not satisfy requiredRoles ${requiredRoles.join(', ')}`
}

export function buildIdleWakeAssignmentMetadata(input: {
  task: TaskRecord
  agent: AgentInstanceRecord
  reason: string
  now: string
  // True when the workspace had no lead at dispatch time. Recorded so the assignment cannot be
  // read back as a lead's routing decision when no lead existed to make one.
  leadAuthorityMissing?: boolean
  // Optional bounded dependency-criticality diagnostic explaining why this runnable task ranked
  // where it did and whether duration estimates or edge-depth approximation applied.
  criticality?: TaskCriticalityDiagnostic
}): Record<string, unknown> {
  const { task, agent, reason, now, leadAuthorityMissing, criticality } = input
  const routing = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
    ? { ...(task.metadata.routing as Record<string, unknown>) }
    : {}
  routing.assignedAgentId = agent.id
  routing.assignedDisplayName = agent.displayName || agent.id
  routing.claimMode = 'scheduler_idle_wake'
  routing.assignedReason = reason
  routing.assignedAt = now
  routing.leadAuthority = leadAuthorityMissing ? 'none' : 'lead'
  if (criticality) {
    routing.criticalitySummary = criticality.summary
    routing.durationModel = criticality.durationModel
  }

  const impliedRole = getImpliedRoleForReadyStatus(task.status)
  const metadata = {
    ...(task.metadata || {}),
    assignedAgentId: agent.id,
    ...(impliedRole ? { requiredRoles: [impliedRole] } : {}),
    routing,
    dispatchDecision: {
      at: now,
      outcome: 'assigned',
      taskId: task.id,
      taskTitle: task.title,
      reasonCode: 'idle_agent_dispatched',
      assignedAgentId: agent.id,
      assignedDisplayName: agent.displayName || agent.id,
      notes: criticality ? `${reason} (${criticality.summary})` : reason,
      ...(criticality ? { criticality } : {})
    }
  }
  delete (metadata as any).wakeBackoff
  // A new pin gets fresh grace, including same-agent redispatch after retirement. Keep
  // assignedNotClaimed history so retry-exhaustion bounds survive the new assignment.
  delete (metadata as Record<string, unknown>).assignedClaim
  return metadata
}

/**
 * How long a watchdog assignment recovery without work evidence keeps an agent
 * out of the dispatchable set. Recoveries older than this say nothing about the
 * agent's current liveness; staleness/dead-pane checks cover persistent ghosts.
 */
export const ASSIGNMENT_RECOVERY_GHOST_WINDOW_MS = 60 * 60 * 1000

export function compareTasksForIdleReport(left: TaskRecord, right: TaskRecord): number {
  const priority = comparePriority(left.priority, right.priority)
  if (priority !== 0) return priority
  return String(right.updatedAt).localeCompare(String(left.updatedAt))
}

export function describeIdlePairingReason(agent: WorkspaceIdleReportAgent, task: TaskRecord): string | null {
  if (!agent.roles.includes('lead') && !isNonLeadExecutableTaskForAssignment(task)) return null
  if (!allowsSodRelaxation(task.metadata) && violatesStageSeparationOfDuties(task.metadata, task.status, agent.id)) return null
  const ownerAgent = task.ownerAgent || readStringValue(task.metadata?.ownerAgent)
  const impliedRole = getImpliedRoleForReadyStatus(task.status)
  if (impliedRole) {
    if (!roleSatisfies(impliedRole, agent.roles)) return null
    const routing = task.metadata?.routing && typeof task.metadata.routing === 'object' && !Array.isArray(task.metadata.routing)
      ? (task.metadata.routing as Record<string, unknown>)
      : {}
    const hasAgentLevelSod =
      Boolean(readStringValue(task.metadata?.lastImplementerAgentId)) ||
      Boolean(readStringValue(task.metadata?.lastReviewerAgentId)) ||
      Boolean(readStringValue(task.metadata?.implementationAssignedAgentId)) ||
      Boolean(readStringValue(task.metadata?.reviewAssignedAgentId)) ||
      Boolean(readStringValue(routing.lastImplementerAgentId)) ||
      Boolean(readStringValue(routing.lastReviewerAgentId)) ||
      Boolean(readStringValue(routing.implementationAssignedAgentId)) ||
      Boolean(readStringValue(routing.reviewAssignedAgentId))
    if (
      !hasAgentLevelSod &&
      (task.status === 'ready_for_review' || task.status === 'ready_for_qa') &&
      ownerAgent === agent.family
    ) {
      return null
    }
    return `status ${task.status} routes to ${impliedRole}; ${agent.family} satisfies ${agent.roles.join(', ')}`
  }

  const requiredRoles = normalizeAgentRoles(task.metadata?.requiredRoles)
  if (requiredRoles.length === 0) {
    if (!roleSatisfies('dev', agent.roles)) return null
    return 'unassigned ready work defaults to dev-compatible agents'
  }
  if (!agentSatisfiesRequiredRoles(agent.roles, requiredRoles)) return null
  return `requiredRoles include ${requiredRoles.join(', ')}`
}

export function getAgentDispatchDiagnostics(
  agent: AgentInstanceRecord,
  binding: TerminalBindingRecord | undefined,
  workspace: Pick<WorkspaceRecord, 'status' | 'metadata' | 'operatorHolds'>,
  channelStateFiles: Array<{ name: string; agentId: string; tmuxPane: string; watchPid: number | null; sessionId: string | null }>,
  bindings: TerminalBindingRecord[],
  activeAgents: AgentInstanceRecord[],
  paneOwnerMap?: Map<string, string>,
  ttlMs?: number,
  tasks?: TaskRecord[],
  liveRuntimeSession?: DispatchSessionView,
  currentTmuxPanes?: TmuxPaneSnapshot[],
  effectivePolicy?: EffectiveAgentFamilyPolicy
): {
  reason?: 'paused' | 'family_paused' | 'agent_family_disabled' | 'quota_blocked' | 'provider_capacity_blocked' | 'adapter_transport_stalled' | 'stale_identity' | 'no_current_channel_state' | 'duplicate_identity' | 'missing_binding' | 'dead_pane' | 'shell_pane_no_agent' | 'no_current_occupant_confirmation' | 'no_work_evidence_after_assignment'
  details?: string
} {
  // 1. paused
  const workspaceHold = resolveWorkspaceHold(workspace, agent.family)
  if (workspaceHold) {
    return {
      reason: 'paused',
      details: `Workspace is held for new work (${describeWorkspaceHold(workspaceHold)})`
    }
  }
  if (agent.metadata?.paused === true) {
    return {
      reason: 'paused',
      details: `Agent is paused (workspace status: ${workspace.status}, agent paused metadata: true)`
    }
  }

  // 2. agent_family_disabled by policy
  if (effectivePolicy) {
    const policyEntry = effectivePolicy[agent.family as ExecutionAgentFamily]
    if (policyEntry && !policyEntry.effective) {
      return {
        reason: 'agent_family_disabled',
        details: `Agent family ${agent.family} is disabled by ${policyEntry.source} policy${policyEntry.reason ? `: ${policyEntry.reason}` : ''}`
      }
    }
  } else {
    const wsPolicyEntry = (workspace.metadata?.agentFamilyPolicy as Record<string, unknown> | undefined)?.[agent.family] as { mode?: string; reason?: string } | undefined
    if (wsPolicyEntry && wsPolicyEntry.mode === 'disabled') {
      return {
        reason: 'agent_family_disabled',
        details: `Agent family ${agent.family} is disabled by workspace policy${wsPolicyEntry.reason ? `: ${wsPolicyEntry.reason}` : ''}`
      }
    }
  }

  const familyPause = readWorkspaceFamilyPause(workspace, agent.family)
  if (familyPause) {
    return {
      reason: 'family_paused',
      details: `Agent family ${agent.family} is paused${familyPause.reason ? `: ${familyPause.reason}` : ''}${familyPause.until ? ` until ${familyPause.until}` : ''}`
    }
  }

  // 2. quota_blocked (model/bucket-aware via per-agent override)
  if (isAgentQuotaBlocked(agent)) {
    return {
      reason: 'quota_blocked',
      details: `Agent ${agent.family}${agent.metadata?.quotaBlocked === true ? ' (explicit quotaBlocked)' : ''} is quota exhausted`
    }
  }

  const capacitySuppression = readProviderCapacitySuppression(agent, workspace)
  if (capacitySuppression) {
    return {
      reason: 'provider_capacity_blocked',
      details: formatProviderCapacityStatus(capacitySuppression)
    }
  }

  const adapterTransportStatus = typeof agent.metadata?.adapterTransportStatus === 'string'
    ? agent.metadata.adapterTransportStatus
    : undefined
  if (adapterTransportStatus === 'timed_out' || adapterTransportStatus === 'failed') {
    return {
      reason: 'adapter_transport_stalled',
      details: typeof agent.metadata?.activityReason === 'string'
        ? agent.metadata.activityReason
        : `OpenCode adapter transport is ${adapterTransportStatus}`
    }
  }

  const limit = ttlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const isStale = !agent.lastHeartbeatAt || (Date.now() - Date.parse(agent.lastHeartbeatAt) > limit)

  // 4. no_current_channel_state
  const agentClaims = channelStateFiles.filter(f => f.agentId === agent.id)
  const isNonTerminal =
    agent.family === 'human' ||
    agent.metadata?.nonTerminal === true ||
    agent.metadata?.terminalMode === 'manual' ||
    agent.metadata?.terminalMode === 'none' ||
    isHeadlessOpenCodeAgent(agent, binding?.status === 'live' || hasLiveBindingFor(agent.id, bindings))

  // A live terminal binding is only the durable target row; current occupant
  // evidence must come from channel-state or a fresh runtime session with pane
  // evidence. Otherwise stale bindings can keep ghost agents dispatchable.
  // Plain-terminal agents with no terminal bindings in the database remain dispatchable
  // as long as they have a live runtime session (AC6). If they have terminal bindings,
  // we require a live binding or fresh channel-state occupant confirmation.
  const hasTerminalBindings = bindings.some(b => b.agentId === agent.id)
  const requiresPaneEvidence = hasTerminalBindings || !liveRuntimeSession

  // Pane occupancy outranks the channel-state file for the same reason it outranks the
  // heartbeat clock above. Channel state is written by a family's presence hook, and not
  // every family has one: antigravity writes none at all, so its panes never produce a
  // claim. A runtime restart also clears the state directory for the families that do.
  // Either way the agent is physically sitting at its bound pane and cannot be reached,
  // while the only route back is an operator typing `c` by hand — the assignment is
  // stranded precisely because delivery was refused. A bound pane still present in the
  // tmux snapshot, running something other than a bare shell, is current-occupant
  // evidence. The ghost protection this gate exists for survives intact: dead_pane,
  // shell_pane_no_agent, the duplicate-pane owner check and the pane-title comparison all
  // run below against this same snapshot and reject a pane that is gone, empty, or
  // occupied by someone else.
  const occupancyPane = agentClaims.length === 0
    ? resolveCurrentTmuxPaneForAgent({ binding, claim: undefined, liveRuntimeSession, currentTmuxPanes })
    : null
  const occupancyCommand = occupancyPane?.pane?.currentCommand
  const occupancyPaneDisplayName = paneTitleDisplayName(occupancyPane?.pane?.paneTitle || '')
  // The title must not name somebody else. Downstream the title alone never blocks, because it is
  // a lagging display string and the titled owner's channel-state occupancy is what decides — but
  // that reasoning assumes the agent reached this point on channel state of its own. Here there is
  // none, so a pane advertising a different agent is the one case where occupancy proves the pane
  // is alive without proving who is in it, which is exactly how a task assigned to a stale id
  // becomes invisible in a pane titled for someone else.
  const occupancyTitleMatchesAgent = !occupancyPaneDisplayName
    || agentOperatorIdentityValues(agent).has(occupancyPaneDisplayName)
  const paneOccupancyConfirmsAgent = Boolean(occupancyCommand)
    && !SHELL_PANE_COMMANDS.has(occupancyCommand as string)
    && occupancyTitleMatchesAgent

  if (
    !isNonTerminal
    && agentClaims.length === 0
    && requiresPaneEvidence
    && !(liveRuntimeSession && (liveRuntimeSession.primaryPaneId || liveRuntimeSession.tmuxSessionName))
    && !paneOccupancyConfirmsAgent
  ) {
    // Current presence still gates dispatch. Retain stale diagnostics for a missing binding
    // or a pane inventory that proves the recorded stable pane has disappeared.
    if (isStale && (!hasTerminalBindings || (binding?.tmuxPaneId && currentTmuxPanes &&
      !currentTmuxPanes.some(pane => pane.paneId === binding.tmuxPaneId)))) {
      return {
        reason: 'stale_identity',
        details: `No recent heartbeat (last heartbeat: ${agent.lastHeartbeatAt || 'never'})`
      }
    }
    // A record for the agent's own bound pane that carries no agent id is not absence: the
    // presence hook ran but could not resolve workspace/agent (task f48fb087). Name that, so the
    // operator fixes the hook environment instead of hunting for a missing pane.
    const boundPaneId = binding?.tmuxPaneId
    const anonymousOwnPaneRecord = boundPaneId
      ? channelStateFiles.find(f => !f.agentId && f.tmuxPane === boundPaneId)
      : undefined
    return {
      reason: 'no_current_channel_state',
      details: anonymousOwnPaneRecord
        ? `Presence record ${anonymousOwnPaneRecord.name} for bound pane ${boundPaneId} carries no agent id: the presence hook could not resolve workspace/agent; re-run the hook from an environment where the Codorq CLI can open its database`
        : 'No active channel-state presence record found in channel-state directory'
    }
  }

  // Missing current presence must fail closed even when a stale binding supplies liveness.
  // 3. stale_identity
  //
  // A heartbeat is recorded while the agent runs a turn, so an agent that is merely IDLE stops
  // producing them and ages out of the TTL window while its CLI is still sitting at its pane.
  // Refusing on heartbeat age alone therefore makes exactly the panes that are waiting for work
  // undispatchable, and the only way back is an operator typing into the pane by hand. Pane
  // occupancy is the stronger evidence and outranks the clock: a bound pane still present in the
  // tmux snapshot, running something other than a bare shell, proves the CLI is alive. The
  // blocklist direction matters (SHELL_PANE_COMMANDS, not an allowlist of agent binaries): an
  // unrecognised wrapper must read as alive, not as a corpse. When no snapshot reaches this
  // classifier the pane cannot be consulted and the heartbeat verdict stands unchanged.
  if (isStale) {
    const idlePane = resolveCurrentTmuxPaneForAgent({
      binding,
      claim: channelStateFiles.find((file) => file.agentId === agent.id),
      liveRuntimeSession,
      currentTmuxPanes
    })
    const paneCommand = idlePane?.pane?.currentCommand
    const paneRunsAgentCli = Boolean(paneCommand && !SHELL_PANE_COMMANDS.has(paneCommand))
    if (!paneRunsAgentCli) {
      return {
        reason: 'stale_identity',
        details: `No recent heartbeat (last heartbeat: ${agent.lastHeartbeatAt || 'never'})`
      }
    }
  }

  // 5. duplicate_identity (internal multiple claims)
  if (agentClaims.length > 1) {
    return {
      reason: 'duplicate_identity',
      details: `Agent identity is active on multiple panes/sessions: ${agentClaims.map(c => c.tmuxPane || c.name).join(', ')}`
    }
  }

  // 5b. duplicate_identity (multiple live bindings)
  const agentBindings = bindings.filter(b => b.agentId === agent.id && b.status === 'live')
  if (agentBindings.length > 1) {
    return {
      reason: 'duplicate_identity',
      details: `Agent identity has multiple live terminal bindings: ${agentBindings.map(b => b.id).join(', ')}`
    }
  }

  // 5c. duplicate_identity (duplicate active operator-facing labels that are fresh)
  const agentIdentityValues = agentOperatorIdentityValues(agent)
  if (agentIdentityValues.size > 0) {
    const duplicateNameAgents = activeAgents.filter(a => {
      if (a.status !== 'active') return false
      if (!agentHasOperatorIdentityEvidence(a, bindings, channelStateFiles, a.id === agent.id ? binding : undefined, a.id === agent.id ? liveRuntimeSession : undefined)) return false
      const otherValues = agentOperatorIdentityValues(a)
      const overlaps = [...agentIdentityValues].some(value => otherValues.has(value))
      if (!overlaps) return false
      const aIsStale = !a.lastHeartbeatAt || (Date.now() - Date.parse(a.lastHeartbeatAt) > limit)
      return !aIsStale
    })

    if (duplicateNameAgents.length > 1) {
      const sharedLabels = [...agentIdentityValues].filter(value =>
        duplicateNameAgents.some(a => a.id !== agent.id && agentOperatorIdentityValues(a).has(value))
      )
      return {
        reason: 'duplicate_identity',
        details: `Multiple fresh active agents share operator-facing label '${sharedLabels[0] || agent.displayName}': ${duplicateNameAgents.map(a => a.id).join(', ')}`
      }
    }
  }

  // 6. missing_binding
  if (!isNonTerminal && (!binding || binding.status !== 'live') && !liveRuntimeSession) {
    return {
      reason: 'missing_binding',
      details: 'No live terminal binding found in database'
    }
  }

  // 7. duplicate_identity (physical pane shared / duplicate)
  const paneKey = paneOwnershipKey({ binding, claim: agentClaims[0], liveRuntimeSession, currentTmuxPanes })

  if (paneKey && paneOwnerMap) {
    if (paneOwnerMap.has(paneKey) && paneOwnerMap.get(paneKey) !== agent.id) {
      return {
        reason: 'duplicate_identity',
        details: `Physical pane ${paneKey} is already claimed by active agent ${paneOwnerMap.get(paneKey)}`
      }
    }
  }

  // 8. dead_pane
  const claim = agentClaims[0]
  const currentPane = resolveCurrentTmuxPaneForAgent({
    binding,
    claim,
    liveRuntimeSession,
    currentTmuxPanes
  })
  if (!isNonTerminal && currentPane && currentPane.expectedTargets.length > 0 && !currentPane.pane) {
    return {
      reason: 'dead_pane',
      details: `Tmux pane ${currentPane.expectedTargets.join(' / ')} is not present in current tmux list-panes output`
    }
  }

  // shell_pane_no_agent: the bound pane exists but its current command is a plain
  // interactive shell, so the agent CLI has exited while the binding survived. Surface
  // this as a canonical non-dispatchable reason at selection time instead of only
  // discovering it at terminal-injection time.
  if (!isNonTerminal && currentPane?.pane?.currentCommand && SHELL_PANE_COMMANDS.has(currentPane.pane.currentCommand)) {
    return {
      reason: 'shell_pane_no_agent',
      details: `Tmux pane ${currentPane.pane.paneId || currentPane.expectedTargets.join(' / ')} current command is a shell (${currentPane.pane.currentCommand}); the agent CLI has likely exited while its binding survived`
    }
  }

  if (!isNonTerminal && currentPane?.pane) {
    const paneDisplayName = paneTitleDisplayName(currentPane.pane.paneTitle)
    const agentNames = agentOperatorIdentityValues(agent)
    if (paneDisplayName && !agentNames.has(paneDisplayName)) {
      const currentOwner = activeAgents.find((other) => {
        if (other.id === agent.id) return false
        const otherIsStale = !other.lastHeartbeatAt || (Date.now() - Date.parse(other.lastHeartbeatAt) > limit)
        if (otherIsStale) return false
        return agentOperatorIdentityValues(other).has(paneDisplayName)
      })
      // A pane title is a lagging display string, not occupancy evidence. Only
      // block when the titled owner actually holds current channel-state occupancy
      // on THIS pane; otherwise the requesting agent's own process/pane evidence
      // (which resolved currentPane) governs and a stale title must not block it.
      if (currentOwner) {
        const paneCoordinate = typeof currentPane.pane.paneIndex === 'number'
          ? buildPaneCoordinateTarget(currentPane.pane.sessionName, currentPane.pane.windowIndex, currentPane.pane.paneIndex)
          : null
        const paneIdentifiers = new Set(
          [currentPane.pane.paneId, paneCoordinate].filter((value): value is string => Boolean(value))
        )
        const ownerOccupiesPane = channelStateFiles.some(
          (file) => file.agentId === currentOwner.id && paneIdentifiers.has(file.tmuxPane)
        )
        if (ownerOccupiesPane) {
          return {
            reason: 'no_current_occupant_confirmation',
            details: `Current tmux pane ${currentPane.pane.paneId || currentPane.expectedTargets.join(' / ')} is occupied by ${paneDisplayName} (${currentOwner.id}), not ${agent.displayName || agent.id}`
          }
        }
      }
    }
  }

  if (claim) {
    const watchPid = claim.watchPid
    if (watchPid !== null && !isProcessAlive(watchPid)) {
      return {
        reason: 'dead_pane',
        details: `Tmux pane watch process (PID: ${watchPid}) is dead`
      }
    }
  }

  // 9. no_current_occupant_confirmation
  if (!isNonTerminal && binding && (binding.status === 'live' || binding.status === 'stale') && claim) {
    if (claim.sessionId && binding.sessionId && claim.sessionId !== binding.sessionId) {
      const liveSessionConfirmsBinding =
        liveRuntimeSession?.sessionId === binding.sessionId &&
        liveRuntimeSession.agentId === agent.id &&
        liveRuntimeSession.workspaceId === agent.workspaceId &&
        liveRuntimeSession.status === 'active' &&
        Boolean(liveRuntimeSession.primaryPaneId || liveRuntimeSession.tmuxSessionName)
      if (!liveSessionConfirmsBinding) {
        return {
          reason: 'no_current_occupant_confirmation',
          details: `Physical pane session mismatch: binding has ${binding.sessionId}, but channel-state has ${claim.sessionId}`
        }
      }
    }
    let paneKey: string | null = null
    if (binding.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number') {
      paneKey = buildPaneCoordinateTarget(binding.tmuxSessionName, binding.tmuxWindowIndex, binding.tmuxPaneIndex)
    }
    if (paneKey) {
      const paneClaims = channelStateFiles.filter(f => f.tmuxPane === paneKey)
      if (paneClaims.length > 0 && !paneClaims.some(c => c.agentId === agent.id)) {
        return {
          reason: 'no_current_occupant_confirmation',
          details: `Physical pane ${paneKey} is claimed/occupied by another agent session: ${paneClaims.map(c => c.agentId).join(', ')}`
        }
      }
    }
  }

  // 10. no_work_evidence_after_assignment
  if (tasks) {
    const latestEvidenceAtByAgent = latestDurableWorkEvidenceAtByAgent(tasks)
    const hasPriorFailure = tasks.some(task => {
      if (task.metadata?.assignmentRecoveredFrom !== agent.id) return false
      // A recovery of a placeholder/parked pin the agent never actually claimed
      // (the assigned-but-not-claimed watchdog unpinning a task that was never
      // moved to an active status) is not evidence the agent failed at work it
      // was doing -- only `evaluateAssignedNotClaimedForWorkspaceAsync` stamps
      // `assignedNotClaimed`, so its presence for this agent means the task was
      // never claimed and must not blacklist regardless of evidence timing.
      const assignedNotClaimed = (task.metadata?.assignedNotClaimed || {}) as Record<string, unknown>
      if (readStringValue(assignedNotClaimed.targetAgentId) === agent.id) return false
      // A pin recovered from a non-active status was never claimed: the agent owed no
      // work on it, so its recovery is not evidence of failed work. Without this, a
      // lead's manual pin recovered off an idle-expired agent re-poisons the guard --
      // the one documented escape from the deadlock (finding a50d34d3).
      if (readStringValue(task.metadata?.assignmentRecoveryMode) === 'unassigned_to_ready') return false
      // Watchdog recovery is a point-in-time signal; an old recovery must not
      // blacklist a currently live agent forever.
      const recoveredAtMs = Date.parse(readStringValue(task.metadata?.assignmentRecoveredAt) || '')
      if (Number.isFinite(recoveredAtMs) && Date.now() - recoveredAtMs > ASSIGNMENT_RECOVERY_GHOST_WINDOW_MS) {
        return false
      }
      const laterAgentEvidenceAt = latestEvidenceAtByAgent.get(agent.id)
      if (Number.isFinite(recoveredAtMs) && laterAgentEvidenceAt !== undefined && laterAgentEvidenceAt > recoveredAtMs) {
        return false
      }
      const execution = (task.metadata?.execution || {}) as Record<string, unknown>
      const assignedClaim = (task.metadata?.assignedClaim || {}) as Record<string, unknown>
      const hasWork =
        task.metadata?.lastActionAt ||
        task.metadata?.firstWorkEvidenceAt ||
        execution.firstWorkEvidenceAt ||
        execution.lastActivityAt ||
        assignedClaim.lastActionAt
      return !hasWork
    })
    if (hasPriorFailure) {
      return {
        reason: 'no_work_evidence_after_assignment',
        details: `Agent had a prior assignment attempt without providing work evidence`
      }
    }
  }

  return {}
}

function latestDurableWorkEvidenceAtByAgent(tasks: TaskRecord[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const task of tasks) {
    const metadata = task.metadata || {}
    const execution = metadata.execution && typeof metadata.execution === 'object' && !Array.isArray(metadata.execution)
      ? metadata.execution as Record<string, unknown>
      : {}
    const lastTransition = execution.lastTransition && typeof execution.lastTransition === 'object' && !Array.isArray(execution.lastTransition)
      ? execution.lastTransition as Record<string, unknown>
      : {}

    recordAgentEvidenceTime(out, readStringValue(lastTransition.actorAgentId), readStringValue(lastTransition.at))
    recordAgentEvidenceTime(out, readStringValue(execution.lastActivityActorAgentId), readStringValue(execution.lastActivityAt))
    // The fields above are last-writer-wins: the next agent to touch the task
    // overwrites them, so an implementer's proof of work disappeared the moment
    // a reviewer claimed the handoff and the guard re-blacklisted the agent that
    // had just finished the work. `lastImplementerAgentId` and
    // `execution.firstWorkEvidenceAt` are not overwritten by a later actor, and
    // they stay consistent with each other because an `in_progress` claim sets
    // the first and clears the second -- so the pair always describes the
    // current implementer's own cycle.
    recordAgentEvidenceTime(out, readStringValue(metadata.lastImplementerAgentId), readStringValue(execution.firstWorkEvidenceAt))
    recordAgentEvidenceTime(out, readStringValue((execution.lastTokenUsage as Record<string, unknown> | undefined)?.actorAgentId), readStringValue((execution.lastTokenUsage as Record<string, unknown> | undefined)?.at))
    recordAgentEvidenceTime(out, readStringValue(metadata.lastActivityActorAgentId), readStringValue(metadata.lastActivityAt))
  }
  return out
}

function recordAgentEvidenceTime(out: Map<string, number>, agentId: string | undefined, at: string | undefined): void {
  if (!agentId || !at) return
  const timestamp = Date.parse(at)
  if (!Number.isFinite(timestamp)) return
  const current = out.get(agentId)
  if (current === undefined || timestamp > current) out.set(agentId, timestamp)
}

export function agentOperatorIdentityValues(agent: AgentInstanceRecord): Set<string> {
  const out = new Set<string>()
  for (const value of [
    agent.displayName,
    agent.operatorLabel,
    agent.logicalName
  ]) {
    if (value && value.trim()) out.add(value.trim())
  }
  return out
}

function agentHasOperatorIdentityEvidence(
  agent: AgentInstanceRecord,
  bindings: TerminalBindingRecord[],
  channelStateFiles: Array<{ agentId: string }>,
  currentBinding?: TerminalBindingRecord,
  currentRuntimeSession?: DispatchSessionView
): boolean {
  if (
    agent.family === 'human' ||
    agent.metadata?.nonTerminal === true ||
    agent.metadata?.terminalMode === 'manual' ||
    agent.metadata?.terminalMode === 'none' ||
    isHeadlessOpenCodeAgent(agent, currentBinding?.status === 'live' || hasLiveBindingFor(agent.id, bindings))
  ) {
    return true
  }
  if (currentRuntimeSession?.status === 'active' && (currentRuntimeSession.primaryPaneId || currentRuntimeSession.tmuxSessionName)) return true
  if (currentBinding?.status === 'live') return true
  if (bindings.some((binding) => binding.agentId === agent.id && binding.status === 'live')) return true
  return channelStateFiles.some((claim) => claim.agentId === agent.id)
}

// Coordinates are an address tmux renumbers whenever a pane joins or leaves a window, so a pane that
// moved and the pane that now sits at its old coordinates would read as one physical pane. Ownership
// is keyed by the stable pane id wherever one is known; a coordinate-only binding is translated
// through the live snapshot, and a raw coordinate is the last resort.
export function paneOwnershipKey(input: {
  binding?: TerminalBindingRecord
  claim?: { tmuxPane: string }
  liveRuntimeSession?: DispatchSessionView
  currentTmuxPanes?: TmuxPaneSnapshot[]
}): string | null {
  const { binding } = input
  if (binding?.tmuxPaneId) return binding.tmuxPaneId
  if (binding?.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number') {
    const coordinate = buildPaneCoordinateTarget(binding.tmuxSessionName, binding.tmuxWindowIndex, binding.tmuxPaneIndex)
    const current = input.currentTmuxPanes?.find((pane) =>
      typeof pane.paneIndex === 'number'
      && buildPaneCoordinateTarget(pane.sessionName, pane.windowIndex, pane.paneIndex) === coordinate
    )
    return current?.paneId || coordinate
  }
  return input.claim?.tmuxPane || input.liveRuntimeSession?.primaryPaneId || null
}

export function buildPaneCoordinateTarget(sessionName: string, windowIndex: number | undefined, paneIndex: number): string {
  const win = typeof windowIndex === 'number' && Number.isFinite(windowIndex) ? windowIndex : 0
  return `${sessionName}:${win}.${paneIndex}`
}

function paneTitleDisplayName(title: string): string {
  return title.trim().split(/\s+/)[0] || ''
}

function resolveCurrentTmuxPaneForAgent(input: {
  binding: TerminalBindingRecord | undefined
  claim: { tmuxPane: string } | undefined
  liveRuntimeSession?: DispatchSessionView
  currentTmuxPanes?: TmuxPaneSnapshot[]
}): { expectedTargets: string[]; pane?: TmuxPaneSnapshot } | null {
  if (!input.currentTmuxPanes) return null
  const expectedTargets: string[] = []
  const addTarget = (value: string | null | undefined) => {
    const target = value?.trim()
    if (target && !expectedTargets.includes(target)) expectedTargets.push(target)
  }

  addTarget(input.claim?.tmuxPane)
  addTarget(input.liveRuntimeSession?.primaryPaneId)
  // The binding's own stable pane id, before its coordinates. An idle agent's presence heartbeat
  // exits with its turn, taking the claim with it, and its runtime session ages out -- so for
  // exactly the idle panes this check exists to rescue, the two sources above are both empty and
  // only the binding is left. Its coordinates are a mutable address that tmux renumbers whenever a
  // pane joins or leaves the window, which resolved a live Antigravity CLI to the wrong pane or to
  // none and declared it stale_identity (task 30be52df).
  addTarget(input.binding?.tmuxPaneId)
  if (input.binding?.tmuxSessionName && typeof input.binding.tmuxPaneIndex === 'number') {
    addTarget(buildPaneCoordinateTarget(input.binding.tmuxSessionName, input.binding.tmuxWindowIndex, input.binding.tmuxPaneIndex))
  }

  if (expectedTargets.length === 0) return { expectedTargets }
  const pane = input.currentTmuxPanes.find((candidate) => {
    const paneCoordinate = typeof candidate.paneIndex === 'number'
      ? buildPaneCoordinateTarget(candidate.sessionName, candidate.windowIndex, candidate.paneIndex)
      : null
    return expectedTargets.some((target) => target === candidate.paneId || target === paneCoordinate)
  })
  return { expectedTargets, pane }
}

export function normalizePaneEvidenceText(value: string | undefined | null): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed || null
}

export function parseTmuxPaneIndex(value: string | undefined): number | null {
  const normalized = normalizePaneEvidenceText(value)
  if (!normalized) return null
  const coordinate = normalized.match(/:(?:\d+|\.)\.(\d+)$/)
  if (coordinate) return Number(coordinate[1])
  if (/^\d+$/.test(normalized)) return Number(normalized)
  return null
}

export function paneEvidenceMatchesBindingTarget(evidence: string | null | undefined, binding: TerminalBindingRecord): boolean {
  const normalized = normalizePaneEvidenceText(evidence)
  if (!normalized) return false
  const target = buildTerminalBindingWakeTarget(binding)
  if (target && normalized === target) return true
  const evidencePaneIndex = parseTmuxPaneIndex(normalized)
  return typeof binding.tmuxPaneIndex === 'number' &&
    evidencePaneIndex != null &&
    evidencePaneIndex === binding.tmuxPaneIndex
}
