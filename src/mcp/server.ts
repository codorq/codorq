import { createAsyncDrain, createDrainedClose } from '../runtime/shutdown.js'
import { MemoryLoopInputSchema } from '../core/memory-loop.js'
import { resolveStrictTransportLeadActorForRecovery } from '../core/strict-recovery-actor.js'
import { hasEvidenceOnlyRetainedCleanup, hasSharedRetainedCleanup } from '../core/retained-source.js'
import { RETENTION_ATTESTATION_REQUEST } from '../core/retention-attestation.js'
import { stripSelfAssertedPrReviewAuthorization } from '../core/pr-reviewer-authorization.js'
import type { CoreMcpRequestGuard } from './core-dispatch.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { transportFingerprint } from './transport-diagnostics.js'
import { taskActivityAttention } from './task-activity-attention.js'
import { assertNoCoreReaderMarker } from '../core/credentials/activation.js'
import type { StorageAdapter } from '../db/adapter.js'
import { createLegacyGuardedHttpTransport } from './legacy-http-transport.js'
import { classifyLegacyRequest, legacyRequestResolver, type LegacyRequestActors } from './legacy-coexistence.js'
import { PayloadTooLargeError, discardRemainingBody, readBodyWithinLimit } from '../http/body-limit.js'
import {
  CallToolRequestSchema,
  type CallToolRequest,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListPromptsRequestSchema,
  SetLevelRequestSchema,
  ErrorCode,
  McpError,
  isInitializeRequest
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  type MemoryService,
  type PanePromptCaller,
  AgentReclaimRefusedError,
  PaneIdentityConflictError,
  PrReviewStartInputSchema,
  ApprovalRequestCreateInputSchema,
  ApprovalRequestResolveInputSchema
} from '../core/service.js'
import { classifyMcpOriginSafety } from '../core/http-request-safety.js'
import { TaskUpdateConflictError, ignorePostCommitEvidenceConflictAsync } from '../core/task-update-conflict.js'
import { taskTransitionTool, transitionTask, TaskTransitionRefusal } from './task-transition.js'
import { assertMcpHandlerCoverage } from './handler-classification.js'
import {
  ReleaseError,
  ReleaseCreateInputSchema,
  ReleaseUpdateInputSchema,
  ReleaseReorderInputSchema,
  ReleaseListInputSchema,
  ReleaseGetInputSchema,
  TaskReleaseMoveInputSchema,
  RELEASE_STATES,
  RELEASE_EXECUTION_MODES,
  TASK_RELEASE_EXECUTIONS
} from '../core/releases.js'
import { CODORQ_VERSION } from '../version.js'
import { computeAttention } from '../core/attention.js'
import { stripInboxCursorPosition } from '../core/workspace-briefs.js'
import { buildApprovalOperatorLinks, servingCliEntry } from '../core/approval-operator-links.js'
import { ContextUsageSchema } from '../core/context-measurement.js'
import { loadConfig } from '../config.js'
import { AGENT_ROLES, ALLOWED_AGENTS, AllowedAgentSchema, AgentRoleSchema, roleSatisfies } from '../agents.js'
import { assertNoUnknownArguments } from './unknown-arguments.js'
import {
  CAPABILITIES_MAX_LIMIT,
  ToolProfileError,
  buildToolCatalogue,
  describeCapabilities,
  parseToolProfileQuery,
  selectProfileTools,
  type ToolCatalogue,
  type ToolProfileId
} from './tool-profiles.js'
import { describeAssignmentRefusal, readRoutingAssignmentRejection } from '../core/assignment-refusal.js'
import { releasePlannedSummaryChildrenAsync } from '../core/summary-child-release.js'
import { assertSummaryWorkflowMutationOwner } from '../core/summary-workflow.js'
import { MemoryScopeInputSchema, MemoryScopeSchema } from '../memory/scopes.js'
import { MEMORY_SENSITIVITIES } from '../memory/sensitivity.js'
import { MEMORY_POLICIES } from '../memory/policy.js'
import { TASK_STATUSES, TaskStatusSchema } from '../tasks/status.js'
import { assertAgentFamilyPolicyAuthority } from '../core/agent-family-policy.js'
import { assertOperatorHoldAuthority } from '../core/operator-holds.js'
import { PANE_BINDING_REQUIRED_ACTION } from '../core/identity-diagnostics.js'
import { isOperatorCallsignLike, operatorCallsignPrefixForFamily, shortWorkspaceName } from '../core/register-identity-helpers.js'
import { resolveTaskListId } from '../tasks/adapters.js'
import {
  appendDailyMemoryEntry,
  appendLongTermMemory,
  CuratedMemoryBudgetError,
  ensureMemoryFiles,
  listMarkdownMemoryDocs,
  readMemorySlice
} from '../memory/files.js'
import { startMemorySyncWatcher } from '../memory/watcher.js'
import { createRuntimeLogger } from '../runtime/logger.js'
import { trackMemoryToolCall } from '../runtime/memory-telemetry.js'
import { ExecutionStore } from '../execution/store.js'
import {
  resolveChannelSocketPath,
  evaluateChannelReadPressure,
  readPersistedChannelMessages,
  sendChannelPost,
  type ChannelPostInput,
  type ChannelSocketSelection
} from '../channel/socket.js'
import { validateChannelPost, resolveChannelPost } from '../channel/namespace.js'
import { deliverLargePayload, payloadCacheDir, sweepPayloadCache } from './response-budget.js'
import {
  RESPONSE_MODE_VALUES,
  ResponseModeSchema,
  deliverWithResponseMode
} from './tool-receipt.js'
import {
  compactWorkspaceBootstrapForMcp,
  summarizeWorkspaceBootstrapForMcp,
  summarizeWorkspaceMyWorkForMcp,
  describeWorkspaceMyWorkReceipt,
  compactTaskDetailForMcp,
  compactMyWorkSummaryTask,
  compactWorkspaceMyWorkForMcp,
  boundWorkspaceMyWorkFullForMcp,
  compactMyWorkTask,
  compactTaskExecution,
  compactMyWorkFinding,
  compactMyWorkQa,
  compactChannelAttention,
  stripEmptyMcpFields,
  compactWorkspaceIdentity,
  compactAgentIdentity,
  compactBootstrapTask,
  compactTaskListItem,
  capTaskDetailArraysForMcp,
  buildTaskUpdateReceiptForMcp,
  buildCheckpointReceiptForMcp
} from './payload-compaction.js'
export { compactTaskDetailForMcp, compactWorkspaceMyWorkForMcp, compactTaskListItem, capTaskDetailArraysForMcp }
export { buildTaskUpdateReceiptForMcp, buildCheckpointReceiptForMcp }
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureAgentWorktree, hasImplementationRole } from '../git-worktree.js'
import {
  buildAttachRequestFromIds,
  buildTerminalHostDescriptor,
  planSessionAttachFromIds
} from '../execution/session-terminal-adapter.js'
import { executeAttachPlan } from '../execution/terminal-launcher.js'
import { WezTermAttachProvider } from '../execution/terminal-provider.js'
import {
  applySessionDisplayOptions,
  buildPaneTarget,
  formatPaneTitle,
  setPaneTitle,
  setPaneTitleById
} from '../terminal/tmux-orchestrator.js'
import { setWezTermTitles, verifyWezTermPaneForTmux } from '../terminal/wezterm-controller.js'

type PaneTitleSyncTmux = {
  applySessionDisplayOptions?: typeof applySessionDisplayOptions
  setPaneTitleById?: typeof setPaneTitleById
  setPaneTitle?: typeof setPaneTitle
  setWezTermTitles?: typeof setWezTermTitles
  verifyWezTermPaneForTmux?: typeof verifyWezTermPaneForTmux
}

export async function syncAgentPaneTitle(
  agent: {
    id: string
    workspaceId: string
    family?: string
    displayName?: string
    roles?: string[]
    model?: string
    metadata?: Record<string, unknown>
    sessionId?: string
    status?: string
  },
  sessionService: MemoryService,
  tmux: PaneTitleSyncTmux = {},
  otherActiveDisplayNames?: string[]
) {
  try {
    const setPaneTitleByIdImpl = tmux.setPaneTitleById ?? setPaneTitleById
    const setWezTermTitlesImpl = tmux.setWezTermTitles ?? setWezTermTitles
    const verifyWezTermPaneForTmuxImpl = tmux.verifyWezTermPaneForTmux ?? verifyWezTermPaneForTmux
    const applySessionDisplayOptionsImpl = tmux.applySessionDisplayOptions
      ?? (!tmux.setPaneTitleById && !tmux.setPaneTitle ? applySessionDisplayOptions : undefined)

    const refreshedAgent = await sessionService.getAgentInstanceByIdAsync(agent.id)
    const activeAgent = refreshedAgent || agent
    const peerDisplayNames = otherActiveDisplayNames
      ?? await resolveWorkspacePeerDisplayNames(activeAgent, sessionService)

    const workHint = await resolvePaneTitleWorkHint(activeAgent, sessionService)
    const session = activeAgent.sessionId
      ? await sessionService.getRuntimeSessionByIdAsync(activeAgent.sessionId)
      : null
    // Lead the pane title with the session's stable tmux pane id (e.g. %481) when
    // known, so the operator can correlate the pane without the volatile layout index.
    const stablePaneId = readText(session?.primaryPaneId)
    const title = formatPaneTitle({
      paneId: stablePaneId,
      displayName: resolveSyncPaneDisplayName(activeAgent, peerDisplayNames),
      roles: activeAgent.roles,
      model: activeAgent.model || readText(activeAgent.metadata?.model) || session?.model,
      effortLevel: readText(activeAgent.metadata?.effortLevel) || readText(activeAgent.metadata?.effort) || session?.effortLevel || session?.effort,
      state: workHint.state,
      taskTitle: workHint.taskTitle
    })
    if (!title) return

    const binding = await resolveSyncPaneBinding(sessionService, activeAgent.id, activeAgent.workspaceId, session?.sessionId)
    if (binding?.status && binding.status !== 'live') return
    const sessionWorkspaceMatches = !session || !session.workspaceId || session.workspaceId === activeAgent.workspaceId
    if (!sessionWorkspaceMatches || typeof sessionService.resolveOwnedPaneTitleTargetAsync !== 'function') return
    const target = await sessionService.resolveOwnedPaneTitleTargetAsync({
      agentId: activeAgent.id,
      workspaceId: activeAgent.workspaceId,
      tmuxPaneId: readText(binding?.tmuxPaneId) || stablePaneId,
      tmuxSessionName: binding?.tmuxSessionName,
      tmuxWindowIndex: binding?.tmuxWindowIndex,
      tmuxPaneIndex: binding?.tmuxPaneIndex
    })
    if (!target) return
    try {
      const displaySession = binding?.tmuxSessionName || session?.tmuxSessionName
      if (displaySession && !isGenericTerminalSessionName(displaySession)) applySessionDisplayOptionsImpl?.(displaySession)
    } catch {
      // Display repair is best-effort after positive ownership validation.
    }
    setPaneTitleByIdImpl(target, title)
    if (typeof sessionService.updateTerminalBindingPaneTitle === 'function') {
      await sessionService.updateTerminalBindingPaneTitle(activeAgent.id, activeAgent.workspaceId, title)
    }
    // A replacement agent can inherit a physical WezTerm window that was opened for a
    // different workspace. The terminal binding's weztermWindowId is the pane id returned
    // by `wezterm cli spawn`, but may be stale. Independently prove its live tty hosts
    // the already-owned tmux pane before either outer title write.
    if (binding?.weztermWindowId) {
      try {
        if (!verifyWezTermPaneForTmuxImpl(binding.weztermWindowId, target)) return
        const workspace = await sessionService.getWorkspaceByIdAsync(activeAgent.workspaceId)
        setWezTermTitlesImpl(binding.weztermWindowId, workspace?.title || activeAgent.workspaceId)
      } catch {
        // A missing or closed WezTerm window must never make session registration fail.
      }
    }
  } catch (err) {
    // top level ignore for safety
  }
}

/**
 * Task 308d658a: a caller supplying primaryPaneId at agent_register must be able to tell whether
 * the stored binding actually ended up there, instead of discovering drift later from a
 * misdelivered wake reported as "target busy" (AC1/AC2). Independent of whatever
 * ensureTerminalBindingFromPaneEvidenceAsync did internally, since that call can legitimately
 * leave a stale binding untouched when the live tmux lookup itself fails.
 */
export async function verifyRegisteredPaneBinding(
  agentId: string,
  workspaceId: string,
  primaryPaneId: string,
  sessionService: Pick<MemoryService, 'getTerminalBinding' | 'resolveTmuxPaneByIdAsync'>,
  runtimeLogger?: { warn: (scope: string, event: string, data?: Record<string, unknown>) => void }
): Promise<{
  boundPane?: { tmuxSessionName?: string; tmuxWindowIndex?: number; tmuxPaneIndex?: number }
  paneBindingWarning?: string
}> {
  const finalBinding = await sessionService.getTerminalBinding(agentId, workspaceId)
  const boundPane = finalBinding && finalBinding.status === 'live'
    ? {
        tmuxSessionName: finalBinding.tmuxSessionName,
        tmuxWindowIndex: finalBinding.tmuxWindowIndex,
        tmuxPaneIndex: finalBinding.tmuxPaneIndex
      }
    : undefined
  const currentPane = await sessionService.resolveTmuxPaneByIdAsync(primaryPaneId)
  if (currentPane) {
    const matches = Boolean(
      finalBinding &&
      finalBinding.status === 'live' &&
      finalBinding.tmuxSessionName === currentPane.tmuxSessionName &&
      (finalBinding.tmuxWindowIndex ?? null) === (currentPane.tmuxWindowIndex ?? null) &&
      finalBinding.tmuxPaneIndex === currentPane.tmuxPaneIndex
    )
    if (matches) return { boundPane }
    // A binding row that exists but is not live is not the same failure as no binding at all, and
    // reporting both as "missing" sent agents into a retry loop against a row that was already
    // there (task 10947f8a). Name the state the row is actually in.
    const storedDescription = boundPane
      ? `${boundPane.tmuxSessionName}:${boundPane.tmuxWindowIndex ?? 0}.${boundPane.tmuxPaneIndex}`
      : finalBinding
        ? `${finalBinding.tmuxSessionName ?? 'unknown'}:${finalBinding.tmuxWindowIndex ?? 0}.${finalBinding.tmuxPaneIndex} and not live (${finalBinding.status})`
        : 'missing'
    const paneBindingWarning =
      `Supplied primaryPaneId ${primaryPaneId} resolves to ${currentPane.tmuxSessionName}:${currentPane.tmuxWindowIndex ?? 0}.${currentPane.tmuxPaneIndex}, ` +
      `but the stored binding is ${storedDescription}` +
      '. Retry agent_register, or pass tmuxSessionName/tmuxWindowIndex/tmuxPaneIndex explicitly.'
    runtimeLogger?.warn('mcp', 'agent-register-pane-binding-drift', {
      agentId,
      workspaceId,
      primaryPaneId,
      resolvedPane: currentPane,
      boundPane
    })
    return { boundPane, paneBindingWarning }
  }
  if (boundPane) return { boundPane }
  // Live lookup failed and there is still no bound pane at all: cannot verify anything, and
  // returning a bare ok:true here is exactly the silent-success defect this task exists to close.
  return {
    paneBindingWarning:
      `Supplied primaryPaneId ${primaryPaneId} could not be resolved against live tmux, and no terminal binding exists for this agent. ` +
      'Pane evidence is unverified; retry agent_register once tmux is reachable, or pass tmuxSessionName/tmuxWindowIndex/tmuxPaneIndex explicitly.'
  }
}

export async function syncTaskUpdatePaneTitles(
  actorAgentId: string | undefined,
  assignedAgentId: string | undefined,
  sessionService: MemoryService,
  tmux: PaneTitleSyncTmux = {}
) {
  const agentIds = Array.from(new Set([actorAgentId, assignedAgentId].filter((id): id is string => !!id)))
  if (agentIds.length === 0) return

  const agents: any[] = []
  let workspaceId = ''

  for (const id of agentIds) {
    const a = await sessionService.getAgentInstanceByIdAsync(id)
    if (a) {
      agents.push(a)
      if (!workspaceId) workspaceId = a.workspaceId
    }
  }

  const workspaceAgents = workspaceId
    ? await sessionService.listActiveAgentInstancesAsync(workspaceId)
    : []

  for (const agent of agents) {
    const peers = workspaceAgents
      .filter(a => a.id !== agent.id && a.status === 'active')
      .map(a => resolveSyncPaneDisplayName(a))
    await syncAgentPaneTitle(agent, sessionService, tmux, peers)
  }
}
export async function syncWorkspacePaneTitles(
  workspaceId: string,
  sessionService: MemoryService,
  tmux: PaneTitleSyncTmux = {}
) {
  const agents = (await sessionService.listActiveAgentInstancesAsync(workspaceId))
    .filter(agent => agent.status === 'active' || agent.status === 'idle')

  for (const agent of agents) {
    const peers = agents
      .filter(a => a.status === 'active' && a.id !== agent.id)
      .map(a => resolveSyncPaneDisplayName(a))
    await syncAgentPaneTitle(agent, sessionService, tmux, peers)
  }
}

export async function syncRuntimeSessionPaneTitle(
  session: {
    agentId?: string | null
  } | null | undefined,
  sessionService: MemoryService,
  tmux: PaneTitleSyncTmux = {}
) {
  const agentId = readText(session?.agentId)
  if (!agentId) return
  const agent = await sessionService.getAgentInstanceByIdAsync(agentId)
  if (!agent) return
  await syncAgentPaneTitle(agent, sessionService, tmux)
}

async function resolveWorkspacePeerDisplayNames(
  agent: {
    id: string
    workspaceId: string
  },
  sessionService: MemoryService
): Promise<string[]> {
  try {
    return (await sessionService.listActiveAgentInstancesAsync(agent.workspaceId, { includeHistoricalRoster: true }))
      .filter(peer => peer.id !== agent.id && peer.status === 'active')
      .map(peer => resolveSyncPaneDisplayName(peer))
  } catch {
    return []
  }
}

export function resolveSyncPaneDisplayName(
  agent: {
    id: string
    workspaceId?: string
    displayName?: string
    family?: string
    roles?: string[]
    metadata?: Record<string, unknown>
  },
  otherActiveDisplayNames?: string[]
): string {
  const rawExplicit = readText(agent.displayName)
  // Reject a <callsign>.<n> shaped displayName: that shape is only ever produced by the collision
  // fallback below, never earned, so seeing one back on `agent.displayName` means a stale pane
  // title (or other leaked snapshot) is being replayed in as if it were this agent's own identity
  // (task 3b1f0317).
  const explicitDisplayName = rawExplicit && /\.[0-9a-f]{1,4}$/i.test(rawExplicit) ? undefined : rawExplicit
  let resolved: string | undefined

  if (explicitDisplayName && !isGenericDisplayName(explicitDisplayName, readText(agent.family))) {
    resolved = explicitDisplayName
  } else {
    const explicitCallsign = readText(agent.metadata?.operatorCallsign)
    if (explicitCallsign) {
      resolved = explicitCallsign
    } else {
      const logicalDisplayName = readText(agent.metadata?.logicalDisplayName)
        || readText(agent.metadata?.operatorLabel)
      if (logicalDisplayName) {
        resolved = convertDisplayOrdinalToSlot(logicalDisplayName)
      } else if (!rawExplicit) {
        resolved = readText(agent.id) || 'agent'
      } else {
        const fallbackFamily = readText(agent.family) || extractFamilyFromAgentId(agent.id)
        const fallbackOrdinal = extractNumericSuffix(agent.id)
        const fallbackSlot = numericSuffixToSlot(fallbackOrdinal)
        if (fallbackFamily && fallbackSlot) resolved = `${fallbackFamily}-${fallbackSlot}`
        else if (fallbackFamily && fallbackOrdinal) resolved = `${fallbackFamily}-${fallbackOrdinal}`
        else if (fallbackFamily) resolved = fallbackFamily
        else resolved = readText(agent.id) || 'agent'
      }
    }
  }

  const wasRejected = rawExplicit && !explicitDisplayName
  const collisionDetected = !!(resolved && otherActiveDisplayNames?.includes(resolved))
  const composeFallback = (): string => {
    // Never compose <resolved>.<suffix> — resolved can already be another agent's inherited
    // label. Fall back to a deterministic <family>-<workspace>-<shortid> instead.
    const shortId = agent.id.split('-').pop()?.slice(0, 4) || agent.id.slice(0, 4)
    const fallbackFamily = readText(agent.family) || extractFamilyFromAgentId(agent.id) || 'ag'
    const familyPrefix = operatorCallsignPrefixForFamily(fallbackFamily)
    const fallbackWs = agent.workspaceId ? shortWorkspaceName(agent.workspaceId) : 'ws'
    return `${familyPrefix}-${fallbackWs}-${shortId}`
  }

  // A genuine collision must never keep `resolved` — it already belongs to another live agent.
  if (collisionDetected) return composeFallback()

  // A rejected *explicit* label does not discredit `resolved`: the else-branch above may have
  // already resolved the agent's own uncontested callsign from its metadata (operatorCallsign /
  // logicalDisplayName) one step before the explicit label was rejected. Only fall back to the
  // synthetic id-derived label when there is no such genuinely callsign-shaped identity to use —
  // preferring the synthetic label over an agent's own real callsign trades a correct name for a
  // manufactured one (finding f95d7832).
  if (wasRejected) {
    if (resolved && isOperatorCallsignLike(resolved)) return resolved
    return composeFallback()
  }

  return resolved || 'agent'
}

async function resolveSyncPaneBinding(
  sessionService: MemoryService,
  agentId: string,
  workspaceId: string,
  sessionId?: string
) {
  const directBinding = await sessionService.getTerminalBinding(agentId, workspaceId)
  const directBindingHasTmuxTarget = hasTmuxPaneTarget(directBinding)
  if (typeof sessionService.listTerminalBindings !== 'function') {
    return directBinding
  }
  const workspaceBindings = await sessionService.listTerminalBindings(workspaceId)
  if (directBindingHasTmuxTarget && directBinding?.status === 'live') {
    const newerSamePaneBinding = workspaceBindings.find((binding) =>
      binding.agentId !== agentId &&
      binding.status === 'live' &&
      sameTmuxPane(binding, directBinding) &&
      isNewerBinding(binding, directBinding)
    )
    if (newerSamePaneBinding) return null
  }
  if (!sessionId) {
    return directBinding
  }
  const reboundBinding = workspaceBindings
    .find((binding) =>
      binding.sessionId === sessionId
      && binding.status === 'live'
      && binding.tmuxSessionName
      && typeof binding.tmuxPaneIndex === 'number'
    )
  if (directBinding?.sessionId === sessionId) {
    return directBinding
  }
  if (
    reboundBinding
    && (!directBindingHasTmuxTarget || directBinding?.status !== 'live')
  ) {
    return reboundBinding
  }
  if (directBindingHasTmuxTarget && directBinding?.status === 'live') {
    return null
  }
  return directBinding
}

function hasTmuxPaneTarget(
  binding: Awaited<ReturnType<MemoryService['getTerminalBinding']>> | null
): boolean {
  return Boolean(binding?.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number')
}

function sameTmuxPane(
  a: { tmuxSessionName?: string; tmuxWindowIndex?: number; tmuxPaneIndex?: number },
  b: { tmuxSessionName?: string; tmuxWindowIndex?: number; tmuxPaneIndex?: number }
): boolean {
  return Boolean(
    a.tmuxSessionName &&
    b.tmuxSessionName &&
    a.tmuxSessionName === b.tmuxSessionName &&
    (a.tmuxWindowIndex ?? 0) === (b.tmuxWindowIndex ?? 0) &&
    typeof a.tmuxPaneIndex === 'number' &&
    a.tmuxPaneIndex === b.tmuxPaneIndex
  )
}

function isNewerBinding(
  candidate: { updatedAt?: string; createdAt?: string },
  current: { updatedAt?: string; createdAt?: string }
): boolean {
  const candidateTime = Date.parse(candidate.updatedAt || candidate.createdAt || '')
  const currentTime = Date.parse(current.updatedAt || current.createdAt || '')
  if (!Number.isFinite(candidateTime)) return false
  if (!Number.isFinite(currentTime)) return true
  return candidateTime > currentTime
}

// A tmux session's NAME must never decide workspace membership: one session hosts panes of
// several workspaces and one workspace spans several sessions. The former allowlist here
// (workspace-derived names plus a hardcoded codorq-runtime -> 'codorq' special case) silently
// stripped the reported session name and gated title sync off for every workspace without an
// exception (task c3bb4df5). 'default' is not a session name at all but the no-real-tmux-session
// sentinel, which is the one value still filtered.
function isGenericTerminalSessionName(value: string | undefined): boolean {
  const normalized = readText(value)?.toLowerCase()
  return normalized === 'default'
}

function extractFamilyFromAgentId(agentId: string): string | null {
  const id = readText(agentId)
  if (!id) return null
  return id.split('-')[0] || null
}

function extractNumericSuffix(agentId: string): string | null {
  const tail = readText(agentId)?.split('-').pop()
  return tail && /^\d+$/.test(tail) ? tail : null
}

function numericSuffixToSlot(value: string | null | undefined): string | null {
  if (!value) return null
  const numeric = Number(value)
  if (!Number.isInteger(numeric) || numeric < 1) return null
  const slots = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota']
  return slots[numeric - 1] || null
}

function convertDisplayOrdinalToSlot(value: string): string {
  return value.replace(/-(\d+)$/, (_match, ordinal) => {
    const slot = numericSuffixToSlot(ordinal)
    return slot ? `-${slot}` : `-${ordinal}`
  })
}

function isGenericDisplayName(value: string, familyHint?: string): boolean {
  if (!value.trim()) return true
  if (value.length <= 2) return true
  const normalized = value.trim()
  const lower = normalized.toLowerCase()
  if (['codorq', 'codex', 'claude', 'antigravity', 'opencode', 'human', 'system', 'agent'].includes(lower)) return true
  if (familyHint && lower === familyHint.toLowerCase()) return true
  if (/^[0-9a-f]{8,}$/i.test(lower)) return true
  if (/^[0-9a-f]{8,}(?:-[0-9a-f]{1,})?$/i.test(lower)) return true
  if (/^(ready|loading|starting|initializing|bootstrap)\b/i.test(lower)) return true
  return false
}

async function resolvePaneTitleWorkHint(
  agent: {
    id: string
    workspaceId: string
    metadata?: Record<string, unknown>
    status?: string
  },
  sessionService: MemoryService
): Promise<{ state?: string; taskTitle?: string }> {
  if (agent.status === 'expired' || agent.status === 'transport_dead') {
    return { state: agent.status }
  }
  const metadataState = readText(agent.metadata?.activityState)
  const fallbackState = isPaneTitleLiveState(agent.status) && isTerminalOnlyState(metadataState)
    ? 'idle'
    : metadataState || 'idle'
  try {
    const myWork = await sessionService.workspaceMyWork(agent.workspaceId, agent.id, 5, { detail: 'compact', callerVerified: false })
    if (!myWork?.ok) return { state: fallbackState }

    const activeTask = pickPaneTitleTask(myWork.myInProgress)
    if (activeTask.taskTitle) return activeTask

    const assignedTask = pickPaneTitleTask(myWork.assignedToMe)
    if (assignedTask.taskTitle) return assignedTask

    return { state: fallbackState }
  } catch {
    return { state: fallbackState }
  }
}

function isPaneTitleLiveState(value: string | undefined): boolean {
  return value === 'active' || value === 'idle'
}

function isTerminalOnlyState(value: string | undefined): boolean {
  return value === 'expired' || value === 'transport_dead' || value === 'dead'
}

function pickPaneTitleTask(items: unknown): { state?: string; taskTitle?: string } {
  if (!Array.isArray(items)) return {}
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const taskTitle = readText((item as Record<string, unknown>).title)
    if (!taskTitle) continue
    const state = readText((item as Record<string, unknown>).status) || 'active'
    return { state, taskTitle }
  }
  return {}
}

import {
  normalizeAnalysisStatus,
  normalizePlanStatus,
  normalizeReviewStatus,
  normalizeWorkflowPhase,
  normalizeWorkflowType,
  writeWorkflowState,
  type SummaryWorkflowState,
  type WorkflowRosterEntry
} from '../shared-workflow-state.js'
import { inferWorkspaceIdFromTopic, liveEventBus } from '../core/event-bus.js'
import { CheckpointInputSchema } from '../core/session-records.js'
import { hasStructuredCheckpointFields, checkpointMatchesInput } from '../core/agent-checkpoint.js'
import type { AgentInstanceRecord } from '../core/agents-service.js'
import { startSessionOrRetireFreshRegistration } from '../core/registration-refusal.js'

function isDatabaseLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.toLowerCase().includes('database is locked')
}

function isExpectedToolContractError(error: unknown): boolean {
  if (error instanceof TaskUpdateConflictError) return true
  if (error instanceof ReleaseError) return true
  if (error instanceof z.ZodError) return true
  const message = error instanceof Error ? error.message : String(error)
  const normalized = message.toLowerCase()
  return [
    'invalid task status transition:',
    'task cannot move to ready',
    'task list mismatch:',
    'assigned agent ',
    'does not satisfy requiredroles',
    'agent is not active in workspace:',
    'no workflow state found for summary task'
  ].some((pattern) => normalized.includes(pattern))
}

function safeRuntimeLog(
  runtimeLogger: ReturnType<typeof createRuntimeLogger> | undefined,
  level: 'warn' | 'error',
  component: string,
  event: string,
  data?: Record<string, unknown>,
  message?: string
): void {
  try {
    runtimeLogger?.[level](component, event, data, message)
  } catch {
    // Logging must never replace the MCP tool-result error envelope.
  }
}

async function retryLockedOperation<T>(
  label: string,
  workspaceId: string | undefined,
  run: () => T,
  runtimeLogger?: ReturnType<typeof createRuntimeLogger>
): Promise<T> {
  const delaysMs = [150, 400, 1000]
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (!isDatabaseLockedError(error)) throw error
      const context = {
        tool: label,
        workspaceId,
        attempt: attempt + 1,
        hotspot: 'sqlite_lock',
        error: error instanceof Error ? error.message : String(error)
      }
      if (attempt >= delaysMs.length) {
        runtimeLogger?.error(
          'mcp',
          'tool-contention',
          context,
          'SQLite lock persisted after retries.'
        )
        throw error
      }
      runtimeLogger?.warn(
        'mcp',
        'tool-retry',
        { ...context, delayMs: delaysMs[attempt] },
        'Retrying tool after SQLite lock.'
      )
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]))
    }
  }
}

const MemorySourceRefSchema = z.object({
  kind: z.string().min(1),
  id: z.string().min(1).optional(),
  path: z.string().min(1).optional(),
  line: z.number().int().positive().optional()
})

const MemoryDocConfidenceSchema = z.enum(['low', 'medium', 'high'])

// capture_checkpoint validates with the runtime's own schema. A local copy used to live here and
// silently diverged: it rejected the advertised trigger 'operator' and, being a plain z.object,
// stripped every structured continuation field (activeTaskId/status/touchedFiles/openQuestions)
// before the service ever saw them, so the per-agent compact-resume row could never be written
// from a normal tool call (task 7d7a55e6).
// `detail` shapes only the MCP response and is deliberately NOT part of the persistence input.
// A lifecycle acknowledgement rides the checkpoint call itself, so the checkpoint that authorizes a
// compact or clear is exactly the one this call wrote (task ecf52da7).
const CheckpointLifecycleAckSchema = z.object({
  contextLifecycleCycleId: z.string().uuid().optional(),
  contextLifecycleAction: z.enum(['compact', 'clear']).optional()
})

const ContextDirectiveProtocolSchema = z.discriminatedUnion('operation', [
  z.object({ workspaceId: z.string().min(1), operation: z.literal('offer') }).strict(),
  z.object({ workspaceId: z.string().min(1), operation: z.literal('ack'),
    challenge: z.string().regex(/^[a-f0-9]{36}$/), contractDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ workspaceId: z.string().min(1), operation: z.literal('read'),
    selector: z.string().regex(/^[A-Za-z0-9_-]{8}$/), action: z.enum(['compact', 'clear']) }).strict()
])

const ContextLifecycleResolveSchema = z.object({
  workspaceId: z.string().min(1),
  cycleId: z.string().uuid(),
  resolution: z.enum(['retry', 'retire', 'complete']),
  actorAgentId: z.string().min(1).optional()
})

const CheckpointResponseShapeSchema = z.object({
  detail: z.enum(['compact', 'full']).optional()
})

const IdentityAdoptSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  proof: z.string().min(1)
})

const SaveMemorySchema = z.object({
  sessionId: z.string().min(1),
  agent: AllowedAgentSchema,
  projectPath: z.string().optional(),
  title: z.string().optional(),
  sensitivity: z.enum(MEMORY_SENSITIVITIES).optional(),
  role: z.string().optional(),
  content: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
})

const SearchMemorySchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().positive().max(50).optional(),
  days: z.number().int().positive().optional(),
  agent: AllowedAgentSchema.optional(),
  namespace: z.string().min(1).optional(),
  projectPath: z.string().optional(),
  scope: MemoryScopeInputSchema.optional(),
  memoryType: z.string().min(1).optional(),
  topic: z.string().min(1).optional(),
  policy: z.enum(MEMORY_POLICIES).optional(),
  sensitivity: z.enum(MEMORY_SENSITIVITIES).optional(),
  includeArchived: z.boolean().optional(),
  excludeDistill: z.boolean().optional(),
  preferNonDistill: z.boolean().optional(),
  excludeDream: z.boolean().optional(),
  preferNonDream: z.boolean().optional()
})

const GetContextSchema = z.object({
  sessionId: z.string().min(1),
  limit: z.number().int().positive().max(200).optional()
})

const SaveLessonSchema = z.object({
  sessionId: z.string().optional(),
  agent: AllowedAgentSchema.optional(),
  projectPath: z.string().optional(),
  category: z.string().min(1),
  title: z.string().min(1),
  insight: z.string().min(1),
  confidence: z.number().min(0).max(1, { message: 'confidence must be 0.0–1.0' }).optional(),
  importance: z.number().int().min(0).max(3, { message: 'importance must be an integer 0–3 (0=low, 1=medium, 2=high, 3=critical)' }).optional(),
  sensitivity: z.enum(MEMORY_SENSITIVITIES).optional(),
  supersedesId: z.string().optional(),
  memoryType: z.string().min(1).optional(),
  topic: z.string().min(1).optional(),
  sourceRef: MemorySourceRefSchema.optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional()
})

const ForgetSchema = z.object({
  sessionId: z.string().min(1)
})

const WorkspaceIdleReportSchema = z.object({
  workspaceId: z.string().min(1),
  namespace: z.string().optional()
})

const MemoryGetSchema = z.object({
  path: z.string().optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional()
})

const MemoryFlushSchema = z.object({
  note: z.string().min(1),
  scope: MemoryScopeInputSchema.optional(),
  agent: AllowedAgentSchema.optional(),
  sessionId: z.string().optional(),
  projectPath: z.string().optional(),
  tags: z.array(z.string()).optional(),
  importance: z.number().int().min(0).max(3, { message: 'importance must be an integer 0–3 (0=low, 1=medium, 2=high, 3=critical)' }).optional(),
  sensitivity: z.enum(MEMORY_SENSITIVITIES).optional(),
  supersedes: z.string().optional(),
  key: z.string().optional(),
  type: z.string().optional(),
  memoryType: z.string().min(1).optional(),
  topic: z.string().min(1).optional(),
  sourceRef: MemorySourceRefSchema.optional(),
  confidence: MemoryDocConfidenceSchema.optional(),
  longTermTitle: z.string().optional(),
  longTermContent: z.string().optional()
})

const MemoryPostStatusSchema = z.object({
  status: z.string().min(1),
  projectPath: z.string().optional(),
  workspaceId: z.string().optional(),
  agent: AllowedAgentSchema,
  sessionId: z.string().optional(),
  tags: z.array(z.string()).optional(),
  topic: z.string().min(1).optional(),
  sourceRef: MemorySourceRefSchema.optional(),
  confidence: MemoryDocConfidenceSchema.optional()
})

const MemoryUpsertSchema = z.object({
  key: z.string().min(1),
  value: z.string().min(1),
  scope: MemoryScopeInputSchema.optional(),
  agent: AllowedAgentSchema.optional(),
  sessionId: z.string().optional(),
  projectPath: z.string().optional(),
  sensitivity: z.enum(MEMORY_SENSITIVITIES).optional(),
  importance: z.number().int().min(0).max(3, { message: 'importance must be an integer 0–3 (0=low, 1=medium, 2=high, 3=critical)' }).optional(),
  memoryType: z.string().min(1).optional(),
  topic: z.string().min(1).optional(),
  sourceRef: MemorySourceRefSchema.optional(),
  confidence: MemoryDocConfidenceSchema.optional(),
  curated: z.boolean().optional()
})

export async function resolveMemoryProjectPath(
  service: MemoryService,
  input: {
    projectPath?: string
    sessionId?: string
    workspaceId?: string
    sourceRef?: { kind: string; id?: string }
  }
): Promise<string | undefined> {
  const explicit = input.projectPath?.trim()
  if (explicit) return explicit

  const sessionId = input.sessionId?.trim()
  if (sessionId) {
    const session = await service.getSessionByIdAsync(sessionId)
    if (session?.projectPath) return session.projectPath
  }

  const workspaceId = input.workspaceId?.trim()
  if (workspaceId) {
    const workspace = await service.getWorkspaceByIdAsync(workspaceId)
    const resolved = workspace?.primaryPath || workspace?.paths?.[0]
    if (resolved) return resolved
  }

  if (input.sourceRef?.kind === 'workspace' && input.sourceRef.id) {
    const workspace = await service.getWorkspaceByIdAsync(input.sourceRef.id)
    return workspace?.primaryPath || workspace?.paths[0]
  }

  return undefined
}

const MemoryCandidateTargetSchema = z.object({
  scope: z.enum(['global', 'workspace']),
  projectPath: z.string().optional(),
  key: z.string().optional(),
  value: z.string().optional(),
  topic: z.string().optional()
})

const MemoryCandidateCreateSchema = z.object({
  id: z.string().optional(),
  source: z.enum(['session_end', 'pre_compact', 'manual_clear', 'context_overflow', 'distill', 'dream', 'operator', 'stale_recovery']).default('operator'),
  sourceSessionId: z.string().optional(),
  agentFamily: AllowedAgentSchema.optional(),
  agentId: z.string().optional(),
  workspaceId: z.string().optional(),
  taskId: z.string().optional(),
  scope: z.string().min(1),
  candidateType: z.string().min(1),
  confidence: z.number().min(0).max(1).optional(),
  summary: z.string().min(1),
  evidenceRefs: z.array(z.string()).optional(),
  recommendedTransition: z.enum(['accept', 'reject', 'supersede', 'expire']).optional(),
  supersedesCandidateId: z.string().optional(),
  supersedesMemoryRef: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  curatedTarget: MemoryCandidateTargetSchema.optional(),
  distillRunId: z.string().optional(),
  dreamRunId: z.string().optional(),
  generation: z.number().int().min(0).optional(),
  appliedMemoryRefs: z.array(z.string()).optional()
})

const MemoryCandidateListSchema = z.object({
  workspaceId: z.string().optional(),
  status: z.enum(['candidate', 'accepted', 'rejected', 'superseded', 'expired']).optional(),
  distillRunId: z.string().optional(),
  dreamRunId: z.string().optional()
})

const MemoryCandidateGetSchema = z.object({
  id: z.string().min(1)
})

const MemoryCandidateUpdateSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['candidate', 'accepted', 'rejected', 'superseded', 'expired']).optional(),
  decidedBy: z.string().optional(),
  summary: z.string().min(1).optional(),
  metadata: z.record(z.unknown()).optional(),
  curatedTarget: MemoryCandidateTargetSchema.optional()
})

const TaskListResolveSchema = z.object({
  listId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  agent: AllowedAgentSchema.optional(),
  namespace: z.string().min(1).optional(),
  projectPath: z.string().optional(),
  sessionId: z.string().optional()
})

const TaskListUpsertSchema = TaskListResolveSchema.extend({
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional()
})

const TaskCreateSchema = TaskListResolveSchema.extend({
  title: z.string().min(1),
  description: z.string().optional(),
  status: TaskStatusSchema.optional(),
  priority: z.number().int().min(0).max(4).optional(),
  complexity: z.number().int().min(0).max(5).optional(),
  ownerAgent: AllowedAgentSchema.optional(),
  actorAgentId: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  acceptanceCriteria: z.union([z.string(), z.array(z.string())]).optional(),
  testPlan: z.union([z.string(), z.array(z.string())]).optional(),
  releaseId: z.string().min(1).nullable().optional(),
  releaseExecution: z.enum(TASK_RELEASE_EXECUTIONS).nullable().optional(),
  metadata: z.record(z.unknown()).optional()
})

const TaskUpdateSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  status: TaskStatusSchema.optional(),
  priority: z.number().int().min(0).max(4).optional(),
  complexity: z.number().int().min(0).max(5).optional(),
  ownerAgent: AllowedAgentSchema.optional(),
  agent: AllowedAgentSchema.optional(),
  actorAgentId: z.string().min(1).optional(),
  assignedAgentId: z.string().min(1).nullable().optional(),
  external_key: z.string().min(1).nullable().optional(),
  tags: z.array(z.string()).optional(),
  acceptanceCriteria: z.union([z.string(), z.array(z.string())]).optional(),
  testPlan: z.union([z.string(), z.array(z.string())]).optional(),
  releaseExecution: z.enum(TASK_RELEASE_EXECUTIONS).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
  detail: z.enum(['compact', 'full']).optional(),
  assignmentRecovery: z.union([
    z.boolean(),
    z.object({
      enabled: z.boolean().optional(),
      replacementAgentId: z.string().min(1).optional(),
      reason: z.string().min(1).optional()
    })
  ]).optional()
})

const TaskAdministrativeParkingSchema = z.object({
  taskId: z.string().min(1),
  workspaceId: z.string().min(1),
  expectedVersion: z.string().min(1),
  action: z.enum(['park', 'unpark'])
})

const HeldQaClaimReleaseSchema = z.object({
  taskId: z.string().min(1),
  workspaceId: z.string().min(1),
  expectedVersion: z.string().min(1),
  reason: z.string().trim().min(1).max(1000)
})

const TaskRecoverSourceWorktreeSchema = z.object({
  taskId: z.string().min(1),
  workspaceId: z.string().min(1),
  expectedVersion: z.string().min(1),
  reason: z.string().trim().min(1).max(1000),
  actorAgentId: z.string().min(1).optional(),
  allowStandaloneClone: z.boolean().optional()
})

// Derived from the schemas rather than restated, so a new parameter is accepted the moment it is
// declared and an argument can never be silently stripped because two lists drifted apart.
export const TASK_CREATE_ARGUMENT_KEYS = Object.keys(TaskCreateSchema.shape)
export const TASK_UPDATE_ARGUMENT_KEYS = Object.keys(TaskUpdateSchema.shape)

const TaskDependencySchema = z.object({
  taskId: z.string().min(1),
  dependsOnTaskId: z.string().min(1),
  depType: z.string().optional(),
  agent: AllowedAgentSchema.optional(),
  actorAgentId: z.string().min(1).optional()
})

const TaskGetSchema = z.object({
  taskId: z.string().min(1),
  detail: z.enum(['compact', 'full']).optional(),
  includeFullArrays: z.boolean().optional(),
  includeHistory: z.boolean().optional(),
  historyLimit: z.number().int().min(1).max(200).optional()
})

const ChannelPostSchema = z.object({
  topic: z.string().min(1),
  message: z.string().min(1),
  sender: z.string().optional(),
  workspaceId: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
})

const ChannelReadSchema = z.object({
  workspaceId: z.string().min(1),
  topic: z.string().min(1).optional(),
  limit: z.number().int().positive().max(200).optional(),
  before: z.string().refine((value) => Number.isFinite(Date.parse(value)), 'before must be an ISO timestamp').optional(),
  cursor: z.string().min(1).optional()
}).refine((input) => !(input.before && input.cursor), {
  message: 'Use either before or cursor, not both.'
})

const TaskReadySchema = TaskListResolveSchema.extend({
  limit: z.number().int().positive().max(200).optional()
})

const TaskGraphSchema = TaskListResolveSchema.extend({
  eventsLimit: z.number().int().positive().max(500).optional(),
  mode: z.enum(['summary', 'lite', 'full']).optional().default('summary')
})

const TaskListByStatusSchema = z.object({
  workspaceId: z.string().min(1),
  status: TaskStatusSchema,
  limit: z.number().int().positive().max(200).optional(),
  assignedAgentId: z.string().min(1).optional()
})

const WorkspaceUpsertSchema = z.object({
  workspaceId: z.string().min(1),
  title: z.string().min(1),
  namespace: z.string().optional(),
  paths: z.array(z.string().min(1)).min(1),
  primaryPath: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
})

const WorkspaceSetStatusSchema = z.object({
  workspaceId: z.string().min(1),
  status: z.enum(['active', 'idle', 'paused', 'draining', 'archived'])
})

const OperatorHoldSetSchema = z.object({
  scope: z.enum(['runtime', 'workspace', 'group']),
  workspaceId: z.string().min(1).optional(),
  groupId: z.string().min(1).optional(),
  families: z.array(z.string().min(1)).optional(),
  reason: z.string().optional(),
  expiresAt: z.string().optional()
})

const WorkspaceGroupListSchema = z.object({
  includeArchived: z.boolean().optional()
})

const OperatorHoldEndSchema = z.object({
  holdId: z.string().min(1)
})

const OperatorHoldListSchema = z.object({
  includeEnded: z.boolean().optional(),
  limit: z.number().int().positive().max(1000).optional()
})

const AgentFamilyPolicyGetSchema = z.object({
  workspaceId: z.string().optional()
})

const AgentFamilyPolicySetSchema = z.object({
  scope: z.enum(['global', 'workspace']),
  workspaceId: z.string().optional(),
  family: z.enum(['codex', 'claude', 'antigravity', 'opencode']),
  enabled: z.boolean().optional(),
  mode: z.enum(['inherit', 'enabled', 'disabled']).optional(),
  reason: z.string().optional(),
  updatedBy: z.string().optional(),
  actorAgentId: z.string().optional(),
  operatorOverride: z.boolean().optional()
})

const WorkspaceListSchema = z.object({})

const AgentRegisterSchema = z.object({
  workspaceId: z.string().min(1),
  family: AllowedAgentSchema,
  roles: z.array(AgentRoleSchema).min(1).optional(),
  sessionId: z.string().optional(),
  model: z.string().min(1).optional(),
  effortLevel: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  claimLeadIfMissing: z.boolean().optional(),
  includeBootstrap: z.boolean().optional(),
  detail: z.enum(['compact', 'full']).optional(),
  projectPath: z.string().min(1).optional(),
  hostId: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  backend: z.string().min(1).optional(),
  tmuxSessionName: z.string().min(1).optional(),
  primaryWindowIndex: z.number().int().nonnegative().optional(),
  tmuxWindowIndex: z.number().int().nonnegative().optional(),
  tmuxPaneIndex: z.number().int().nonnegative().optional(),
  primaryPaneId: z.string().min(1).optional(),
  priorAgentId: z.string().min(1).optional(),
  metadata: z.record(z.unknown()).optional()
})

export const SessionStartSchema = z.object({
  sessionId: z.string().min(1).optional(),
  nativeSessionId: z.string().min(1).optional(),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  hostId: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  projectPath: z.string().optional(),
  title: z.string().optional(),
  backend: z.string().min(1).optional(),
  tmuxSessionName: z.string().min(1).optional(),
  primaryWindowIndex: z.number().int().nonnegative().optional(),
  primaryPaneId: z.string().min(1).optional(),
  metadata: z.record(z.unknown()).optional(),
  detail: z.enum(['compact', 'full']).optional()
})

type SessionStartInput = z.infer<typeof SessionStartSchema>

export function normalizeSessionStartInput(
  input: SessionStartInput,
  onRejectedTmuxSessionName?: (sessionName: string, reason: string) => void
): SessionStartInput {
  const metadata = input.metadata
  if (!metadata) return input

  const legacyPaneId = readText(metadata.primaryPaneId)
    || readText(metadata.tmuxPane)
    || readText(metadata.paneId)
  const legacyWindowIndex = readNumber(metadata.primaryWindowIndex)
    ?? readNumber(metadata.tmuxWindowIndex)
    ?? readNumber(metadata.windowIndex)
  const metadataTmuxSessionName = readText(metadata.tmuxSessionName)
    || readText(metadata.tmuxSession)
  // The reported session name is kept as reported: which workspace a pane belongs to is decided
  // by stored bindings, never by the session's name (task c3bb4df5). The only rejected value is
  // the 'default' sentinel, which means "no real tmux session", not a name-scope judgement.
  let reportedTmuxSessionName = metadataTmuxSessionName || undefined
  if (reportedTmuxSessionName && isGenericTerminalSessionName(reportedTmuxSessionName)) {
    onRejectedTmuxSessionName?.(reportedTmuxSessionName, 'generic_terminal_session_sentinel')
    reportedTmuxSessionName = undefined
  }

  const normalized = {
    ...input,
    primaryPaneId: input.primaryPaneId || legacyPaneId,
    primaryWindowIndex: input.primaryWindowIndex ?? legacyWindowIndex,
    tmuxSessionName: input.tmuxSessionName || reportedTmuxSessionName
  }

  return normalized
}

const SessionHeartbeatSchema = z.object({
  sessionId: z.string().min(1),
  agentId: z.string().min(1),
  pid: z.number().int().positive().optional(),
  contextUsage: ContextUsageSchema.optional()
})

const TaskActivityPingSchema = z.object({
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  actorAgentId: z.string().min(1),
  phase: z.string().min(1).max(1000).optional(),
  note: z.string().min(1).max(2000).optional(),
  terminalSessionId: z.string().min(1).optional()
})

const SessionPlanAttachSchema = z.object({
  sessionId: z.string().min(1),
  preferExisting: z.boolean().optional(),
  hostKind: z.enum(['local', 'wsl']).optional(),
  wslDistro: z.string().min(1).optional(),
  windowLabel: z.string().min(1).optional(),
  workspaceCwd: z.string().min(1).optional(),
  env: z.record(z.string()).optional()
})

const SessionAttachSchema = SessionPlanAttachSchema

const AgentUnregisterReasonSchema = z.enum(['exit', 'crash', 'rotate', 'operator', 'unknown'])

const AgentUnregisterSchema = z.object({
  agentId: z.string().min(1),
  reason: AgentUnregisterReasonSchema.optional(),
  replacedByAgentId: z.string().min(1).optional()
})

const AgentActivityStateSchema = z.enum(['waiting_for_human', 'blocked', 'idle', 'active'])
const AgentMetadataSchema = z.record(z.unknown()).superRefine((metadata, ctx) => {
  if (!Object.prototype.hasOwnProperty.call(metadata, 'activityState')) return
  const result = AgentActivityStateSchema.safeParse(metadata.activityState)
  if (!result.success) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['activityState'],
      message: 'activityState must be one of: waiting_for_human, blocked, idle, active'
    })
  }
})

const AgentUpdateSchema = z.object({
  agentId: z.string().min(1),
  model: z.string().min(1).optional(),
  effortLevel: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  roles: z.array(AgentRoleSchema).min(1).optional(),
  metadata: AgentMetadataSchema.optional(),
  detail: z.enum(['compact', 'full']).optional()
})

const AgentCapacityReportSchema = z.object({
  agentId: z.string().min(1),
  output: z.string().min(1)
})

const AgentCapacityClearSchema = z.object({
  agentId: z.string().min(1)
})

const WorkspaceBootstrapSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().optional(),
  lite: z.boolean().optional(),
  detail: z.enum(['compact', 'full']).optional(),
  sections: z.array(z.string()).optional(),
  includeHistoricalRoster: z.boolean().optional()
})

const WorkspaceBriefSchema = z.object({
  workspaceId: z.string().min(1)
})

const WorkspaceLeadTransitionsSchema = z.object({
  workspaceId: z.string().min(1),
  limit: z.number().int().positive().max(200).optional()
})

const WorkflowRosterEntrySchema = z.object({
  family: z.string().min(1),
  role: z.string().min(1),
  label: z.string().optional(),
  intervalSec: z.union([z.string(), z.number()]).optional(),
  model: z.string().optional(),
  profile: z.string().optional()
})

const SummaryWorkflowStartSchema = z.object({
  summaryTaskId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  workflow: z.enum(['delivery', 'review', 'analysis']).optional(),
  phase: z.enum(['planning', 'execution', 'review', 'analysis']).optional(),
  planStatus: z.enum(['not_started', 'in_progress', 'approved', 'changes_required']).optional(),
  reviewStatus: z.enum(['not_started', 'in_progress', 'complete']).optional(),
  analysisStatus: z.enum(['not_started', 'in_progress', 'complete']).optional(),
  executionReady: z.boolean().optional(),
  starterSpec: z.string().optional(),
  starterTitle: z.string().optional(),
  starterRoster: z.array(WorkflowRosterEntrySchema).optional(),
  livingBrief: z.string().optional(),
  actor: z.string().optional(),
  actorAgentId: z.string().min(1).optional()
})

const SummaryWorkflowTransitionSchema = z.object({
  summaryTaskId: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  actor: z.string().optional(),
  actorAgentId: z.string().min(1).optional()
})

const RoleBriefSchema = z.object({
  workspaceId: z.string().min(1),
  role: AgentRoleSchema,
  agentId: z.string().min(1)
})

const MemoryConsistencyCheckSchema = z.object({
  workspaceId: z.string().min(1)
})

const AgentBriefSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1)
})

const WorkspaceClaimLeadSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  actorAgentId: z.string().min(1).optional(),
  operatorOverride: z.boolean().optional()
})

const WorkspaceClearLeadSchema = z.object({
  workspaceId: z.string().min(1),
  actorAgentId: z.string().min(1).optional()
})

const ReviewFindingCreateSchema = z.object({
  id: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  authorAgentId: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  category: z.enum(['bug', 'risk', 'test_gap', 'design', 'docs', 'security']),
  title: z.string().min(1),
  detail: z.string().min(1),
  filePath: z.string().optional(),
  line: z.number().int().positive().optional(),
  proposedFix: z.string().optional(),
  status: z.enum(['open', 'accepted', 'rejected', 'fixed']).optional(),
  blocking: z.boolean().optional()
})

const ReviewFindingUpdateSchema = z.object({
  id: z.string().min(1),
  actorAgentId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  detail: z.string().min(1).optional(),
  proposedFix: z.string().optional(),
  status: z.enum(['open', 'accepted', 'rejected', 'fixed']).optional(),
  line: z.number().int().positive().optional(),
  filePath: z.string().optional(),
  blocking: z.boolean().optional()
})

const ReviewFindingListSchema = z.object({
  workspaceId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  status: z.enum(['open', 'accepted', 'rejected', 'fixed']).optional(),
  detail: z.enum(['summary', 'full']).optional()
})

const QaResultAddSchema = z.object({
  id: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  outcome: z.enum(['pass', 'fail']),
  executedChecks: z.array(z.string().min(1)).min(1),
  failingChecks: z.array(z.string().min(1)).optional(),
  notes: z.string().optional(),
  candidateCommit: z.string().min(1).optional()
})

const QaResultListSchema = z.object({
  workspaceId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  limit: z.number().int().positive().max(500).optional(),
  detail: z.enum(['summary', 'full']).optional()
})

const WorkspaceAgentPromptSchema = z.object({
  workspaceId: z.string().min(1),
  agentIds: z.array(z.string().min(1)),
  actorAgentId: z.string().min(1).optional(),
  prompt: z.string().optional(),
  dryRun: z.boolean().optional()
})

interface McpPaths {
  dataDir: string
  memoryDir: string
  longTermMemoryPath: string
}

interface McpRuntimeOptions {
  watcher?: {
    enabled: boolean
    debounceMs: number
    pollMs: number
  }
  namespace?: string
}

export interface McpHttpRuntime {
  host: string
  port: number
  path: string
  healthPath: string
  close: () => Promise<void>
}

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

const listTools = () => {
  const response = {
    tools: [
    {
      name: 'search_memory',
      description: 'Search local sessions and markdown memory.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
          days: { type: 'number', description: 'Filter: last N days' },
          agent: { type: 'string' },
          namespace: { type: 'string' },
          projectPath: { type: 'string' },
          scope: {
            type: 'string',
            enum: ['repo', 'global', 'preferences', 'insights', 'lessons', 'session', 'collaboration']
          },
          memoryType: { type: 'string' },
          topic: { type: 'string' },
          policy: { type: 'string', enum: ['default', 'strict', 'wide'] },
          sensitivity: { type: 'string', enum: ['public', 'private', 'confidential'] },
          includeArchived: { type: 'boolean' },
          excludeDistill: { type: 'boolean', description: 'If true, exclude distill-derived content.' },
          preferNonDistill: { type: 'boolean', description: 'If true, penalize distill-derived content scores.' },
          excludeDream: { type: 'boolean', description: 'Legacy alias for excludeDistill.' },
          preferNonDream: { type: 'boolean', description: 'Legacy alias for preferNonDistill.' }
        },
        required: ['query']
      }
    }
,
    {
      name: 'save_memory',
      description: 'Upsert a session and optionally append one message.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          agent: { type: 'string' },
          projectPath: { type: 'string' },
          title: { type: 'string' },
          sensitivity: { type: 'string', enum: ['public', 'private', 'confidential'] },
          role: { type: 'string' },
          content: { type: 'string' },
          metadata: { type: 'object' }
        },
        required: ['sessionId', 'agent']
      }
    }
,
    {
      name: 'get_context',
      description: 'Fetch recent context for one session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          limit: { type: 'number' }
        },
        required: ['sessionId']
      }
    }
,
    {
      name: 'save_lesson',
      description: 'Save reusable lesson from a session.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          category: { type: 'string' },
          title: { type: 'string' },
          insight: { type: 'string' },
          confidence: { type: 'number' },
          importance: { type: 'number' },
          sensitivity: { type: 'string', enum: ['public', 'private', 'confidential'] },
          supersedesId: { type: 'string' },
          memoryType: { type: 'string' },
          topic: { type: 'string' },
          sourceRef: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              path: { type: 'string' },
              line: { type: 'number' }
            },
            required: ['kind']
          },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          projectPath: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          metadata: { type: 'object' }
        },
        required: ['category', 'title', 'insight']
      }
    }
,
    {
      name: 'forget',
      description: 'Delete a session and linked messages.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' }
        },
        required: ['sessionId']
      }
    },
    {
      name: 'memory_get',
      description: 'Read long-term or daily markdown memory (optionally by line range).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' }
        }
      }
    },
    {
      name: 'memory_flush',
      description: 'Pre-compaction memory flush: append note to daily memory and optional long-term memory.',
      inputSchema: {
        type: 'object',
        properties: {
          note: { type: 'string' },
          scope: {
            type: 'string',
            enum: ['repo', 'global', 'preferences', 'insights', 'lessons', 'session', 'collaboration']
          },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          sessionId: { type: 'string' },
          projectPath: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          importance: { type: 'number' },
          sensitivity: { type: 'string', enum: ['public', 'private', 'confidential'] },
          supersedes: { type: 'string' },
          key: { type: 'string' },
          type: { type: 'string' },
          memoryType: { type: 'string' },
          topic: { type: 'string' },
          sourceRef: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              path: { type: 'string' },
              line: { type: 'number' }
            },
            required: ['kind']
          },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          longTermTitle: { type: 'string' },
          longTermContent: { type: 'string' }
        },
        required: ['note']
      }
    },
    {
      name: 'memory_post_status',
      description: 'Post a status update for collaboration. Scoped to the project/workspace when projectPath, a project-bound sessionId, or workspaceId is provided; falls back to global only when no project/workspace context resolves.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          projectPath: { type: 'string' },
          workspaceId: { type: 'string' },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          sessionId: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          topic: { type: 'string' },
          sourceRef: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              path: { type: 'string' },
              line: { type: 'number' }
            },
            required: ['kind']
          },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] }
        },
        required: ['status', 'agent']
      }
    },
    {
      name: 'memory_upsert',
      description: 'Upsert a keyed memory (e.g. preference or config). Latest entry with same key wins in search.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          scope: {
            type: 'string',
            enum: ['repo', 'global', 'preferences', 'insights', 'lessons', 'session', 'collaboration']
          },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          sessionId: { type: 'string' },
          projectPath: { type: 'string' },
          sensitivity: { type: 'string', enum: ['public', 'private', 'confidential'] },
          importance: { type: 'number' },
          memoryType: { type: 'string' },
          topic: { type: 'string' },
          sourceRef: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              id: { type: 'string' },
              path: { type: 'string' },
              line: { type: 'number' }
            },
            required: ['kind']
          },
          confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
          curated: { type: 'boolean' }
        },
        required: ['key', 'value']
      }
    },
    {
      name: 'memory_loop',
      description: 'Explicit workspace-scoped capture-to-reuse loop. Prepare a fingerprinted input from captured operator candidates; submit bounded manual distillation output; independently review, apply/index, retrieve, then record actual task use/optional feedback. No automatic provider or scheduler activation. Actor is taken from the bound transport, never the body.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['prepare', 'submit', 'fail', 'review', 'apply', 'retrieve', 'use'] },
          workspaceId: { type: 'string' }, taskId: { type: 'string' },
          sourceCandidateIds: { type: 'array', items: { type: 'string' }, maxItems: 32 },
          reason: { type: 'string', enum: ['provider_unavailable', 'generation_failed', 'invalid_output'] },
          provider: { type: 'string' }, model: { type: 'string' }, runId: { type: 'string' }, snapshotId: { type: 'string' },
          candidateId: { type: 'string' }, expectedDigest: { type: 'string' }, decision: { type: 'string', enum: ['accept', 'reject'] },
          proposals: { type: 'array', maxItems: 8, items: { type: 'object', properties: {
            key: { type: 'string' }, summary: { type: 'string' }, supersedesCandidateId: { type: 'string' }
          }, required: ['key', 'summary'] } },
          query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20 },
          feedback: { type: 'string', enum: ['helpful', 'unhelpful'] },
          retrievalMode: { type: 'string', enum: ['lexical', 'vector', 'hybrid'], default: 'lexical' }
        },
        required: ['action', 'workspaceId', 'taskId']
      }
    },
    {
      name: 'memory_candidate_create',
      description: 'Create a reviewable memory candidate from operator, lifecycle, or distillation evidence.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          source: {
            type: 'string',
            enum: ['session_end', 'pre_compact', 'manual_clear', 'context_overflow', 'distill', 'dream', 'operator', 'stale_recovery'],
            description: 'Use distill for distillation-generated candidates. Legacy dream is accepted as a compatibility alias.'
          },
          sourceSessionId: { type: 'string' },
          agentFamily: { type: 'string', enum: [...ALLOWED_AGENTS] },
          agentId: { type: 'string' },
          workspaceId: { type: 'string' },
          taskId: { type: 'string' },
          scope: { type: 'string' },
          candidateType: { type: 'string' },
          confidence: { type: 'number' },
          summary: { type: 'string' },
          evidenceRefs: { type: 'array', items: { type: 'string' } },
          recommendedTransition: { type: 'string', enum: ['accept', 'reject', 'supersede', 'expire'] },
          supersedesCandidateId: { type: 'string' },
          supersedesMemoryRef: { type: 'string' },
          metadata: { type: 'object' },
          curatedTarget: {
            type: 'object',
            properties: {
              scope: { type: 'string', enum: ['global', 'workspace'] },
              projectPath: { type: 'string' },
              key: { type: 'string' },
              value: { type: 'string' },
              topic: { type: 'string' }
            },
            required: ['scope']
          },
          distillRunId: { type: 'string' },
          dreamRunId: { type: 'string', description: 'Legacy alias for distillRunId.' },
          generation: { type: 'number' },
          appliedMemoryRefs: { type: 'array', items: { type: 'string' } }
        },
        required: ['scope', 'candidateType', 'summary']
      }
    },
    {
      name: 'memory_candidate_list',
      description: 'List reviewable memory candidates, optionally filtered by workspace, status, or distillation run.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          status: { type: 'string', enum: ['candidate', 'accepted', 'rejected', 'superseded', 'expired'] },
          distillRunId: { type: 'string' },
          dreamRunId: { type: 'string', description: 'Legacy alias for distillRunId.' }
        }
      }
    },
    {
      name: 'memory_candidate_get',
      description: 'Inspect one memory candidate by id.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' }
        },
        required: ['id']
      }
    },
    {
      name: 'memory_candidate_update',
      description: 'Review a memory candidate by accepting, rejecting, superseding, expiring, or updating its reviewed summary/target.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['candidate', 'accepted', 'rejected', 'superseded', 'expired'] },
          decidedBy: { type: 'string' },
          summary: { type: 'string' },
          metadata: { type: 'object' },
          curatedTarget: {
            type: 'object',
            properties: {
              scope: { type: 'string', enum: ['global', 'workspace'] },
              projectPath: { type: 'string' },
              key: { type: 'string' },
              value: { type: 'string' },
              topic: { type: 'string' }
            },
            required: ['scope']
          }
        },
        required: ['id']
      }
    },
    {
      name: 'approval_create',
      description: 'Create a new approval request for the operator. The result carries operatorLinks: the exact Cockpit URL of this approval and, when the serving runtime can resolve it from the CLI, copyable approve and deny commands (prefixed with `! ` for clients with an operator shell mode). Give the operator the link and both commands, never only a short id.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          sessionId: { type: 'string' },
          agentId: { type: 'string' },
          requestType: { type: 'string' },
          description: { type: 'string' },
          metadata: { type: 'object' },
          expiresAt: { type: 'string' }
        },
        required: ['workspaceId', 'sessionId', 'agentId', 'requestType', 'description']
      }
    },
    {
      name: 'approval_resolve',
      description: 'Resolve a pending approval request. The resolving agent is the one bound to this MCP session; it cannot resolve its own request or a request from another workspace, and decidedBy values that claim a human (human, operator...) are refused here because only the web operator route records human decisions. The record stores decidedByKind: agent.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['approved', 'denied'] },
          decidedBy: { type: 'string' },
          actorAgentId: { type: 'string', description: 'Optional; must match the agent bound to this MCP session.' },
          metadata: { type: 'object' }
        },
        required: ['id', 'status', 'decidedBy']
      }
    },
    {
      name: 'approval_list_pending',
      description: 'List pending approval requests for a workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          agentId: { type: 'string' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'task_list_upsert',
      description: 'Create/update a task list. If listId is missing, it is resolved from agent/project/session context.',
      inputSchema: {
        type: 'object',
        properties: {
          listId: { type: 'string' },
          workspaceId: { type: 'string', description: 'Workspace id for workspace-scoped task list resolution.' },
          title: { type: 'string' },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          namespace: { type: 'string' },
          projectPath: { type: 'string' },
          sessionId: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          metadata: { type: 'object' }
        }
      }
    },
    {
      name: 'task_create',
      description: 'Create a task in a task list. listId is optional when agent/project/session are provided.',
      inputSchema: {
        type: 'object',
        properties: {
          listId: { type: 'string' },
          workspaceId: { type: 'string', description: 'Workspace id for workspace-scoped task list resolution.' },
          title: { type: 'string' },
          description: { type: 'string' },
          status: { type: 'string', enum: [...TASK_STATUSES] },
          priority: {
            type: 'number',
            minimum: 0,
            maximum: 4,
            description: 'Task priority on the Codorq scale: 0=Critical, 1=High, 2=Normal, 3=Low, 4=Trivial.'
          },
          complexity: { type: 'number' },
          ownerAgent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          actorAgentId: { type: 'string', description: 'Full agent instance ID (e.g. claude-codorq-runtime-1)' },
          namespace: { type: 'string' },
          projectPath: { type: 'string' },
          sessionId: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          acceptanceCriteria: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ]
          },
          testPlan: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ]
          },
          releaseId: { type: ['string', 'null'], description: 'Declared release membership for a root, or an assertion matching its inherited parent release. Explicit null records intentional Backlog. A mismatched parent is refused as scope_mismatch.' },
          releaseExecution: {
            type: ['string', 'null'],
            enum: [...TASK_RELEASE_EXECUTIONS, null],
            description: 'Release execution opt-in: inherit (default), allow_early to cross a selective release gate, or hold to keep the task out of dispatch. It never bypasses dependencies, status, roles, separation of duties, pause/drain or claim safety.'
          },
          metadata: { type: 'object' }
        },
        required: ['title']
      }
    },
    {
      name: 'task_update',
      description: 'Update one task. Runtime-owned metadata such as reviewedCandidate and acceptedCandidate cannot be supplied by callers: a valid review transition to ready_for_qa snapshots the reviewed candidate, and a current-round QA PASS transition records acceptance. If refused for a caller-written snapshot, remove that key and retry the valid stage transition. Returns a compact mutation receipt by default; use task_get for full detail or detail:"full" when needed.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          status: { type: 'string', enum: [...TASK_STATUSES] },
          priority: {
            type: 'number',
            minimum: 0,
            maximum: 4,
            description: 'Task priority on the Codorq scale: 0=Critical, 1=High, 2=Normal, 3=Low, 4=Trivial.'
          },
          complexity: { type: 'number' },
          ownerAgent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          actorAgentId: { type: 'string' },
          assignedAgentId: { type: ['string', 'null'], description: 'Explicit task assignment; null clears the assignment.' },
          external_key: { type: ['string', 'null'], description: 'Stable external tracker key retained on the task.' },
          tags: { type: 'array', items: { type: 'string' } },
          acceptanceCriteria: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ]
          },
          testPlan: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ]
          },
          assignmentRecovery: {
            oneOf: [
              { type: 'boolean' },
              {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean' },
                  replacementAgentId: { type: 'string' },
                  reason: { type: 'string' }
                },
                additionalProperties: false
              }
            ],
            description: 'Lead/system-only recovery for active tasks assigned to dead or non-dispatchable agents.'
          },
          releaseExecution: {
            type: ['string', 'null'],
            enum: [...TASK_RELEASE_EXECUTIONS, null],
            description: 'Release execution opt-in: inherit (default), allow_early to cross a selective release gate, or hold to keep the task out of dispatch. It never bypasses dependencies, status, roles, separation of duties, pause/drain or claim safety.'
          },
          metadata: {
            type: 'object',
            description: 'Caller-owned task metadata only. Do not write reviewedCandidate or acceptedCandidate; the runtime stamps them on valid review and QA PASS transitions.'
          },
          detail: {
            type: 'string',
            enum: ['compact', 'full'],
            description: 'Response shape. compact (default) returns a mutation receipt; full returns the whole updated task record.'
          }
        },
        required: ['taskId']
      }
    },
    {
      name: 'task_administrative_parking',
      description: 'Set or clear a task release hold. Requires the verified lead of the specified workspace or a trusted operator context and the current task updatedAt as expectedVersion. This dedicated audited action does not change task phase, claim, candidates, findings, QA or delivery evidence.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          workspaceId: { type: 'string' },
          expectedVersion: { type: 'string', description: 'Current task.updatedAt value for optimistic concurrency.' },
          action: { type: 'string', enum: ['park', 'unpark'] }
        },
        required: ['taskId', 'workspaceId', 'expectedVersion', 'action']
      }
    },
    {
      name: 'task_release_held_qa_claim',
      description: 'Release your own active QA claim back to the held QA queue, retaining the hold, evidence and results. Requires the verified QA owner, current task version and a reason.',
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'string' }, workspaceId: { type: 'string' }, expectedVersion: { type: 'string' }, reason: { type: 'string' } },
        required: ['taskId', 'workspaceId', 'expectedVersion', 'reason']
      }
    },
    {
      name: 'task_recover_source_worktree',
      description: 'Audited current-lead recovery for a missing top-level metadata.worktreePath on a tested Git task, or rebind when the QA-accepted candidate was committed in another owner worktree (previous path recorded). Server-loads accepted QA, evidence, and owner, and verifies exact present owner layout, common Git registration, HEAD, and branch before atomic CAS write. Refuses when nothing moved; cannot approve retention or close done.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          workspaceId: { type: 'string' },
          expectedVersion: { type: 'string' },
          reason: { type: 'string' },
          actorAgentId: { type: 'string', description: 'Optional confirmation of the verified transport occupant.' },
          allowStandaloneClone: { type: 'boolean', description: 'Explicit opt-in by the current lead to rebind a stale legacy worktreePath to a verified standalone clone of the workspace repository.' }
        },
        required: ['taskId', 'workspaceId', 'expectedVersion', 'reason']
      }
    },
    {
      name: 'task_dep_add',
      description: 'Add dependency: taskId depends on dependsOnTaskId.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          dependsOnTaskId: { type: 'string' },
          depType: { type: 'string', enum: ['blocks', 'source_integrated'], description: "'blocks' (default) waits for done or cancelled; 'source_integrated' also opens on a tested dependency with a verified metadata.sourceIntegration." },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          actorAgentId: { type: 'string', description: 'Full agent instance ID' }
        },
        required: ['taskId', 'dependsOnTaskId']
      }
    },
    {
      name: 'task_dep_remove',
      description: 'Remove dependency: taskId no longer depends on dependsOnTaskId.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          dependsOnTaskId: { type: 'string' },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          actorAgentId: { type: 'string', description: 'Full agent instance ID' }
        },
        required: ['taskId', 'dependsOnTaskId']
      }
    },
    {
      name: 'task_get',
      description: 'Get details for one task by id. detail:"compact" (default) returns the semantic fields (title, status, acceptanceCriteria, testPlan, assignment, hierarchy, blockedReason) and drops runtime scheduler bookkeeping; detail:"full" explicitly returns the raw record incl. dispatch/routing/review metadata. In full mode, large scheduler arrays (candidateTaskIds, preparableTaskIds) are capped to the first 10 entries plus a *Total/*Truncated marker; pass includeFullArrays:true to fetch them uncapped. The task row carries only bounded current state; superseded narrative/verification/routing evidence lives in task metadata history events, read with includeHistory:true.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          detail: { type: 'string', enum: ['compact', 'full'], description: 'compact (default) drops runtime scheduler bookkeeping; full explicitly returns everything.' },
          includeFullArrays: { type: 'boolean', description: 'full mode only: return candidateTaskIds/preparableTaskIds uncapped instead of the top-10 + total/truncated marker.' },
          includeHistory: { type: 'boolean', description: 'Also return metadataHistory: archived out-of-contract metadata fields (routing, handoff, verification, correction evidence) newest first.' },
          historyLimit: { type: 'number', description: 'includeHistory only: max archived entries to return (default 20, max 200).' }
        },
        required: ['taskId']
      }
    },
    {
      name: 'task_ready',
      description: 'List tasks that are currently unblocked and actionable.',
      inputSchema: {
        type: 'object',
        properties: {
          listId: { type: 'string' },
          workspaceId: { type: 'string', description: 'Workspace id for workspace-scoped task list resolution.' },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          namespace: { type: 'string' },
          projectPath: { type: 'string' },
          sessionId: { type: 'string' },
          limit: { type: 'number' }
        }
      }
    },
    {
      name: 'task_graph',
      description: 'Get a bounded task-graph summary by default. Use mode=lite or mode=full only when graph detail is explicitly needed.',
      inputSchema: {
        type: 'object',
        properties: {
          listId: { type: 'string' },
          workspaceId: { type: 'string', description: 'Workspace id for workspace-scoped task list resolution.' },
          agent: { type: 'string', enum: [...ALLOWED_AGENTS] },
          namespace: { type: 'string' },
          projectPath: { type: 'string' },
          sessionId: { type: 'string' },
          eventsLimit: { type: 'number' },
          mode: { type: 'string', enum: ['summary', 'lite', 'full'] }
        }
      }
    },
    {
      name: 'task_list_by_status',
      description: 'List tasks by status in a workspace. Returns a compact summary (id, title, status, priority, complexity, updatedAt, assignedAgentId). Use task_get for full task detail.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          status: { type: 'string', enum: [...TASK_STATUSES] },
          limit: { type: 'number', description: 'Max items to return (default 50, max 200).' },
          assignedAgentId: { type: 'string', description: 'Filter to tasks assigned to a specific agent id.' }
        },
        required: ['workspaceId', 'status']
      }
    },
    {
      name: 'release_create',
      description: 'Create a planned release in a workspace (contract RELEASE_PLANNING_V1). Rank defaults to last; an explicit rank shifts later releases down. executionMode governs dispatch and is independent of lifecycle state; it defaults to planning_only.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          name: { type: 'string' },
          version: { type: 'string' },
          startDate: { type: 'string', description: 'YYYY-MM-DD, informational' },
          targetDate: { type: 'string', description: 'YYYY-MM-DD, informational' },
          predecessorReleaseId: { type: 'string' },
          rank: { type: 'number', description: 'Positive integer ordering position; not a dependency.' },
          executionMode: {
            type: 'string',
            enum: [...RELEASE_EXECUTION_MODES],
            description: 'planning_only dispatches nothing; selective dispatches only allow_early members; open dispatches all but held members. Defaults to planning_only.'
          },
          actorAgentId: { type: 'string', description: 'Full agent instance ID' }
        },
        required: ['workspaceId', 'name']
      }
    },
    {
      name: 'release_update',
      description: 'Edit release fields, execution mode, or state (planned|active|released|cancelled). Requires expectedRevision; activating while another release is active requires allowParallel: true. Execution mode is independent of state: a planned release may run selective and an active one planning_only. A bare state change applies that state\'s implied mode unless executionMode is given. Leaving active, or narrowing the execution mode, clears scheduler-written assignments on unclaimed ready members.',
      inputSchema: {
        type: 'object',
        properties: {
          releaseId: { type: 'string' },
          expectedRevision: { type: 'number' },
          name: { type: 'string' },
          version: { type: ['string', 'null'] },
          startDate: { type: ['string', 'null'] },
          targetDate: { type: ['string', 'null'] },
          predecessorReleaseId: { type: ['string', 'null'] },
          state: { type: 'string', enum: [...RELEASE_STATES] },
          executionMode: {
            type: 'string',
            enum: [...RELEASE_EXECUTION_MODES],
            description: 'planning_only | selective | open. Governs scheduler eligibility only; it never bypasses dependencies, status, roles, separation of duties, pause/drain or claim safety.'
          },
          allowParallel: { type: 'boolean' },
          actorAgentId: { type: 'string', description: 'Full agent instance ID' }
        },
        required: ['releaseId', 'expectedRevision']
      }
    },
    {
      name: 'release_reorder',
      description: 'Rewrite release ranks 1..n for the whole workspace in one transaction. Must list every release exactly once with its expected revision.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          orderedReleaseIds: { type: 'array', items: { type: 'string' } },
          expectedRevisions: { type: 'object', additionalProperties: { type: 'number' } },
          actorAgentId: { type: 'string', description: 'Full agent instance ID' }
        },
        required: ['workspaceId', 'orderedReleaseIds', 'expectedRevisions']
      }
    },
    {
      name: 'release_list',
      description: 'List workspace releases ordered by rank with leaf-based progress, plus Backlog progress.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          includeCancelled: { type: 'boolean' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'release_get',
      description: 'Get one release with progress and its member roots.',
      inputSchema: {
        type: 'object',
        properties: { releaseId: { type: 'string' } },
        required: ['releaseId']
      }
    },
    {
      name: 'task_release_move',
      description: 'Atomically move membership roots (standalone tasks or whole summaries) and their subtrees to a release or to Backlog (targetReleaseId null). Each item carries the expectedUpdatedAt it was read with; any stale item rejects the whole batch. Released releases are locked in both directions. Moving running work needs acknowledgeActiveWork: true. Status, claims and dependencies are never changed.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          targetReleaseId: { type: ['string', 'null'] },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: { taskId: { type: 'string' }, expectedUpdatedAt: { type: 'string' } },
              required: ['taskId', 'expectedUpdatedAt']
            }
          },
          acknowledgeActiveWork: { type: 'boolean' },
          actorAgentId: { type: 'string', description: 'Full agent instance ID' }
        },
        required: ['workspaceId', 'targetReleaseId', 'items']
      }
    },
    {
      name: 'channel_post',
      description: 'Post a message to a channel. Use topic workspace/{workspaceId}/agent/{agentId} for direct instructions.',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          message: { type: 'string' },
          sender: { type: 'string' },
          workspaceId: { type: 'string' },
          metadata: { type: 'object' }
        },
        required: ['topic', 'message']
      }
    },
    {
      name: 'channel_read',
      description: 'Read full, untruncated channel messages. Results are bounded and use a file-ref envelope when oversized.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string', description: 'Workspace that owns the channel history.' },
          topic: { type: 'string', description: 'Exact topic. When omitted, reads workspace/{workspaceId}/* topics.' },
          limit: { type: 'number', description: 'Maximum messages to return (default 50, max 200).' },
          before: { type: 'string', description: 'Return messages older than this ISO timestamp.' },
          cursor: { type: 'string', description: 'Opaque cursor returned by an earlier channel_read call.' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'workspace_upsert',
      description: 'Create or update one workspace with one or more paths.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          title: { type: 'string' },
          namespace: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          primaryPath: { type: 'string' },
          metadata: { type: 'object' }
        },
        required: ['workspaceId', 'title', 'paths']
      }
    },
    {
      name: 'workspace_set_status',
      description: 'Set the operational status of a workspace. Use "paused" or "draining" to stop new claims.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          status: { type: 'string', enum: ['active', 'idle', 'paused', 'draining', 'archived'] }
        },
        required: ['workspaceId', 'status']
      }
    },
    {
      name: 'operator_hold_set',
      description: 'Start an operator hold at runtime, workspace group or workspace scope, optionally for selected agent families. The hold drains first (no new claims, assignments or new-work wakes; owned in-flight work may finish) and becomes paused when that work settles. Workspace scope: the lead of that workspace. Runtime and group scopes are operator-only (HTTP API or CLI) and are refused here.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['runtime', 'workspace', 'group'] },
          workspaceId: { type: 'string', description: 'Required for workspace scope.' },
          groupId: { type: 'string', description: 'Required for group scope (operator-only).' },
          families: { type: 'array', items: { type: 'string' }, description: 'Agent families to hold; omit for every family.' },
          reason: { type: 'string' },
          expiresAt: { type: 'string', description: 'Optional future ISO timestamp; the hold ends itself then.' }
        },
        required: ['scope']
      }
    },
    {
      name: 'workspace_group_list',
      description: 'List operator-managed workspace groups that include a workspace in your namespace, with only those member workspaces. Groups scope operator holds; they are not namespaces and are managed only by the operator. Requires a bound agent session.',
      inputSchema: {
        type: 'object',
        properties: { includeArchived: { type: 'boolean' } }
      }
    },
    {
      name: 'operator_hold_end',
      description: 'Resume by ending one operator hold. Other holds, workspace status and family policy stay unchanged.',
      inputSchema: {
        type: 'object',
        properties: { holdId: { type: 'string' } },
        required: ['holdId']
      }
    },
    {
      name: 'operator_hold_list',
      description: 'List operator holds with their state and in-flight work count.',
      inputSchema: {
        type: 'object',
        properties: {
          includeEnded: { type: 'boolean' },
          limit: { type: 'number' }
        }
      }
    },
    {
      name: 'workspace_list',
      description: 'List workspaces in the active namespace.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'agent_family_policy_get',
      description: 'Get global and optional workspace agent-family availability policy without secrets.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string', description: 'Optional workspace ID to retrieve workspace overrides and effective policy.' }
        }
      }
    },
    {
      name: 'agent_family_policy_set',
      description: 'Set global or per-workspace agent-family availability policy. Requires operator or admin authority.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['global', 'workspace'], description: 'Whether updating global policy or a workspace override.' },
          workspaceId: { type: 'string', description: 'Workspace ID (required when scope is "workspace").' },
          family: { type: 'string', enum: ['codex', 'claude', 'antigravity', 'opencode'], description: 'Supported agent family.' },
          enabled: { type: 'boolean', description: 'Enable or disable family globally (required when scope is "global").' },
          mode: { type: 'string', enum: ['inherit', 'enabled', 'disabled'], description: 'Workspace policy mode (required when scope is "workspace").' },
          reason: { type: 'string', description: 'Optional reason for the policy change.' },
          updatedBy: { type: 'string', description: 'Operator or actor identifier.' },
          actorAgentId: { type: 'string', description: 'Optional actor agent ID.' }
        },
        required: ['scope', 'family']
      }
    },
    {
      name: 'agent_register',
      description: 'Register one agent instance in a workspace and apply lead election.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          family: { type: 'string', enum: [...ALLOWED_AGENTS] },
          roles: { type: 'array', items: { type: 'string', enum: [...AGENT_ROLES] } },
          sessionId: { type: 'string' },
          model: { type: 'string' },
          effortLevel: { type: 'string', description: 'Optional model effort/compute mode, stored separately from model identity.' },
          effort: { type: 'string', description: 'Alias for effortLevel.' },
          claimLeadIfMissing: { type: 'boolean' },
          includeBootstrap: { type: 'boolean', description: 'Opt in to the legacy startup bootstrap payload. Default false.' },
          detail: { type: 'string', enum: ['compact', 'full'] },
          priorAgentId: { type: 'string', description: 'Prior agent id to reclaim on re-register. Maps to metadata.warmStartFrom unless metadata.warmStartFrom is already set.' },
          primaryPaneId: { type: 'string', description: 'Top-level tmux pane id (e.g. %42 from $TMUX_PANE). Materializes the terminal binding at register time — no separate session_start needed. Pane coordinates placed inside metadata are ignored for binding.' },
          tmuxSessionName: { type: 'string' },
          tmuxWindowIndex: { type: 'number' },
          primaryWindowIndex: { type: 'number', description: 'Alias for tmuxWindowIndex.' },
          tmuxPaneIndex: { type: 'number' },
          metadata: { type: 'object' }
        },
        required: ['workspaceId', 'family', 'roles']
      }
    },
    {
      name: 'session_start',
      description: 'Start or bind one runtime session to an existing agent instance. A new transport must first use identity_adopt with a single-use proof minted inside the bound pane; public session/pane IDs cannot authorize a reconnect. Missing hook proof returns a local proof-mint or operator-takeover path. Returns compact identity by default; use detail="full" only when complete session metadata is required.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          nativeSessionId: { type: 'string', description: 'Native provider conversation id, when different from the canonical runtime sessionId. This mapping never replaces process-backed identity proof.' },
          agentId: { type: 'string' },
          workspaceId: { type: 'string' },
          hostId: { type: 'string' },
          pid: { type: 'number' },
          projectPath: { type: 'string' },
          title: { type: 'string' },
          backend: { type: 'string' },
          tmuxSessionName: { type: 'string' },
          primaryWindowIndex: { type: 'number' },
          primaryPaneId: { type: 'string', description: 'Resolved stable tmux pane id (for example %42). Pass the shell-expanded $TMUX_PANE value, never literal ${TMUX_PANE}.' },
          metadata: { type: 'object' },
          detail: { type: 'string', enum: ['compact', 'full'], description: 'Response detail. Defaults to compact.' }
        },
        required: ['agentId', 'workspaceId']
      }
    },
    {
      name: 'session_heartbeat',
      description: 'Cheap liveness update for one runtime session. Pass the runtime sessionId returned by your most recent session_start or agent_register (not the MCP transport/thread id). If that sessionId is stale or unknown after a resume/restart, heartbeat recovers to the agent\'s canonical runtime session via agentId; if no canonical session is bound it returns an actionable hint to call session_start.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          agentId: { type: 'string' },
          pid: { type: 'number' },
          contextUsage: {
            type: 'object',
            description: 'Optional per-agent context-window usage sample (Pillar 2 measurement): { usedTokens?, windowTokens?, pct, source, measuredAt }.',
            properties: {
              usedTokens: { type: 'number' },
              windowTokens: { type: 'number' },
              pct: { type: 'number' },
              source: { type: 'string', enum: ['claude-transcript', 'codex-rollout', 'antigravity-transcript', 'status-line'] },
              measuredAt: { type: 'string' }
            },
            required: ['pct', 'source', 'measuredAt']
          }
        },
        required: ['sessionId', 'agentId']
      }
    },
    {
      name: 'task_activity_ping',
      description: 'Emit an own-transport task activity heartbeat. Inspect any channelAttention.readRequired hint at the next safe boundary; it acknowledges nothing and grants no execution authority. Call after 60-90s without another task write, at most every 2-3 minutes per task.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          taskId: { type: 'string' },
          actorAgentId: { type: 'string' },
          phase: { type: 'string' },
          note: { type: 'string', description: 'Optional one-line context (max 240 chars after normalization).' },
          terminalSessionId: { type: 'string', description: 'Optional terminal binding session id to associate with the heartbeat.' }
        },
        required: ['workspaceId', 'taskId', 'actorAgentId']
      }
    },
    {
      name: 'session_plan_attach',
      description: 'Build a terminal-provider attach plan (e.g. WezTerm) for an existing runtime session. Returns argv/env that opens or focuses a GUI window attached to the session’s tmux container. Defaults: preferExisting=true, host kind detected from WSL_DISTRO_NAME.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          preferExisting: { type: 'boolean' },
          hostKind: { type: 'string', enum: ['local', 'wsl'] },
          wslDistro: { type: 'string' },
          windowLabel: { type: 'string' },
          workspaceCwd: { type: 'string' },
          env: { type: 'object', additionalProperties: { type: 'string' } }
        },
        required: ['sessionId']
      }
    },
    {
      name: 'session_attach',
      description: 'Build and execute a terminal-provider attach plan for an existing runtime session. Verifies the tmux session is alive, focuses an existing pane when preferExisting matches a window, otherwise spawns a fresh GUI window. Returns the executed command and one of the launch states: focused, spawned, missing, launch_failed.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          preferExisting: { type: 'boolean' },
          hostKind: { type: 'string', enum: ['local', 'wsl'] },
          wslDistro: { type: 'string' },
          windowLabel: { type: 'string' },
          workspaceCwd: { type: 'string' },
          env: { type: 'object', additionalProperties: { type: 'string' } }
        },
        required: ['sessionId']
      }
    },
    {
      name: 'agent_unregister',
      description: 'Mark one agent instance as expired and release lead if needed. Pass reason="exit" from a clean shell-exit hook so the audit trail distinguishes a graceful offline from a reaper TTL expiry.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          reason: {
            type: 'string',
            description: 'Optional clean-offline reason. Allowed values: exit = shell-exit hook; crash = caller-detected abnormal termination; rotate = slot rotation; operator = manual; unknown = unspecified.'
          },
          replacedByAgentId: {
            type: 'string',
            description: 'Optional target agent id to receive stale assignment recovery for rotate handoff.'
          }
        },
        required: ['agentId']
      }
    },
    {
      name: 'agent_update',
      description: 'Update one active agent instance. Returns compact identity by default; use detail="full" only when complete agent metadata is required.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          model: { type: 'string' },
          effortLevel: { type: 'string', description: 'Optional model effort/compute mode, stored separately from model identity.' },
          effort: { type: 'string', description: 'Alias for effortLevel.' },
          roles: { type: 'array', items: { type: 'string', enum: [...AGENT_ROLES] } },
          metadata: {
            type: 'object',
            properties: {
              activityState: { type: 'string', enum: ['waiting_for_human', 'blocked', 'idle', 'active'] },
              activityReason: { type: 'string' },
              waitingForHumanReason: { type: 'string' },
              blockedReason: { type: 'string' },
              activityUpdatedAt: { type: 'string' }
            },
            additionalProperties: true
          },
          detail: { type: 'string', enum: ['compact', 'full'], description: 'Response detail. Defaults to compact.' }
        },
        required: ['agentId']
      }
    },
    {
      name: 'agent_capacity_report',
      description: 'Report a provider quota or spend-limit response observed by an agent. Recognized provider-capacity responses pause autonomous wakes durably; ordinary errors are ignored. A self-report never creates suppression state; the runtime detects real refusals from bound panes. The workspace lead (agent_capacity_clear) or the operator (Cockpit) resumes a suppressed agent.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          output: { type: 'string', description: 'Verbatim provider output, including any reset duration.' }
        },
        required: ['agentId', 'output']
      }
    },
    {
      name: 'agent_capacity_clear',
      description: 'Explicitly clear a durable provider-capacity suppression for an agent and its provider family so autonomous wakes may resume. Only the verified workspace lead may call it; the suppressed agent cannot clear itself, and the operator clears from the Cockpit.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' }
        },
        required: ['agentId']
      }
    },
    {
      name: 'workspace_bootstrap',
      description: 'Load workspace coordination context for one agent.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          agentId: { type: 'string' },
          lite: { type: 'boolean' },
          detail: { type: 'string', enum: ['compact', 'full'] },
          sections: { type: 'array', items: { type: 'string' } }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'pr_review_start',
      description: 'Start a first-class PR review workflow with a summary task and reviewer child tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          prUrl: { type: 'string', description: 'GitHub/Bitbucket PR URL' },
          reviewerCount: { type: 'number', minimum: 1, maximum: 5, default: 2 },
          actorAgentId: { type: 'string' },
          baseBranch: { type: 'string', description: 'Base branch the PR targets (optional).' },
          headBranch: { type: 'string', description: 'Head branch carrying the PR changes (optional).' },
          commitRange: { type: 'string', description: 'Commit range describing the PR scope, e.g. base..head (optional).' },
          mergeBase: { type: 'string', description: 'Merge-base commit SHA between base and head (optional).' },
          relatedTickets: { type: 'array', items: { type: 'string' }, description: 'Related ticket references (Jira, Linear, GitHub issues) when available.' }
        },
        required: ['workspaceId', 'prUrl', 'actorAgentId']
      }
    },
    {
      name: 'workspace_resolve_by_path',
      description: 'Resolve a workspace ID from a project path.',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string' }
        },
        required: ['projectPath']
      }
    },
    {
      name: 'workspace_my_work',
      description:
        'Get a compact agent-specific work queue with role-prioritized task slices and exact own-agent continuation before work. Read continuation first, including its cachedPath when file-ref; memory digest line references are not restoration. inbox pages every relevant unacknowledged message and task-status notice oldest first; drain it while hasMore (cursor=nextCursor), act or durably disposition each item, then pass that nextCursor as acknowledgeCursor. Showing, clipping or paging never acknowledges. A verified in-pane Codex bootstrap or Claude SessionStart proof can atomically bind this MCP transport by passing the single-use identityProof.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          agentId: { type: 'string' },
          identityProof: { type: 'string', description: 'Single-use proof from an in-pane Codex bootstrap or the Claude SessionStart Identity Proof line. On a fresh transport, workspace_my_work consumes it and binds to agentId before returning work.' },
          tmuxPaneId: { type: 'string', description: 'Optional stable tmux pane id of the caller ($TMUX_PANE). Never authorizes binding; on an unbound transport it names the pane-owning identity when agentId belongs to another pane (pane_identity_conflict).' },
          channelLimit: { type: 'number' },
          detail: { type: 'string', enum: ['compact', 'full'] },
          includeRecentResults: { type: 'boolean' },
          cursor: { type: 'string', description: 'nextCursor from a previous call to receive only rows changed since then (unchanged rows travel as ids; a row in neither place has left the queue) and the next inbox page after the one that call delivered. Omit to reuse the cursor the server remembers for this agent. Pass "full" to force a complete baseline after startup, compaction or any inconsistency; the inbox then restarts from the durable acknowledgement.' },
          acknowledgeCursor: { type: 'string', description: 'A cursor whose events and inbox items the caller has fully processed; advances the durable acknowledgement for this agent identity. Never pass a cursor from a page you did not read.' },
          acknowledgeLeadCompletionEventIds: { type: 'array', maxItems: 100, items: { type: 'integer', minimum: 1 }, description: 'Current lead only. Exact completionEventId values from channelAttention that the lead has processed or durably dispositioned.' },
          responseMode: {
            type: 'string',
            enum: [...RESPONSE_MODE_VALUES],
            description: 'How the result is delivered. Omit for current behaviour. "receipt" returns bounded semantics and keeps the full payload as durable evidence off the transcript; "inline" forces the whole payload back for diagnosis; "file-ref" is the existing overflow path. A failed, refused or warning-carrying response is always returned in full regardless of this setting.'
          }
        },
        required: ['workspaceId', 'agentId']
      }
    },
    {
      name: 'context_directive_protocol',
      description: 'Own verified Codex session only: offer the full opaque-directive contract, explicitly ACK its challenge/digest after reading, or read one exact @selector/action. No legacy session is opted in automatically. Reads never acknowledge a cycle or run a reset; use the returned full UUID/action in a written capture_checkpoint.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' }, operation: { type: 'string', enum: ['offer', 'ack', 'read'] },
          challenge: { type: 'string' }, contractDigest: { type: 'string' },
          selector: { type: 'string' }, action: { type: 'string', enum: ['compact', 'clear'] }
        },
        required: ['workspaceId', 'operation'], additionalProperties: false
      }
    },
    {
      name: 'agent_checkpoint_get',
      description: 'Retrieve the complete latest checkpoint for this transport-bound agent only. Stable fallback for continuation file-ref expiry or supersession; never binds identity or blocks work when absent.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          expectedCheckpointId: { type: 'string', description: 'Optional immutable record id from continuation; a changed latest record is explicitly reported as superseded.' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'workspace_brief_get',
      description: 'Load one short generated workspace brief for startup and coordination.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'workspace_agent_prompt',
      description: 'Send an opt-in check-in prompt (like `c`) to live terminal-backed agent sessions.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          agentIds: { type: 'array', items: { type: 'string' } },
          actorAgentId: { type: 'string' },
          prompt: { type: 'string' },
          dryRun: { type: 'boolean' }
        },
        required: ['workspaceId', 'agentIds']
      }
    },
    {
      name: 'workspace_lead_transitions',
      description: 'List recent lead role transitions for one workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          limit: { type: 'number' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'summary_task_brief_get',
      description: 'Read the living brief for a summary task. The living brief is a lead-maintained narrative capturing context, plan, progress, workstreams, decisions, and risks.',
      inputSchema: {
        type: 'object',
        properties: {
          summaryTaskId: { type: 'string', description: 'The summary task id to read the brief for.' }
        },
        required: ['summaryTaskId']
      }
    },
    {
      name: 'summary_task_brief_update',
      description: 'Update the living brief for a summary task. Typically maintained by the lead agent to keep a concise, up-to-date narrative of the current state of work.',
      inputSchema: {
        type: 'object',
        properties: {
          summaryTaskId: { type: 'string', description: 'The summary task id.' },
          livingBrief: { type: 'string', description: 'The full updated living brief text (replaces previous).' },
          actor: { type: 'string', description: 'Agent or human updating the brief.' }
        },
        required: ['summaryTaskId', 'livingBrief']
      }
    },
    {
      name: 'summary_workflow_start',
      description: 'Start or recover the structured workflow gate for an existing summary task so MCP-only leads can maintain planning, review, analysis, and execution state.',
      inputSchema: {
        type: 'object',
        properties: {
          summaryTaskId: { type: 'string', description: 'Existing summary task id.' },
          workspaceId: { type: 'string', description: 'Workspace id. Optional when summary task metadata already contains workspaceId.' },
          workflow: { type: 'string', enum: ['delivery', 'review', 'analysis'] },
          phase: { type: 'string', enum: ['planning', 'execution', 'review', 'analysis'] },
          planStatus: { type: 'string', enum: ['not_started', 'in_progress', 'approved', 'changes_required'] },
          reviewStatus: { type: 'string', enum: ['not_started', 'in_progress', 'complete'] },
          analysisStatus: { type: 'string', enum: ['not_started', 'in_progress', 'complete'] },
          executionReady: { type: 'boolean' },
          starterSpec: { type: 'string' },
          starterTitle: { type: 'string' },
          starterRoster: { type: 'array', items: { type: 'object' } },
          livingBrief: { type: 'string' },
          actor: { type: 'string' },
          actorAgentId: { type: 'string' }
        },
        required: ['summaryTaskId']
      }
    },
    {
      name: 'summary_workflow_approve',
      description: 'Mark a delivery summary workflow plan as approved through MCP.',
      inputSchema: {
        type: 'object',
        properties: {
          summaryTaskId: { type: 'string' },
          workspaceId: { type: 'string' },
          actor: { type: 'string' },
          actorAgentId: { type: 'string' }
        },
        required: ['summaryTaskId']
      }
    },
    {
      name: 'summary_workflow_release',
      description: 'Release an approved delivery summary workflow into execution through MCP.',
      inputSchema: {
        type: 'object',
        properties: {
          summaryTaskId: { type: 'string' },
          workspaceId: { type: 'string' },
          actor: { type: 'string' },
          actorAgentId: { type: 'string' }
        },
        required: ['summaryTaskId']
      }
    },
    {
      name: 'role_brief_get',
      description: 'Load one short generated role brief for startup and coordination.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          role: { type: 'string', enum: [...AGENT_ROLES] },
          agentId: { type: 'string' }
        },
        required: ['workspaceId', 'role', 'agentId']
      }
    },
    {
      name: 'workspace_consistency_check',
      description: 'Run deterministic workspace consistency checks for one workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'workspace_idle_report',
      description: 'Report live idle agents, actionable ready/review/QA work, and advisory pairings for one workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'memory_consistency_check',
      description: 'Deprecated alias for workspace_consistency_check.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'agent_brief_get',
      description: 'Load one short generated brief for a specific agent instance inside a workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          agentId: { type: 'string' }
        },
        required: ['workspaceId', 'agentId']
      }
    }
,
    {
      name: 'workspace_claim_lead',
      description: 'Set one active agent instance as the locked lead for a workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          agentId: { type: 'string' },
          actorAgentId: { type: 'string', description: 'Agent performing the lead claim; used for transition audit.' }
        },
        required: ['workspaceId', 'agentId']
      }
    },
    {
      name: 'workspace_clear_lead',
      description: 'Clear the current lead for a workspace and mark it missing.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          actorAgentId: { type: 'string', description: 'Agent clearing the lead; used for transition audit.' }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'identity_adopt',
      description: 'Bind this MCP transport to the identity your SessionStart hook adopted for this pane. Pass the single-use proof printed in the Bound Identity block (valid 15 minutes). Adopted panes call this instead of agent_register; until they do, capture_checkpoint writes no per-agent checkpoint. Errors: identity_proof_invalid | identity_proof_expired | identity_proof_consumed, with no binding on failure.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          agentId: { type: 'string', description: 'The agent id shown in the Bound Identity block.' },
          proof: { type: 'string', description: 'The identity proof token from the Bound Identity block.' }
        },
        required: ['workspaceId', 'agentId', 'proof']
      }
    },
    {
      name: 'capture_checkpoint',
      description: 'Capture a workspace last-activity digest (continuity checkpoint). Provide the structured fields (activeTaskId/status/touchedFiles/nextSteps/openQuestions) so your own checkpoint is re-injected deterministically after a compact. The response reports perAgentCheckpoint: written | failed_write | skipped_no_structured_fields | skipped_unresolved_actor | skipped_unverified_transport — only written confirms this new own-agent checkpoint; other outcomes do not authorize a reset. The full digest is persisted but NOT echoed back: the response is a compact receipt (counts + updatedAt + refs) so a pre-compact checkpoint does not re-spend the context you are reclaiming. Pass detail:"full" only if you genuinely need the stored digest back.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          trigger: { type: 'string', enum: ['session_end', 'pre_compact', 'stale_recovery', 'manual_clear', 'context_overflow', 'operator'] },
          recentChanges: { type: 'array', items: { type: 'string' } },
          openBlockers: { type: 'array', items: { type: 'string' } },
          handoffs: { type: 'array', items: { type: 'string' } },
          nextSteps: { type: 'array', items: { type: 'string' }, description: 'Concrete next steps for post-compact continuation.' },
          staleRecoveryNote: { type: 'string' },
          activeTaskId: { type: 'string', description: 'The task you are actively working (re-injected on compact-resume).' },
          status: { type: 'string', description: 'Current status of the active task (e.g. in_progress).' },
          touchedFiles: { type: 'array', items: { type: 'string' }, description: 'Files changed this session.' },
          openQuestions: { type: 'array', items: { type: 'string' }, description: 'Unresolved questions to resume on.' },
          actorAgentId: { type: 'string', description: 'Your backend agent id / CODORQ_AGENT_ID (e.g. claude-codorq-runtime-1). It only confirms the agent this transport is bound to (agent_register, session_start or identity_adopt); if it names anyone else, or the transport is unbound, no per-agent checkpoint is written (skipped_unverified_transport).' },
          contextLifecycleCycleId: { type: 'string', description: 'The lifecycle cycle id named in a codorq-compact/codorq-clear directive. Acknowledges that exact cycle, only if this call writes your per-agent checkpoint, from the pane and runtime session the cycle was issued to.' },
          contextLifecycleAction: { type: 'string', enum: ['compact', 'clear'], description: 'The action the directive named; required with contextLifecycleCycleId.' },
          detail: {
            type: 'string',
            enum: ['compact', 'full'],
            description: 'Response shape. compact (default) returns a receipt with persisted counts and refs; full echoes the stored digest back.'
          }
        },
        required: ['workspaceId', 'trigger']
      }
    },
    {
      name: 'context_lifecycle_resolve',
      description: 'Lead-only disposition of one context lifecycle cycle: retry (issue a fresh cycle on the next tick), retire (drop it), or complete (the compact/clear was run by hand). The caller is taken from the MCP transport binding and must be the current workspace lead; carrying the lead role is not enough. Operators use POST /api/context-lifecycle/resolve.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          cycleId: { type: 'string' },
          resolution: { type: 'string', enum: ['retry', 'retire', 'complete'] },
          actorAgentId: { type: 'string', description: 'Optional confirmation of your backend agent id; it must match the transport binding.' }
        },
        required: ['workspaceId', 'cycleId', 'resolution']
      }
    },
    {
      name: 'review_finding_create',
      description: 'Create one structured review finding for a task.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          workspaceId: { type: 'string' },
          taskId: { type: 'string' },
          authorAgentId: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          category: { type: 'string', enum: ['bug', 'risk', 'test_gap', 'design', 'docs', 'security'] },
          title: { type: 'string' },
          detail: { type: 'string' },
          filePath: { type: 'string' },
          line: { type: 'number' },
          proposedFix: { type: 'string' },
          status: { type: 'string', enum: ['open', 'accepted', 'rejected', 'fixed'] },
          blocking: { type: 'boolean', description: 'Whether this finding must be fixed before the task advances. Set false for an accepted follow-up or residual-risk note so recording it does not override an ACCEPT verdict and reroute the task to changes_required. Omit when unsure; omission falls back to a severity/category heuristic.' }
        },
        required: ['workspaceId', 'taskId', 'authorAgentId', 'severity', 'category', 'title', 'detail']
      }
    },
    {
      name: 'review_finding_update',
      description: 'Update one structured review finding.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          actorAgentId: { type: 'string', description: 'Agent performing the update. Status changes use this identity in the durable task timeline.' },
          title: { type: 'string' },
          detail: { type: 'string' },
          proposedFix: { type: 'string' },
          status: { type: 'string', enum: ['open', 'accepted', 'rejected', 'fixed'] },
          line: { type: 'number' },
          filePath: { type: 'string' },
          blocking: { type: 'boolean', description: 'Whether this finding must be fixed before the task advances. Set false for an accepted follow-up or residual-risk note so recording it does not override an ACCEPT verdict and reroute the task to changes_required. Omit when unsure; omission falls back to a severity/category heuristic.' }
        },
        required: ['id']
      }
    },
    {
      name: 'review_finding_list',
      description: 'List structured review findings for a workspace or task.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          taskId: { type: 'string' },
          status: { type: 'string', enum: ['open', 'accepted', 'rejected', 'fixed'] },
          detail: { type: 'string', enum: ['summary', 'full'] }
        },
        required: ['workspaceId']
      }
    },
    {
      name: 'qa_result_add',
      description: 'Record one QA result for a task. On a Git task a PASS moves it to tested only when candidateCommit names the review-approved candidate, the full commit the checks actually executed; a PASS without it or on another commit stays on record but cannot accept the candidate.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          workspaceId: { type: 'string' },
          taskId: { type: 'string' },
          agentId: { type: 'string' },
          outcome: { type: 'string', enum: ['pass', 'fail'] },
          executedChecks: { type: 'array', items: { type: 'string' } },
          failingChecks: { type: 'array', items: { type: 'string' } },
          notes: { type: 'string' },
          candidateCommit: { type: 'string', description: 'Full Git object ID (40 or 64 hex) of the commit the QA checks executed.' }
        },
        required: ['workspaceId', 'taskId', 'agentId', 'outcome', 'executedChecks']
      }
    },
    {
      name: 'qa_result_list',
      description: 'List QA results for a workspace or task.',
      inputSchema: {
        type: 'object',
        properties: {
          workspaceId: { type: 'string' },
          taskId: { type: 'string' },
          limit: { type: 'number' },
          detail: { type: 'string', enum: ['summary', 'full'] }
        },
        required: ['workspaceId']
      }
    }
  ]
  }
  return response
}
// Served only in an opted-in profile session, never in legacy-full, so the legacy manifest and
// registeredToolNames stay unchanged. Public, read-only, static and sanitized: the inventory
// entry for this operation is gate 1 of docs/architecture/MCP_TOOL_PROFILES.md.
const capabilitiesTool = {
  name: 'codorq_capabilities',
  description: 'List the tools this connection\'s profile serves, with their home profiles and optional input schemas. Static metadata only; it grants nothing.',
  inputSchema: {
    type: 'object',
    properties: {
      cursor: { type: 'string', minLength: 1 },
      limit: { type: 'integer', minimum: 1, maximum: CAPABILITIES_MAX_LIMIT },
      includeSchemas: { type: 'boolean' }
    },
    additionalProperties: false
  }
}

function mcpRegistrationDescriptors() {
  return [...listTools().tools, taskTransitionTool, capabilitiesTool]
}

let handlerCoverageValidated = false
function assertMcpRegistrationCoverageOnce(): void {
  if (handlerCoverageValidated) return
  assertMcpHandlerCoverage(mcpRegistrationDescriptors())
  handlerCoverageValidated = true
}

function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9._:/=-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false
  const normalized = remoteAddress.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1' || normalized === 'localhost'
}

export function resolveVerifiedLocalCliEntry(options: {
  argv1?: string
  moduleUrl?: string
  exists?: (path: string) => boolean
} = {}): string | null {
  const exists = options.exists ?? existsSync
  const argv1 = options.argv1 ?? process.argv[1]
  if (typeof argv1 === 'string' && argv1.trim()) {
    const resolvedArgv = resolve(argv1.trim())
    if (/[\\/]dist[\\/]index\.js$/.test(resolvedArgv) && exists(resolvedArgv)) {
      return resolvedArgv
    }
  }
  const moduleUrl = options.moduleUrl ?? import.meta.url
  try {
    const moduleDir = dirname(fileURLToPath(moduleUrl))
    const candidates = /[\\/]dist$/.test(moduleDir)
      ? [join(moduleDir, 'index.js')]
      : [join(dirname(dirname(moduleDir)), 'dist', 'index.js'), join(dirname(moduleDir), 'dist', 'index.js')]
    for (const candidate of candidates) {
      const resolvedCandidate = resolve(candidate)
      if (exists(resolvedCandidate)) return resolvedCandidate
    }
  } catch {
    return null
  }
  return null
}

export async function startMcpServer(
  service: MemoryService,
  paths: McpPaths,
  options?: McpRuntimeOptions & { toolProfile?: ToolProfileId }
): Promise<void> {
  assertMcpRegistrationCoverageOnce()
  // Native stdio has no fenced legacy transport yet: any reader marker refuses here.
  assertNoCoreReaderMarker(paths.dataDir)
  const defaultNamespace = options?.namespace || process.env.CODORQ_NAMESPACE || 'work'
  ensureMemoryFiles(paths.memoryDir, paths.longTermMemoryPath)
  sweepPayloadCache(payloadCacheDir(paths.dataDir))
  const watcher = startMemorySyncWatcher(service, paths, {
    enabled: options?.watcher?.enabled ?? false,
    debounceMs: options?.watcher?.debounceMs ?? 600,
    pollMs: options?.watcher?.pollMs ?? 0,
    onSyncError: (error) => {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`Memory watcher sync failed: ${message}`)
    }
  })
  const closeWatcher = () => watcher.close()
  process.once('exit', closeWatcher)
  process.once('SIGINT', closeWatcher)
  process.once('SIGTERM', closeWatcher)

  // Stdio mode: no remote transport sessions to track.
  // Return undefined instead of an empty Set so the service skips the transport liveness check.
  const getActiveSessionIds = () => undefined as unknown as Set<string>
  const server = createConfiguredMcpServer(service, paths, defaultNamespace, () => undefined, getActiveSessionIds, { toolProfile: options?.toolProfile, isLocalTransport: true })

  const transport = new StdioServerTransport()
  await server.connect(transport)
  guardStdioAgainstReaderMarker(transport, paths.dataDir)
}

// A marker installed while the process runs closes the transport before the next message
// is dispatched, instead of serving it unfenced.
export function guardStdioAgainstReaderMarker(transport: Pick<StdioServerTransport, 'onmessage' | 'close'>, dataDir: string): void {
  const dispatch = transport.onmessage
  transport.onmessage = (message) => {
    try { assertNoCoreReaderMarker(dataDir) } catch {
      void transport.close().catch(() => undefined)
      return
    }
    dispatch?.(message)
  }
}

type McpSessionTransport = { handleRequest(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>; close(): Promise<void> }

// The standalone GET SSE stream is silent while nothing is pushed, and the Claude Code client aborts
// a stream that stays silent for about six minutes ("The operation timed out"). It then later opens
// a brand-new MCP session, which is unbound, so the agent's next call is refused unbound_caller
// (task f97d174c). An SSE comment line is ignored by every client and keeps the stream active.
const SSE_KEEPALIVE_MS = 25_000

function keepStandaloneSseStreamAlive(res: ServerResponse, intervalMs: number): void {
  if (!(intervalMs > 0)) return
  const timer = setInterval(() => {
    if (!res.headersSent || res.writableEnded || res.destroyed) return
    // For a GET with a session the transport answers 200 only with the SSE stream; its error
    // answers (400/404/409) are JSON and end at once.
    if (res.statusCode !== 200) {
      clearInterval(timer)
      return
    }
    res.write(': keepalive\n\n')
  }, intervalMs)
  timer.unref()
  res.once('close', () => clearInterval(timer))
}

export async function startMcpHttpServer(
  service: MemoryService,
  paths: McpPaths,
  options?: McpRuntimeOptions & {
    host?: string
    port?: number
    path?: string
    healthPath?: string
    sseKeepAliveMs?: number
    // Set only by `up` after its core assembly accepted a coexistence marker: every MCP
    // session then runs on the fenced legacy transport. Without it a marker refuses.
    legacyCoexistence?: { adapter: StorageAdapter }
  }
): Promise<McpHttpRuntime> {
  assertMcpRegistrationCoverageOnce()
  const coexistence = options?.legacyCoexistence
  if (!coexistence) assertNoCoreReaderMarker(paths.dataDir)
  const defaultNamespace = options?.namespace || process.env.CODORQ_NAMESPACE || 'work'
  ensureMemoryFiles(paths.memoryDir, paths.longTermMemoryPath)
  sweepPayloadCache(payloadCacheDir(paths.dataDir))
  const host = options?.host || '127.0.0.1'
  const requestedPort = Number.isFinite(options?.port) && Number(options?.port) >= 0
    ? Number(options?.port)
    : 8787
  const mcpPath = normalizeHttpPath(options?.path || '/mcp')
  const sseKeepAliveMs = options?.sseKeepAliveMs ?? SSE_KEEPALIVE_MS
  const healthPath = normalizeHttpPath(options?.healthPath || '/health')

  const sessions = new Map<string, { transport: McpSessionTransport; server: Server; profile: ToolProfileId }>()
  const requests = createAsyncDrain()
  const sessionClosures = createAsyncDrain()
  const closedSessions = new WeakMap<Server, Promise<void>>()
  const closeFailures: unknown[] = []
  let closing: Promise<void> | undefined

  const closeSession = (sessionServer: Server, transport: McpSessionTransport) => {
    const existing = closedSessions.get(sessionServer)
    if (existing) return existing
    const closed = sessionClosures.run(async () => {
      try { await sessionServer.close() } catch (error) { closeFailures.push(error) }
      try { await transport.close() } catch (error) { closeFailures.push(error) }
    })
    closedSessions.set(sessionServer, closed)
    return closed
  }
  const getActiveSessionIds = () => new Set(sessions.keys())
  const runtimeLoggerConfig = loadConfig()
  const runtimeLogger = runtimeLoggerConfig.logging.enabled
    ? createRuntimeLogger({
        dir: runtimeLoggerConfig.logging.dir,
        namespace: defaultNamespace,
        console: runtimeLoggerConfig.logging.console,
        minLevel: runtimeLoggerConfig.logging.minLevel,
        consoleMinLevel: runtimeLoggerConfig.logging.consoleMinLevel
      })
    : undefined

  const restoreSession = async (sessionId: string, profile: ToolProfileId, isLocalTransport = false) => {
    let activeSessionId: string | undefined = sessionId
    const sessionServer = createConfiguredMcpServer(service, paths, defaultNamespace, () => activeSessionId, getActiveSessionIds, { toolProfile: profile, isLocalTransport })
    let sessionTransport: StreamableHTTPServerTransport
    sessionTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      onsessioninitialized: (sessionIdValue) => {
        if (closing) {
          void closeSession(sessionServer, sessionTransport)
          return
        }
        activeSessionId = sessionIdValue
        runtimeLogger?.info('mcp', 'transport-initialized', { transportFingerprint: transportFingerprint(sessionIdValue) })
        sessions.set(sessionIdValue, {
          transport: sessionTransport,
          server: sessionServer,
          profile
        })
      }
    })
    sessionTransport.onclose = () => {
      const sid = sessionTransport.sessionId
      runtimeLogger?.info('mcp', 'transport-closed', { transportFingerprint: transportFingerprint(sid) })
      if (sid) {
        sessions.delete(sid)
        return
      }
      for (const [entrySid, runtime] of sessions.entries()) {
        if (runtime.transport === sessionTransport) {
          sessions.delete(entrySid)
          break
        }
      }
    }
    await sessionServer.connect(sessionTransport)
    if (closing) {
      await closeSession(sessionServer, sessionTransport)
      throw new Error('runtime_closing')
    }

    const webTransport = (sessionTransport as any)._webStandardTransport
    if (webTransport) {
      webTransport.sessionId = sessionId
      webTransport._initialized = true
    }

    const originalHandleRequest = sessionTransport.handleRequest.bind(sessionTransport)
    sessionTransport.handleRequest = async (reqArg, resArg, bodyArg) => {
      activeSessionId = sessionTransport.sessionId
      return originalHandleRequest(reqArg, resArg, bodyArg)
    }

    const value = {
      transport: sessionTransport,
      server: sessionServer,
      profile
    }
    sessions.set(sessionId, value)
    if (runtimeLogger) {
      runtimeLogger.info('mcp', 'session-id-restored', {
        transportFingerprint: transportFingerprint(sessionId),
        activeSessionCount: sessions.size
      })
    } else {
      console.info(`[codorq-mcp] Restored missing transport fingerprint: ${transportFingerprint(sessionId)}`)
    }
    return value
  }

  let listeningPort = requestedPort

  // Explicit legacy coexistence: only an initialize POST creates a session, always on the fenced
  // transport. No unfenced probe softening, no restore of unknown transport ids (that path patches
  // private SDK fields), no query string. Every refusal is the transport's or a fixed JSON error.
  const handleCoexistenceRequest = async (method: string, req: IncomingMessage, res: ServerResponse, adapter: StorageAdapter) => {
    const parsedBody = method === 'POST' ? await readJsonBody(req) : undefined
    if (closing) {
      writeJson(res, 503, { ok: false, error: 'runtime_closing' })
      return
    }
    const sessionId = firstHeader(req.headers['mcp-session-id'])
    let transport = sessionId ? sessions.get(sessionId)?.transport : undefined
    if (!transport) {
      if (sessionId || method !== 'POST' || !isInitializeRequest(parsedBody)) {
        writeJson(res, sessionId ? 404 : 400, { ok: false, error: 'core_credential_required' })
        return
      }
      transport = await createCoexistenceSession(adapter, isLoopbackRemoteAddress(req.socket?.remoteAddress))
    }
    try { await transport.handleRequest(req, res, parsedBody) } catch { /* refused: the transport destroyed the response */ }
  }

  const createCoexistenceSession = async (adapter: StorageAdapter, isLocalTransport = false): Promise<McpSessionTransport> => {
    let activeSessionId: string | undefined
    const bindings = new Map<string, string>()
    const everBound = new Set<string>()
    const sessionServer = createConfiguredMcpServer(service, paths, defaultNamespace, () => activeSessionId, getActiveSessionIds, { toolProfile: 'legacy-full', transportBindings: bindings, isLocalTransport })
    const runtimeSessionIds = () => {
      const runtimeSessionId = activeSessionId ? bindings.get(activeSessionId) : undefined
      return runtimeSessionId ? [runtimeSessionId] : []
    }
    const bound = () => everBound.size > 0 || runtimeSessionIds().length > 0
    const resolver = (request: LegacyRequestActors) => legacyRequestResolver({ transportId: activeSessionId, runtimeSessionIds, everBound, request })
    const transport = await createLegacyGuardedHttpTransport({
      server: sessionServer,
      adapter,
      dataDir: paths.dataDir,
      endpoint: () => new URL(`http://${host.includes(':') ? `[${host}]` : host}:${listeningPort}${mcpPath}`),
      sessionIdGenerator: () => randomUUID(),
      oninitialized: (sessionIdValue) => {
        if (closing) {
          void closeSession(sessionServer, transport)
          return
        }
        activeSessionId = sessionIdValue
        runtimeLogger?.info('mcp', 'transport-initialized', { transportFingerprint: transportFingerprint(sessionIdValue), coexistence: true })
        sessions.set(sessionIdValue, { transport, server: sessionServer, profile: 'legacy-full' })
      },
      requestActors: (httpMethod, body) => resolver(classifyLegacyRequest({ httpMethod, body, bound: bound() })),
      outputActors: tx => resolver({ argumentActors: [], proofTokens: [], allowEmpty: !bound() })(tx),
      sseKeepAliveMs,
      outputFailure: (notice) => runtimeLogger?.warn('mcp', 'legacy-output-uncertain', { ...notice })
    })
    if (closing) {
      await closeSession(sessionServer, transport)
      throw new Error('runtime_closing')
    }
    transport.onclose = () => {
      runtimeLogger?.info('mcp', 'transport-closed', { transportFingerprint: transportFingerprint(activeSessionId), coexistence: true })
      if (activeSessionId) sessions.delete(activeSessionId)
    }
    return transport
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const method = (req.method || 'GET').toUpperCase()
      const pathname = requestPathname(req, host, requestedPort)

      // Origin validation at the very edge, before health, probe, initialize or session dispatch.
      // A missing CORS layer is not a DNS-rebinding control: an attacker-controlled hostname can
      // resolve to loopback, and the pre-session path accepts shapes browsers send with no
      // preflight. Only Origin is checked here, so header-only GET and protocol-valid session
      // DELETE stay compatible and non-browser clients that send no Origin are unaffected
      // (finding 1537ef76).
      const originRejection = classifyMcpOriginSafety({ headers: req.headers })
      if (originRejection) {
        writeJson(res, originRejection.status, { ok: false, error: originRejection.error })
        return
      }

      if (pathname === healthPath) {
        if (method !== 'GET') {
          writeJson(res, 405, { ok: false, error: 'Method not allowed' })
          return
        }
        writeJson(res, 200, {
          ok: true,
          name: 'codorq',
          version: CODORQ_VERSION,
          namespace: defaultNamespace,
          mode: 'http',
          mcpPath
        })
        return
      }

      if (pathname !== mcpPath) {
        writeJson(res, 404, { ok: false, error: 'Not found' })
        return
      }

      if (coexistence) {
        await handleCoexistenceRequest(method, req, res, coexistence.adapter)
        return
      }

      // A marker installed after startup refuses every MCP request rather than serving it unfenced.
      try { assertNoCoreReaderMarker(paths.dataDir) } catch {
        writeJson(res, 503, { ok: false, error: 'credential_feature_incomplete' })
        return
      }

      // The optional ?profile= is read once here, after the Origin guard and before any session is
      // created, so a rejected value never leaves a session behind.
      let requestedProfile: ToolProfileId | undefined
      try {
        requestedProfile = parseToolProfileQuery(requestSearchParams(req, host, requestedPort))
      } catch (error) {
        if (!(error instanceof ToolProfileError)) throw error
        writeToolProfileRejection(res, error.code, error.message)
        return
      }
      const rejectProfileMismatch = (pinned: ToolProfileId): boolean => {
        if (!requestedProfile || requestedProfile === pinned) return false
        writeToolProfileRejection(res, 'tool_profile_mismatch', `This session is pinned to the ${pinned} tool profile; open a new session to select another.`)
        return true
      }

      if (method === 'POST') {
        const parsedBody = await readJsonBody(req)
        if (closing) {
          writeJson(res, 503, { ok: false, error: 'runtime_closing' })
          return
        }
        const sessionId = firstHeader(req.headers['mcp-session-id'])

        if (sessionId) {
          let existing = sessions.get(sessionId)
          if (existing && rejectProfileMismatch(existing.profile)) return
          if (!existing) {
            existing = await restoreSession(sessionId, requestedProfile ?? 'legacy-full', isLoopbackRemoteAddress(req.socket?.remoteAddress))
          }
          await existing.transport.handleRequest(req, res, parsedBody)
          return
        }

        if (!isInitializeRequest(parsedBody)) {
          // Soften: Antigravity CLI sends a pre-initialize probe (health/capability check).
          // Return 200 OK with a result that mimics what the client might be probing for.
          const method = (parsedBody as any)?.method
          const result: any = {
            name: 'codorq-mcp-server',
            version: CODORQ_VERSION,
            status: 'ready_for_initialize',
            capabilities: {
              logging: {},
              resources: {},
              prompts: {},
              tools: {}
            }
          }

          // If they are probing for specific lists, give them empty ones to prevent discovery errors
          if (method === 'tools/list') result.tools = []
          if (method === 'resources/list') result.resources = []
          if (method === 'prompts/list') result.prompts = []

          writeJson(res, 200, {
            jsonrpc: '2.0',
            id: (parsedBody as any)?.id ?? null,
            result
          })
          return
        }

        let activeSessionId: string | undefined = undefined
        const sessionProfile = requestedProfile ?? 'legacy-full'
        const sessionServer = createConfiguredMcpServer(service, paths, defaultNamespace, () => activeSessionId, getActiveSessionIds, { toolProfile: sessionProfile, isLocalTransport: isLoopbackRemoteAddress(req.socket?.remoteAddress) })
        let sessionTransport: StreamableHTTPServerTransport
        sessionTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionIdValue) => {
            if (closing) {
              void closeSession(sessionServer, sessionTransport)
              return
            }
            activeSessionId = sessionIdValue
            runtimeLogger?.info('mcp', 'transport-initialized', { transportFingerprint: transportFingerprint(sessionIdValue) })
            sessions.set(sessionIdValue, {
              transport: sessionTransport,
              server: sessionServer,
              profile: sessionProfile
            })
          }
        })
        sessionTransport.onclose = () => {
          const sid = sessionTransport.sessionId
          runtimeLogger?.info('mcp', 'transport-closed', { transportFingerprint: transportFingerprint(sid) })
          if (sid) {
            sessions.delete(sid)
            return
          }
          // Fallback when close happens before sessionId is attached.
          for (const [entrySid, runtime] of sessions.entries()) {
            if (runtime.transport === sessionTransport) {
              sessions.delete(entrySid)
              break
            }
          }
        }
        await sessionServer.connect(sessionTransport)
        if (closing) {
          await closeSession(sessionServer, sessionTransport)
          writeJson(res, 503, { ok: false, error: 'runtime_closing' })
          return
        }

        // Capture sessionId for the first handleRequest call
        const originalHandleRequest = sessionTransport.handleRequest.bind(sessionTransport)
        sessionTransport.handleRequest = async (reqArg, resArg, bodyArg) => {
          activeSessionId = sessionTransport.sessionId
          return originalHandleRequest(reqArg, resArg, bodyArg)
        }

        await sessionTransport.handleRequest(req, res, parsedBody)
        return
      }

      if (method === 'GET' || method === 'DELETE') {
        const sessionId = firstHeader(req.headers['mcp-session-id'])
        if (!sessionId) {
          if (method === 'GET') {
            // Soften: Idle GET without session id (capability check) returns 200.
            writeJson(res, 200, {
              name: 'codorq-mcp-server',
              status: 'running',
              message: 'Send an initialize POST request to start an MCP session.'
            })
            return
          }
          writeSessionRecoveryError(service, res, 400, -32000, 'missing_session_id', undefined)
          return
        }
        let existing = sessions.get(sessionId)
        if (existing && rejectProfileMismatch(existing.profile)) return
        if (!existing) {
          existing = await restoreSession(sessionId, requestedProfile ?? 'legacy-full')
        }
        if (method === 'GET') keepStandaloneSseStreamAlive(res, sseKeepAliveMs)
        // No body on GET/DELETE, handleRequest only takes req/res
        await existing.transport.handleRequest(req, res)
        return
      }

      writeJson(res, 405, { ok: false, error: 'Method not allowed' })
    } catch (error) {
      if (!res.headersSent) {
        const tooLarge = error instanceof PayloadTooLargeError
        if (tooLarge) {
          await discardRemainingBody(req, res)
        }
        writeJson(res, tooLarge ? 413 : 500, {
          jsonrpc: '2.0',
          error: {
            code: tooLarge ? -32600 : -32603,
            message: error instanceof Error ? error.message : String(error)
          },
          id: null
        })
      }
    }
  }
  const server = createServer((req, res) => {
    if (closing) {
      writeJson(res, 503, { ok: false, error: 'runtime_closing' })
      return
    }
    void requests.run(() => handleRequest(req, res)).catch(() => res.destroy())
  })

  const watcher = startMemorySyncWatcher(service, paths, {
    enabled: options?.watcher?.enabled ?? false,
    debounceMs: options?.watcher?.debounceMs ?? 600,
    pollMs: options?.watcher?.pollMs ?? 0,
    onSyncError: (error) => {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`Memory watcher sync failed: ${message}`)
    }
  })
  const closeWatcherOnProcessEvent = () => { void watcher.close().catch(() => undefined) }
  const closeWatcher = () => {
    process.off('exit', closeWatcherOnProcessEvent)
    process.off('SIGINT', closeWatcherOnProcessEvent)
    process.off('SIGTERM', closeWatcherOnProcessEvent)
    return watcher.close()
  }

  process.once('exit', closeWatcherOnProcessEvent)
  process.once('SIGINT', closeWatcherOnProcessEvent)
  process.once('SIGTERM', closeWatcherOnProcessEvent)
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(requestedPort, host)
    })
  } catch (error) {
    try { await closeWatcher() } catch (cleanupError) {
      runtimeLogger?.error('mcp', 'startup-cleanup-incomplete', { error: String(cleanupError) })
    }
    throw error
  }

  const address = server.address()
  const boundPort =
    typeof address === 'object' && address && typeof address.port === 'number'
      ? address.port
      : requestedPort
  listeningPort = boundPort

  return {
    host,
    port: boundPort,
    path: mcpPath,
    healthPath,
    close: () => closing ??= Promise.resolve().then(async () => {
      const watcherClosed = closeWatcher().catch(error => { closeFailures.push(error) })
      const stopped = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
      const listenerClosed = stopped.catch(error => { closeFailures.push(error) })
      for (const [sessionId, runtime] of sessions.entries()) {
        sessions.delete(sessionId)
        await closeSession(runtime.server, runtime.transport)
      }
      await requests.close()
      await sessionClosures.close()
      if (closeFailures.length) server.closeAllConnections()
      await Promise.all([watcherClosed, listenerClosed])
      if (closeFailures.length) throw new AggregateError(closeFailures, 'mcp_http_shutdown_incomplete')
    })
  }
}

async function syncMarkdownIndex(
  service: MemoryService,
  paths: { dataDir: string; memoryDir: string; longTermMemoryPath: string }
) {
  await service.syncMarkdownDocs(
    listMarkdownMemoryDocs(paths.dataDir, paths.memoryDir, paths.longTermMemoryPath)
  )
}

function jsonContent(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2)
      }
    ]
  }
}

function normalizeHttpPath(path: string): string {
  const value = path.trim()
  if (!value) return '/mcp'
  return value.startsWith('/') ? value : `/${value}`
}

function requestPathname(req: IncomingMessage, host: string, port: number): string {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`)
  return url.pathname
}

function requestSearchParams(req: IncomingMessage, host: string, port: number): URLSearchParams {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`)
  return url.searchParams
}

function writeToolProfileRejection(res: ServerResponse, code: string, message: string): void {
  writeJson(res, 400, { jsonrpc: '2.0', error: { code: -32602, message, data: { code } }, id: null })
}

function firstHeader(header: string | string[] | undefined): string | undefined {
  if (Array.isArray(header)) return header[0]
  return header
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks = await readBodyWithinLimit(req)
  if (chunks.length === 0) return undefined
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('Invalid JSON body')
  }
}

function writeJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

export const MCP_SESSION_RECOVERY_SEQUENCE = [
  'agent_register',
  'session_start',
  'workspace_my_work'
] as const

export type McpSessionRecoveryReason =
  | 'unknown_session_id'
  | 'initialize_required'
  | 'missing_session_id'

export interface McpSessionRecoveryHint {
  kind: 'mcp_session_recovery'
  reason: McpSessionRecoveryReason
  sequence: readonly string[]
  message: string
  doc: string
}

function buildSessionRecoveryHint(reason: McpSessionRecoveryReason): McpSessionRecoveryHint {
  const messageByReason: Record<McpSessionRecoveryReason, string> = {
    unknown_session_id:
      'MCP session ID is unknown (server likely restarted). Re-initialize the MCP transport, then run the recovery tool sequence. Do not fall back to direct SQL.',
    initialize_required:
      'No MCP session is active. Send an initialize request first, then run the recovery tool sequence. Do not fall back to direct SQL.',
    missing_session_id:
      'Missing MCP session ID on a non-initialize request. Re-initialize the MCP transport, then run the recovery tool sequence. Do not fall back to direct SQL.'
  }
  return {
    kind: 'mcp_session_recovery',
    reason,
    sequence: MCP_SESSION_RECOVERY_SEQUENCE,
    message: messageByReason[reason],
    doc: 'docs/AGENT_GUIDELINES.md#mcp-session-recovery'
  }
}

function writeSessionRecoveryError(
  service: MemoryService,
  res: ServerResponse,
  statusCode: number,
  jsonRpcCode: number,
  reason: McpSessionRecoveryReason,
  sessionId: string | undefined
): void {
  const hint = buildSessionRecoveryHint(reason)
  const code = jsonRpcCode
  const message = reason === 'unknown_session_id'
    ? 'Unknown MCP session ID'
    : reason === 'initialize_required'
      ? 'Bad Request: initialize request required when no MCP session ID is provided'
      : 'Bad Request: Missing MCP session ID'
  writeJson(res, statusCode, {
    jsonrpc: '2.0',
    error: {
      code,
      message,
      data: { recovery: hint }
    },
    id: null
  })

  if (reason === 'unknown_session_id' && sessionId) {
    void service.markAgentTransportDeadAsync(sessionId).catch(() => null)
  }

  const label = sessionId ? `sessionId=${sessionId.slice(0, 8)}…` : 'sessionId=<none>'
  console.warn(`[codorq-mcp] stale-session rejected reason=${reason} ${label}`)
}

export function createConfiguredMcpServer(
  service: MemoryService,
  paths: {
    dataDir: string
    memoryDir: string
    longTermMemoryPath: string
  },
  defaultNamespace: string,
  getSessionId: () => string | undefined,
  getActiveSessionIds: () => Set<string>,
  options: { toolProfile?: ToolProfileId; coreGuard?: CoreMcpRequestGuard; transportBindings?: Map<string, string>; isLocalTransport?: boolean; localCliEntry?: string | null } = {}
): Server {
  const toolProfile = options.toolProfile ?? 'legacy-full'
  const configuredLocalCliEntry = options.isLocalTransport
    ? (options.localCliEntry !== undefined ? options.localCliEntry : resolveVerifiedLocalCliEntry())
    : null
  const config = loadConfig()
  const executionStore = new ExecutionStore(service.getAdapter(), defaultNamespace)
  const runtimeLogger = config.logging.enabled
    ? createRuntimeLogger({
        dir: config.logging.dir,
        namespace: defaultNamespace,
        console: config.logging.console,
        minLevel: config.logging.minLevel,
        consoleMinLevel: config.logging.consoleMinLevel
      })
    : undefined
  const server = new Server(
    { name: 'codorq', version: CODORQ_VERSION },
    { capabilities: { logging: {}, resources: {}, prompts: {}, tools: {} } }
  )
  const channelSocket = resolveChannelSocketPath({
    env: process.env,
    dataDir: paths.dataDir
  })
  const channelSocketPath = channelSocket.socketPath
  // A guarded coexistence session shares this map with its transport, which fences by it.
  const transportToRuntimeSessionIds = options.transportBindings ?? new Map<string, string>()
  // The agent occupying this transport, from the binding it earned and never from the arguments; the
  // same resolution approval_resolve uses. An explicit actorAgentId may only confirm it.
  const resolveTransportOccupantAsync = async (
    svc: MemoryService,
    transportSessionId: string | undefined,
    runtimeSessionId: string | undefined
  ): Promise<{ agentId: string; workspaceId: string; runtimeSessionId: string } | undefined> => {
    for (const candidate of [runtimeSessionId, transportSessionId]) {
      if (!candidate) continue
      const runtimeSession = await svc.getRuntimeSessionByIdAsync(candidate)
      if (runtimeSession?.agentId) return { agentId: runtimeSession.agentId, workspaceId: runtimeSession.workspaceId, runtimeSessionId: runtimeSession.sessionId }
    }
    if (!transportSessionId) return undefined
    const persisted = await svc.getRuntimeSessionByMcpTransportIdAsync(transportSessionId)
    return persisted?.agentId ? { agentId: persisted.agentId, workspaceId: persisted.workspaceId, runtimeSessionId: persisted.sessionId } : undefined
  }
  // Delta check-ins without asking the lead to thread a cursor: the server remembers the last
  // nextCursor it handed each lead. Worker, reviewer, and QA callers receive a full baseline
  // unless they explicitly pass a cursor, because their role-pull queues must never disappear
  // after compaction. The memory is reset on every session boundary and expires after a bounded
  // interval so a caller that lost local state is re-baselined. `cursor: "full"` forces a
  // baseline at any time.
  const agentMyWorkCursors = new Map<string, { cursor: string; baselineAt: number }>()
  const MY_WORK_AUTO_CURSOR_MAX_AGE_MS = 10 * 60 * 1000

  // This map is per transport connection and dies with the process, so every binding is also
  // persisted on the runtime session row. Without that, a reconnect or a runtime restart leaves
  // the transport unbound and tools that carry no agent id in their arguments (capture_checkpoint)
  // silently lose their actor (task 7d7a55e6).
  const bindTransportToRuntimeSession = async (
    transportSessionId: string | undefined,
    runtimeSessionId: string | undefined
  ): Promise<void> => {
    if (!transportSessionId || !runtimeSessionId) return
    // A runtime identity has one current MCP transport. When a client reconnects with a new
    // transport id, retaining the old in-memory entry would leave both connections authorized
    // even though the durable session row names only the new one.
    for (const [candidateTransportId, candidateRuntimeSessionId] of transportToRuntimeSessionIds) {
      if (candidateRuntimeSessionId === runtimeSessionId && candidateTransportId !== transportSessionId) {
        transportToRuntimeSessionIds.delete(candidateTransportId)
      }
    }
    transportToRuntimeSessionIds.set(transportSessionId, runtimeSessionId)
    try {
      await service.bindMcpTransportSessionAsync({ transportSessionId, runtimeSessionId })
      runtimeLogger?.info('mcp', 'transport-identity-bound', { transportFingerprint: transportFingerprint(transportSessionId), runtimeSessionId })
    } catch (error) {
      runtimeLogger?.warn('mcp', 'transport-binding-persist-failed', {
        transportSessionId: transportSessionId.slice(0, 8),
        runtimeSessionId,
        error: error instanceof Error ? error.message : String(error)
      })
      // Under a reader marker the durable binding is part of the legacy fence: decided per
      // request, a lost binding fails the call instead of leaving the transport fenced by
      // memory alone. Unmarked legacy keeps the best-effort warning.
      try { assertNoCoreReaderMarker(paths.dataDir) } catch { throw error }
    }
  }

  // session_start and agent_register bind the calling transport to the runtime session they
  // attach to, and both accept the agent and session ids as plain arguments. Those ids are visible
  // to every workspace participant, so attaching a transport to an existing agent it has not bound
  // itself would hand the caller that agent's identity and its continuation checkpoint (QA
  // f6fd467c). That holds for a lapsed agent too: an idle pane expires within one TTL while still
  // alive (finding 6a27b469). An existing agent is reached only through the transport that bound
  // it or an identity_adopt proof minted inside its pane. Matching public session/pane ids
  // identifies the target, never authenticates a newly connected HTTP transport.
  const findAgentBlockingAttach = async (input: {
    workspaceId: string
    boundRuntimeSessionId: string | undefined
    agentIds: Array<string | undefined>
    runtimeSessionId?: string
  }): Promise<AgentInstanceRecord | undefined> => {
    const candidates: AgentInstanceRecord[] = []
    for (const agentId of new Set(input.agentIds.filter((id): id is string => Boolean(id)))) {
      const agent = await service.getAgentInstanceByIdAsync(agentId)
      if (agent) candidates.push(agent)
    }
    if (input.runtimeSessionId) {
      const sessionHolders = (await service.listActiveAgentInstancesAsync(input.workspaceId, { includeHistoricalRoster: true }))
        .filter((agent) => agent.sessionId === input.runtimeSessionId)
      candidates.push(...sessionHolders)
    }
    return candidates.find((agent) =>
      agent.workspaceId === input.workspaceId
      && Boolean(agent.sessionId)
      && agent.sessionId !== input.boundRuntimeSessionId
    )
  }

  const agentAttachRefusal = (
    toolName: string,
    agent: AgentInstanceRecord,
    reason = 'identity_bound_to_another_transport'
  ) => ({
    isError: true,
    content: [{
      type: 'text' as const,
      text: JSON.stringify({
        ok: false,
        error: 'agent_attach_refused',
        reason,
        agentId: agent.id,
        message: `${toolName} cannot attach this transport to ${agent.displayName || agent.id}: verified same-session and same-live-pane continuity was not established. Resolve the pane in the shell and retry with its actual value (for example primaryPaneId="$TMUX_PANE", never the literal \${TMUX_PANE}). If it is your own identity, bind with identity_adopt: Claude panes use the Identity Proof line from the SessionStart hook; any pane can mint one from inside that pane with \`node <Codorq runtime root>/dist/index.js identity-proof-mint --workspace <id> --agent-id <id> --tmux-pane "$TMUX_PANE" --session <runtime session id>\`. If the session or pane really changed, run \`codorq session-takeover-request --workspace <id> --agent-id <id> --session-id <new>\`, have the operator approve it in the Cockpit, then run \`codorq session-takeover ... --approval-id <id>\`. Exact same-session/same-live-pane continuity can repair a missing session row; a same-session move requires proven old-pane absence and an unoccupied destination. Only identity_continuity_unrecoverable permits exactly one replacement, followed by durable task/lead recovery. When that verdict applies, the replacement comes from a fresh conversation in the pane, never from the resumed one: its SessionStart hook registers it, and the agent binds with the printed identityProof on workspace_my_work or identity_adopt instead of calling agent_register. Never register a duplicate identity. Nothing was changed.`,
        recovery: {
          proof: 'Use the SessionStart Identity Proof with identity_adopt, or mint a proof from inside the bound pane with identity-proof-mint.',
          takeover: 'For an intentional pane/session change, use session-takeover-request, operator Cockpit approval, then session-takeover with the approval id.'
        }
      })
    }]
  })

  // Diagnose an unverified reconnect without granting authority. Even exact session/live-pane
  // continuity consists of public ids; only a credential minted by the trusted in-pane route
  // can prove transport B belongs to that occupant. Missing hook proof uses local proof mint.
  const unverifiedAttachReason = async (input: {
    workspaceId: string
    agentId: string
    sessionId?: string
    primaryPaneId?: string
    boundRuntimeSessionId?: string
  }): Promise<{ ok: false; reason: string }> => {
    if (input.boundRuntimeSessionId) return { ok: false, reason: 'transport_already_bound' }
    const runtimeSessionId = input.sessionId?.trim()
    const primaryPaneId = input.primaryPaneId?.trim()
    if (!runtimeSessionId) return { ok: false, reason: 'runtime_session_missing' }
    if (!primaryPaneId || !/^%\d+$/.test(primaryPaneId)) {
      return { ok: false, reason: primaryPaneId?.includes('TMUX_PANE') ? 'unresolved_tmux_pane' : 'pane_id_invalid' }
    }
    const agent = await service.getAgentInstanceByIdAsync(input.agentId)
    if (!agent || agent.workspaceId !== input.workspaceId || !['active', 'idle'].includes(agent.status)) {
      return { ok: false, reason: 'agent_not_live' }
    }
    if (agent.family !== 'claude') return { ok: false, reason: 'family_requires_identity_proof' }
    if (agent.sessionId !== runtimeSessionId) return { ok: false, reason: 'runtime_session_mismatch' }
    const runtimeSession = await service.getRuntimeSessionByIdAsync(runtimeSessionId)
    if (!runtimeSession || runtimeSession.agentId !== input.agentId || runtimeSession.workspaceId !== input.workspaceId || runtimeSession.status !== 'active') {
      return { ok: false, reason: 'runtime_session_not_live' }
    }
    const binding = await service.getTerminalBinding(input.agentId, input.workspaceId)
    if (!binding || binding.sessionId !== runtimeSessionId || binding.tmuxPaneId !== primaryPaneId || ['replaced', 'transport_dead'].includes(binding.status)) {
      return { ok: false, reason: 'terminal_binding_mismatch' }
    }
    if (runtimeSession.primaryPaneId && runtimeSession.primaryPaneId !== primaryPaneId) {
      return { ok: false, reason: 'runtime_pane_mismatch' }
    }
    if (!await service.resolveTmuxPaneByIdAsync(primaryPaneId)) return { ok: false, reason: 'pane_not_live' }
    const priorTransportSessionId = await service.getMcpTransportSessionIdForRuntimeSessionAsync(runtimeSessionId)
    if (!priorTransportSessionId) return { ok: false, reason: 'prior_transport_unverified' }
    return { ok: false, reason: 'pane_origin_proof_required' }
  }

  let registeredToolNames: Set<string> | undefined
  const isRegisteredToolName = (name: string) =>
    (registeredToolNames ??= new Set(listTools().tools.map((tool) => tool.name))).has(name)

  // Discovery only: tools/call keeps dispatching the full registered manifest through each
  // handler's own guards, so a profile never grants or blocks a call.
  let profileCatalogue: ToolCatalogue | undefined
  const profileCatalogueForSession = () => {
    if (profileCatalogue) return profileCatalogue
    try {
      profileCatalogue = buildToolCatalogue(mcpRegistrationDescriptors())
    } catch (error) {
      if (error instanceof ToolProfileError) {
        const names = error.names.length ? `: ${error.names.join(', ')}` : ''
        throw new McpError(ErrorCode.InternalError, `tool_profile_catalogue_invalid (${error.code})${names}`)
      }
      throw error
    }
    return profileCatalogue
  }

  // Answered from the server's own profile and manifest before any session, identity, liveness or
  // service work, so the call reads no actor, workspace, credential, hold or host state.
  const capabilitiesCallResult = (rawArgs: unknown) => {
    try {
      return jsonContent(describeCapabilities(profileCatalogueForSession(), toolProfile, rawArgs))
    } catch (error) {
      if (error instanceof ToolProfileError) {
        return { ...jsonContent({ ok: false, error: { code: error.code, message: error.message } }), isError: true }
      }
      throw error
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // Build opted-in discovery from the static closed catalogue, before any
    // legacy logger, actor or service lookup. The result is still private.
    if (toolProfile !== 'legacy-full') {
      const read = () => {
        const response = listTools()
        const names = new Set(selectProfileTools(profileCatalogueForSession(), toolProfile).map((tool) => tool.name))
        return { ...response, tools: [...response.tools, taskTransitionTool, capabilitiesTool].filter((tool) => names.has(tool.name)) }
      }
      return options.coreGuard ? options.coreGuard.protocol('tools/list', read) : read()
    }
    const read = () => {
      runtimeLogger?.debug('mcp', 'list-tools-start', {})
      const response = listTools()
      runtimeLogger?.debug('mcp', 'list-tools-end', { toolCount: response.tools.length })
      return response
    }
    return options.coreGuard ? options.coreGuard.protocol('tools/list', read) : read()
  })

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const read = () => ({ resources: [] })
    return options.coreGuard ? options.coreGuard.protocol('resources/list', read) : read()
  })

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    const read = () => ({ prompts: [] })
    return options.coreGuard ? options.coreGuard.protocol('prompts/list', read) : read()
  })

  server.setRequestHandler(SetLevelRequestSchema, async () => {
    const read = () => ({})
    return options.coreGuard ? options.coreGuard.protocol('logging/setLevel', read) : read()
  })

  const handleToolCall = async (request: CallToolRequest) => {
    const { name, arguments: rawArgs } = request.params
    const startedAt = Date.now()
    const sessionId = getSessionId()

    // Integrity Guard: Instantiate a session-aware service for this call
    let sessionService = sessionId
      ? service.withMcpSession(sessionId, channelSocketPath)
      : service

    const boundRuntimeSessionId = sessionId ? transportToRuntimeSessionIds.get(sessionId) : undefined

    // Capture the bound agent's identity BEFORE touchLiveness — otherwise touchLiveness
    // silently reactivates expired agents on every MCP call, hiding the signal that
    // `agent_register` needs to auto-inject `warmStartFrom` (see task 61567a6b).
    let preTouchExpiredBoundAgentId: string | undefined
    let preTouchBoundAgent:
      | { id: string; workspaceId: string; family: string; status: string }
      | undefined
    if (boundRuntimeSessionId && name === 'agent_register') {
      try {
        const rSession = await sessionService.getRuntimeSessionByIdAsync(boundRuntimeSessionId)
        const boundAgentId = rSession?.agentId
        if (boundAgentId) {
          const boundAgent = await sessionService.getAgentInstanceByIdAsync(boundAgentId)
          if (boundAgent) {
            preTouchBoundAgent = {
              id: boundAgent.id,
              workspaceId: boundAgent.workspaceId,
              family: boundAgent.family,
              status: boundAgent.status
            }
          }
          if (boundAgent && (boundAgent.status === 'expired' || boundAgent.status === 'transport_dead')) {
            preTouchExpiredBoundAgentId = boundAgentId
          }
        }
      } catch (error) {
        runtimeLogger?.warn('mcp', 'agent-register-pre-touch-probe-failed', {
          transportSessionId: sessionId?.slice(0, 8),
          runtimeSessionId: boundRuntimeSessionId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }

    let activeRuntimeSessionId = boundRuntimeSessionId
    let transportRevalidationFailed = false

    // Each Streamable HTTP transport owns its own configured MCP server instance, so replacing
    // the durable binding from transport B cannot directly delete transport A's private map.
    // Revalidate mapped authority against the single durable transport id on every request; a
    // replaced transport becomes unbound before any actor authorization or liveness touch.
    if (sessionId && activeRuntimeSessionId) {
      try {
        const currentTransportSessionId = await service.getMcpTransportSessionIdForRuntimeSessionAsync(activeRuntimeSessionId)
        if (currentTransportSessionId && currentTransportSessionId !== sessionId) {
          runtimeLogger?.info('mcp', 'transport-identity-replaced', { transportFingerprint: transportFingerprint(sessionId), replacementFingerprint: transportFingerprint(currentTransportSessionId), runtimeSessionId: activeRuntimeSessionId })
          transportToRuntimeSessionIds.delete(sessionId)
          activeRuntimeSessionId = undefined
        }
      } catch (error) {
        transportRevalidationFailed = true
        runtimeLogger?.warn('mcp', 'transport-binding-revalidation-failed', {
          transportSessionId: sessionId.slice(0, 8),
          runtimeSessionId: activeRuntimeSessionId,
          error: error instanceof Error ? error.message : String(error)
        })
        // An unverifiable binding must not authorize this request, and a second durable read
        // must not rebind it either. The map entry stays, so the next request revalidates.
        return {
          isError: true,
          content: [{ type: 'text', text: TRANSPORT_BINDING_REVALIDATION_FAILED }]
        }
      }
    }

    // identity_adopt is excluded from every implicit binding and liveness step below: a failed
    // adopt must leave no trace, and a successful one binds explicitly.
    if (sessionId && !activeRuntimeSessionId && !['agent_register', 'session_start', 'session_heartbeat', 'identity_adopt'].includes(name)) {
      // The in-memory map missed — a reconnected transport or a restarted runtime. The durable
      // binding on the runtime session row survives both, and is only trusted while its agent is
      // still live so a stale row cannot revive an expired identity through touchLiveness.
      try {
        const persisted = await sessionService.getRuntimeSessionByMcpTransportIdAsync(sessionId)
        const persistedAgent = persisted?.agentId
          ? await sessionService.getAgentInstanceByIdAsync(persisted.agentId)
          : null
        if (persisted && persistedAgent && (persistedAgent.status === 'active' || persistedAgent.status === 'idle')) {
          activeRuntimeSessionId = persisted.sessionId
          transportToRuntimeSessionIds.set(sessionId, persisted.sessionId)
          runtimeLogger?.info('mcp', 'transport-identity-restored', { transportFingerprint: transportFingerprint(sessionId), runtimeSessionId: persisted.sessionId })
        }
      } catch (error) {
        // No verified persisted binding; the transport remains unbound.
        runtimeLogger?.warn('mcp', 'transport-identity-lookup-failed', { transportFingerprint: transportFingerprint(sessionId) })
      }
    }

    // No argument identifies the caller of an unbound transport: agentId is often the subject of the
    // call (agent_brief_get on a peer), and even actorAgentId is only a claim. A binding inferred from
    // either stuck to the transport and refreshed the named agent's liveness on every later call
    // (task fa36ddd1, finding 4d1350e2). Only agent_register, session_start and identity_adopt bind
    // a transport, and only a bound transport refreshes liveness here.
    if (activeRuntimeSessionId && name !== 'agent_register' && name !== 'identity_adopt' && name !== 'workspace_my_work') {
      // Prevent active agents from expiring while they are making MCP calls
      // Use the runtime session ID, not the MCP transport ID!
      // Skip for agent_register: it is identity establishment, not work; touching
      // here would silently reactivate expired agents and defeat the warmStartFrom
      // reclaim path (which requires status='expired' or no live session).
      // Check-in validates stale identity and presence before its own recovery/touch/ACK.
      await sessionService.touchLivenessAsync(activeRuntimeSessionId, undefined, !['session_start', 'session_heartbeat'].includes(name))
    }
    if (sessionId && activeRuntimeSessionId) {
      sessionService = service.withMcpSession(sessionId, channelSocketPath, activeRuntimeSessionId)
    }

    runtimeLogger?.debug('mcp', 'tool-call-start', {
      tool: name,
      argSummary: summarizeToolArgs(rawArgs),
      sessionId: sessionId?.slice(0, 8)
    }, `tool=${name}`)

    try {
      // Workspace boundary guard
      if (['workspace_bootstrap', 'workspace_my_work', 'workspace_claim_lead', 'agent_register', 'channel_read'].includes(name)) {
        const inputArgs = asObject(rawArgs || {})
        const requestedWorkspaceId = readText(inputArgs.workspaceId)
        if (requestedWorkspaceId) {
          const envPinnedWorkspaceId = readText(process.env.CODORQ_WORKSPACE_ID)
          if (envPinnedWorkspaceId && requestedWorkspaceId !== envPinnedWorkspaceId) {
            const error = new Error(`workspace_env_pin_mismatch: Requested workspace '${requestedWorkspaceId}' does not match CODORQ_WORKSPACE_ID '${envPinnedWorkspaceId}'.`)
            Object.assign(error, { code: 'workspace_env_pin_mismatch' })
            throw error
          }
        }
      }

      let result: Record<string, unknown>

      // Same occupant rule as workspace_agent_prompt: an identity inferred from this call's own
      // arguments is the caller's claim, not a verified caller.
      const assertAgentLifecycleCaller = async (
        tool: 'agent_update' | 'agent_unregister',
        targetAgentId: string,
        requestedRoles?: readonly string[]
      ): Promise<void> => {
        const target = await sessionService.getAgentInstanceByIdAsync(targetAgentId)
        if (!target) return
        const callerAgentId = await resolveActorAgentIdFromMcpSession(
          sessionService, sessionId, undefined, activeRuntimeSessionId
        )
        const caller = callerAgentId ? await sessionService.getAgentInstanceByIdAsync(callerAgentId) : null
        const workspace = await sessionService.getWorkspaceByIdAsync(target.workspaceId)
        const refusal = authorizeAgentLifecycleCall({
          tool,
          caller,
          target,
          workspaceLeadAgentId: workspace?.leadAgentId,
          requestedRoles
        })
        if (refusal) throw new Error(`${tool} refused (${refusal.reason}): ${refusal.message}`)
      }

      switch (name) {
        case 'search_memory': {
          const input = SearchMemorySchema.parse(rawArgs || {})
          const workspaceId = input.namespace || undefined
          const results = await retryLockedOperation(
            'search_memory',
            workspaceId,
            () => sessionService.searchMemory(input.query, {
              limit: input.limit,
              days: input.days,
              agent: input.agent,
              namespace: input.namespace || defaultNamespace,
              projectPath: input.projectPath,
              scope: input.scope,
              memoryType: input.memoryType,
              topic: input.topic,
              policy: input.policy,
              sensitivity: input.sensitivity,
              includeArchived: input.includeArchived,
              excludeDistill: input.excludeDistill ?? input.excludeDream,
              preferNonDistill: input.preferNonDistill ?? input.preferNonDream
            }),
            runtimeLogger
          )
          result = jsonContent(results)
          break
        }

        case 'save_memory': {
          const input = SaveMemorySchema.parse(rawArgs || {})
          await retryLockedOperation(
            'save_memory',
            undefined,
            async () => {
              await sessionService.upsertSessionAsync({
                id: input.sessionId,
                agent: input.agent,
                projectPath: input.projectPath,
                title: input.title,
                sensitivity: input.sensitivity,
                metadata: input.metadata
              })
              if (input.role && input.content) {
                await sessionService.addMessageAsync({
                  sessionId: input.sessionId,
                  role: input.role,
                  content: input.content,
                  metadata: input.metadata
                })
              }
            },
            runtimeLogger
          )
          result = jsonContent({ ok: true, sessionId: input.sessionId })
          break
        }

        case 'get_context': {
          const input = GetContextSchema.parse(rawArgs || {})
          const context = await retryLockedOperation(
            'get_context',
            undefined,
            () => sessionService.getSessionContextAsync(input.sessionId, input.limit),
            runtimeLogger
          )
          result = jsonContent(context)
          break
        }

        case 'save_lesson': {
          const input = SaveLessonSchema.parse(rawArgs || {})
          const id = await retryLockedOperation(
            'save_lesson',
            undefined,
            async () => {
              const lessonId = await sessionService.saveLessonAsync(input)
              const projectPath = await resolveMemoryProjectPath(sessionService, input)
              appendDailyMemoryEntry(paths.memoryDir, {
                note: `[${input.category}] ${input.title} - ${input.insight}`,
                scope: 'lessons',
                agent: input.agent,
                sessionId: input.sessionId,
                projectPath,
                tags: input.tags,
                importance: input.importance,
                sensitivity: input.sensitivity,
                supersedes: input.supersedesId,
                type: 'lesson',
                memoryType: input.memoryType || 'lesson',
                topic: input.topic,
                sourceRef: input.sourceRef,
                confidence: mapNumericConfidenceToMemoryConfidence(input.confidence)
              })
              await syncMarkdownIndex(service, paths)
              return lessonId
            },
            runtimeLogger
          )
          result = jsonContent({ ok: true, lessonId: id })
          break
        }

        case 'forget': {
          const input = ForgetSchema.parse(rawArgs || {})
          const deleted = await retryLockedOperation(
            'forget',
            undefined,
            () => sessionService.forgetSessionAsync(input.sessionId),
            runtimeLogger
          )
          result = jsonContent({ ok: deleted, sessionId: input.sessionId })
          break
        }

        case 'memory_get': {
          const input = MemoryGetSchema.parse(rawArgs || {})
          const out = readMemorySlice(
            paths.dataDir,
            paths.memoryDir,
            paths.longTermMemoryPath,
            input.path,
            input.startLine,
            input.endLine
          )
          if (!out) {
            result = {
              isError: true,
              content: [{
                type: 'text',
                text: 'Memory file not found or invalid path. Allowed: MEMORY.md, daily.md, memory/*.md (including memory/session/YYYY-MM-DD.md). Channel logs are not readable via memory_get.'
              }]
            }
            break
          }
          result = jsonContent(out)
          break
        }

        case 'memory_flush': {
          const input = MemoryFlushSchema.parse(rawArgs || {})
          const projectPath = await resolveMemoryProjectPath(sessionService, input)
          const daily = appendDailyMemoryEntry(paths.memoryDir, {
            note: input.note,
            scope: input.scope,
            agent: input.agent,
            sessionId: input.sessionId,
            projectPath,
            tags: input.tags,
            importance: input.importance,
            sensitivity: input.sensitivity,
            supersedes: input.supersedes,
            key: input.key,
            type: input.type,
            memoryType: input.memoryType,
            topic: input.topic,
            sourceRef: input.sourceRef,
            confidence: input.confidence
          })
          const longTerm =
            input.longTermTitle && input.longTermContent
              ? appendLongTermMemory(
                  paths.longTermMemoryPath,
                  input.longTermTitle,
                  input.longTermContent
                )
              : null
          await syncMarkdownIndex(service, paths)
          result = jsonContent({
            ok: true,
            dailyPath: daily.path,
            longTermPath: longTerm?.path || null
          })
          break
        }

        case 'memory_post_status': {
          const input = MemoryPostStatusSchema.parse(rawArgs || {})
          const projectPath = await resolveMemoryProjectPath(sessionService, input)
          const daily = appendDailyMemoryEntry(paths.memoryDir, {
            note: input.status,
            scope: 'collaboration',
            agent: input.agent,
            sessionId: input.sessionId,
            projectPath,
            tags: [...(input.tags || []), 'status'],
            type: 'status',
            memoryType: 'status',
            topic: input.topic,
            sourceRef: input.sourceRef,
            confidence: input.confidence
          })
          await syncMarkdownIndex(service, paths)
          result = jsonContent({ ok: true, path: daily.path })
          break
        }

        case 'memory_upsert': {
          const input = MemoryUpsertSchema.parse(rawArgs || {})
          const projectPath = await resolveMemoryProjectPath(sessionService, input)
          if (input.curated) {
            const sourceCandidateId = input.sourceRef?.kind === 'memory_candidate' && typeof input.sourceRef.id === 'string'
              ? input.sourceRef.id
              : undefined
            const sourceCandidate = sourceCandidateId
              ? await service.getMemoryCandidateAsync(sourceCandidateId)
              : null
            const acceptedCandidate = sourceCandidate?.status === 'accepted'
            if (!acceptedCandidate) {
              result = {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: 'curated_memory_requires_review',
                    message: 'Curated memory writes require an accepted memory_candidate sourceRef. Use the operator/lead maintenance path to create or accept a curated memory candidate first.'
                  }, null, 2)
                }]
              }
              break
            }
            const curatedScope = input.scope === 'global' ? 'global' : 'workspace'
            try {
              const { layer } = await service.applyAcceptedMemoryCandidateToCuratedAsync(sourceCandidateId!, {
                scope: curatedScope,
                projectPath,
                key: input.key,
                value: input.value,
                topic: input.topic || input.memoryType
              })
              liveEventBus.publish({
                type: 'memory.upserted',
                workspaceId: typeof input.sourceRef?.id === 'string' && input.sourceRef.kind === 'workspace' ? input.sourceRef.id : undefined,
                payload: {
                  path: layer.path,
                  scope: curatedScope,
                  key: input.key,
                  memoryType: input.memoryType || 'preference',
                  topic: input.topic || null,
                  curated: true,
                  utilizationPercent: layer.utilizationPercent
                }
              })
              result = jsonContent({ ok: true, curated: true, layer })
            } catch (error) {
              if (error instanceof CuratedMemoryBudgetError) {
                result = {
                  isError: true,
                  content: [{
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      error: 'curated_memory_budget_exceeded',
                      message: error.message,
                      path: error.path,
                      budgetChars: error.budgetChars,
                      attemptedChars: error.attemptedChars,
                      currentChars: error.currentChars,
                      utilization: error.utilization,
                      currentEntries: error.entryKeys
                    }, null, 2)
                  }]
                }
                break
              }
              if (error instanceof Error && [
                'curated_memory_candidate_already_applied',
                'curated_memory_candidate_missing_target',
                'curated_memory_candidate_mismatch',
                'curated_memory_requires_review'
              ].includes(error.message)) {
                result = {
                  isError: true,
                  content: [{
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      error: error.message,
                      message: error.message === 'curated_memory_candidate_mismatch'
                        ? 'Curated memory writes must match the accepted memory_candidate curatedTarget and reviewed summary exactly.'
                        : error.message === 'curated_memory_candidate_already_applied'
                          ? 'This accepted memory_candidate has already been applied to curated memory.'
                          : error.message === 'curated_memory_candidate_missing_target'
                            ? 'Accepted memory_candidate is missing metadata.curatedTarget.'
                            : 'Curated memory writes require an accepted memory_candidate sourceRef.'
                    }, null, 2)
                  }]
                }
                break
              }
              throw error
            }
            break
          }
          const daily = appendDailyMemoryEntry(paths.memoryDir, {
            note: input.value,
            scope: input.scope || 'preferences',
            agent: input.agent,
            sessionId: input.sessionId,
            projectPath,
            key: input.key,
            sensitivity: input.sensitivity,
            importance: input.importance,
            type: 'upsert',
            memoryType: input.memoryType || 'preference',
            topic: input.topic,
            sourceRef: input.sourceRef,
            confidence: input.confidence
          })
          await syncMarkdownIndex(service, paths)
          liveEventBus.publish({
            type: 'memory.upserted',
            workspaceId: typeof input.sourceRef?.id === 'string' && input.sourceRef.kind === 'workspace' ? input.sourceRef.id : undefined,
            payload: {
              path: daily.path,
              scope: input.scope || 'preferences',
              key: input.key || null,
              memoryType: input.memoryType || 'preference',
              topic: input.topic || null
            }
          })
          result = jsonContent({ ok: true, path: daily.path })
          break
        }

        case 'memory_loop': {
          const input = MemoryLoopInputSchema.parse(rawArgs || {})
          const actorAgentId = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, input.workspaceId, activeRuntimeSessionId)
          const receipt = await sessionService.withVerifiedActor(actorAgentId).memoryLoopAsync(input)
          result = jsonContent({ ok: true, ...receipt })
          break
        }

        case 'memory_candidate_create': {
          const input = MemoryCandidateCreateSchema.parse(rawArgs || {})
          const source = input.source === 'dream' ? 'distill' : input.source
          const distillRunId = input.distillRunId || input.dreamRunId
          const metadata = {
            ...(input.metadata || {}),
            ...(input.curatedTarget ? { curatedTarget: input.curatedTarget } : {})
          }
          const candidate = await sessionService.createMemoryCandidateAsync({
            ...input,
            source,
            distillRunId,
            metadata
          })
          result = jsonContent({ ok: true, candidate })
          break
        }

        case 'memory_candidate_list': {
          const input = MemoryCandidateListSchema.parse(rawArgs || {})
          const candidates = await sessionService.listMemoryCandidatesAsync({
            ...input,
            distillRunId: input.distillRunId || input.dreamRunId
          })
          result = jsonContent({ ok: true, candidates })
          break
        }

        case 'memory_candidate_get': {
          const input = MemoryCandidateGetSchema.parse(rawArgs || {})
          const candidate = await sessionService.getMemoryCandidateAsync(input.id)
          if (!candidate) {
            result = {
              isError: true,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: 'memory_candidate_not_found',
                  message: `Memory candidate not found: ${input.id}`
                }, null, 2)
              }]
            }
            break
          }
          result = jsonContent({ ok: true, candidate })
          break
        }

        case 'memory_candidate_update': {
          const input = MemoryCandidateUpdateSchema.parse(rawArgs || {})
          const existing = await sessionService.getMemoryCandidateAsync(input.id)
          if (!existing) {
            result = {
              isError: true,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: 'memory_candidate_not_found',
                  message: `Memory candidate not found: ${input.id}`
                }, null, 2)
              }]
            }
            break
          }
          try {
            const metadata = input.curatedTarget
              ? { ...(existing.metadata || {}), ...(input.metadata || {}), curatedTarget: input.curatedTarget }
              : input.metadata
            const candidate = await sessionService.updateMemoryCandidateAsync(input.id, {
              status: input.status,
              decidedBy: input.decidedBy,
              summary: input.summary,
              metadata,
              curatedTarget: input.curatedTarget
            })
            result = jsonContent({ ok: true, candidate })
          } catch (error) {
            if (error instanceof CuratedMemoryBudgetError) {
              result = {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: 'curated_memory_budget_exceeded',
                    message: error.message,
                    path: error.path,
                    budgetChars: error.budgetChars,
                    attemptedChars: error.attemptedChars,
                    currentChars: error.currentChars,
                    utilization: error.utilization,
                    currentEntries: error.entryKeys
                  }, null, 2)
                }]
              }
              break
            }
            if (error instanceof Error && [
              'curated_memory_candidate_already_applied',
              'curated_memory_candidate_missing_target',
              'curated_memory_candidate_mismatch',
              'curated_memory_requires_review'
            ].includes(error.message)) {
              result = {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: error.message,
                    message: error.message === 'curated_memory_candidate_already_applied'
                      ? 'This memory candidate has already been applied to curated memory.'
                      : error.message === 'curated_memory_candidate_missing_target'
                        ? 'Accepted memory candidate is missing metadata.curatedTarget.'
                        : error.message === 'curated_memory_candidate_mismatch'
                          ? 'Curated memory writes must match the accepted memory candidate target and reviewed summary.'
                          : 'Curated memory writes require an accepted memory candidate.'
                  }, null, 2)
                }]
              }
              break
            }
            throw error
          }
          break
        }

        case 'approval_create': {
          const input = ApprovalRequestCreateInputSchema.parse(rawArgs || {})
          let requesterContext: { actorAgentId: string; actorWorkspaceId: string; actorSessionId: string } | undefined
          if (input.requestType === RETENTION_ATTESTATION_REQUEST) {
            const occupant = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, input.workspaceId, activeRuntimeSessionId)
            const actor = occupant ? await sessionService.getAgentInstanceByIdAsync(occupant) : null
            if (!actor?.sessionId || actor.id !== occupant || (actor.status !== 'active' && actor.status !== 'idle')) {
              throw new Error('Shared-source retention requires a live transport-bound requester.')
            }
            requesterContext = { actorAgentId: actor.id, actorWorkspaceId: actor.workspaceId, actorSessionId: actor.sessionId }
          }
          const approval = await retryLockedOperation(
            'approval_create',
            input.workspaceId,
            () => sessionService.createApprovalRequestAsync(input, requesterContext),
            runtimeLogger
          )
          const requester = await sessionService.getAgentInstanceByIdAsync(approval.agentId)
          const workspace = await sessionService.getWorkspaceByIdAsync(approval.workspaceId)
          const operatorLinks = buildApprovalOperatorLinks({
            approval,
            family: requester?.family,
            webBaseUrl: process.env.CODORQ_WEB_BASE_URL,
            namespace: workspace?.namespace,
            cliEntry: servingCliEntry()
          })
          result = jsonContent({ ok: true, approval, operatorLinks })
          break
        }

        case 'approval_resolve': {
          const input = ApprovalRequestResolveInputSchema.parse(rawArgs || {})
          // The occupant comes from the transport binding, never from the arguments: an explicit
          // actorAgentId may only confirm it. The shared resolver rechecks that the durable binding
          // still names this transport, so an alias revoked by identity_adopt cannot decide. Resolving
          // without a workspace filter keeps a cross-workspace caller identifiable so the refusal
          // names the real reason; its workspace comes only from the live agent row.
          let occupant: { agentId: string; workspaceId: string } | undefined
          const occupantAgentId = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, undefined, activeRuntimeSessionId)
          if (occupantAgentId) {
            const actor = await sessionService.getAgentInstanceByIdAsync(occupantAgentId)
            if (!actor || actor.id !== occupantAgentId || !actor.workspaceId || (actor.status !== 'active' && actor.status !== 'idle')) {
              throw new Error('approval_resolve refused: the transport occupant is not a live agent with a workspace.')
            }
            occupant = { agentId: actor.id, workspaceId: actor.workspaceId }
          }
          const approval = await retryLockedOperation(
            'approval_resolve',
            occupant?.workspaceId,
            () => sessionService.resolveApprovalRequestAsync(input, {
              route: 'agent',
              actorAgentId: occupant?.agentId,
              actorWorkspaceId: occupant?.workspaceId,
              claimedActorAgentId: input.actorAgentId
            }),
            runtimeLogger
          )
          result = jsonContent({ ok: true, approval })
          break
        }

        case 'approval_list_pending': {
          const input = z.object({
            workspaceId: z.string().min(1),
            agentId: z.string().optional()
          }).parse(rawArgs || {})
          const pending = await retryLockedOperation(
            'approval_list_pending',
            input.workspaceId,
            () => sessionService.listPendingApprovalsAsync(input.workspaceId, input.agentId),
            runtimeLogger
          )
          result = jsonContent({ ok: true, workspaceId: input.workspaceId, items: pending })
          break
        }

        case 'task_list_upsert': {
          const input = TaskListUpsertSchema.parse(rawArgs || {})
          const listId = resolveTaskListId({
            explicitListId: input.listId,
            workspaceId: input.workspaceId || readText(input.metadata?.workspaceId),
            agent: input.agent,
            namespace: input.namespace || defaultNamespace,
            projectPath: input.projectPath,
            sessionId: input.sessionId
          })
          const list = await sessionService.upsertTaskListAsync({
            id: listId,
            title: input.title,
            agent: input.agent,
            projectPath: input.projectPath,
            tags: input.tags,
            metadata: input.metadata
          })
          result = jsonContent({ ok: true, list })
          break
        }

        case 'task_create': {
          assertNoUnknownArguments('task_create', rawArgs, TASK_CREATE_ARGUMENT_KEYS)
          const input = TaskCreateSchema.parse(rawArgs || {})
          const listId = resolveTaskListId({
            explicitListId: input.listId,
            workspaceId: input.workspaceId || readText(input.metadata?.workspaceId),
            agent: input.agent,
            namespace: input.namespace || defaultNamespace,
            projectPath: input.projectPath,
            sessionId: input.sessionId
          })
          const metadata = { ...(input.metadata || {}) }
          const acceptanceCriteria = normalizeStringListInput(input.acceptanceCriteria)
          const testPlan = normalizeStringListInput(input.testPlan)
          if (acceptanceCriteria) metadata.acceptanceCriteria = acceptanceCriteria
          if (testPlan) metadata.testPlan = testPlan

          const task = await sessionService.createTaskAsync({
            listId,
            title: input.title,
            description: input.description,
            status: input.status,
            priority: input.priority,
            complexity: input.complexity,
            ownerAgent: input.ownerAgent,
            actorAgent: input.agent,
            actorAgentId: input.actorAgentId,
            tags: input.tags,
            releaseId: input.releaseId,
            releaseExecution: input.releaseExecution,
            metadata
          })
          const workspaceId = readText(task.metadata?.workspaceId)
          if (workspaceId) {
            const summaryTaskId = readText(task.metadata?.parentTaskId) || task.id
            const sender = input.actorAgentId || input.agent || 'codorq'
            const note = `task_created: ${task.title}`
            const payload = {
              event: 'task_created',
              workspaceId,
              taskId: task.id,
              summaryTaskId,
              status: task.status,
              actorAgentId: input.actorAgentId,
              actorAgent: input.agent
            }
            try {
              await validatedChannelPost(channelSocket, {
                topic: `workspace/${workspaceId}/tasks`,
                sender,
                message: note,
                metadata: payload
              }, workspaceId, runtimeLogger)
              await validatedChannelPost(channelSocket, {
                topic: `workspace/${workspaceId}/summary/${summaryTaskId}`,
                sender,
                message: note,
                metadata: payload
              }, workspaceId, runtimeLogger)
              await publishTaskAttention(channelSocket, workspaceId, sender, note, payload, task.metadata)
            } catch (error) {
              runtimeLogger?.warn('mcp', 'channel-bridge-task-create-failed', {
                tool: 'task_create',
                taskId: task.id,
                workspaceId,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
          result = jsonContent({ ok: true, listId, task, scope: await sessionService.getTaskReleaseScopeAsync(task) })
          break
        }

        case 'task_release_held_qa_claim': {
          const input = HeldQaClaimReleaseSchema.parse(rawArgs || {})
          assertNoUnknownArguments('task_release_held_qa_claim', rawArgs, Object.keys(HeldQaClaimReleaseSchema.shape))
          const actorAgentId = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, input.workspaceId, activeRuntimeSessionId)
          const receipt = await sessionService.withVerifiedActor(actorAgentId).releaseHeldQaClaimAsync({ ...input, actorAgentId })
          result = jsonContent({ ok: true, ...receipt })
          break
        }

        case 'task_recover_source_worktree': {
          const input = TaskRecoverSourceWorktreeSchema.parse(rawArgs || {})
          assertNoUnknownArguments('task_recover_source_worktree', rawArgs, Object.keys(TaskRecoverSourceWorktreeSchema.shape))
          const actorAgentId = await resolveStrictTransportLeadActorForRecovery(sessionService, {
            sessionId,
            workspaceId: input.workspaceId,
            boundRuntimeSessionId: activeRuntimeSessionId,
            claimedActorAgentId: input.actorAgentId,
            transportRevalidationFailed
          })
          const receipt = await sessionService.withVerifiedActor(actorAgentId).recoverMissingSourceWorktreeAsync({ ...input, actorAgentId })
          result = jsonContent({ ok: true, ...receipt })
          break
        }

        case 'task_administrative_parking': {
          const input = TaskAdministrativeParkingSchema.parse(rawArgs || {})
          assertNoUnknownArguments('task_administrative_parking', rawArgs, Object.keys(TaskAdministrativeParkingSchema.shape))
          const actorAgentId = await resolveActorAgentIdFromMcpSession(
            sessionService, sessionId, input.workspaceId, activeRuntimeSessionId
          )
          const parkingService = sessionService.withVerifiedActor(actorAgentId)
          const receipt = await parkingService.setTaskAdministrativeParkingAsync({ ...input, actorAgentId })
          result = jsonContent({ ok: true, ...receipt })
          break
        }

        case 'task_transition': {
          // New authenticated task-write exists only on explicitly opted-in connections. Neither
          // discovery output nor request actor/workspace fields can establish this authority.
          if (toolProfile === 'legacy-full') {
            result = { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] }
            break
          }
          const actorId = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, undefined, activeRuntimeSessionId)
          const actor = actorId ? await sessionService.getAgentInstanceByIdAsync(actorId) : null
          const receipt = await transitionTask({
            namespace: defaultNamespace,
            actor: actor && (actor.status === 'active' || actor.status === 'idle')
              ? { id: actor.id, workspaceId: actor.workspaceId } : undefined,
            getTask: id => sessionService.getTaskDetailAsync(id),
            updateTask: input => sessionService.withVerifiedActor(actor?.id).updateTaskAsync(input)
          }, rawArgs)
          result = jsonContent({ ok: true, ...receipt })
          break
        }

        case 'task_update': {
          assertNoUnknownArguments('task_update', rawArgs, TASK_UPDATE_ARGUMENT_KEYS)
          const input = TaskUpdateSchema.parse(rawArgs || {})
          const metadata = { ...(input.metadata || {}) }
          if (input.assignedAgentId !== undefined) metadata.assignedAgentId = input.assignedAgentId
          if (input.external_key !== undefined) metadata.external_key = input.external_key
          const acceptanceCriteria = normalizeStringListInput(input.acceptanceCriteria)
          const testPlan = normalizeStringListInput(input.testPlan)
          if (acceptanceCriteria) metadata.acceptanceCriteria = acceptanceCriteria
          if (testPlan) metadata.testPlan = testPlan

          const priorTask = await sessionService.getTaskDetailAsync(input.taskId)
          // Floor overrides, protected policy downgrades and SoD exception writes require the
          // verified transport occupant, never the actorAgentId or agent the caller names.
          const routingMetadata = metadata.routing
          const hasSodExceptionWrite = routingMetadata !== null && typeof routingMetadata === 'object' &&
            !Array.isArray(routingMetadata) && Object.prototype.hasOwnProperty.call(routingMetadata, 'sodException')
          const touchesReceiptOrCloses = input.status === 'done' || Object.prototype.hasOwnProperty.call(metadata, 'deliveryReceipt')
          const changesSharedRetention = hasSharedRetainedCleanup(metadata) ||
            (hasSharedRetainedCleanup(priorTask?.metadata) && touchesReceiptOrCloses) ||
            hasEvidenceOnlyRetainedCleanup(metadata, priorTask?.metadata) ||
            (hasEvidenceOnlyRetainedCleanup(priorTask?.metadata, priorTask?.metadata) && touchesReceiptOrCloses)
          let updateService = sessionService
          if (input.complexity !== undefined || input.priority !== undefined || input.tags !== undefined ||
            Object.prototype.hasOwnProperty.call(metadata, 'capabilityFloorOverride') || hasSodExceptionWrite || changesSharedRetention) {
            const occupantAgentId = await resolveActorAgentIdFromMcpSession(
              sessionService, sessionId, undefined, activeRuntimeSessionId
            )
            if (changesSharedRetention && (!occupantAgentId || input.actorAgentId !== occupantAgentId)) {
              throw new Error('Shared or evidence-only retained source requires the transport-bound actor.')
            }
            updateService = sessionService.withVerifiedActor(occupantAgentId)
          }
          const task = await updateService.updateTaskAsync({
            id: input.taskId,
            title: input.title,
            description: input.description,
            status: input.status,
            priority: input.priority,
            complexity: input.complexity,
            ownerAgent: input.ownerAgent,
            actorAgent: input.agent,
            actorAgentId: input.actorAgentId,
            tags: input.tags,
            releaseExecution: input.releaseExecution,
            assignmentRecovery: input.assignmentRecovery,
            metadata: Object.keys(metadata).length > 0 ? metadata : undefined
          })
          const workspaceId = readText(task.metadata?.workspaceId)
          const status = input.status || task.status
          if (workspaceId && status) {
            const summaryTaskId = readText(task.metadata?.parentTaskId) || task.id
            const sender = input.actorAgentId || input.agent || 'codorq'
            const note = `${task.title} -> ${status}`
            const payload = {
              event: 'task_updated',
              workspaceId,
              taskId: task.id,
              summaryTaskId,
              status,
              actorAgentId: input.actorAgentId,
              actorAgent: input.agent
            }
            try {
              await validatedChannelPost(channelSocket, {
                topic: `workspace/${workspaceId}/tasks`,
                sender,
                message: note,
                metadata: payload
              }, workspaceId, runtimeLogger)
              await validatedChannelPost(channelSocket, {
                topic: `workspace/${workspaceId}/summary/${summaryTaskId}`,
                sender,
                message: note,
                metadata: payload
              }, workspaceId, runtimeLogger)
              await publishTaskAttention(channelSocket, workspaceId, sender, note, payload, task.metadata, priorTask?.status)
            } catch (error) {
              runtimeLogger?.warn('mcp', 'channel-bridge-task-update-failed', {
                tool: 'task_update',
                taskId: task.id,
                workspaceId,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
          if (workspaceId) {
            await syncTaskUpdatePaneTitles(
              input.actorAgentId,
              readText(task.metadata?.assignedAgentId),
              sessionService
            )
          }
          if (input.detail === 'full') {
            result = jsonContent({ ok: true, task, scope: await sessionService.getTaskReleaseScopeAsync(task) })
            break
          }
          const receiptWarnings: string[] = []
          if (input.status && task.status !== input.status) {
            receiptWarnings.push(
              `Requested status "${input.status}" was resolved to "${task.status}" by the workflow stage guard.`
            )
          }
          const archivedKeys = readArchivedTaskMetadataKeys(task.metadata?.historyRef)
          for (const [key, value] of Object.entries(metadata)) {
            if (
              value !== null && value !== undefined && archivedKeys.has(key) &&
              !(task.metadata && Object.prototype.hasOwnProperty.call(task.metadata, key))
            ) {
              receiptWarnings.push(
                `Requested metadata.${key} was NOT applied because it is outside the task metadata contract; ` +
                'it was archived in task history. Read task_get includeHistory:true to inspect it.'
              )
            }
          }
          // A routing-critical field that does not survive the write must never come back as a
          // bare ok. A lead reassigning a stranded task got an ok receipt for a dispatch that had
          // not happened, and only noticed by reading assignedAgentId in the receipt body; the
          // task stayed on a departed agent (task c28dd82a). The cause is not always the same —
          // a routing pin, a stage guard, or contract archiving can each swallow it — so this
          // compares what was asked for against what is actually stored, and reports any gap.
          const requestedAssignee = readText(input.assignedAgentId) || readText(input.metadata?.assignedAgentId)
          const resultingAssignee = readText(task.metadata?.assignedAgentId)
          if (requestedAssignee && resultingAssignee !== requestedAssignee) {
            const actor = input.actorAgentId
              ? await sessionService.getAgentInstanceByIdAsync(input.actorAgentId).catch(() => null)
              : null
            receiptWarnings.push(describeAssignmentRefusal({
              requestedAgentId: requestedAssignee,
              resultingAgentId: resultingAssignee || undefined,
              status: task.status,
              rejection: readRoutingAssignmentRejection(task.metadata),
              actorIsLead: Boolean(actor?.isLead) || roleSatisfies('lead', actor?.roles ?? [])
            }))
          }
          result = jsonContent({
            ok: true,
            receipt: buildTaskUpdateReceiptForMcp(priorTask, task, receiptWarnings, await sessionService.getTaskReleaseScopeAsync(task)),
            detail: 'compact'
          })
          break
        }

        case 'task_dep_add': {
          const input = TaskDependencySchema.parse(rawArgs || {})
          const dependency = await sessionService.addTaskDependencyAsync({
            taskId: input.taskId,
            dependsOnTaskId: input.dependsOnTaskId,
            depType: input.depType,
            actorAgent: input.agent,
            actorAgentId: input.actorAgentId
          })
          result = jsonContent({ ok: true, dependency })
          break
        }

        case 'task_dep_remove': {
          const input = TaskDependencySchema.parse(rawArgs || {})
          const ok = await sessionService.removeTaskDependencyAsync({
            taskId: input.taskId,
            dependsOnTaskId: input.dependsOnTaskId,
            actorAgent: input.agent,
            actorAgentId: input.actorAgentId
          })
          result = jsonContent({ ok, taskId: input.taskId, dependsOnTaskId: input.dependsOnTaskId })
          break
        }

        case 'task_get': {
          const input = TaskGetSchema.parse(rawArgs || {})
          const task = await sessionService.getTaskDetailAsync(input.taskId)
          const compact = input.detail !== 'full'
          const fullTask = input.includeFullArrays ? task : capTaskDetailArraysForMcp(task)
          const history = input.includeHistory && task
            ? await sessionService.listTaskMetadataHistoryAsync(input.taskId, input.historyLimit ?? 20)
            : undefined
          result = jsonContent({
            ok: Boolean(task),
            task: compact ? compactTaskDetailForMcp(task) : fullTask,
            detail: compact ? 'compact' : 'full',
            ...(history ? { metadataHistory: history } : {})
          })
          break
        }

        case 'task_ready': {
          const input = TaskReadySchema.parse(rawArgs || {})
          const listId = resolveTaskListId({
            explicitListId: input.listId,
            workspaceId: input.workspaceId,
            agent: input.agent,
            namespace: input.namespace || defaultNamespace,
            projectPath: input.projectPath,
            sessionId: input.sessionId
          })
          const tasks = await sessionService.listReadyTasksAsync(listId, input.limit)
          result = jsonContent({ ok: true, listId, tasks })
          break
        }

        case 'task_graph': {
          const input = TaskGraphSchema.parse(rawArgs || {})
          const listId = resolveTaskListId({
            explicitListId: input.listId,
            workspaceId: input.workspaceId,
            agent: input.agent,
            namespace: input.namespace || defaultNamespace,
            projectPath: input.projectPath,
            sessionId: input.sessionId
          })
          const portfolioSummary = await sessionService.getTaskGraphPortfolioSummaryAsync(listId, {
            workspaceId: input.workspaceId
          })
          const summary = {
            ok: true,
            ...portfolioSummary,
            note: input.mode !== 'summary'
              ? undefined
              : portfolioSummary.note
          }

          if (input.mode === 'summary') {
            result = jsonContent(summary)
          } else {
            const graph = await sessionService.getTaskGraphAsync(listId)
            const events = await sessionService.listTaskEventsAsync(listId, input.eventsLimit || 100)
            const responseGraph = input.mode === 'lite'
              ? {
                  ...graph,
                  tasks: graph.tasks.map((task: any) => ({
                    id: task.id,
                    listId: task.listId,
                    title: task.title,
                    status: task.status,
                    priority: task.priority,
                    complexity: task.complexity,
                    ownerAgent: task.ownerAgent,
                    dependsOn: task.dependsOn,
                    blockedBy: task.blockedBy,
                    isReady: task.isReady,
                    releaseId: task.releaseId ?? null,
                    releaseState: task.releaseState ?? null,
                    createdAt: task.createdAt,
                    updatedAt: task.updatedAt
                  }))
                }
              : graph
            result = jsonContent(
              deliverLargePayload({ ...summary, eventCount: events.length }, { ok: true, listId, graph: responseGraph, events }, {
                toolName: 'task_graph',
                cacheDir: payloadCacheDir(paths.dataDir)
              })
            )
          }
          break
        }

        case 'task_list_by_status': {
          const input = TaskListByStatusSchema.parse(rawArgs || {})
          const listId = resolveTaskListId({
            workspaceId: input.workspaceId,
            namespace: defaultNamespace
          })
          const result_ = await sessionService.listTasksByStatusAsync(listId, input.status, {
            limit: input.limit,
            assignedAgentId: input.assignedAgentId
          })
          result = jsonContent({
            ok: true,
            workspaceId: input.workspaceId,
            status: input.status,
            items: result_.items.map(compactTaskListItem),
            truncated: result_.truncated
          })
          break
        }

        case 'release_create': {
          const input = ReleaseCreateInputSchema.parse(rawArgs || {})
          const release = await sessionService.createReleaseAsync(input)
          result = jsonContent({ ok: true, release })
          break
        }

        case 'release_update': {
          const input = ReleaseUpdateInputSchema.parse(rawArgs || {})
          const release = await sessionService.updateReleaseAsync(input)
          result = jsonContent({ ok: true, release })
          break
        }

        case 'release_reorder': {
          const input = ReleaseReorderInputSchema.parse(rawArgs || {})
          const releases = await sessionService.reorderReleasesAsync(input)
          result = jsonContent({ ok: true, releases })
          break
        }

        case 'release_list': {
          const input = ReleaseListInputSchema.parse(rawArgs || {})
          const listing = await sessionService.listReleasesAsync(input)
          result = jsonContent({ ok: true, ...listing })
          break
        }

        case 'release_get': {
          const input = ReleaseGetInputSchema.parse(rawArgs || {})
          const release = await sessionService.getReleaseAsync(input)
          result = jsonContent({ ok: Boolean(release), release })
          break
        }

        case 'task_release_move': {
          const input = TaskReleaseMoveInputSchema.parse(rawArgs || {})
          const receipt = await sessionService.moveTasksToReleaseAsync(input)
          result = jsonContent(receipt)
          break
        }

        case 'channel_post': {
          const input = ChannelPostSchema.parse(rawArgs || {})
          const resolution = await resolveChannelPost(input.topic, input.workspaceId, {
            workspaceExists: async (workspaceId) => Boolean(await sessionService.getWorkspaceByIdAsync(workspaceId)),
            resolveAgent: async (workspaceId, agentId) => {
              const agent = await sessionService.getAgentInstanceByIdAsync(agentId)
              if (!agent || agent.workspaceId !== workspaceId || agent.status === 'expired') return null
              return { displayName: agent.displayName, isLive: agent.isLive }
            }
          })
          if (!resolution.valid) {
            throw new Error(`channel_post_rejected: ${resolution.reason}`)
          }
          const ack = await sendChannelPost(channelSocket, {
            topic: input.topic,
            message: input.message,
            sender: input.sender || 'codorq',
            metadata: input.metadata
          })
          liveEventBus.publish({
            type: 'channel.posted',
            workspaceId: resolution.canonicalWorkspaceId || input.workspaceId || inferWorkspaceIdFromTopic(input.topic),
            payload: {
              topic: input.topic,
              sender: input.sender || 'codorq',
              message: input.message,
              metadata: input.metadata || null
            }
          })
          const taskId = typeof input.metadata?.taskId === 'string' ? input.metadata.taskId : undefined
          if (taskId) {
            await ignorePostCommitEvidenceConflictAsync(() => sessionService.recordTaskExecutionEvidenceAsync(taskId, 'channel_post'), taskId)
          }
          result = jsonContent({
            ok: true,
            messageId: ack.messageId,
            persisted: true,
            workspaceId: resolution.canonicalWorkspaceId ?? null,
            target: resolution.target ?? { type: 'broadcast' },
            acknowledgedByRecipient: false
          })
          break
        }

        case 'channel_read': {
          const input = ChannelReadSchema.parse(rawArgs || {})
          const topicWorkspaceId = input.topic ? inferWorkspaceIdFromTopic(input.topic) : undefined
          if (topicWorkspaceId && topicWorkspaceId !== input.workspaceId) {
            throw new Error(`channel_workspace_mismatch: Topic '${input.topic}' belongs to workspace '${topicWorkspaceId}', not '${input.workspaceId}'.`)
          }
          const page = readPersistedChannelMessages(join(paths.dataDir, 'channel-events'), input)
          // Pre-OOM signal: a read that has to touch a large window is the leading indicator of the
          // heap growth that killed a web process silently, so say so while the process is alive.
          const readPressure = evaluateChannelReadPressure(page.diagnostics)
          if (readPressure.level === 'warn') {
            safeRuntimeLog(runtimeLogger, 'warn', 'mcp', 'channel-read-window-pressure', {
              workspaceId: input.workspaceId,
              topic: input.topic || null,
              filesScanned: readPressure.filesScanned,
              linesParsed: readPressure.linesParsed,
              bytesRead: readPressure.bytesRead
            }, readPressure.reason)
          }
          const full = {
            ok: true,
            workspaceId: input.workspaceId,
            topic: input.topic || null,
            messages: page.messages,
            count: page.messages.length,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor || null
          }
          const summary = {
            ok: true,
            workspaceId: input.workspaceId,
            topic: input.topic || null,
            count: page.messages.length,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor || null,
            firstTimestamps: page.messages.slice(0, 10).map((message) => message.timestamp)
          }
          result = jsonContent(deliverLargePayload(summary, full, {
            toolName: 'channel_read',
            cacheDir: payloadCacheDir(paths.dataDir)
          }))
          break
        }

        case 'agent_family_policy_get': {
          const input = AgentFamilyPolicyGetSchema.parse(rawArgs || {})
          const global = await sessionService.getGlobalAgentFamilyPolicyAsync()
          let workspacePolicy = undefined
          let effective = undefined
          if (input.workspaceId) {
            workspacePolicy = await sessionService.getWorkspaceAgentFamilyPolicyAsync(input.workspaceId)
            effective = await sessionService.getEffectiveAgentFamilyPolicyAsync(input.workspaceId)
          }
          result = jsonContent({
            ok: true,
            global,
            workspaceId: input.workspaceId,
            workspace: workspacePolicy,
            effective
          })
          break
        }

        case 'agent_family_policy_set': {
          const input = AgentFamilyPolicySetSchema.parse(rawArgs || {})
          if (input.scope === 'workspace' && !input.workspaceId) {
            throw new Error('workspaceId is required when scope is "workspace".')
          }
          if (input.scope === 'global' && typeof input.enabled !== 'boolean') {
            throw new Error('enabled boolean is required when scope is "global".')
          }
          if (input.scope === 'workspace' && !input.mode) {
            throw new Error('mode ("inherit" | "enabled" | "disabled") is required when scope is "workspace".')
          }

          // Authority check (AC6)
          // Derive authority from resolved MCP session actor.
          // An unbound MCP session cannot claim authority by supplying actorAgentId.
          // input.operatorOverride is untrusted tool input and is NOT passed to assertAgentFamilyPolicyAuthority.
          const sessionActorId = await resolveActorAgentIdFromMcpSession(
            sessionService,
            sessionId,
            input.workspaceId,
            activeRuntimeSessionId
          )
          if (sessionActorId && input.actorAgentId && sessionActorId !== input.actorAgentId) {
            throw new Error(`Caller agent ${sessionActorId} cannot impersonate actor ${input.actorAgentId}.`)
          }
          if (!sessionActorId && input.actorAgentId) {
            throw new Error('Operator or admin authority is required to mutate agent-family policy.')
          }
          const actorAgentId = sessionActorId
          const actor = actorAgentId ? await sessionService.getAgentInstanceByIdAsync(actorAgentId) : null

          assertAgentFamilyPolicyAuthority({
            scope: input.scope,
            updatedBy: input.updatedBy,
            actorAgentId: actor?.id,
            actorRoles: actor?.roles,
            isLead: actor?.isLead
          })

          if (input.scope === 'global') {
            const global = await sessionService.setGlobalAgentFamilyPolicyAsync({
              family: input.family,
              enabled: input.enabled!,
              reason: input.reason,
              updatedBy: input.updatedBy,
              actorAgentId: actor?.id
            })
            result = jsonContent({ ok: true, scope: 'global', global })
          } else {
            const outcome = await sessionService.setWorkspaceAgentFamilyPolicyAsync({
              workspaceId: input.workspaceId!,
              family: input.family,
              mode: input.mode!,
              reason: input.reason,
              updatedBy: input.updatedBy,
              actorAgentId: actor?.id
            })
            result = jsonContent({
              ok: true,
              scope: 'workspace',
              workspaceId: input.workspaceId,
              workspace: outcome.workspacePolicy,
              effective: outcome.effectivePolicy
            })
          }
          break
        }

        case 'workspace_set_status': {
          const input = WorkspaceSetStatusSchema.parse(rawArgs || {})
          const actorAgentId = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, input.workspaceId, activeRuntimeSessionId)
          const workspace = await retryLockedOperation(
            'workspace_set_status',
            input.workspaceId,
            () => sessionService.setWorkspaceStatusAsync(input.workspaceId, input.status, { actorAgentId: actorAgentId || undefined, source: 'mcp' }),
            runtimeLogger
          )
          result = jsonContent({ ok: true, workspace })
          break
        }

        case 'operator_hold_set':
        case 'operator_hold_end': {
          const isSet = name === 'operator_hold_set'
          const setInput = isSet ? OperatorHoldSetSchema.parse(rawArgs || {}) : null
          const endInput = isSet ? null : OperatorHoldEndSchema.parse(rawArgs || {})
          const existing = endInput ? await sessionService.getOperatorHoldAsync(endInput.holdId) : null
          if (endInput && !existing) throw new Error(`Operator hold not found: ${endInput.holdId}`)
          const scope = setInput ? setInput.scope : existing!.scope
          const workspaceId = setInput ? setInput.workspaceId : existing!.scopeId || undefined
          // Authority comes only from the MCP session's bound agent; no tool argument can grant it. The
          // revalidated id, so a transport whose binding moved elsewhere has no authority even once.
          const actorAgentId = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, workspaceId, activeRuntimeSessionId)
          const actor = actorAgentId ? await sessionService.getAgentInstanceByIdAsync(actorAgentId) : null
          assertOperatorHoldAuthority({ scope, workspaceId, actor })
          const hold = setInput
            ? await sessionService.createOperatorHoldAsync({ ...setInput, actor: actor!.id })
            : await sessionService.endOperatorHoldAsync({ holdId: endInput!.holdId, actor: actor!.id })
          result = jsonContent({ ok: true, hold, inFlight: hold.endedAt ? 0 : await sessionService.getOperatorHoldInFlightCountAsync(hold) })
          break
        }

        case 'workspace_group_list': {
          const input = WorkspaceGroupListSchema.parse(rawArgs || {})
          // Group membership is not read permission: an agent sees only groups with a member in its own
          // namespace, and only those members. The operator's HTTP/CLI listing stays global.
          // activeRuntimeSessionId, not boundRuntimeSessionId: a transport whose durable binding was
          // replaced (identity_adopt elsewhere) is unbound for this request, while the pre-call
          // snapshot would still name the revoked identity.
          const actorAgentId = await resolveActorAgentIdFromMcpSession(sessionService, sessionId, undefined, activeRuntimeSessionId)
          const actor = actorAgentId ? await sessionService.getAgentInstanceByIdAsync(actorAgentId) : null
          const actorWorkspace = actor ? await sessionService.getWorkspaceByIdAsync(actor.workspaceId) : null
          if (!actorWorkspace) {
            result = jsonContent({ ok: false, error: 'unbound_caller' })
            break
          }
          const namespaceOf = new Map<string, string | undefined>()
          const groups = []
          for (const group of await sessionService.listWorkspaceGroupsAsync(input)) {
            const members: string[] = []
            for (const workspaceId of group.memberWorkspaceIds) {
              if (!namespaceOf.has(workspaceId)) namespaceOf.set(workspaceId, (await sessionService.getWorkspaceByIdAsync(workspaceId))?.namespace)
              if (namespaceOf.get(workspaceId) === actorWorkspace.namespace) members.push(workspaceId)
            }
            if (members.length > 0) groups.push({ ...group, memberWorkspaceIds: members })
          }
          result = jsonContent({ ok: true, groups })
          break
        }

        case 'operator_hold_list': {
          const input = OperatorHoldListSchema.parse(rawArgs || {})
          const holds = await sessionService.listOperatorHoldsAsync(input)
          const items = []
          for (const hold of holds) {
            items.push({ ...hold, inFlight: hold.endedAt ? 0 : await sessionService.getOperatorHoldInFlightCountAsync(hold) })
          }
          result = jsonContent({ ok: true, holds: items })
          break
        }

        case 'workspace_upsert': {
          const input = WorkspaceUpsertSchema.parse(rawArgs || {})
          const workspace = await sessionService.upsertWorkspaceAsync({
            id: input.workspaceId,
            title: input.title,
            namespace: input.namespace || defaultNamespace,
            paths: input.paths,
            primaryPath: input.primaryPath,
            metadata: input.metadata
          })
          result = jsonContent({ ok: true, workspace })
          break
        }

        case 'workspace_list': {
          WorkspaceListSchema.parse(rawArgs || {})
          const workspaces = await sessionService.listWorkspacesAsync()
          result = jsonContent({ ok: true, workspaces })
          break
        }


        case 'agent_register': {
          const input = AgentRegisterSchema.parse(rawArgs || {})
          // Alias normalization: top-level priorAgentId (current contract) and
          // metadata.priorAgentId (legacy alias) both map to metadata.warmStartFrom.
          // Caller-supplied metadata.warmStartFrom has highest precedence.
          const readAlias = (value: unknown): string | undefined => {
            if (typeof value !== 'string') return undefined
            const trimmed = value.trim()
            return trimmed.length > 0 ? trimmed : undefined
          }
          const callerWarmStartFrom = readAlias(input.metadata?.warmStartFrom)
          const topLevelPriorAgentId = readAlias(input.priorAgentId)
          const metadataPriorAgentId = readAlias((input.metadata as Record<string, unknown> | undefined)?.priorAgentId)
          const aliasedWarmStartFrom = callerWarmStartFrom ?? topLevelPriorAgentId ?? metadataPriorAgentId

          // Auto-inject warmStartFrom when the MCP transport was previously bound to an
          // agent that has since expired. Without this, clients that retry agent_register
          // after `agent_not_active` mint a fresh id instead of reclaiming the expired one.
          // The expired-status probe ran before touchLiveness so the signal is not lost.
          // Skip when the caller already supplied an alias (top-level or metadata).
          let autoWarmStartFrom: string | undefined
          const explicitlyStartsDifferentRuntimeSession = Boolean(
            input.sessionId
            && boundRuntimeSessionId
            && input.sessionId !== boundRuntimeSessionId
          )
          if (!aliasedWarmStartFrom && preTouchExpiredBoundAgentId && !explicitlyStartsDifferentRuntimeSession) {
            try {
              const boundAgent = await sessionService.getAgentInstanceByIdAsync(preTouchExpiredBoundAgentId)
              if (boundAgent
                  && boundAgent.workspaceId === input.workspaceId
                  && boundAgent.family === input.family) {
                autoWarmStartFrom = preTouchExpiredBoundAgentId
                runtimeLogger?.info('mcp', 'agent-register-auto-warm-start', {
                  transportSessionId: sessionId?.slice(0, 8),
                  runtimeSessionId: boundRuntimeSessionId,
                  expiredAgentId: preTouchExpiredBoundAgentId
                })
              }
            } catch (error) {
              runtimeLogger?.warn('mcp', 'agent-register-auto-warm-start-failed', {
                transportSessionId: sessionId?.slice(0, 8),
                expiredAgentId: preTouchExpiredBoundAgentId,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }

          const resolvedWarmStartFrom = aliasedWarmStartFrom ?? autoWarmStartFrom
          const liveRegisterTarget = await findAgentBlockingAttach({
            workspaceId: input.workspaceId,
            boundRuntimeSessionId: activeRuntimeSessionId,
            agentIds: [aliasedWarmStartFrom],
            runtimeSessionId: input.sessionId
          })
          if (liveRegisterTarget) {
            result = agentAttachRefusal('agent_register', liveRegisterTarget)
            break
          }
          const effortLevel = readText(input.effortLevel) ?? readText(input.effort)
          const metadata = stripSelfAssertedPrReviewAuthorization({
            ...(input.metadata || {}),
            ...(!input.sessionId ? { autoLogicalResume: true } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(effortLevel ? { effortLevel } : {}),
            ...(resolvedWarmStartFrom ? { warmStartFrom: resolvedWarmStartFrom } : {})
          })
          const boundSessionIdForRegister =
            !input.sessionId
            && boundRuntimeSessionId
            && preTouchBoundAgent?.workspaceId === input.workspaceId
            && preTouchBoundAgent.family === input.family
              ? boundRuntimeSessionId
              : undefined
          // Intentionally do not inject the MCP transport sessionId into the persistent
          // agent record on cold registration. If this transport is already bound to
          // a same-workspace/family runtime session, reuse that session id so repeated
          // agent_register calls from a waiting pane are idempotent instead of minting
          // a sibling backend id.
          let agent: AgentInstanceRecord
          const registration = { created: false }
          try {
            agent = await sessionService.registerAgentInstance({
              ...input,
              sessionId: input.sessionId || boundSessionIdForRegister,
              metadata
            }, {
              outcome: registration,
              // The same rule as findAgentBlockingAttach, applied to the candidate the service
              // resolves on its own. A sessionless identity is only free while it is an unclaimed
              // active slot: once expired it is somebody's lapsed identity.
              authorizeReclaim: async (candidate) => candidate.sessionId
                ? candidate.sessionId === activeRuntimeSessionId
                : candidate.status === 'active'
            })
          } catch (error) {
            if (error instanceof PaneIdentityConflictError) {
              result = {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({ ok: false, error: 'pane_identity_conflict', ...error.conflict })
                }]
              }
              break
            }
            if (!(error instanceof AgentReclaimRefusedError)) throw error
            result = agentAttachRefusal('agent_register', error.agent)
            break
          }
          agentMyWorkCursors.delete(agent.id)
          if (resolvedWarmStartFrom) {
            agentMyWorkCursors.delete(resolvedWarmStartFrom)
          }
          const registerSessionId = agent.sessionId || input.sessionId || boundSessionIdForRegister || randomUUID()
          const primaryPaneId = input.primaryPaneId
          const primaryWindowIndex = input.primaryWindowIndex ?? input.tmuxWindowIndex
          const hasPaneEvidence = Boolean(
            primaryPaneId ||
            input.tmuxSessionName ||
            typeof primaryWindowIndex === 'number' ||
            typeof input.tmuxPaneIndex === 'number'
          )
          let registeredSession: Awaited<ReturnType<MemoryService['startRuntimeSessionAsync']>> | null = null
          // Establish runtime/transport authority on fresh registration even when the client
          // tool shell omitted pane/session env. Terminal dispatch stays needs_rebind until
          // native ownership evidence is supplied on this same authenticated transport.
          if (registerSessionId) {
            registeredSession = await startSessionOrRetireFreshRegistration(sessionService, agent, registration, () => sessionService.startRuntimeSessionAsync({
              workspaceId: input.workspaceId,
              agentId: agent.id,
              sessionId: registerSessionId,
              hostId: input.hostId,
              pid: input.pid,
              projectPath: input.projectPath,
              title: agent.displayName,
              backend: input.backend,
              tmuxSessionName: input.tmuxSessionName,
              primaryWindowIndex,
              primaryPaneId: primaryPaneId,
              metadata: {
                tmuxBindingSource: 'agent_register',
                tmuxBindingMode: 'mcp_onboarding'
              }
            }))
            await bindTransportToRuntimeSession(sessionId, registeredSession.sessionId)
          }
          let materializedBindingFromPaneEvidence = false
          if (primaryPaneId) {
            try {
              const materialized = await sessionService.ensureTerminalBindingFromPaneEvidenceAsync({
                workspaceId: input.workspaceId,
                agentId: agent.id,
                sessionId: registeredSession?.sessionId || agent.sessionId || registerSessionId,
                primaryPaneId: primaryPaneId,
                tmuxSessionName: input.tmuxSessionName,
                tmuxWindowIndex: primaryWindowIndex,
                tmuxPaneIndex: input.tmuxPaneIndex
              })
              materializedBindingFromPaneEvidence = Boolean(materialized)
            } catch (error) {
              runtimeLogger?.debug('mcp', 'agent-register-binding-materialize-failed', {
                agentId: agent.id,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
          let bindSessionName = input.tmuxSessionName
          let bindWindowIndex = primaryWindowIndex
          let bindPaneIndex = input.tmuxPaneIndex
          if (primaryPaneId) {
            // Always cross-check against the live pane, even when the caller already supplied
            // tmuxSessionName/tmuxPaneIndex: those can be stale (e.g. a baked-in env var from a
            // session that has since been renamed), while the live tmux lookup is authoritative.
            const resolvedPane = await sessionService.resolveTmuxPaneByIdAsync(primaryPaneId)
            if (resolvedPane) {
              bindSessionName = resolvedPane.tmuxSessionName || bindSessionName
              bindWindowIndex = typeof resolvedPane.tmuxWindowIndex === 'number' ? resolvedPane.tmuxWindowIndex : bindWindowIndex
              bindPaneIndex = resolvedPane.tmuxPaneIndex
            }
          }
          if (!materializedBindingFromPaneEvidence && bindSessionName && typeof bindPaneIndex === 'number') {
            await sessionService.createTerminalBinding({
              workspaceId: input.workspaceId,
              agentId: agent.id,
              sessionId: registeredSession?.sessionId || agent.sessionId || registerSessionId,
              tmuxSessionName: bindSessionName,
              tmuxWindowIndex: bindWindowIndex,
              tmuxPaneIndex: bindPaneIndex,
              tmuxPaneId: primaryPaneId || undefined,
              paneTitle: agent.displayName
            })
          }
          if (registeredSession) {
            await syncRuntimeSessionPaneTitle(registeredSession, sessionService)
          } else {
            await syncAgentPaneTitle(agent, sessionService)
          }
          if (agent.sessionId && sessionId) {
            await bindTransportToRuntimeSession(sessionId, agent.sessionId)
          }
          // AC1/AC2 (task 308d658a): a caller supplying primaryPaneId must be able to see whether
          // the stored binding actually ended up there, rather than discovering drift later from a
          // misdelivered wake reported as "target busy".
          const { boundPane, paneBindingWarning } = primaryPaneId
            ? await verifyRegisteredPaneBinding(agent.id, input.workspaceId, primaryPaneId, sessionService, runtimeLogger)
            : {}
          const worktreePath = agent.worktreePath
          try {
            await validatedChannelPost(channelSocket, {
              topic: 'agents/presence',
              sender: 'codorq',
              message: `${agent.displayName} joined`,
              metadata: {
                event: 'agent_registered',
                workspaceId: agent.workspaceId,
                agentId: agent.id,
                family: agent.family,
                displayName: agent.displayName,
                roles: agent.roles,
                sessionId: agent.sessionId,
                model: readText(agent.metadata?.model)
              }
            }, undefined, runtimeLogger)
            if (agent.isLead) {
              const [latest] = await sessionService.listLeadTransitionsAsync(agent.workspaceId, 1)
              await validatedChannelPost(channelSocket, {
                topic: `workspace/${agent.workspaceId}/lead`,
                sender: 'codorq',
                message: `Lead transition (${latest?.trigger || 'implicit-register'}): ${latest?.prevLeadAgentId || 'none'} -> ${latest?.newLeadAgentId || agent.id}`,
                metadata: {
                  event: 'workspace_lead_transition',
                  workspaceId: agent.workspaceId,
                  transition: latest || null
                }
              }, agent.workspaceId, runtimeLogger)
            }
          } catch (error) {
            runtimeLogger?.warn('mcp', 'channel-bridge-register-failed', {
              tool: 'agent_register',
              agentId: agent.id,
              error: error instanceof Error ? error.message : String(error)
            })
          }
          const includeBootstrap = input.includeBootstrap === true || input.detail === 'full'
          const bootstrap = includeBootstrap
            ? await retryLockedOperation(
                'agent_register.bootstrap',
                input.workspaceId,
                () => sessionService.workspaceBootstrap(input.workspaceId, agent.id, {
                  sections: ['workspace', 'me', 'lead', 'brief', 'agentBrief', 'execution']
                }),
                runtimeLogger
              )
            : null
          const execution = includeBootstrap
            ? await executionStore.getWorkspaceExecutionSummary(input.workspaceId)
            : undefined
          const startup = bootstrap
            ? {
                workspace: bootstrap.workspace,
                me: bootstrap.me,
                lead: bootstrap.lead,
                brief: bootstrap.brief,
                agentBrief: bootstrap.agentBrief,
                execution
              }
            : null
          const isNonTerminalRegistration =
            input.family === 'human' ||
            input.metadata?.nonTerminal === true ||
            input.metadata?.terminalMode === 'manual' ||
            input.metadata?.terminalMode === 'none'
          const presenceRemediation = !hasPaneEvidence && !isNonTerminalRegistration
            ? {
                status: 'needs_rebind',
                reason: 'missing_pane_evidence',
                message: `${agent.displayName} registered and this transport authenticated, but terminal ownership remains unverified. Run terminal-evidence from the client tool shell, then session_start on this same transport with the returned sessionId and verified primaryPaneId. A reconnected transport requires an in-pane identity proof; do not register a duplicate.`,
                requiredAction: PANE_BINDING_REQUIRED_ACTION
              }
            : undefined
          const arSummary = buildAgentRegisterCompactSummary({
            agent,
            sessionId: registeredSession?.sessionId || agent.sessionId,
            worktreePath,
            presenceRemediation,
            boundPane,
            paneBindingWarning,
            includeBootstrap
          })
          const arFull = includeBootstrap
            ? {
                ok: true,
                agent,
                bootstrap: startup,
                ...(boundPane ? { boundPane } : {}),
                ...(paneBindingWarning ? { paneBindingWarning } : {})
              }
            : arSummary
          result = jsonContent(
            deliverLargePayload(arSummary, arFull, {
              toolName: 'agent_register',
              cacheDir: payloadCacheDir(paths.dataDir)
            })
          )
          break
        }

        case 'session_start': {
          const parsedInput = SessionStartSchema.parse(rawArgs || {})
          const input = normalizeSessionStartInput(parsedInput, (sessionName, reason) => {
            runtimeLogger?.info('mcp-server', 'session-start-tmux-session-name-rejected', {
              workspaceId: parsedInput.workspaceId,
              agentId: parsedInput.agentId,
              tmuxSessionName: sessionName,
              reason
            })
          })
          const liveTarget = await findAgentBlockingAttach({
            workspaceId: input.workspaceId,
            boundRuntimeSessionId: activeRuntimeSessionId,
            agentIds: [input.agentId],
            runtimeSessionId: input.sessionId
          })
          if (liveTarget) {
            const continuity = await unverifiedAttachReason({
              workspaceId: input.workspaceId,
              agentId: input.agentId,
              sessionId: input.sessionId,
              primaryPaneId: input.primaryPaneId,
              boundRuntimeSessionId: activeRuntimeSessionId
            })
            result = agentAttachRefusal('session_start', liveTarget, continuity.reason)
            break
          }
          const isFullDetail = input.detail === 'full'
          const { detail: _detail, ...sessionStartInput } = input
          const session = await retryLockedOperation(
            'session_start',
            input.workspaceId,
            () => sessionService.startRuntimeSessionAsync(sessionStartInput),
            runtimeLogger
          )
          if (session?.agentId) {
            agentMyWorkCursors.delete(session.agentId)
          }
          if (input.agentId) {
            agentMyWorkCursors.delete(input.agentId)
          }
          await bindTransportToRuntimeSession(sessionId, session.sessionId)
          // Materialize a terminal binding from the session's pane evidence when none exists.
          // agent_register already does this; session_start must too, otherwise an agent that
          // (re)binds via session_start alone is dispatchable through the live-session escape
          // in getDispatchableAgentsAsync but the wake path (workspace_agent_prompt) still
          // refuses with missing_binding_no_candidate_panes — the artifacts diverge. Creating
          // the binding here keeps terminal binding, runtime session, idle_report, my_work,
          // and the wake path aligned after session_start.
          if (session?.agentId && input.primaryPaneId) {
            try {
              await sessionService.ensureTerminalBindingFromPaneEvidenceAsync({
                workspaceId: input.workspaceId,
                agentId: session.agentId,
                sessionId: session.sessionId,
                primaryPaneId: input.primaryPaneId,
                tmuxSessionName: input.tmuxSessionName,
                tmuxWindowIndex: input.primaryWindowIndex
              })
            } catch (error) {
              runtimeLogger?.debug('mcp', 'session-start-binding-materialize-failed', {
                agentId: session.agentId,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
          // Retire stale unbound duplicates that share this agent's operator label
          // so a warm restart on the same pane is dispatchable without a manual
          // retire step. Runs after binding materialization transferred the pane.
          if (session?.agentId && input.primaryPaneId) {
            try {
              const retired = await sessionService.retireStaleUnboundLabelDuplicatesAsync({
                workspaceId: input.workspaceId,
                agentId: session.agentId
              })
              if (retired.length > 0) {
                runtimeLogger?.info('mcp', 'session-start-retired-stale-duplicates', {
                  agentId: session.agentId,
                  retired
                })
              }
            } catch (error) {
              runtimeLogger?.debug('mcp', 'session-start-duplicate-retire-failed', {
                agentId: session.agentId,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
          if (session) await syncRuntimeSessionPaneTitle(session, sessionService)
          let presenceRemediation: ReturnType<typeof sessionService.buildPresenceRemediationForDispatchDiagnostic> | undefined
          if (session?.agentId) {
            try {
              const [agent, agents, dispatch] = await Promise.all([
                sessionService.getAgentInstanceByIdAsync(session.agentId),
                sessionService.listRegisteredAgentsAsync(input.workspaceId),
                sessionService.getDispatchableAgentsAsync(input.workspaceId)
              ])
              const diag = dispatch.diagnostics.find((entry) => entry.agentId === session.agentId)
              if (
                agent &&
                diag &&
                (
                  diag.reason === 'no_current_channel_state' ||
                  diag.reason === 'missing_binding' ||
                  diag.reason === 'duplicate_identity' ||
                  diag.reason === 'no_current_occupant_confirmation'
                )
              ) {
                presenceRemediation = sessionService.buildPresenceRemediationForDispatchDiagnostic(agent, agents, diag)
              }
            } catch (error) {
              runtimeLogger?.debug('mcp', 'session-start-dispatchability-check-failed', {
                agentId: session.agentId,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
          const sessionPayload = isFullDetail
            ? session
            : stripEmptyMcpFields({
                sessionId: session.sessionId,
                agentId: session.agentId,
                status: session.status,
                primaryPaneId: session.primaryPaneId,
                tmuxSessionName: session.tmuxSessionName,
                primaryWindowIndex: session.primaryWindowIndex
              })
          result = jsonContent({
            ok: true,
            detail: isFullDetail ? 'full' : 'compact',
            session: sessionPayload,
            ...(presenceRemediation
              ? {
                  dispatchability: {
                    ok: false,
                    reason: presenceRemediation.reason,
                    details: presenceRemediation.details
                  },
                  presenceRemediation
                }
              : {})
          })
          break
        }

        case 'session_plan_attach': {
          const input = SessionPlanAttachSchema.parse(rawArgs || {})
          const session = await sessionService.getRuntimeSessionByIdAsync(input.sessionId)
          if (!session) {
            throw new Error(`Runtime session not found: ${input.sessionId}`)
          }
          const agent = session.agentId
            ? await sessionService.getAgentInstanceByIdAsync(session.agentId)
            : null
          const env = buildSessionIdentityEnv(session, agent, input.env)
          let host
          try {
            host = buildTerminalHostDescriptor({
              hostId: session.hostId,
              kind: input.hostKind,
              wslDistro: input.wslDistro
            })
          } catch (error) {
            throw new Error(`session_plan_attach: ${error instanceof Error ? error.message : String(error)}`)
          }
          const plan = planSessionAttachFromIds({
            workspaceSlug: session.workspaceId,
            sessionId: session.sessionId,
            workspaceCwd: input.workspaceCwd ?? session.projectPath ?? '.',
            preferExisting: input.preferExisting ?? true,
            host,
            windowLabel: input.windowLabel,
            env
          })
          result = jsonContent({
            ok: true,
            sessionId: session.sessionId,
            workspaceId: session.workspaceId,
            agentId: session.agentId,
            host,
            plan
          })
          break
        }

        case 'session_attach': {
          const input = SessionAttachSchema.parse(rawArgs || {})
          const session = await sessionService.getRuntimeSessionByIdAsync(input.sessionId)
          if (!session) {
            result = jsonContent({
              ok: false,
              state: 'missing',
              error: `Runtime session not found: ${input.sessionId}. Start a session before attaching.`
            })
            break
          }
          if (session.agentId) {
            agentMyWorkCursors.delete(session.agentId)
          }
          if (session.status === 'dead') {
            result = jsonContent({
              ok: false,
              state: 'dead',
              sessionId: session.sessionId,
              workspaceId: session.workspaceId,
              agentId: session.agentId,
              error:
                `Runtime session ${session.sessionId} is marked dead. ` +
                `Detached and active sessions can be attached; dead sessions must be re-created.`
            })
            break
          }
          const agent = session.agentId
            ? await sessionService.getAgentInstanceByIdAsync(session.agentId)
            : null
          const env = buildSessionIdentityEnv(session, agent, input.env)
          let host
          try {
            host = buildTerminalHostDescriptor({
              hostId: session.hostId,
              kind: input.hostKind,
              wslDistro: input.wslDistro
            })
          } catch (error) {
            throw new Error(`session_attach: ${error instanceof Error ? error.message : String(error)}`)
          }
          const request = buildAttachRequestFromIds({
            workspaceSlug: session.workspaceId,
            sessionId: session.sessionId,
            workspaceCwd: input.workspaceCwd ?? session.projectPath ?? '.',
            preferExisting: input.preferExisting ?? true,
            host,
            windowLabel: input.windowLabel,
            env
          })
          const plan = new WezTermAttachProvider().planAttach(request)
          const outcome = executeAttachPlan({
            plan,
            tmuxSessionName: request.tmuxSessionName
          })
          result = jsonContent({
            ok: outcome.ok,
            state: outcome.state,
            message: outcome.message,
            sessionId: session.sessionId,
            workspaceId: session.workspaceId,
            agentId: session.agentId,
            sessionStatus: session.status,
            host,
            tmuxSessionName: request.tmuxSessionName,
            ranCommand: outcome.ranCommand,
            paneId: outcome.paneId,
            diagnostic: outcome.diagnostic,
            plan
          })
          break
        }

        case 'session_heartbeat': {
          const input = SessionHeartbeatSchema.parse(rawArgs || {})
          // A heartbeat keeps the named agent dispatchable, so only a transport bound to that agent may
          // send it (finding d9794300). The check is on the agent, not the session id: after a resume the
          // caller may still hold its old session id, which the service resolves to the agent's canonical
          // session (finding 3ad0b20b). The terminal presence daemon heartbeats via the CLI.
          const heartbeatBoundSession = activeRuntimeSessionId
            ? await sessionService.getRuntimeSessionByIdAsync(activeRuntimeSessionId)
            : sessionId ? await sessionService.getRuntimeSessionByMcpTransportIdAsync(sessionId) : null
          if (!heartbeatBoundSession?.agentId || heartbeatBoundSession.agentId !== input.agentId) {
            throw new Error(`session_heartbeat for ${input.agentId} refused: this MCP session is not bound to that agent. Call session_start or agent_register for your own agent first.`)
          }
          const session = await retryLockedOperation(
            'session_heartbeat',
            undefined,
            () => sessionService.heartbeatRuntimeSessionAsync(input),
            runtimeLogger
          )
          if (session) await syncRuntimeSessionPaneTitle(session, sessionService)
          result = jsonContent({
            ok: true,
            sessionId: session.sessionId,
            agentId: session.agentId,
            workspaceId: session.workspaceId,
            status: session.status,
            lastHeartbeatAt: session.lastHeartbeatAt
          })
          break
        }

        case 'task_activity_ping': {
          const input = TaskActivityPingSchema.parse(rawArgs || {})
          const occupant = activeRuntimeSessionId
            ? await resolveTransportOccupantAsync(sessionService, sessionId, activeRuntimeSessionId)
            : undefined
          if (!occupant || occupant.agentId !== input.actorAgentId || occupant.workspaceId !== input.workspaceId) {
            result = jsonContent({ ok: false, error: !occupant ? 'unbound_caller' : 'task_activity_identity_mismatch' })
            break
          }
          const activityAgent = await sessionService.getAgentInstanceByIdAsync(occupant.agentId)
          if (!activityAgent || activityAgent.workspaceId !== occupant.workspaceId ||
            !['active', 'idle'].includes(activityAgent.status)) {
            result = jsonContent({ ok: false, error: 'task_activity_identity_mismatch' })
            break
          }
          const outcome = await retryLockedOperation(
            'task_activity_ping',
            input.workspaceId,
            () => sessionService.recordTaskActivityHeartbeatAsync(input),
            runtimeLogger
          )
          let channelAttention: ReturnType<typeof taskActivityAttention>
          let channelAttentionUnavailable = false
          if (outcome.ok) {
            try {
              channelAttention = taskActivityAttention(occupant.workspaceId, occupant.agentId, activityAgent.roles,
                (topic, limit) => sessionService.listChannelHistory(topic, limit))
            } catch {
              // An optional history read cannot invalidate the recorded heartbeat or invite retry.
              channelAttentionUnavailable = true
            }
          }
          result = jsonContent({ ...outcome, ...(channelAttention ? { channelAttention } : {}),
            ...(channelAttentionUnavailable ? { channelAttentionUnavailable: true } : {}) })
          break
        }

        case 'agent_unregister': {
          const input = AgentUnregisterSchema.parse(rawArgs || {})
          const reason = input.reason ?? 'exit'
          await assertAgentLifecycleCaller('agent_unregister', input.agentId)
          if (input.agentId) {
            agentMyWorkCursors.delete(input.agentId)
          }
          const ok = await sessionService.unregisterAgentInstanceAsync(input.agentId, reason, input.replacedByAgentId)
          if (ok) {
            try {
              await validatedChannelPost(channelSocket, {
                topic: 'agents/presence',
                sender: 'codorq',
                message: `${input.agentId} left (${reason})`,
                metadata: {
                  event: 'agent_unregistered',
                  reason,
                  agentId: input.agentId
                }
              }, undefined, runtimeLogger)
            } catch (error) {
              runtimeLogger?.warn('mcp', 'channel-bridge-unregister-failed', {
                tool: 'agent_unregister',
                agentId: input.agentId,
                error: error instanceof Error ? error.message : String(error)
              })
            }
          }
          result = jsonContent({ ok, agentId: input.agentId, reason })
          break
        }

        case 'agent_update': {
          const input = AgentUpdateSchema.parse(rawArgs || {})
          await assertAgentLifecycleCaller('agent_update', input.agentId, input.roles)
          const isFullDetail = input.detail === 'full'
          const { detail: _detail, ...agentUpdateInput } = input
          const sanitizedUpdateInput = {
            ...agentUpdateInput,
            ...(agentUpdateInput.metadata
              ? { metadata: stripSelfAssertedPrReviewAuthorization(agentUpdateInput.metadata) }
              : {})
          }
          const agent = await sessionService.updateAgentInstanceAsync(sanitizedUpdateInput)
          await syncAgentPaneTitle(agent, sessionService)
          const agentPayload = isFullDetail
            ? agent
            : stripEmptyMcpFields({
                id: agent.id,
                displayName: agent.displayName,
                roles: agent.roles,
                isLead: agent.isLead,
                status: agent.status,
                model: agent.model,
                activityState: agent.metadata?.activityState,
                activityReason: agent.metadata?.activityReason
              })
          result = jsonContent({
            ok: true,
            detail: isFullDetail ? 'full' : 'compact',
            agent: agentPayload
          })
          break
        }

        case 'agent_capacity_report': {
          const input = AgentCapacityReportSchema.parse(rawArgs || {})
          const agent = await sessionService.getAgentInstanceByIdAsync(input.agentId)
          if (!agent) throw new Error(`Agent instance not found: ${input.agentId}`)
          // A caller-supplied string is not evidence of a provider refusal: the caller controls it,
          // an agent reporting on its own capacity is self-interested, and the Claude scope is
          // family-wide, so this route could otherwise pause every sibling from one tool call.
          // Capacity state is written only by the runtime observing a pane it owns.
          const report = await sessionService.reportProviderCapacityAsync({
            workspaceId: agent.workspaceId,
            agentId: input.agentId,
            output: input.output,
            source: 'agent_self_report'
          })
          result = jsonContent({
            ok: true,
            detected: report.detected,
            suppression: report.suppression,
            nextStep: report.refusedReason === 'untrusted_source'
              ? 'A self-report cannot create provider-capacity state. The runtime detects a real provider refusal from your bound pane on the next automated wake. If a genuine limit is blocking you, report it to the lead or operator instead.'
              : report.detected
                ? (report.suppression?.nextRetryAt ? `Automated wakes resume after ${report.suppression.nextRetryAt}.` : 'Lead or operator clearance is required before automated wakes resume.')
                : 'No recognized provider-capacity response; no suppression was written.'
          })
          break
        }

        case 'agent_capacity_clear': {
          const input = AgentCapacityClearSchema.parse(rawArgs || {})
          const agent = await sessionService.getAgentInstanceByIdAsync(input.agentId)
          if (!agent) throw new Error(`Agent instance not found: ${input.agentId}`)
          const callerAgentId = await resolveActorAgentIdFromMcpSession(
            sessionService, sessionId, undefined, activeRuntimeSessionId
          )
          const caller = callerAgentId ? await sessionService.getAgentInstanceByIdAsync(callerAgentId) : null
          const workspace = await sessionService.getWorkspaceByIdAsync(agent.workspaceId)
          const refusal = authorizeCapacityClearCall({ caller, target: agent, workspaceLeadAgentId: workspace?.leadAgentId })
          if (refusal) throw new Error(`agent_capacity_clear refused (${refusal.reason}): ${refusal.message}`)
          const cleared = await sessionService.clearProviderCapacitySuppressionAsync({
            workspaceId: agent.workspaceId,
            agentId: input.agentId
          })
          result = jsonContent({ ok: true, cleared: cleared.cleared })
          break
        }

        case 'workspace_bootstrap': {
          const input = WorkspaceBootstrapSchema.parse(rawArgs || {})
          const isFullDetail = input.detail === 'full'
          const sections = input.sections ?? (isFullDetail
            ? undefined
            : ['workspace', 'me', 'lead', 'tasks'])
          const bootstrap = await retryLockedOperation(
            'workspace_bootstrap',
            input.workspaceId,
            () => sessionService.workspaceBootstrap(input.workspaceId, input.agentId, {
              lite: input.lite,
              sections,
              includeHistoricalRoster: input.includeHistoricalRoster
            }),
            runtimeLogger
          )
          const execution = (sections && !sections.includes('execution'))
            ? undefined
            : await executionStore.getWorkspaceExecutionSummary(input.workspaceId)
          const bootstrapPayload = bootstrap
            ? isFullDetail
              ? { ...bootstrap, execution }
              : compactWorkspaceBootstrapForMcp(bootstrap, execution)
            : null
          const full = { ok: Boolean(bootstrap), bootstrap: bootstrapPayload }
          const summary = bootstrap ? summarizeWorkspaceBootstrapForMcp(bootstrapPayload) : null
          result = jsonContent(
            deliverLargePayload(summary, full, {
              toolName: 'workspace_bootstrap',
              cacheDir: payloadCacheDir(paths.dataDir)
            })
          )
          break
        }

        case 'pr_review_start': {
          const input = PrReviewStartInputSchema.parse(rawArgs || {})
          const review = await retryLockedOperation(
            'pr_review_start',
            input.workspaceId,
            () => sessionService.startPrReviewAsync(input),
            runtimeLogger
          )
          result = jsonContent(review)
          break
        }

        case 'workspace_resolve_by_path': {
          const input = z.object({ projectPath: z.string().min(1) }).parse(rawArgs || {})
          const resolution = await sessionService.workspaceResolutionByPathAsync(input.projectPath)
          const workspace = resolution?.workspaceId ? await sessionService.getWorkspaceByIdAsync(resolution.workspaceId) : null
          result = jsonContent(resolution?.workspaceId === null
            ? { ok: false, workspace: null, ambiguousWorkspaceIds: resolution.ambiguousWorkspaceIds }
            : { ok: Boolean(workspace), workspace })
          break
        }

        case 'workspace_agent_prompt': {
          const input = WorkspaceAgentPromptSchema.parse(rawArgs || {})
          // The occupant has to come from a binding the transport earned through
          // agent_register/session_start, never from this call's own arguments (finding
          // 7802b633) - the same rule approval_resolve applies.
          const resolvedActorAgentId = await resolveActorAgentIdFromMcpSession(
            sessionService,
            sessionId,
            input.workspaceId,
            activeRuntimeSessionId
          )
          const caller = classifyWorkspaceAgentPromptCaller(resolvedActorAgentId, input.actorAgentId)
          const promptResult = await sessionService.sendCheckInPromptAsync({
            workspaceId: input.workspaceId,
            agentIds: input.agentIds,
            prompt: input.prompt,
            dryRun: input.dryRun,
            caller
          })
          result = jsonContent({ ok: true, ...promptResult })
          break
        }

        case 'workspace_my_work': {
          const input = z
            .object({
              workspaceId: z.string(),
              agentId: z.string(),
              identityProof: z.string().min(1).optional(),
              tmuxPaneId: z.string().min(1).optional(),
              channelLimit: z.number().optional(),
              detail: z.enum(['compact', 'full']).optional(),
              includeRecentResults: z.boolean().optional(),
              cursor: z.string().optional(),
              acknowledgeCursor: z.string().optional(),
              acknowledgeLeadCompletionEventIds: z.array(z.number().int().positive().safe()).max(100).optional(),
              responseMode: ResponseModeSchema.optional()
            })
            .parse(rawArgs || {})
          // Claude's SessionStart hook establishes the durable runtime identity before the model
          // can make an MCP call. The first workspace_my_work call is the check-in transaction:
          // consume the pane-minted proof and bind this HTTP transport before returning any queue.
          // This keeps the common startup path to one call while retaining the same proof boundary
          // as identity_adopt; public workspace/agent/session ids are never enough to bind.
          if (!activeRuntimeSessionId && input.identityProof) {
            if (!sessionId) {
              result = {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: 'mcp_transport_unavailable',
                    message: 'workspace_my_work cannot consume the SessionStart proof because this connection has no bindable MCP transport session. The proof was not consumed.'
                  })
                }]
              }
              break
            }
            const adopted = await sessionService.adoptIdentityProofAsync({
              workspaceId: input.workspaceId,
              agentId: input.agentId,
              proof: input.identityProof
            })
            if (!adopted.ok) {
              result = {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: adopted.code,
                    message: 'workspace_my_work could not bind this transport: the SessionStart identity proof was rejected. Start a new Claude session for a fresh proof; do not register a duplicate identity.'
                  })
                }]
              }
              break
            }
            await bindTransportToRuntimeSession(sessionId, adopted.runtimeSessionId)
            activeRuntimeSessionId = adopted.runtimeSessionId
            if (sessionId) {
              sessionService = service.withMcpSession(sessionId, channelSocketPath, adopted.runtimeSessionId)
            }
          }
          // Only a lead gets an implicit remembered cursor. Other roles use a complete snapshot
          // unless they explicitly provide a cursor.
          const callerAgent = await sessionService.getAgentInstanceByIdAsync(input.agentId)
          // A read-only queue is not a successful check-in. It previously let a fresh Claude pane
          // report usable onboarding and only discover on agent_update that the interactive MCP
          // transport was unbound. Refuse before reading work unless the transport is the named
          // agent; a genuinely different live occupant is never displaced by a proof or an id.
          const boundSession = activeRuntimeSessionId ? await sessionService.getRuntimeSessionByIdAsync(activeRuntimeSessionId) : null
          const callerVerified = Boolean(activeRuntimeSessionId &&
            await sessionService.isWorkspaceMyWorkCallerVerifiedAsync(input.workspaceId, input.agentId))
          if (!callerVerified) {
            const occupiedBy = boundSession?.agentId
            // A wrong workspace is an actionable scope error only when both the transport's
            // active session and the agent row prove this is the same current identity. Never
            // reveal another occupant's workspace or weaken the check-in verifier.
            const workspaceScopeMismatch = Boolean(
              boundSession?.status === 'active' &&
              occupiedBy === input.agentId &&
              callerAgent?.workspaceId === boundSession.workspaceId &&
              callerAgent?.sessionId === boundSession.sessionId &&
              input.workspaceId !== boundSession.workspaceId
            )
            runtimeLogger?.info('mcp', 'transport-check-in-refused', {
              transportFingerprint: transportFingerprint(sessionId),
              reason: workspaceScopeMismatch ? 'workspace_scope_mismatch' : occupiedBy ? 'identity_conflict' : 'unbound_caller',
              requestedAgentId: input.agentId
            })
            // The pane is a diagnostic hint, never authority: it only names who to recover instead.
            const paneConflict = !occupiedBy && input.tmuxPaneId
              ? await sessionService.findPaneOwnershipConflictAsync({
                  workspaceId: input.workspaceId,
                  tmuxPaneId: input.tmuxPaneId,
                  conversationAgentId: input.agentId
                })
              : null
            if (paneConflict) {
              result = {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({ ok: false, error: 'pane_identity_conflict', agentId: input.agentId, ...paneConflict })
                }]
              }
              break
            }
            const localCliEntry = sessionId ? configuredLocalCliEntry : null
            const sessionArg = occupiedBy === input.agentId && boundSession?.sessionId
              ? shellQuote(boundSession.nativeSessionId || boundSession.sessionId)
              : '<runtime session id>'
            const quotedMintCommand = localCliEntry
              ? `node ${shellQuote(localCliEntry)} identity-proof-mint --workspace ${shellQuote(input.workspaceId)} --agent-id ${shellQuote(input.agentId)} --tmux-pane "$TMUX_PANE" --session ${sessionArg}`
              : `codorq identity-proof-mint --workspace ${shellQuote(input.workspaceId)} --agent-id ${shellQuote(input.agentId)} --tmux-pane "$TMUX_PANE" --session ${sessionArg}`
            const recoveryCli = localCliEntry
              ? {
                  executable: process.execPath,
                  entry: localCliEntry,
                  args: [
                    localCliEntry,
                    'identity-proof-mint',
                    '--workspace', input.workspaceId,
                    '--agent-id', input.agentId,
                    '--tmux-pane', '$TMUX_PANE',
                    '--session', occupiedBy === input.agentId && boundSession?.sessionId ? (boundSession.nativeSessionId || boundSession.sessionId) : '<runtime session id>'
                  ]
                }
              : undefined
            const localRecoverySuffix = localCliEntry
              ? ` Verified local serving CLI: \`${quotedMintCommand}\`.`
              : ''
            result = {
              isError: true,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: workspaceScopeMismatch ? 'workspace_scope_mismatch' : occupiedBy ? 'identity_conflict' : 'unbound_caller',
                  agentId: input.agentId,
                  ...(workspaceScopeMismatch
                    ? { requestedWorkspaceId: input.workspaceId, expectedWorkspaceId: boundSession!.workspaceId }
                    : occupiedBy ? { occupiedBy } : {}),
                  ...(!workspaceScopeMismatch && (!occupiedBy || occupiedBy === input.agentId) && recoveryCli
                    ? { recoveryCli }
                    : {}),
                  message: workspaceScopeMismatch
                    ? `workspace_my_work refused: this agent is registered in workspace ${boundSession!.workspaceId}, but this request used workspace ${input.workspaceId}. Retry with workspaceId ${boundSession!.workspaceId}. Nothing was changed.`
                    : occupiedBy === input.agentId && boundSession?.sessionId
                    ? `workspace_my_work refused: this MCP transport is bound to agent ${input.agentId} runtime session ${boundSession.sessionId}, but that agent now names a different runtime session. From this live pane, run \`${quotedMintCommand}\`, then call identity_adopt with the returned proof and retry workspace_my_work with cursor full. Nothing was changed.`
                    : occupiedBy
                      ? `workspace_my_work refused: this MCP transport is bound to ${occupiedBy}, not ${input.agentId}. Nothing was changed.`
                    : `workspace_my_work refused: this MCP transport is unbound. On fresh Claude startup, retry once with identityProof from the SessionStart hook. For Codex, run codex-bootstrap in the actual current pane and follow its nextCall.tool and arguments on your original transport: existing identities check in with proof; verified fresh panes register with their current thread and requested roles, require verified boundPane without needs_rebind, then check in as the returned canonical identity. A readable no_owned_pane remains a refusal even with --no-daemon. Otherwise verify the actual current pane and runtime session, mint a single-use proof with identity-proof-mint from inside that pane, then call identity_adopt for the same identity and retry workspace_my_work with cursor full.${localRecoverySuffix} A live CLI process or stable pane alone does not bind a new transport. If mint refuses, report the exact refusal and stop; do not register a duplicate identity or start another session to bypass it.`
                })
              }]
            }
            break
          }
          const leadCaller = Boolean(callerAgent && (callerAgent.isLead || callerAgent.roles.includes('lead')))
          const remembered = leadCaller ? agentMyWorkCursors.get(input.agentId) : undefined
          const nowMs = Date.now()
          const rememberedFresh = Boolean(remembered && nowMs - remembered.baselineAt <= MY_WORK_AUTO_CURSOR_MAX_AGE_MS)
          const activeCursor = input.cursor === 'full'
            ? 'full'
            : input.cursor ?? (rememberedFresh ? remembered!.cursor : undefined)
          const acknowledgeCursor = input.acknowledgeCursor
          const myWork = await retryLockedOperation(
            'workspace_my_work',
            input.workspaceId,
            () => sessionService.workspaceMyWork(
              input.workspaceId,
              input.agentId,
              input.channelLimit,
              {
                detail: input.detail,
                includeRecentResults: input.includeRecentResults,
                activeMcpSessionIds: new Set(transportToRuntimeSessionIds.values()),
                cursor: activeCursor,
                acknowledgeCursor,
                acknowledgeLeadCompletionEventIds: input.acknowledgeLeadCompletionEventIds,
                callerVerified
              }
            ),
            runtimeLogger
          )
          if (myWork?.ok) {
            if (callerAgent && callerVerified) await syncAgentPaneTitle(callerAgent, sessionService)
            if (leadCaller && myWork.nextCursor && !myWork.cursorExpired) {
              const wasBaseline = activeCursor === undefined || activeCursor === 'full'
              // The remembered cursor carries the task-snapshot position only. A receipt or a
              // file-ref shows no inbox bodies, so an omitted-cursor read must replay the inbox
              // from the durable acknowledgement, never continue past a page nobody read.
              agentMyWorkCursors.set(input.agentId, {
                cursor: stripInboxCursorPosition(myWork.nextCursor),
                baselineAt: wasBaseline ? nowMs : (remembered?.baselineAt ?? nowMs)
              })
            } else {
              agentMyWorkCursors.delete(input.agentId)
            }
          }
          const compactDetail = input.detail !== 'full'
          const mwFull = myWork?.ok && compactDetail
            ? compactWorkspaceMyWorkForMcp(myWork)
            : myWork?.ok
              ? boundWorkspaceMyWorkFullForMcp(myWork)
              : myWork || { ok: false }
          const mwSummary = myWork?.ok && compactDetail
            ? summarizeWorkspaceMyWorkForMcp(myWork)
            : myWork?.ok
              ? {
                  agentId: input.agentId,
                  assignedToMeCount: myWork.assignedToMe?.length ?? 0,
                  myInProgressCount: myWork.myInProgress?.length ?? 0,
                  readyForMyRoles: Object.keys(myWork.readyForMyRoles ?? {}),
                  channelAttentionCount: myWork.channelAttention?.length ?? 0
                }
              : { ok: false }
          // Continuation travels outside queue compaction/receipt/file-ref: otherwise the first
          // check-in can expose new work while silently hiding the pre-clear checkpoint.
          const continuation = myWork?.ok
            ? await sessionService.getAgentContinuationAsync({ workspaceId: input.workspaceId, agentId: input.agentId, runtimeSessionId: activeRuntimeSessionId })
            : undefined
          const deliveredContinuation = continuation ? deliverLargePayload(
            { ...continuation, checkpoint: undefined, instruction: 'Read cachedPath completely before resuming or claiming work. If it expired, use ref; reconcile any stale/superseded state with current durable tasks.' },
            continuation, { toolName: 'agent_checkpoint_get', cacheDir: payloadCacheDir(paths.dataDir) }
          ) : undefined
          result = jsonContent({
            ...(deliveredContinuation ? { continuation: deliveredContinuation } : {}),
            ...deliverWithResponseMode(compactDetail ? stripEmptyMcpFields(mwSummary) : mwSummary, mwFull, {
              toolName: 'workspace_my_work',
              cacheDir: payloadCacheDir(paths.dataDir),
              responseMode: input.responseMode,
              describe: (full) => describeWorkspaceMyWorkReceipt(full)
            })
          })
          break
        }

        case 'context_directive_protocol': {
          const input = ContextDirectiveProtocolSchema.parse(rawArgs || {})
          const occupant = activeRuntimeSessionId && sessionId
            ? await resolveTransportOccupantAsync(sessionService, sessionId, activeRuntimeSessionId) : undefined
          if (!occupant || !sessionId || occupant.workspaceId !== input.workspaceId) {
            result = jsonContent({ ok: false, reason: 'unbound_or_foreign_directive_recipient' })
            break
          }
          result = jsonContent(await sessionService.contextDirectiveProtocolAsync({ ...input, ...occupant, transportSessionId: sessionId }))
          break
        }

        case 'agent_checkpoint_get': {
          const input = z.object({ workspaceId: z.string(), expectedCheckpointId: z.string().optional() }).parse(rawArgs || {})
          const occupant = activeRuntimeSessionId
            ? await resolveTransportOccupantAsync(sessionService, sessionId, activeRuntimeSessionId)
            : undefined
          if (!occupant || occupant.workspaceId !== input.workspaceId) {
            result = jsonContent({ ok: false, error: occupant ? 'checkpoint_workspace_identity_mismatch' : 'unbound_caller' })
            break
          }
          const continuation = await sessionService.getAgentContinuationAsync({ ...occupant })
          const full = { ...continuation, requestedCheckpointSuperseded: Boolean(input.expectedCheckpointId && input.expectedCheckpointId !== continuation.checkpointId) }
          result = jsonContent(deliverLargePayload(
            { ...full, checkpoint: undefined, instruction: 'Read cachedPath completely before acting on continuation.' },
            full, { toolName: 'agent_checkpoint_get', cacheDir: payloadCacheDir(paths.dataDir) }
          ))
          break
        }

        case 'workspace_brief_get': {
          const input = WorkspaceBriefSchema.parse(rawArgs || {})
          const brief = await sessionService.workspaceBrief(input.workspaceId)
          result = jsonContent({ ok: Boolean(brief), brief })
          break
        }

        case 'workspace_lead_transitions': {
          const input = WorkspaceLeadTransitionsSchema.parse(rawArgs || {})
          const transitions = await sessionService.listLeadTransitionsAsync(input.workspaceId, input.limit)
          result = jsonContent({ ok: true, transitions })
          break
        }

        case 'summary_task_brief_get': {
          const input = z.object({ summaryTaskId: z.string().min(1) }).parse(rawArgs || {})
          const brief = await sessionService.getSummaryTaskBriefAsync(input.summaryTaskId)
          const detail = await sessionService.getTaskDetailAsync(input.summaryTaskId)
          const delivery = (detail?.metadata as Record<string, unknown> | undefined)?.delivery
          result = jsonContent({ ok: Boolean(brief), ...brief, ...(delivery ? { delivery } : {}) })
          break
        }

        case 'summary_task_brief_update': {
          const input = z.object({
            summaryTaskId: z.string().min(1),
            livingBrief: z.string().min(1),
            actor: z.string().optional()
          }).parse(rawArgs || {})
          const updated = await sessionService.updateSummaryTaskBriefAsync(input)
          result = jsonContent({ ok: true, ...updated })
          break
        }

        case 'summary_workflow_start': {
          const input = SummaryWorkflowStartSchema.parse(rawArgs || {})
          assertNoUnknownArguments(name, rawArgs, Object.keys(SummaryWorkflowStartSchema.shape))
          const caller = await summaryWorkflowCaller(sessionService, sessionId, activeRuntimeSessionId, input.actorAgentId)
          const workflow = await startSummaryWorkflowFromMcp(caller.service, { ...input, actorAgentId: caller.actorAgentId, actor: caller.actorAgentId })
          result = jsonContent({ ok: true, workflow })
          break
        }

        case 'summary_workflow_approve': {
          const input = SummaryWorkflowTransitionSchema.parse(rawArgs || {})
          assertNoUnknownArguments(name, rawArgs, Object.keys(SummaryWorkflowTransitionSchema.shape))
          const caller = await summaryWorkflowCaller(sessionService, sessionId, activeRuntimeSessionId, input.actorAgentId)
          const workflow = await approveSummaryWorkflowFromMcp(caller.service, { ...input, actorAgentId: caller.actorAgentId, actor: caller.actorAgentId })
          result = jsonContent({ ok: true, workflow })
          break
        }

        case 'summary_workflow_release': {
          const input = SummaryWorkflowTransitionSchema.parse(rawArgs || {})
          assertNoUnknownArguments(name, rawArgs, Object.keys(SummaryWorkflowTransitionSchema.shape))
          const caller = await summaryWorkflowCaller(sessionService, sessionId, activeRuntimeSessionId, input.actorAgentId)
          const workflow = await releaseSummaryWorkflowFromMcp(caller.service, { ...input, actorAgentId: caller.actorAgentId, actor: caller.actorAgentId })
          result = jsonContent({ ok: true, workflow })
          break
        }

        case 'role_brief_get': {
          const input = RoleBriefSchema.parse(rawArgs || {})
          const brief = await sessionService.roleBrief(input.workspaceId, input.role, input.agentId)
          result = jsonContent({ ok: Boolean(brief), brief })
          break
        }

        case 'workspace_consistency_check':
        case 'memory_consistency_check': {
          const input = MemoryConsistencyCheckSchema.parse(rawArgs || {})
          const checks = await sessionService.memoryConsistencyChecks(input.workspaceId)
          result = jsonContent({ ok: true, checks })
          break
        }

        case 'workspace_idle_report': {
          const input = z.object({ workspaceId: z.string().min(1) }).parse(rawArgs || {})
          const report = await retryLockedOperation(
            'workspace_idle_report',
            input.workspaceId,
            () => sessionService.workspaceIdleReport(input.workspaceId),
            runtimeLogger
          )
          const summary = {
            ok: true,
            workspaceId: report.workspaceId,
            idleAgentsCount: report.idleAgents.length,
            actionableTasks: {
              ready: report.actionableTasks.ready.length,
              ready_for_review: report.actionableTasks.ready_for_review.length,
              ready_for_qa: report.actionableTasks.ready_for_qa.length,
              changes_required: report.actionableTasks.changes_required.length
            },
            suggestedPairingsCount: report.suggestedPairings.length,
            leadWakeCadence: report.leadWakeBackoff?.cadence
          }
          result = jsonContent(
            deliverLargePayload(summary, report, {
              toolName: 'workspace_idle_report',
              cacheDir: payloadCacheDir(paths.dataDir)
            })
          )
          break
        }

        case 'agent_brief_get': {
          const input = AgentBriefSchema.parse(rawArgs || {})
          const brief = await sessionService.agentBrief(input.workspaceId, input.agentId)
          result = jsonContent({ ok: Boolean(brief), brief })
          break
        }

        case 'workspace_claim_lead': {
          const input = WorkspaceClaimLeadSchema.parse(rawArgs || {})
          const actorAgentId = await resolveWorkspaceLeadMutationActor(
            sessionService, sessionId, activeRuntimeSessionId, input.workspaceId, input.actorAgentId, 'workspace_claim_lead'
          )
          const workspace = await sessionService.setWorkspaceLeadAsync({
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            actorAgentId,
            trigger: 'manual',
            leadState: 'locked',
            operatorOverride: input.operatorOverride
          })
          try {
            const [latest] = await sessionService.listLeadTransitionsAsync(input.workspaceId, 1)
            await validatedChannelPost(channelSocket, {
              topic: `workspace/${input.workspaceId}/lead`,
              sender: actorAgentId,
              message: `Lead transition (${latest?.trigger || 'manual'}): ${latest?.prevLeadAgentId || 'none'} -> ${latest?.newLeadAgentId || input.agentId}`,
              metadata: {
                event: 'workspace_lead_transition',
                workspaceId: input.workspaceId,
                transition: latest || null,
                actorAgentId
              }
            }, input.workspaceId, runtimeLogger)
          } catch (error) {
            runtimeLogger?.warn('mcp', 'channel-bridge-lead-claim-failed', {
              tool: 'workspace_claim_lead',
              workspaceId: input.workspaceId,
              agentId: input.agentId,
              error: error instanceof Error ? error.message : String(error)
            })
          }
          result = jsonContent({ ok: true, workspace })
          break
        }

        case 'workspace_clear_lead': {
          const input = WorkspaceClearLeadSchema.parse(rawArgs || {})
          const actorAgentId = await resolveWorkspaceLeadMutationActor(
            sessionService, sessionId, activeRuntimeSessionId, input.workspaceId, input.actorAgentId, 'workspace_clear_lead'
          )
          const workspace = await sessionService.setWorkspaceLeadAsync({
            workspaceId: input.workspaceId,
            agentId: undefined,
            actorAgentId,
            trigger: 'manual',
            leadState: 'missing'
          })
          try {
            const [latest] = await sessionService.listLeadTransitionsAsync(input.workspaceId, 1)
            await validatedChannelPost(channelSocket, {
              topic: `workspace/${input.workspaceId}/lead`,
              sender: actorAgentId,
              message: `Lead transition (${latest?.trigger || 'cleared'}): ${latest?.prevLeadAgentId || 'none'} -> none`,
              metadata: {
                event: 'workspace_lead_transition',
                workspaceId: input.workspaceId,
                transition: latest || null,
                actorAgentId
              }
            }, input.workspaceId, runtimeLogger)
          } catch (error) {
            runtimeLogger?.warn('mcp', 'channel-bridge-lead-clear-failed', {
              tool: 'workspace_clear_lead',
              workspaceId: input.workspaceId,
              error: error instanceof Error ? error.message : String(error)
            })
          }
          result = jsonContent({ ok: true, workspace })
          break
        }

        case 'identity_adopt': {
          const input = IdentityAdoptSchema.parse(rawArgs || {})
          const adopted = await sessionService.adoptIdentityProofAsync(input)
          if (!adopted.ok) {
            result = {
              isError: true,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: adopted.code,
                  message: 'Identity proof rejected; this transport stays unbound. Proofs are single-use and expire 15 minutes after SessionStart. Run identity-proof-mint from the current pane and follow its returned action. Do not call agent_register unless it explicitly returns identity_continuity_unrecoverable; then register exactly one replacement and recover the durable task/lead state it names.'
                })
              }]
            }
            break
          }
          await bindTransportToRuntimeSession(sessionId, adopted.runtimeSessionId)
          result = jsonContent({ ok: true, agentId: input.agentId, workspaceId: input.workspaceId, sessionId: adopted.runtimeSessionId })
          break
        }

        case 'capture_checkpoint': {
          const input = CheckpointInputSchema.parse(rawArgs || {})
          const shape = CheckpointResponseShapeSchema.parse(rawArgs || {})
          // Resolve the REAL backend agent id so the per-agent structured checkpoint (Slice 6)
          // is keyed the same way SessionStart re-injection looks it up (CODORQ_AGENT_ID).
          // The MCP transport sessionId is not a runtime session id, so resolve through the
          // transport->runtime binding. NEVER fall back to the raw transport sessionId: that
          // mis-keys the per-agent row so re-injection silently finds nothing. When the agent
          // cannot be resolved, actorAgentId stays undefined -> the per-agent upsert is
          // skipped (no transport-id pollution) while the workspace-level digest still writes.
          // activeRuntimeSessionId, not boundRuntimeSessionId: the durable transport binding may
          // have been resolved earlier in THIS call, and the pre-call map snapshot would miss it.
          // The per-agent row is keyed only by an occupant this transport earned (agent_register,
          // session_start, identity_adopt). actorAgentId may confirm that occupant but never names
          // one: otherwise any fresh transport could overwrite another agent's continuation
          // checkpoint (finding 9f2ba2ed). Since fa36ddd1 no argument binds a transport, so any
          // active runtime session here was earned by one of those three tools.
          const verifiedTransport = Boolean(activeRuntimeSessionId)
          let occupantAgentId = verifiedTransport
            ? await resolveActorAgentIdFromMcpSession(sessionService, sessionId, input.workspaceId, activeRuntimeSessionId)
            : undefined
          // agent_register without pane evidence binds the transport to the agent's session id but
          // writes no runtime session row, so the resolver above finds nothing; the named agent is
          // still the occupant when it holds exactly the session this transport was bound to.
          if (!occupantAgentId && verifiedTransport && activeRuntimeSessionId && input.actorAgentId) {
            const claimed = await sessionService.getAgentInstanceByIdAsync(input.actorAgentId)
            if (claimed && claimed.workspaceId === input.workspaceId && claimed.sessionId === activeRuntimeSessionId) {
              occupantAgentId = claimed.id
            }
          }
          const unverifiedActor = Boolean(input.actorAgentId) && input.actorAgentId !== occupantAgentId
          const resolvedAgentId = unverifiedActor ? undefined : occupantAgentId
          const previousCheckpoint = resolvedAgentId ? await sessionService.getLatestAgentCheckpoint({ workspaceId: input.workspaceId, agentId: resolvedAgentId }) : null
          const captureStartedAt = Date.now()
          const digest = await sessionService.captureCheckpoint({
            ...input,
            actorAgentId: resolvedAgentId
          })
          // Report the resolution outcome explicitly: a bare {ok:true} reads as "your continuation
          // state is safe" even when nothing per-agent was written and compact-resume will find
          // nothing (task 7d7a55e6).
          const persistedCheckpoint = resolvedAgentId && hasStructuredCheckpointFields({ ...input, agentId: resolvedAgentId })
            ? await sessionService.getLatestAgentCheckpoint({ workspaceId: input.workspaceId, agentId: resolvedAgentId })
            : null
          const checkpointWriteVerified = Boolean(persistedCheckpoint?.recordId &&
            persistedCheckpoint.recordId !== previousCheckpoint?.recordId &&
            Date.parse(persistedCheckpoint.updatedAt) >= captureStartedAt &&
            checkpointMatchesInput(persistedCheckpoint, { ...input, agentId: resolvedAgentId as string }))
          const perAgentCheckpoint = unverifiedActor
            ? 'skipped_unverified_transport'
            : resolvedAgentId
              ? (hasStructuredCheckpointFields({ ...input, agentId: resolvedAgentId })
                  ? (checkpointWriteVerified ? 'written' : 'failed_write')
                  : 'skipped_no_structured_fields')
              : 'skipped_unresolved_actor'
          const unresolvedActorHint = perAgentCheckpoint === 'skipped_unverified_transport'
            ? { reason: 'actor_not_bound_to_transport', hint: 'This MCP transport is not bound to the agent named in actorAgentId, so no per-agent checkpoint was written. Adopted pane: call identity_adopt with the proof from your SessionStart Bound Identity block. Otherwise call agent_register. Then capture again.' }
            : perAgentCheckpoint === 'failed_write'
              ? { warning: 'Workspace digest was saved, but the own-agent checkpoint write was not verified. Do not claim continuation was saved or acknowledge a reset.' }
            : perAgentCheckpoint === 'skipped_unresolved_actor'
              ? { hint: 'Could not resolve your backend agent id from this MCP transport session. Adopted pane: call identity_adopt with the proof from your SessionStart Bound Identity block. Otherwise call agent_register. Then capture again.' }
              : {}
          const lifecycleAck = CheckpointLifecycleAckSchema.parse(rawArgs || {})
          let contextLifecycle: Record<string, unknown> | undefined
          if (lifecycleAck.contextLifecycleCycleId) {
            const refuse = (reason: string) => ({ cycleId: lifecycleAck.contextLifecycleCycleId, status: 'refused', reason })
            if (!lifecycleAck.contextLifecycleAction) {
              contextLifecycle = refuse('action_required')
            } else if (perAgentCheckpoint !== 'written') {
              // No written checkpoint, no authorization: the cycle stays pending (finding 815517c0).
              contextLifecycle = refuse(`checkpoint_${perAgentCheckpoint}`)
            } else {
              // 'written' means resolvedAgentId is the occupant of this transport's earned binding
              // (unverified or mismatched actors are skipped above), so the ack carries exactly
              // that agent and runtime session and cannot acknowledge another agent's cycle.
              const ack = await sessionService.acknowledgeContextLifecycleCycleAsync({
                cycleId: lifecycleAck.contextLifecycleCycleId,
                workspaceId: input.workspaceId,
                agentId: resolvedAgentId as string,
                runtimeSessionId: activeRuntimeSessionId as string,
                action: lifecycleAck.contextLifecycleAction,
                checkpointRecordId: persistedCheckpoint!.recordId
              })
              contextLifecycle = ack.ok
                ? {
                    cycleId: ack.cycle.id,
                    status: 'ready',
                    action: ack.cycle.action,
                    next: ack.driver === 'runtime'
                      ? `The runtime runs /${ack.cycle.action} at the next idle boundary; do not run it yourself.`
                      : `The operator runs /${ack.cycle.action}; do not attempt a slash command.`
                  }
                : refuse(ack.reason)
            }
          }
          if (!lifecycleAck.contextLifecycleCycleId && perAgentCheckpoint === 'written' && resolvedAgentId) {
            const continuation = await sessionService.getAgentContinuationAsync({ workspaceId: input.workspaceId, agentId: resolvedAgentId,
              runtimeSessionId: activeRuntimeSessionId })
            if ('checkpointRefreshRequired' in continuation) contextLifecycle = {
              status: 'refused', reason: 'checkpoint_refresh_required', ...continuation.checkpointRefreshRequired
            }
          }
          const checkpointRef = perAgentCheckpoint === 'written' && persistedCheckpoint ? {
            checkpointRef: {
              checkpointId: persistedCheckpoint.recordId,
              sessionId: persistedCheckpoint.sessionId,
              ref: { tool: 'agent_checkpoint_get', args: { workspaceId: input.workspaceId, expectedCheckpointId: persistedCheckpoint.recordId } }
            }
          } : {}
          const lifecycleField = contextLifecycle ? { contextLifecycle } : {}
          if (shape.detail === 'full') {
            result = jsonContent({
              ok: true,
              digest,
              actorAgentId: resolvedAgentId,
              perAgentCheckpoint,
              ...checkpointRef,
              ...lifecycleField,
              detail: 'full',
              ...unresolvedActorHint
            })
            break
          }
          // Compact default: this tool is called immediately before a compact, so echoing the
          // digest we just persisted would re-spend the context the caller is trying to reclaim.
          result = jsonContent({
            ok: true,
            receipt: buildCheckpointReceiptForMcp(input, digest, perAgentCheckpoint, resolvedAgentId),
            actorAgentId: resolvedAgentId,
            perAgentCheckpoint,
            ...checkpointRef,
            ...lifecycleField,
            detail: 'compact',
            ...unresolvedActorHint
          })
          break
        }

        case 'context_lifecycle_resolve': {
          const input = ContextLifecycleResolveSchema.parse(rawArgs || {})
          const occupant = await resolveTransportOccupantAsync(sessionService, sessionId, activeRuntimeSessionId)
          if (input.actorAgentId && occupant && input.actorAgentId !== occupant.agentId) {
            throw new Error('actorAgentId does not match the agent bound to this MCP transport')
          }
          const cycle = await sessionService.resolveContextLifecycleCycleAsync({
            workspaceId: input.workspaceId,
            cycleId: input.cycleId,
            resolution: input.resolution,
            route: 'agent',
            actorAgentId: occupant?.workspaceId === input.workspaceId ? occupant.agentId : undefined
          })
          result = jsonContent({ ok: true, cycle })
          break
        }

        case 'review_finding_create': {
          const input = ReviewFindingCreateSchema.parse(rawArgs || {})
          const finding = await sessionService.createReviewFindingAsync(input)
          result = jsonContent({ ok: true, finding: { ...finding, blocking: finding.blocking ?? null } })
          break
        }

        case 'review_finding_update': {
          const input = ReviewFindingUpdateSchema.parse(rawArgs || {})
          const actorAgentId = input.actorAgentId || await resolveActorAgentIdFromMcpSession(sessionService, sessionId, undefined, activeRuntimeSessionId)
          if (!actorAgentId) throw new Error('actorAgentId is required for review_finding_update; bind the current agent before updating a review result')
          const finding = await sessionService.updateReviewFindingAsync({ ...input, actorAgentId })
          result = jsonContent({ ok: true, finding: { ...finding, blocking: finding.blocking ?? null } })
          break
        }

        case 'review_finding_list': {
          const input = ReviewFindingListSchema.parse(rawArgs || {})
          const findings = await sessionService.listReviewFindingsAsync(input.workspaceId, { taskId: input.taskId, status: input.status })
          const summary = {
            ok: true,
            count: findings.length,
            findings: findings.slice(0, 25).map((finding) => ({
              id: finding.id,
              taskId: finding.taskId,
              severity: finding.severity,
              category: finding.category,
              status: finding.status,
              title: finding.title,
              authorAgentId: finding.authorAgentId,
              updatedAt: finding.updatedAt,
              blocking: finding.blocking ?? null
            }))
          }
          const full = { ok: true, findings: findings.map((finding) => ({ ...finding, blocking: finding.blocking ?? null })) }
          result = jsonContent(input.detail === 'full'
            ? deliverLargePayload(summary, full, {
                toolName: 'review_finding_list',
                cacheDir: payloadCacheDir(paths.dataDir)
              })
            : summary)
          break
        }

        case 'qa_result_add': {
          const input = QaResultAddSchema.parse(rawArgs || {})
          const qaResult = await sessionService.addQaResultAsync(input)
          result = jsonContent({ ok: true, result: qaResult })
          break
        }

        case 'qa_result_list': {
          const input = QaResultListSchema.parse(rawArgs || {})
          const results = await sessionService.listQaResultsAsync(input.workspaceId, { taskId: input.taskId, limit: input.limit })
          const summary = {
            ok: true,
            count: results.length,
            results: results.slice(0, 25).map((qaResult) => ({
              id: qaResult.id,
              taskId: qaResult.taskId,
              agentId: qaResult.agentId,
              outcome: qaResult.outcome,
              createdAt: qaResult.createdAt,
              executedChecksCount: qaResult.executedChecks.length,
              failingChecksCount: qaResult.failingChecks?.length || 0
            }))
          }
          const full = { ok: true, results }
          result = jsonContent(input.detail === 'full'
            ? deliverLargePayload(summary, full, {
                toolName: 'qa_result_list',
                cacheDir: payloadCacheDir(paths.dataDir)
              })
            : summary)
          break
        }

        default:
          result = {
            isError: true,
            content: [{ type: 'text', text: `Unknown tool: ${name}` }]
          }
          break
      }
      runtimeLogger?.debug('mcp', 'tool-call-end', {
        tool: name,
        durationMs: Date.now() - startedAt,
        isError: Boolean(result.isError)
      }, `tool=${name}`)
      return result
    } catch (error) {
      const context = {
        tool: name,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
        argSummary: summarizeToolArgs(rawArgs)
      }
      if (isExpectedToolContractError(error)) {
        safeRuntimeLog(runtimeLogger, 'warn', 'mcp', 'tool-call-rejected', context, `tool=${name}`)
      } else {
        safeRuntimeLog(runtimeLogger, 'error', 'mcp', 'tool-call-error', { ...context, stack: error instanceof Error ? error.stack : undefined }, `tool=${name}`)
      }
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof TaskTransitionRefusal) {
        return { ...jsonContent({ ok: false, error: { code: error.code, message, nextAction: error.nextAction } }), isError: true }
      }
      if (error instanceof TaskUpdateConflictError) {
        return {
          ...jsonContent({ ok: false, error: { code: error.code, taskId: error.taskId, message } }),
          isError: true
        }
      }
      if (error instanceof ReleaseError) {
        return {
          ...jsonContent({ ok: false, error: { code: error.code, message, details: error.details } }),
          isError: true
        }
      }
      return {
        isError: true,
        content: [{ type: 'text', text: message }]
      }
    }
  }

  const tools = createAsyncDrain()
  const sdkClose = server.close.bind(server)
  server.close = createDrainedClose(tools, sdkClose)
  server.setRequestHandler(CallToolRequestSchema, async (request) => tools.run(async () => {
    if (toolProfile !== 'legacy-full' && request.params.name === 'codorq_capabilities') {
      return capabilitiesCallResult(request.params.arguments)
    }
    if (options.coreGuard) {
      // Only the credential guard's closed interception layer is ported. Never
      // enter legacy identity restoration, liveness, telemetry or service code
      // for the remaining advertised tools, even after scope authorization.
      return options.coreGuard.tool(request, async () => ({
        isError: true,
        content: [{ type: 'text', text: 'core_request_refused' }]
      }))
    }
    // The tool name is client-controlled until dispatch rejects it: telemetry only ever keys and
    // logs a registered name, so neither its state nor its log rows can be filled by the caller.
    const endMemoryTracking = trackMemoryToolCall(isRegisteredToolName(request.params.name) || (toolProfile !== 'legacy-full' && request.params.name === 'task_transition') ? request.params.name : 'unknown')
    try {
      return await handleToolCall(request)
    } finally {
      endMemoryTracking()
    }
  }))
  return server
}

function summarizeToolArgs(rawArgs: unknown): Record<string, unknown> {
  const args = asObject(rawArgs)
  const summary: Record<string, unknown> = {
    keys: Object.keys(args).sort()
  }
  const interestingKeys = [
    'workspaceId',
    'agentId',
    'sessionId',
    'taskId',
    'listId',
    'planId',
    'query',
    'role',
    'family',
    'projectPath',
    'namespace'
  ]
  for (const key of interestingKeys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) {
      summary[key] = key === 'query' && value.length > 120 ? `${value.slice(0, 120)}...` : value
    }
  }
  return summary
}

export const TRANSPORT_BINDING_REVALIDATION_FAILED =
  'transport_binding_revalidation_failed: the transport identity could not be revalidated for this request; retry'

export async function resolveActorAgentIdFromMcpSession(
  service: MemoryService,
  sessionId: string | undefined,
  workspaceId?: string,
  boundRuntimeSessionId?: string | undefined
): Promise<string | undefined> {
  // The MCP transport sessionId is NOT a runtime session id, so a direct by-id lookup in
  // `sessions` misses whenever the agent registered with its own CODORQ_SESSION_ID. Prefer
  // the transport->runtime session binding (transportToRuntimeSessionIds) when the caller
  // supplies it, then fall back to the transport id itself (covers the case where the
  // runtime session was created with id == transport id).
  for (const candidate of [boundRuntimeSessionId, sessionId]) {
    if (!candidate) continue
    const session = await service.getRuntimeSessionByIdAsync(candidate)
    if (!session || (workspaceId && session.workspaceId !== workspaceId)) continue
    // A runtime session speaks for this transport only while its durable binding still names this
    // transport, or names none. When the runtime id equals the transport id, the transport reaches
    // the session by its own id; after identity_adopt moved the binding elsewhere it is revoked.
    if (sessionId) {
      const currentTransport = await service.getMcpTransportSessionIdForRuntimeSessionAsync(candidate)
      if (currentTransport && currentTransport !== sessionId) continue
    }
    return session.agentId
  }
  // Last resort: the durable transport->runtime binding persisted on the session row. It is the
  // only path that survives a runtime restart, which is exactly when an agent reconnects with
  // the same transport id and the in-memory binding is gone.
  if (sessionId) {
    const persisted = await service.getRuntimeSessionByMcpTransportIdAsync(sessionId)
    if (persisted && (!workspaceId || persisted.workspaceId === workspaceId)) return persisted.agentId
  }
  return undefined
}

export { resolveStrictTransportLeadActorForRecovery }

export function classifyWorkspaceAgentPromptCaller(
  resolvedActorAgentId: string | undefined,
  claimedActorAgentId: string | undefined
): PanePromptCaller {
  if (!resolvedActorAgentId) return { kind: 'invalid', reason: 'prompt_caller_unresolved' }
  if (claimedActorAgentId && claimedActorAgentId !== resolvedActorAgentId) {
    return { kind: 'invalid', reason: 'prompt_caller_mismatch' }
  }
  return { kind: 'agent', agentId: resolvedActorAgentId }
}

export type AgentLifecycleRefusal = 'unbound_caller' | 'cross_workspace' | 'not_self_or_lead' | 'lead_role_grant'

/**
 * Who may change or remove an agent through MCP (finding d9794300). The caller is the verified
 * transport occupant, never the target agentId: an agent acts on itself, the workspace lead acts on
 * others, and adding the lead role is the operator's decision, made through the web UI or the
 * `agent-update` CLI rather than through any agent's tool call.
 */
export function authorizeAgentLifecycleCall(input: {
  tool: 'agent_update' | 'agent_unregister'
  caller: { id: string; workspaceId: string } | null | undefined
  target: { id: string; workspaceId: string; roles: readonly string[] }
  workspaceLeadAgentId: string | null | undefined
  requestedRoles?: readonly string[]
}): { reason: AgentLifecycleRefusal; message: string } | null {
  const { caller, target } = input
  if (!caller) {
    return {
      reason: 'unbound_caller',
      message: 'the MCP session is not bound to a live agent. For an existing pane identity use identity_adopt with its single-use Identity Proof; if the hook printed none, run identity-proof-mint inside that bound pane with the resolved TMUX_PANE and exact runtime session. Public IDs do not authenticate a reconnect. For an intentional pane/session change use session-takeover-request, operator Cockpit approval, then session-takeover. Register only a genuinely new identity.'
    }
  }
  if (caller.workspaceId !== target.workspaceId) {
    return {
      reason: 'cross_workspace',
      message: `agent ${target.id} belongs to workspace ${target.workspaceId}, caller ${caller.id} is in ${caller.workspaceId}.`
    }
  }
  if (caller.id !== target.id && input.workspaceLeadAgentId !== caller.id) {
    return {
      reason: 'not_self_or_lead',
      message: `${caller.id} may ${input.tool === 'agent_update' ? 'update' : 'unregister'} only itself; ask the workspace lead to act on ${target.id}.`
    }
  }
  if (input.requestedRoles?.includes('lead') && !target.roles.includes('lead')) {
    return {
      reason: 'lead_role_grant',
      message: `adding the lead role to ${target.id} is an operator decision; the operator grants it from the web UI agent inspector or with \`npm run dev -- agent-update --id ${target.id} --roles <csv>\`.`
    }
  }
  return null
}

export type CapacityClearRefusal = 'unbound_caller' | 'cross_workspace' | 'not_lead'

/**
 * Who may lift a provider-capacity suppression through MCP. The caller is the verified transport
 * occupant, never the agentId argument, and only the workspace lead qualifies: the suppressed
 * agent is self-interested exactly as agent_capacity_report treats it, and the operator clears
 * from the Cockpit, which does not go through MCP.
 */
export function authorizeCapacityClearCall(input: {
  caller: { id: string; workspaceId: string } | null | undefined
  target: { id: string; workspaceId: string }
  workspaceLeadAgentId: string | null | undefined
}): { reason: CapacityClearRefusal; message: string } | null {
  const { caller, target } = input
  if (!caller) {
    return {
      reason: 'unbound_caller',
      message: 'the MCP session is not bound to a live agent; call session_start or agent_register first.'
    }
  }
  if (caller.workspaceId !== target.workspaceId) {
    return {
      reason: 'cross_workspace',
      message: `agent ${target.id} belongs to workspace ${target.workspaceId}, caller ${caller.id} is in ${caller.workspaceId}.`
    }
  }
  if (input.workspaceLeadAgentId !== caller.id) {
    return {
      reason: 'not_lead',
      message: `only the workspace lead may clear provider-capacity suppression over MCP; the operator can resume ${target.id} from the Cockpit.`
    }
  }
  return null
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readArchivedTaskMetadataKeys(value: unknown): Set<string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return new Set()
  const archivedKeys = (value as Record<string, unknown>).archivedKeys
  if (!Array.isArray(archivedKeys)) return new Set()
  return new Set(archivedKeys.filter((key): key is string => typeof key === 'string'))
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function buildSessionIdentityEnv(
  session: {
    sessionId: string
    agentId?: string
    workspaceId: string
    projectPath?: string | null
  },
  agent: {
    family: string
    roles: string[]
  } | null,
  overrides?: Record<string, string>
): Record<string, string> {
  return {
    CODORQ_SESSION_ID: session.sessionId,
    ...(session.agentId ? { CODORQ_AGENT_ID: session.agentId } : {}),
    CODORQ_WORKSPACE_ID: session.workspaceId,
    ...(session.projectPath ? { CODORQ_PROJECT_PATH: session.projectPath } : {}),
    ...(agent ? { CODORQ_AGENT_FAMILY: agent.family, CODORQ_AGENT_ROLES: agent.roles.join(',') } : {}),
    ...(overrides ?? {})
  }
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
}

function normalizeStringListInput(value: string | string[] | undefined): string[] | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? [trimmed] : undefined
  }
  if (Array.isArray(value)) {
    const normalized = value
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim())
    return normalized.length > 0 ? normalized : undefined
  }
  return undefined
}

function normalizeMcpRoster(roster: WorkflowRosterEntry[] | undefined): WorkflowRosterEntry[] | undefined {
  if (!roster || roster.length === 0) return undefined
  return roster.map((entry) => ({
    family: entry.family || 'codex',
    role: entry.role || 'dev',
    label: readText(entry.label),
    intervalSec: entry.intervalSec,
    model: readText(entry.model),
    profile: readText(entry.profile)
  }))
}

async function resolveWorkspaceLeadMutationActor(
  service: MemoryService,
  transportId: string | undefined,
  runtimeSessionId: string | undefined,
  workspaceId: string,
  claimedActorAgentId: string | undefined,
  toolName: 'workspace_claim_lead' | 'workspace_clear_lead'
): Promise<string> {
  // Actor authority comes from the verified transport occupant, never from input.actorAgentId.
  const occupantAgentId = await resolveActorAgentIdFromMcpSession(service, transportId, undefined, runtimeSessionId)
  if (!occupantAgentId) {
    throw new Error(`${toolName} refused (unbound_agent): this MCP transport is not bound to a live agent.`)
  }
  if (claimedActorAgentId && claimedActorAgentId !== occupantAgentId) {
    throw new Error(`${toolName} refused (actor_mismatch): actorAgentId does not match the verified transport occupant.`)
  }
  const actor = await service.getAgentInstanceByIdAsync(occupantAgentId)
  if (!actor || actor.id !== occupantAgentId || actor.workspaceId !== workspaceId || !['active', 'idle'].includes(actor.status)) {
    throw new Error(`${toolName} refused: the verified transport occupant is not a live agent in workspace ${workspaceId}.`)
  }
  return actor.id
}

async function summaryWorkflowCaller(
  service: MemoryService,
  transportId: string | undefined,
  runtimeSessionId: string | undefined,
  claimedActorAgentId: string | undefined
) {
  // Public actor fields are claims. Reuse the same current transport resolver as task_update,
  // including durable-binding revocation, and carry that authority into the task service.
  const actorAgentId = await resolveActorAgentIdFromMcpSession(service, transportId, undefined, runtimeSessionId)
  if (!actorAgentId || (claimedActorAgentId && claimedActorAgentId !== actorAgentId)) {
    throw new Error('Summary workflow changes require the verified current workspace lead; actorAgentId and actor labels do not grant authority.')
  }
  return { service: service.withVerifiedActor(actorAgentId), actorAgentId }
}

async function assertSummaryWorkflowLead(
  service: MemoryService,
  workspaceId: string,
  actorAgentId: string | undefined,
  storedWorkspaceId: string | undefined
) {
  if (storedWorkspaceId && storedWorkspaceId !== workspaceId) {
    throw new Error('A summary workflow cannot change the task workspaceId.')
  }
  const actor = actorAgentId ? await service.getAgentInstanceByIdAsync(actorAgentId) : null
  const workspace = await service.getWorkspaceByIdAsync(workspaceId)
  if (!actor || !['active', 'idle'].includes(actor.status) || actor.workspaceId !== workspaceId ||
      !actor.roles.includes('lead') || workspace?.leadAgentId !== actor.id) {
    throw new Error(`Summary workflow changes require the verified current lead of workspace ${workspaceId}.`)
  }
}

export async function startSummaryWorkflowFromMcp(
  service: MemoryService,
  input: z.infer<typeof SummaryWorkflowStartSchema>
) {
  const task = await service.getTaskDetailAsync(input.summaryTaskId)
  if (!task) throw new Error(`Task not found: ${input.summaryTaskId}`)
  assertSummaryWorkflowMutationOwner(task)
  const current = await service.getSummaryWorkflowStateAsync(input.summaryTaskId, task.metadata)
  const workspaceId = input.workspaceId || current?.workspaceId || readText(task.metadata?.workspaceId)
  if (!workspaceId) {
    throw new Error('workspaceId is required for summary_workflow_start when summary task metadata does not contain workspaceId.')
  }
  await assertSummaryWorkflowLead(service, workspaceId, input.actorAgentId, readText(task.metadata?.workspaceId) || current?.workspaceId)
  const workflow = normalizeWorkflowType(input.workflow ?? current?.workflow ?? task.metadata?.workflow)
  const phase = input.phase
    ? normalizeWorkflowPhase(input.phase, workflow)
    : current?.phase ?? normalizeWorkflowPhase(task.metadata?.phase, workflow)
  const state: SummaryWorkflowState = {
    workflow,
    phase,
    planStatus:
      normalizePlanStatus(input.planStatus ?? current?.planStatus ?? task.metadata?.planStatus) ??
      (workflow === 'delivery' ? 'in_progress' : undefined),
    reviewStatus:
      normalizeReviewStatus(input.reviewStatus ?? current?.reviewStatus ?? task.metadata?.reviewStatus) ??
      (workflow === 'review' ? 'in_progress' : undefined),
    analysisStatus:
      normalizeAnalysisStatus(input.analysisStatus ?? current?.analysisStatus ?? task.metadata?.analysisStatus) ??
      (workflow === 'analysis' ? 'in_progress' : undefined),
    executionReady: input.executionReady ?? current?.executionReady ?? false,
    starterSpec: input.starterSpec ?? current?.starterSpec ?? readText(task.metadata?.starterSpec),
    starterTitle: input.starterTitle ?? current?.starterTitle ?? task.title,
    starterRoster: normalizeMcpRoster(input.starterRoster) ?? current?.starterRoster,
    livingBrief: input.livingBrief ?? current?.livingBrief ?? readText(task.metadata?.livingBrief)
  }
  const metadata = writeWorkflowState(
    {
      // updateTaskAsync merges this workflow-only delta. Resubmitting task.metadata would
      // re-authorize an unchanged capabilityFloorOverride, possibly written by a prior lead.
      workspaceId,
      summaryTask: true,
      isSummaryTask: true
    },
    state
  )
  await service.updateTaskAsync({
    id: input.summaryTaskId,
    metadata,
    actorAgentId: input.actorAgentId
  })
  return service.upsertSummaryWorkflowStateAsync({
    summaryTaskId: input.summaryTaskId,
    workspaceId,
    state,
    metadata: {
      actor: input.actor,
      actorAgentId: input.actorAgentId,
      source: 'mcp'
    }
  })
}

export async function approveSummaryWorkflowFromMcp(
  service: MemoryService,
  input: z.infer<typeof SummaryWorkflowTransitionSchema>
) {
  const task = await service.getTaskDetailAsync(input.summaryTaskId)
  if (!task) throw new Error(`Task not found: ${input.summaryTaskId}`)
  assertSummaryWorkflowMutationOwner(task)
  const current = await service.getSummaryWorkflowStateAsync(input.summaryTaskId, task.metadata)
  if (!current) {
    throw new Error(`No workflow state found for summary task ${input.summaryTaskId}. Call summary_workflow_start first.`)
  }
  if (current.workflow !== 'delivery') {
    throw new Error('Only delivery workflows require explicit plan approval.')
  }
  const workspaceId = input.workspaceId || current.workspaceId || readText(task.metadata?.workspaceId)
  if (!workspaceId) throw new Error('Unable to resolve workspaceId for summary workflow approval.')
  await assertSummaryWorkflowLead(service, workspaceId, input.actorAgentId, readText(task.metadata?.workspaceId) || current.workspaceId)
  const now = new Date().toISOString()
  const state: SummaryWorkflowState = {
    ...current,
    workflow: 'delivery',
    phase: 'planning',
    planStatus: 'approved',
    executionReady: false
  }
  const metadata = writeWorkflowState(
    {
      workspaceId,
      approvedAt: now,
      approvedBy: input.actorAgentId
    },
    state
  )
  await service.updateTaskAsync({
    id: input.summaryTaskId,
    metadata,
    actorAgentId: input.actorAgentId
  })
  return service.upsertSummaryWorkflowStateAsync({
    summaryTaskId: input.summaryTaskId,
    workspaceId,
    state,
    metadata: {
      approvedAt: now,
      approvedBy: input.actorAgentId,
      source: 'mcp'
    }
  })
}

export async function releaseSummaryWorkflowFromMcp(
  service: MemoryService,
  input: z.infer<typeof SummaryWorkflowTransitionSchema>
) {
  const task = await service.getTaskDetailAsync(input.summaryTaskId)
  if (!task) throw new Error(`Task not found: ${input.summaryTaskId}`)
  assertSummaryWorkflowMutationOwner(task)
  const current = await service.getSummaryWorkflowStateAsync(input.summaryTaskId, task.metadata)
  if (!current) {
    throw new Error(`No workflow state found for summary task ${input.summaryTaskId}. Call summary_workflow_start first.`)
  }
  if (current.workflow !== 'delivery') {
    throw new Error('Release execution is only valid for delivery workflows.')
  }
  if (current.planStatus !== 'approved') {
    throw new Error('The plan must be approved with summary_workflow_approve before execution can be released.')
  }
  const workspaceId = input.workspaceId || current.workspaceId || readText(task.metadata?.workspaceId)
  if (!workspaceId) throw new Error('Unable to resolve workspaceId for workflow execution release.')
  await assertSummaryWorkflowLead(service, workspaceId, input.actorAgentId, readText(task.metadata?.workspaceId) || current.workspaceId)
  const now = new Date().toISOString()
  const state: SummaryWorkflowState = {
    ...current,
    workflow: 'delivery',
    phase: 'execution',
    planStatus: 'approved',
    executionReady: true
  }
  const metadata = writeWorkflowState(
    {
      workspaceId,
      releasedAt: now,
      releasedBy: input.actorAgentId
    },
    state
  )
  await service.updateTaskAsync({
    id: input.summaryTaskId,
    metadata,
    actorAgentId: input.actorAgentId
  })
  const record = await service.upsertSummaryWorkflowStateAsync({
    summaryTaskId: input.summaryTaskId,
    workspaceId,
    state,
    metadata: {
      releasedAt: now,
      releasedBy: input.actorAgentId,
      source: 'mcp'
    }
  })
  const children = await releasePlannedSummaryChildrenAsync(service, { summaryTaskId: input.summaryTaskId, listId: task.listId, actorAgentId: input.actorAgentId })
  return { ...record, releasedChildTaskIds: children.released, refusedChildReleases: children.refused }
}

export function taskAttentionTopics(
  workspaceId: string,
  status: string | undefined,
  metadata: Record<string, unknown> | undefined,
  previousStatus?: string
): string[] {
  const topics = new Set<string>()
  const assignedAgentId = readText(metadata?.assignedAgentId)
  if (assignedAgentId) {
    topics.add(`workspace/${workspaceId}/agent/${assignedAgentId}`)
  }
  for (const role of readStringArray(metadata?.requiredRoles)) {
    topics.add(`workspace/${workspaceId}/role/${role}`)
  }
  // done reaches the lead because a finished task still needs integrating, but only on the transition
  // into done: a metadata-only write to a done task must not resurface a completion the lead may
  // already have consumed (task 05ac7ef0).
  const becameDone = status === 'done' && previousStatus !== 'done'
  // QA PASS on Git-delivered work arrives as tested: that is the integration the lead owns (f83b1e7b).
  const becameTested = status === 'tested' && previousStatus !== 'tested'
  if (status === 'ready_for_review' || status === 'ready_for_qa' || status === 'qa_failed' || status === 'blocked' || becameDone || becameTested) {
    topics.add(`workspace/${workspaceId}/lead`)
  }
  return [...topics]
}

// A completion on the lead topic is addressed to the lead as an instruction, so it ranks with the
// lead's other actionable items and stays inside the 24h window rather than the 4h one for general
// workspace chatter.
export function taskAttentionMetadata(
  workspaceId: string,
  topic: string,
  payload: Record<string, unknown>
): Record<string, unknown> {
  if (topic !== `workspace/${workspaceId}/lead` || (payload.status !== 'done' && payload.status !== 'tested')) return payload
  return { ...payload, type: 'instruction', audience: [{ type: 'role', role: 'lead' }] }
}

async function publishTaskAttention(
  socketPath: string | ChannelSocketSelection,
  workspaceId: string,
  sender: string,
  message: string,
  payload: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
  previousStatus?: string
): Promise<void> {
  for (const topic of taskAttentionTopics(workspaceId, readText(payload.status), metadata, previousStatus)) {
    await validatedChannelPost(socketPath, {
      topic,
      sender,
      message,
      metadata: taskAttentionMetadata(workspaceId, topic, payload)
    }, workspaceId)
  }
}

export async function validatedChannelPost(
  socketPath: string | ChannelSocketSelection,
  input: ChannelPostInput,
  senderWorkspaceId?: string,
  logger?: { warn: (component: string, event: string, data: Record<string, unknown>) => void }
): Promise<void> {
  const check = validateChannelPost(input.topic, senderWorkspaceId)
  if (!check.valid) {
    logger?.warn('mcp', 'channel-post-rejected', {
      topic: input.topic,
      reason: check.reason || 'unknown',
      sender: input.sender || 'unknown'
    })
    return
  }
  await sendChannelPost(socketPath, input)
}

function mapNumericConfidenceToMemoryConfidence(
  value: number | undefined
): 'low' | 'medium' | 'high' | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  if (value >= 0.8) return 'high'
  if (value >= 0.45) return 'medium'
  return 'low'
}

export function buildAgentRegisterCompactSummary(input: {
  agent: {
    id: string
    displayName: string
    operatorLabel: string
    logicalName: string
    workspaceId: string
    family: string
    roles: string[]
    metadata?: Record<string, unknown>
    isLead: boolean
    leadState?: unknown
    sessionId?: string
  }
  sessionId?: string
  worktreePath?: string
  presenceRemediation?: unknown
  boundPane?: unknown
  paneBindingWarning?: unknown
  includeBootstrap?: boolean
}) {
  const { agent, sessionId, worktreePath, presenceRemediation, boundPane, paneBindingWarning, includeBootstrap } = input
  return {
    ok: true,
    agentId: agent.id,
    displayName: agent.displayName,
    operatorLabel: agent.operatorLabel,
    logicalName: agent.logicalName,
    workspaceId: agent.workspaceId,
    family: agent.family,
    roles: agent.roles,
    onboarding: agent.metadata?.onboarding,
    isLead: agent.isLead,
    leadState: agent.leadState ?? null,
    sessionId: sessionId || agent.sessionId,
    ...(worktreePath ? { worktreePath } : {}),
    ...(presenceRemediation ? { presenceRemediation } : {}),
    ...(boundPane ? { boundPane } : {}),
    ...(paneBindingWarning ? { paneBindingWarning } : {}),
    note: includeBootstrap
      ? 'Compact identity plus startup bootstrap summary. Call workspace_my_work for assigned work.'
      : 'Compact identity only. Call workspace_bootstrap for full detail or workspace_my_work for assigned work.'
  }
}
