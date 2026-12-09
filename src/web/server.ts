import { createAsyncDrain } from '../runtime/shutdown.js'
import { createServiceLifetime, type ServiceLifetime } from '../runtime/service-lifetime.js'
import { conversationAttachmentsForMessage, readConversationAttachment } from '../core/conversation-attachments.js'
import { conversationDisplayMessage } from '../core/conversation-image-references.js'
import { agentEndState, type AgentEndState } from '../core/agent-end-state.js'
import { ApprovalReferenceError, resolveApprovalForOperator } from '../core/approval-operator-links.js'
import { buildOperatorPrReviewAuthorization, resolveOperatorPrReviewerAuthorization } from '../core/pr-reviewer-authorization.js'
import {
  OPERATOR_SESSION_COOKIE,
  createOperatorControlAuth,
  extractOperatorTokenFromRequest,
  type OperatorControlAuth
} from '../core/operator-auth.js'
import { listConversationMessagesAsync } from '../core/conversation-store.js'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'
import { PayloadTooLargeError, discardRemainingBody, readBodyWithinLimit } from '../http/body-limit.js'
import {
  createReadStream,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync
} from 'node:fs'
import { extname, join, normalize, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyHttpRequestSafety } from '../core/http-request-safety.js'
import {
  JIRA_IN_PROGRESS_SYNC_ENV_VAR,
  MAX_AGENT_HEARTBEAT_TTL_MS,
  MIN_AGENT_HEARTBEAT_TTL_MS,
  assertSharedRuntimeDbEngine,
  loadConfig,
  normalizeAgentHeartbeatTtlMs,
  schedulerServiceOptions
} from '../config.js'
import {
  ACTIVE_SKILL_FAMILIES,
  FAMILY_SKILL_DIRS,
  isSkillFamily,
  type SkillFamily
} from '../shared-skill-paths.js'
import {
  isAgentFamilyPolicyAuthorized,
  EXECUTION_AGENT_FAMILIES,
  parseGlobalAgentFamilyPolicy,
  parseWorkspaceAgentFamilyPolicy,
  evaluateEffectiveAgentFamilyPolicy,
  type ExecutionAgentFamily
} from '../core/agent-family-policy.js'
import { MemoryDb } from '../db/index.js'
import type { StorageAdapter } from '../db/adapter.js'
import { ContextPolicyValidationError, MemoryService, type MemoryConsistencyCheck } from '../core/service.js'
import { BulkContextPolicyRequestError } from '../core/workspace-context-policy-bulk.js'
import type { RestartRecoveryDecision } from '../core/restart-manifest.js'
import type { OperatorHoldRecord } from '../core/operator-holds.js'
import {
  runPlannedRestartRecoveryOnBoot,
  type PlannedRestartBootRecoveryOutcome
} from '../core/planned-restart-boot.js'
import type {
  PlannedRestartPaneSnapshot,
  PlannedRestartRecoveryAction,
  PlannedRestartRecoveryExecutor
} from '../core/planned-restart-recovery.js'
import { resolveOperatorCallsign } from '../core/callsign.js'
import { canonicalizeAgentUpdateIdentityMetadata } from '../core/register-identity-helpers.js'
import { readAgentNamePool, saveAgentNamePool } from '../core/agent-name-config.js'
import { readConversationCaptureSetting, saveConversationCaptureSetting } from '../core/conversation-capture-setting.js'
import { validateAgentNames } from '../shared-agent-names.js'
import { normalizeLeadRecoveryIntervalMin } from '../core/workspaces.js'
import { readProviderCapacitySuppression } from '../core/provider-capacity.js'
import { type RebalanceRecommendation } from '../core/capability-router.js'
import { formatTaskEventActorLabel } from '../core/task_event_actor_label.js'
import { createMemoryEventLogger, type MemoryEventLogger, type MemoryEventRecord } from '../memory/events.js'
import {
  ensureMemoryFiles
} from '../memory/files.js'
import {
  channelSocketStatePath,
  evaluateChannelReadPressure,
  recordActiveChannelSocket,
  resolveChannelSocketPath,
  sendChannelPost,
  startChannelServer,
  type ChannelMessage,
  type ChannelReadDiagnostics
} from '../channel/socket.js'
import { validateChannelPost, resolveChannelPost, isGlobalTopic, isWorkspaceTopic, GLOBAL_TOPICS } from '../channel/namespace.js'
import { AGENT_ROLES, ALLOWED_AGENTS, normalizeAllowedAgent } from '../agents.js'
import { MEMORY_SCOPES, type MemoryScope } from '../memory/scopes.js'
import { ExecutionStore } from '../execution/store.js'
import { startExecutionScheduler, type ExecutionScheduler } from '../execution/scheduler.js'
import { executionPreflightCache } from '../execution/preflight.js'
import { type TerminalHostDescriptor, type TerminalHostKind } from '../execution/terminal-provider.js'
import {
  buildAttachRequestFromIds,
  buildTerminalHostDescriptor,
  planSessionAttachFromIds
} from '../execution/session-terminal-adapter.js'
import { executeAttachPlan } from '../execution/terminal-launcher.js'
import { WezTermAttachProvider } from '../execution/terminal-provider.js'
import { createRuntimeLogger, type RuntimeLogRecord } from '../runtime/logger.js'
import {
  inferWorkflowFromTaskKind,
  isPlanningPrerequisiteTaskKind,
  normalizeTaskKind,
  type TaskKind
} from '../shared-task-kinds.js'
import {
  buildPlanningSlaWindow,
  defaultWorkflowStateForStart,
  normalizePlanningSlaSize,
  normalizeWorkflowType,
  writeWorkflowState,
  type WorkflowRosterEntry,
  type WorkflowType,
  type PlanningSlaSize
} from '../shared-workflow-state.js'
import { inferWorkspaceIdFromTopic, liveEventBus } from '../core/event-bus.js'
import {
  createNotificationDispatcher,
  sendOperatorSlackNotification,
  type NotificationBackendName,
  type NotificationDispatcher
} from '../notifications/index.js'
import type { AttentionSeverity } from '../core/attention.js'
import { collectFeedTaskIds, partitionOperatorFeed, type OperatorFeedTaskState } from '../core/operator-feed.js'
import { resolveShippedDoc } from './docs-route.js'
import { retireInactiveAgent } from './agent-retirement.js'
import { releasePlannedSummaryChildrenAsync } from '../core/summary-child-release.js'
import { handleEventsSse } from './sse.js'
import { handleAttentionApi } from './routes/attention.js'
import { handleIdleReportApi } from './routes/idle_report.js'
import { handleWorkspaceLaunchApi } from './routes/workspace-launch.js'
import { ADD_AGENT_PATH, handleAddAgentApi } from './routes/workspace-add-agent.js'
import { buildAgentLaunchCommand } from '../terminal/command-builder.js'
import {
  buildEnterKeyArgs,
  defaultTmuxRunner,
  formatPaneTitle,
  listAllPaneSnapshots,
  sendKeysToTarget,
  setPaneTitleById,
  type TmuxRunner
} from '../terminal/tmux-orchestrator.js'

import { agentActionsRouter } from './routes/agent-actions.js'
import { buildDiagnosticsBundle, renderDiagnosticsMarkdown, writeDiagnosticsBundle } from '../runtime/diagnostics.js'
import { ReleaseError } from '../core/releases.js'

export interface RuntimeConfigChange {
  agentHeartbeatTtlMs?: number
  jiraInProgressSyncEnabled?: boolean
}

export interface WebServerOptions {
  host?: string
  port?: number
  frontendDistDir?: string
  db?: MemoryDb
  startIdleWakeTimer?: boolean
  /** Test/operator seam for deterministic tmux recovery execution. */
  tmuxRunner?: TmuxRunner
  /**
   * Applies an Admin config change to runtime components this server does not own. The `up`
   * topology runs the MCP server on a separate long-lived MemoryService built from its own config
   * snapshot, so without this an operator could enable a setting, see it reported as enabled, and
   * still get the old behaviour from every agent transition until restart (finding b0fc035a).
   */
  applyRuntimeConfigChange?: (change: RuntimeConfigChange) => void
  /**
   * Observes post-boot planned-restart recovery (task 8c0ead77). A test seam only: boot recovery
   * runs whether or not anyone is listening, and a normal boot reports an empty array.
   */
  onBootRestartRecovery?: (outcomes: PlannedRestartBootRecoveryOutcome[]) => void
  /**
   * Fires once the execution scheduler is armed. Exists so a test can assert that boot recovery
   * completed first: the scheduler's launch path does not consult workspace draining state, so the
   * ordering is the only thing keeping a due plan from dispatching into a half-restored fleet
   * (finding 9b410777).
   */
  onExecutionSchedulerStarted?: () => void
  /** Explicit operator control secret for embedded callers. Server startup uses CODORQ_OPERATOR_TOKEN_HASH. */
  operatorControlSecret?: string
}

const VALID_NOTIFY_BACKENDS: NotificationBackendName[] = ['macos', 'terminal-bell', 'stdout', 'slack']
const VALID_NOTIFY_SEVERITIES: AttentionSeverity[] = ['low', 'medium', 'high', 'critical']
const MEMORY_SEARCH_OPTIONS_CACHE_TTL_MS = 60_000
type MemorySearchOptions = {
  scopes: string[]
  agents: string[]
  memoryTypes: string[]
  topics: string[]
  dayOptions: number[]
}
const memorySearchOptionsCache = new Map<string, { value: MemorySearchOptions; expiresAt: number }>()
const webModuleDir = dirname(fileURLToPath(import.meta.url))
const runtimeRootDir = [join(webModuleDir, '..'), join(webModuleDir, '..', '..'), process.cwd()]
  .find(candidate => existsSync(join(candidate, 'scripts', 'opencode-terminal-adapter.mjs'))) || process.cwd()

function parseNotifyBackends(raw: string | undefined): NotificationBackendName[] {
  if (!raw) {
    return process.platform === 'darwin' ? ['macos', 'stdout'] : ['stdout']
  }
  if (raw.trim().toLowerCase() === 'off' || raw.trim() === '') return []
  const tokens = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  return tokens.filter((t): t is NotificationBackendName => (VALID_NOTIFY_BACKENDS as string[]).includes(t))
}

function parseNotifyThrottleMs(raw: string | undefined): number {
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 0 ? n : 60_000
}

function parseNotifyHumanActionDelayMs(raw: string | undefined): number {
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 0 ? n : 60_000
}

function parseNotifyMinSeverity(raw: string | undefined): AttentionSeverity {
  const v = (raw || '').trim().toLowerCase()
  return (VALID_NOTIFY_SEVERITIES as string[]).includes(v) ? (v as AttentionSeverity) : 'medium'
}

export function plannedRestartTmuxExecutor(
  service: MemoryService,
  workspaceId: string,
  fleetRevision: string,
  restartGeneration: number,
  runner: TmuxRunner = defaultTmuxRunner,
  dataDir?: string
): PlannedRestartRecoveryExecutor {
  const run = (args: ReadonlyArray<string>) => {
    const result = runner(args)
    if (result.status !== 0) {
      throw new Error(`tmux ${args.join(' ')} failed: ${result.stderr.trim() || `exit ${result.status}`}`)
    }
    return result
  }
  const findPane = (sessionName: string, windowIndex: number, paneIndex: number): PlannedRestartPaneSnapshot | undefined =>
    listAllPaneSnapshots(runner).find((pane) =>
      pane.sessionName === sessionName &&
      (pane.windowIndex ?? 0) === windowIndex &&
      pane.paneIndex === paneIndex
    )
  const findExactPane = (action: Extract<PlannedRestartRecoveryAction, { kind: 'bind_before_start' }>) =>
    listAllPaneSnapshots(runner).find((pane) =>
      pane.paneId === action.paneId && !pane.dead && pane.sessionName === action.tmuxSessionName &&
      (pane.windowIndex ?? 0) === action.tmuxWindowIndex && pane.paneIndex === action.tmuxPaneIndex
    )

  return {
    async createPane(action, entry) {
      const sessionName = action.tmuxSessionName
      if (!sessionName || typeof action.tmuxPaneIndex !== 'number') {
        throw new Error('restart_slot_missing_tmux_coordinates')
      }
      const windowIndex = action.tmuxWindowIndex ?? 0
      const paneIndex = action.tmuxPaneIndex
      const hasSession = runner(['has-session', '-t', sessionName]).status === 0
      if (!hasSession) {
        if (windowIndex !== 0 || paneIndex !== 0) throw new Error('restart_slot_requires_existing_tmux_coordinates')
        run(['new-session', '-d', '-s', sessionName, '-c', entry.cwd])
      } else {
        const existing = findPane(sessionName, windowIndex, paneIndex)
        if (!existing) {
          const panes = listAllPaneSnapshots(runner).filter((pane) =>
            pane.sessionName === sessionName && (pane.windowIndex ?? 0) === windowIndex
          )
          const currentMax = panes.reduce((max, pane) => Math.max(max, pane.paneIndex ?? -1), -1)
          if (currentMax < 0 || paneIndex !== currentMax + 1) throw new Error('restart_slot_requires_contiguous_tmux_pane')
          run(['split-window', '-h', '-t', `${sessionName}:${windowIndex}.0`, '-c', entry.cwd])
        }
      }
      const pane = findPane(sessionName, windowIndex, paneIndex)
      if (!pane) throw new Error('created_pane_not_found')
      return pane
    },
    async bindBeforeStart(action, entry) {
      const sessionId = entry.priorSessionId
      if (!findExactPane(action)) throw new Error('restart_launch_target_missing_or_mismatched')
      await service.createTerminalBinding({
        workspaceId,
        agentId: entry.priorAgentId,
        sessionId,
        tmuxSessionName: action.tmuxSessionName,
        tmuxWindowIndex: action.tmuxWindowIndex,
        tmuxPaneIndex: action.tmuxPaneIndex,
        tmuxPaneId: action.paneId
      })
      // The manifest is transport-only; launch commands come from the stored agent configuration
      // and are rebuilt here so a request cannot smuggle an arbitrary shell string into recovery.
      const command = buildAgentLaunchCommand({
        family: entry.family,
        model: entry.model,
        // The Codorq runtime session id is also the provider conversation id captured by the
        // managed fleet launcher. Recovery must resume that exact conversation; launching a fresh
        // client with only the Codorq identity environment would preserve the roster row while
        // silently replacing the conversation behind it.
        resumeId: entry.priorSessionId,
        workspaceId,
        agentId: entry.priorAgentId,
        codorqSessionId: entry.priorSessionId,
        cwd: undefined
      })
      const verifiedPane = findExactPane(action)
      if (!verifiedPane) throw new Error('restart_launch_target_missing_or_mismatched')
      // A prior delivery may have left the shell's line editor populated when Enter failed.
      // Clear that transient input before every retry so the same launch command is never
      // concatenated with itself; the durable session/manifest lease remains the identity guard.
      run(['send-keys', '-t', action.paneId, 'C-u'])
      sendKeysToTarget(action.paneId, command, { enter: false }, runner)
      const submitted = runner(buildEnterKeyArgs(action.paneId))
      if (submitted.status !== 0) throw new Error('restart_launch_delivery_failed')

      // Do not consume the recovery lease or reopen dispatch while the pane still contains only
      // a shell. The launched client may bind itself first; otherwise this bounded wait observes
      // its real process and performs the same exact-lease session start on its behalf.
      const deadline = Date.now() + 15_000
      while (true) {
        const launchedPane = findExactPane(action)
        if (launchedPane && /^(node|codex|claude|agy|opencode)$/.test(launchedPane.currentCommand || '')) break
        if (Date.now() >= deadline) throw new Error('restart_launch_process_not_observed')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const recovered = await service.startRuntimeSessionAsync({
        workspaceId,
        agentId: entry.priorAgentId,
        sessionId,
        projectPath: entry.cwd,
        backend: entry.family,
        tmuxSessionName: action.tmuxSessionName,
        primaryWindowIndex: action.tmuxWindowIndex,
        primaryPaneId: action.paneId,
        metadata: {
          plannedRestart: {
            workspaceId,
            fleetRevision,
            restartGeneration,
            slotId: entry.slotId,
            tmuxPaneIndex: action.tmuxPaneIndex,
            tmuxPaneId: action.paneId
          }
        }
      })
      if (!recovered.pid) throw new Error('restart_launch_process_generation_unverified')
    },
    async markFailed(slotId, entry, reason) {
      await service.markPlannedRestartRecoveryFailedAsync({
        workspaceId,
        slotId,
        agentId: entry.priorAgentId,
        sessionId: entry.priorSessionId,
        entry,
        reason,
        dataDir
      })
    },
    async markRestored() {
      // startRuntimeSessionAsync consumes the single-use manifest lease before binding. Keeping
      // this callback idempotent makes the executor safe when the process launch succeeds but the
      // final bookkeeping callback is retried.
    }
  }
}

function startNotificationDispatcher(
  logger: ReturnType<typeof createRuntimeLogger> | undefined
): NotificationDispatcher | null {
  const backends = parseNotifyBackends(process.env.CODORQ_NOTIFY_BACKENDS)
  if (backends.length === 0) {
    logger?.info('web', 'notifications-disabled', { reason: 'no backends' })
    return null
  }
  const dispatcher = createNotificationDispatcher({
    backends,
    throttleMs: parseNotifyThrottleMs(process.env.CODORQ_NOTIFY_THROTTLE_MS),
    minSeverity: parseNotifyMinSeverity(process.env.CODORQ_NOTIFY_MIN_SEVERITY),
    humanActionDelayMs: parseNotifyHumanActionDelayMs(process.env.CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS),
    openUrl: process.env.CODORQ_OPERATOR_URL,
    slack: {
      enabled: (process.env.CODORQ_NOTIFY_SLACK_ENABLED || 'false').toLowerCase() === 'true',
      webhookUrl: process.env.CODORQ_NOTIFY_SLACK_WEBHOOK_URL,
      channel: process.env.CODORQ_NOTIFY_SLACK_CHANNEL,
      dryRun: (process.env.CODORQ_NOTIFY_SLACK_DRY_RUN || 'false').toLowerCase() === 'true'
    }
  })
  dispatcher.start()
  logger?.info('web', 'notifications-started', { backends })
  return dispatcher
}

function startOperatorNotificationScheduler(
  service: MemoryService,
  logger: ReturnType<typeof createRuntimeLogger> | undefined
): { close(): Promise<void> } {
  const tasks = createAsyncDrain()
  const slackEnabled = (process.env.CODORQ_NOTIFY_SLACK_ENABLED || 'false').toLowerCase() === 'true'
  const dryRun = (process.env.CODORQ_NOTIFY_SLACK_DRY_RUN || 'false').toLowerCase() === 'true'
  const enabled = slackEnabled || dryRun
  const delayMs = parseNotifyHumanActionDelayMs(process.env.CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS)
  const cooldownMs = parseNotifyThrottleMs(process.env.CODORQ_NOTIFY_THROTTLE_MS)
  const tick = async () => {
    try {
      const result = await service.processPendingOperatorNotificationsAsync({
        enabled,
        delayMs,
        cooldownMs,
        channel: dryRun ? 'dry-run' : 'slack',
        send: (action) => sendOperatorSlackNotification(action, {
          enabled: slackEnabled,
          dryRun,
          webhookUrl: process.env.CODORQ_NOTIFY_SLACK_WEBHOOK_URL,
          channel: process.env.CODORQ_NOTIFY_SLACK_CHANNEL,
          openUrl: process.env.CODORQ_OPERATOR_URL
        })
      })
      if (result.sent || result.failed || result.suppressed) {
        logger?.info('web', 'operator-notifications-processed', result)
      }
    } catch (error) {
      logger?.warn('web', 'operator-notifications-error', {
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
  const interval = setInterval(() => { void tasks.run(tick).catch(() => undefined) }, 5_000)
  void tasks.run(tick).catch(() => undefined)
  return {
    close: () => {
      clearInterval(interval)
      return tasks.close()
    }
  }
}

function isDatabaseLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.toLowerCase().includes('database is locked')
}

async function retryLockedRead<T>(
  label: string,
  run: () => T,
  workspaceId?: string,
  runtimeLogger?: ReturnType<typeof createRuntimeLogger>
): Promise<T> {
  const delaysMs = [150, 400]
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (!isDatabaseLockedError(error)) throw error
      const context = {
        route: label,
        workspaceId,
        attempt: attempt + 1,
        hotspot: 'sqlite_lock',
        error: error instanceof Error ? error.message : String(error)
      }
      if (attempt >= delaysMs.length) {
        runtimeLogger?.error(
          'web',
          'read-contention',
          context,
          'SQLite lock persisted after web read retries.'
        )
        throw error
      }
      runtimeLogger?.warn(
        'web',
        'read-retry',
        { ...context, delayMs: delaysMs[attempt] },
        'Retrying web read after SQLite lock.'
      )
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]))
    }
  }
}

const CONSISTENCY_CACHE_TTL_MS = 60_000
const CONSISTENCY_ERROR_CACHE_TTL_MS = 15_000
const UI_BOOTSTRAP_SECTIONS = [
  'workspace',
  'agents',
  'me',
  'lead',
  'tasks',
  'brief',
  'blocked',
  'reviews',
  'qa',
  'roleBriefs',
  'agentBrief'
]

const AGENT_HEARTBEAT_TTL_ENV = 'CODORQ_AGENT_HEARTBEAT_TTL_MS'
const runtimeConfigOverrides = new WeakSet<ReturnType<typeof loadConfig>>()

const workspaceConsistencyCache = new Map<string, {
  expiresAt: number
  checks: MemoryConsistencyCheck[]
  rebalanceRecommendations: RebalanceRecommendation[]
}>()

async function getCachedWorkspaceConsistencyChecks(
  service: MemoryService,
  workspaceId: string,
  runtimeLogger?: ReturnType<typeof createRuntimeLogger>
): Promise<{ checks: MemoryConsistencyCheck[]; rebalanceRecommendations: RebalanceRecommendation[] }> {
  const cached = workspaceConsistencyCache.get(workspaceId)
  const now = Date.now()
  if (cached && cached.expiresAt > now) {
    runtimeLogger?.debug('web', 'consistency-cache-hit', {
      workspaceId,
      checks: cached.checks.length,
      ttlMsRemaining: cached.expiresAt - now
    })
    return { checks: cached.checks, rebalanceRecommendations: cached.rebalanceRecommendations }
  }

  const startedAt = Date.now()
  try {
    const checks = await retryLockedRead(
      '/api/workspaces/consistency',
      () => service.memoryConsistencyChecks(workspaceId),
      workspaceId,
      runtimeLogger
    )
    const rebalanceRecommendations: RebalanceRecommendation[] = []
    const durationMs = Date.now() - startedAt
    workspaceConsistencyCache.set(workspaceId, {
      expiresAt: now + CONSISTENCY_CACHE_TTL_MS,
      checks,
      rebalanceRecommendations
    })
    runtimeLogger?.info('web', 'consistency-refresh', {
      workspaceId,
      durationMs,
      checks: checks.length,
      cachedForMs: CONSISTENCY_CACHE_TTL_MS
    })
    return { checks, rebalanceRecommendations }
  } catch (error) {
    const durationMs = Date.now() - startedAt
    const message = error instanceof Error ? error.message : String(error)
    const checks: MemoryConsistencyCheck[] = [
      {
        id: `diagnostic-error:${workspaceId}`,
        severity: 'high',
        kind: 'diagnostic_error',
        title: 'Workspace consistency diagnostic failed',
        detail: `Consistency check for workspace ${workspaceId} failed after ${durationMs} ms. Error: ${message}`
      }
    ]
    workspaceConsistencyCache.set(workspaceId, {
      expiresAt: now + CONSISTENCY_ERROR_CACHE_TTL_MS,
      checks,
      rebalanceRecommendations: []
    })
    runtimeLogger?.error('web', 'consistency-refresh-failed', {
      workspaceId,
      durationMs,
      error: message,
      cachedForMs: CONSISTENCY_ERROR_CACHE_TTL_MS
    })
    return { checks, rebalanceRecommendations: [] }
  }
}

interface TaskListRow {
  id: string
  title: string
  agent: string | null
  projectPath: string | null
  tags: string | null
  createdAt: string
  updatedAt: string
  metadataJson: string | null
  totalTasks: number
  doneTasks: number
  inProgressTasks: number
  blockedTasks: number
}

interface TaskEventRow {
  id: number
  listId: string
  taskId: string | null
  eventType: string
  actorAgent: string | null
  actorAgentId: string | null
  actorAgentDisplayName: string | null
  actorAgentRoleJson: string | null
  actorAgentWorkspaceId: string | null
  actorAgentFamily: string | null
  actorAgentMetadataJson: string | null
  payloadJson: string | null
  createdAt: string
}

interface TaskStats {
  total: number
  done: number
  inProgress: number
  blocked: number
  todo: number
  cancelled: number
}

interface Paged<T> {
  page: number
  pageSize: number
  total: number
  totalPages: number
  items: T[]
}

interface ChannelState {
  server: { close: () => Promise<void> } | null
  socketPath: string
  historyDir: string
  historySize: number
  presenceTtlMs: number
}

interface ChannelTopicSummary {
  topic: string
  totalMessages: number
  lastTimestamp: string
  lastSender: string | null
  lastMessage: string
}

/** Deep offset paging must not retain more than this many channel rows for one request. */
export const CHANNEL_HISTORY_MAX_RETAINED_ROWS = 5000
let channelHistoryPeakRetainedRows = 0
let channelHistoryScanCount = 0

export function __channelHistoryRetainedRowCount(): number {
  return channelHistoryPeakRetainedRows
}

export function __channelHistoryScanCount(): number {
  return channelHistoryScanCount
}

export function __resetChannelHistoryRetentionPeak(): void {
  channelHistoryPeakRetainedRows = 0
  channelHistoryScanCount = 0
}

/** Newest operator-audience messages the feed will consider; bounds retention on a sparse subset. */
const OPERATOR_FEED_SCAN_LIMIT = 2000


interface ExecutionState {
  store: ExecutionStore
  scheduler: ExecutionScheduler
}

interface WorkspaceTerminalSessionView {
  agentId: string
  displayName: string
  family: string
  model?: string
  roles: string[]
  isLead: boolean
  sessionId?: string
  sessionStatus: 'active' | 'detached' | 'dead' | 'missing' | 'stale'
  hostId?: string
  sessionTitle?: string
  sessionUpdatedAt?: string
  projectPath?: string
  lastMessage?: string
  activityState?: 'waiting_for_human' | 'blocked' | 'idle' | 'active'
  activityReason?: string
  activityUpdatedAt?: string
  capacitySuppressed?: boolean
  capacitySuppressionReason?: string
  capacityNextRetryAt?: string
  launchCommand: string
  startupPrompt: string
}

interface WorkflowRosterSlotView {
  id: string
  summaryTaskId: string
  workspaceId: string
  phase: string
  family: string
  role: string
  label?: string
  status?: string
  assignedAgentId?: string
  lastMatchedAt?: string
  intervalSec?: number
  model?: string
  profile?: string
}

export async function startWebServer(options: WebServerOptions = {}): Promise<{
  close: () => Promise<void>
  host: string
  port: number
}> {
  const config = loadConfig()
  assertSharedRuntimeDbEngine({
    dbEngine: config.dbEngine,
    nodeEnv: process.env.NODE_ENV,
    entrypoint: 'web dashboard'
  })
  const db = options.db || new MemoryDb(config)
  if (!options.db) {
    await db.init()
  }
  ensureMemoryFiles(config.memoryDir, config.longTermMemoryPath)
  const operatorAuth = createOperatorControlAuth({ secret: options.operatorControlSecret })

  const eventLogger = config.events.enabled
    ? createMemoryEventLogger(config.events.dir, { namespace: config.namespace })
    : undefined

  const serviceLifetime = createServiceLifetime()
  const defaultService = await createWebService(db, config, config.namespace, eventLogger, {
    lifetime: serviceLifetime,
    lifetimeOwner: true,
    startIdleWakeTimer: options.startIdleWakeTimer ?? true,
    startupSweeps: true,
    tmuxRunner: options.tmuxRunner
  })
  const runtimeLogger = config.logging.enabled
    ? createRuntimeLogger({
        dir: config.logging.dir,
        namespace: config.namespace,
        console: config.logging.console,
        minLevel: config.logging.minLevel,
        consoleMinLevel: config.logging.consoleMinLevel
      })
    : undefined
  // Planned-restart recovery on the production boot path (task 8c0ead77).
  //
  // Ordering is the whole point and it must stay above the execution scheduler. The scheduler arms
  // a 10-second interval as soon as it starts and its launch path does not consult workspace
  // draining state, so with recovery below it a recovery lasting longer than one tick - entirely
  // plausible while panes are being inspected or recreated, or when an executor stalls - could let
  // a due plan register an agent and launch a process while the fleet is still half-restored. That
  // is exactly the premature dispatch this task's AC4 forbids, and the runtime would be racing the
  // dispatch gate that recovery itself owns (finding 9b410777).
  //
  // On a boot with no manifest, which is nearly every boot, this is one directory listing, so the
  // cost of putting it first is negligible.
  const bootRecovery = await runPlannedRestartRecoveryOnBoot({
    service: defaultService,
    dataDir: config.dataDir,
    buildExecutor: ({ workspaceId, fleetRevision, restartGeneration }) =>
      plannedRestartTmuxExecutor(
        defaultService,
        workspaceId,
        fleetRevision,
        restartGeneration,
        options.tmuxRunner,
        config.dataDir
      ),
    onEvent: (event) => {
      if (event.kind === 'failed') {
        runtimeLogger?.warn('restart', 'boot-recovery', { ...event })
        return
      }
      runtimeLogger?.info('restart', 'boot-recovery', { ...event })
    }
  })
  options.onBootRestartRecovery?.(bootRecovery)

  const executionState: ExecutionState = {
    store: new ExecutionStore(db.getAdapter(), config.namespace),
    scheduler: await startExecutionScheduler({
      memDb: db,
      config,
      namespace: config.namespace,
      eventLogger,
      runtimeLogger
    })
  }
  options.onExecutionSchedulerStarted?.()

  const channelSocket = resolveChannelSocketPath({
    env: process.env,
    dataDir: config.dataDir
  })
  const channelState: ChannelState = {
    server: null,
    socketPath: channelSocket.socketPath,
    historyDir: join(config.dataDir, 'channel-events'),
    historySize: 400,
    presenceTtlMs: 120_000
  }

  const notificationDispatcher = startNotificationDispatcher(runtimeLogger)
  const operatorNotificationScheduler = startOperatorNotificationScheduler(defaultService, runtimeLogger)

  const frontendDistDir = options.frontendDistDir
    || join(process.cwd(), 'web', 'dist')
  const host = options.host || '127.0.0.1'
  // Port 0 asks the OS for an ephemeral port and is reported back as the bound port below; the CLI
  // never passes 0, so operator port selection is unchanged.
  const requestedPort = options.port === 0
    ? 0
    : Number.isFinite(options.port) && Number(options.port) > 0
      ? Number(options.port)
      : 4173

  const requests = createAsyncDrain()
  const responses = new Set<ServerResponse>()
  let closing: Promise<void> | undefined
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const startedAt = Date.now()
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      runtimeLogger?.debug('web', 'request-start', {
        method: req.method || 'GET',
        path: url.pathname,
        query: url.searchParams.toString()
      })
      if (url.pathname === '/') {
        redirect(res, '/app')
        runtimeLogger?.info('web', 'request-end', {
          method: req.method || 'GET',
          path: url.pathname,
          statusCode: 302,
          durationMs: Date.now() - startedAt
        })
        return
      }
      if (req.method === 'GET' && (url.pathname === '/docs/user/QUICK_START.md' || url.pathname === '/docs/user/QUICK_START.html')) {
        serveQuickStartArtifact(res, url.pathname)
        runtimeLogger?.debug('web', 'request-end', {
          method: req.method || 'GET',
          path: url.pathname,
          statusCode: res.statusCode,
          durationMs: Date.now() - startedAt
        })
        return
      }
      if (req.method === 'GET' && url.pathname.startsWith('/docs/')) {
        serveShippedDoc(res, url.pathname)
        runtimeLogger?.debug('web', 'request-end', {
          method: req.method || 'GET',
          path: url.pathname,
          statusCode: res.statusCode,
          durationMs: Date.now() - startedAt
        })
        return
      }
      if (url.pathname.startsWith('/api/')) {
        await handleApi({
          req,
          res,
          url,
          config,
          db,
          eventLogger,
          channelState,
          executionState,
          serviceLifetime,
          options,
          runtimeLogger,
          operatorAuth
        })
        runtimeLogger?.debug('web', 'request-end', {
          method: req.method || 'GET',
          path: url.pathname,
          statusCode: res.statusCode,
          durationMs: Date.now() - startedAt
        })
        return
      }
      await serveFrontend(req, res, url, frontendDistDir)
      runtimeLogger?.debug('web', 'request-end', {
        method: req.method || 'GET',
        path: url.pathname,
        statusCode: res.statusCode,
        durationMs: Date.now() - startedAt
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      runtimeLogger?.error('web', 'request-error', {
        method: req.method || 'GET',
        path: req.url || '/',
        durationMs: Date.now() - startedAt,
        error: message
      })
      if (error instanceof PayloadTooLargeError) {
        await discardRemainingBody(req, res)
        json(res, 413, { ok: false, error: message })
        return
      }
      json(res, 500, { ok: false, error: message })
    }
  }
  const server = createServer((req, res) => {
    if (closing) {
      json(res, 503, { ok: false, error: 'runtime_closing' })
      return
    }
    responses.add(res)
    res.once('close', () => responses.delete(res))
    void requests.run(() => handleRequest(req, res)).catch(() => res.destroy())
  })

  const close = () => closing ??= Promise.resolve().then(async () => {
    const stopped = server.listening ? new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    }) : Promise.resolve()
    void stopped.catch(() => undefined)
    notificationDispatcher?.stop()
    const notificationsClosed = operatorNotificationScheduler.close()
    void notificationsClosed.catch(() => undefined)
    await requests.close()
    // Completed handlers may leave SSE streams open; end them after application
    // work drains, without destroying an active response or forcing process exit.
    for (const response of responses) if (!response.writableEnded) response.end()
    await Promise.all([
      channelState.server?.close(),
      executionState.scheduler.close(),
      notificationsClosed,
      stopped
    ])
    channelState.server = null
    await defaultService.close()
    if (!options.db) {
      await db.close()
    }
  })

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
    try { await close() } catch (cleanupError) {
      runtimeLogger?.error('web', 'startup-cleanup-incomplete', { error: String(cleanupError) })
    }
    throw error
  }
  const address = server.address()
  const port = typeof address === 'object' && address && typeof address.port === 'number'
    ? address.port
    : requestedPort

  return { close, host, port }
}

async function handleApi(input: {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  config: ReturnType<typeof loadConfig>
  db: MemoryDb
  eventLogger: ReturnType<typeof createMemoryEventLogger> | undefined
  channelState: ChannelState
  executionState: ExecutionState
  serviceLifetime: ServiceLifetime
  options: WebServerOptions
  runtimeLogger?: ReturnType<typeof createRuntimeLogger>
  operatorAuth: OperatorControlAuth
}): Promise<void> {
  const { req, res, url, config, db, eventLogger, channelState, executionState, options, runtimeLogger, operatorAuth } = input
  // Every request still gets its own authority/configuration context. Only its
  // timer/work lifetime belongs to this Web owner, including derived wrappers.
  const createService: typeof createWebService = (memDb, cfg, namespace, events, serviceOptions = {}) =>
    createWebService(memDb, cfg, namespace, events, {
      ...serviceOptions,
      lifetime: input.serviceLifetime,
      lifetimeOwner: false
    })
  const method = (req.method || 'GET').toUpperCase()

  // Browser-origin bounding for an unauthenticated control plane (finding 9e8cdfbf): a cross-origin
  // simple POST must not reach a handler just because the port is on loopback. Checked once here so
  // no individual endpoint can forget it.
  const requestRejection = classifyHttpRequestSafety({ method, headers: req.headers })
  if (requestRejection) {
    json(res, requestRejection.status, { ok: false, error: requestRejection.error })
    return
  }

  const namespace = normalizeNamespace(url.searchParams.get('namespace') || config.namespace)

  if (method === 'GET' && url.pathname === '/api/config') {
    const namespaces = await discoverNamespaces(db.getAdapter(), config)
    json(res, 200, {
      ok: true,
      namespace,
      defaultNamespace: config.namespace,
      namespaces,
      channel: {
        socketPath: channelState.socketPath,
        historyDir: channelState.historyDir,
        historySize: channelState.historySize,
        presenceTtlMs: channelState.presenceTtlMs,
        localServerRunning: Boolean(channelState.server)
      },
      humanName: process.env.CODORQ_HUMAN_NAME || process.env.HUMAN_NAME || 'HUMAN',
      projectPath: process.env.CODORQ_PROJECT_PATH || process.cwd(),
      wakeFloors: {
        leadSec: config.scheduler.leadWakeFloorMs / 1000,
        workerSec: config.scheduler.workerWakeFloorMs / 1000,
        leadBackoffMaxMultiplier: config.scheduler.leadWakeBackoffMaxMultiplier
      }
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/events') {
    handleEventsSse(req, res, url)
    return
  }

  if (method === 'POST' && url.pathname === ADD_AGENT_PATH) {
    const service = await createService(db, config, namespace, eventLogger)
    return handleAddAgentApi({ req, res, service })
  }

  if (method === 'POST' && url.pathname.startsWith('/api/workspace-launch')) {
    const service = await createService(db, config, namespace, eventLogger)
    return handleWorkspaceLaunchApi({ req, res, service })
  }

  if (method === 'GET' && url.pathname === '/api/attention') {
    await handleAttentionApi({
      req,
      res,
      url,
      service: executionState.scheduler.getService(),
      namespace
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/operator-feed') {
    const workspaceId = url.searchParams.get('workspaceId') || undefined
    const from = parseEpoch(url.searchParams.get('from'))
    const to = parseEpoch(url.searchParams.get('to'))
    const page = toPositiveInt(url.searchParams.get('page'), 1)
    const pageSize = clamp(toPositiveInt(url.searchParams.get('pageSize'), 50), 1, 500)

    // Operator-audience messages are a sparse subset of history, so a generous newest-first cap
    // bounds retention without changing what an operator sees in practice. The previous code
    // materialised the entire window here before filtering it down to this subset.
    const feedScan = await collectNewestChannelMessages(
      channelState.historyDir,
      { from, to },
      OPERATOR_FEED_SCAN_LIMIT,
      (row) => {
        if (workspaceId) {
          const isWsMsg = isWorkspaceTopic(row.topic) && row.topic.startsWith(`workspace/${workspaceId}/`)
          const isGlobalMsg = isGlobalTopic(row.topic)
          if (!isWsMsg && !isGlobalMsg) return false
        }

        const metadata = row.metadata || {}
        const hasOperatorAudience = metadata.audience === 'operator'
        const isOperatorTopic =
          row.topic.endsWith('/instructions') ||
          row.topic === 'global/instructions'

        return hasOperatorAudience || isOperatorTopic
      }
    )
    noteChannelReadPressure(runtimeLogger, '/api/operator-feed', feedScan.diagnostics)
    const filtered = feedScan.rows

    const feedService = executionState.scheduler.getService()
    const taskStates = new Map<string, OperatorFeedTaskState>()
    await Promise.all(collectFeedTaskIds(filtered).map(async (taskId) => {
      const task = await feedService.getTaskByIdAsync(taskId)
      if (task) {
        const execution = task.metadata?.execution as { lastTransition?: OperatorFeedTaskState['lastTransition'] } | undefined
        taskStates.set(taskId, { status: task.status, updatedAt: task.updatedAt, lastTransition: execution?.lastTransition })
      }
    }))
    const partition = partitionOperatorFeed(filtered, taskStates)

    json(res, 200, {
      ok: true,
      workspaceId: workspaceId || null,
      active: partition.active,
      activeCount: partition.active.length,
      ...paginate(partition.history, page, pageSize)
    })
    return
  }

  if (method === 'GET' && url.pathname.startsWith('/api/conversation/attachments/')) {
    const id = url.pathname.slice('/api/conversation/attachments/'.length)
    const workspaceId = url.searchParams.get('workspaceId') || ''
    const messageId = Number(url.searchParams.get('messageId'))
    if (!workspaceId || !Number.isSafeInteger(messageId) || messageId <= 0 || !await readWorkspaceById(db.getAdapter(), workspaceId, namespace)) {
      json(res, 404, { ok: false, error: 'Attachment unavailable.' })
      return
    }
    const attachment = await readConversationAttachment({ getAdapter: () => db.getAdapter(), dataDir: config.dataDir }, { id, namespace, workspaceId, messageId })
    if (!attachment) { json(res, 404, { ok: false, error: 'Attachment unavailable.' }); return }
    res.writeHead(200, { 'Content-Type': attachment.mime, 'Content-Length': attachment.bytes.length,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline', 'Content-Security-Policy': "default-src 'none'; sandbox" })
    res.end(attachment.bytes)
    return
  }

  if (method === 'GET' && url.pathname === '/api/conversation') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required' })
      return
    }
    if (!await readWorkspaceById(db.getAdapter(), workspaceId, namespace)) {
      json(res, 404, { ok: false, error: 'Workspace not found.' })
      return
    }
    const agentId = url.searchParams.get('agentId') || undefined
    const query = url.searchParams.get('q') || undefined
    const limit = clamp(toPositiveInt(url.searchParams.get('limit'), 100), 1, 500)
    const before = url.searchParams.get('before') || undefined
    const audience = url.searchParams.get('audience') === 'operator-lead' ? 'operator-lead' as const : undefined
    const service = await createService(db, config, namespace, eventLogger)
    const page = await listConversationMessagesAsync(
      { getAdapter: () => service.getAdapter() },
      { workspaceId, agentId, query, limit, before, audience }
    )
    for (const message of page.messages) {
      message.attachments = await conversationAttachmentsForMessage({ getAdapter: () => db.getAdapter() }, { namespace, workspaceId, messageId: message.id })
      const display = conversationDisplayMessage(message.content, message.attachments)
      message.content = display.content
      message.attachments = display.attachments
    }
    await overlayConversationMessageSenders(service, workspaceId, page.messages)
    // Stored capture state cannot know the operator turned capture off; without this overlay a
    // workspace captured earlier would keep reading as recording.
    const captureSetting = readConversationCaptureSetting(config.dataDir)
    if (!captureSetting.enabled) {
      page.captureHealth = { ...page.captureHealth, status: captureSetting.source === 'invalid-file' ? 'setting_invalid' : 'disabled' }
    }
    json(res, 200, { ok: true, namespace, workspaceId, agentId: agentId || null, ...page, captureSetting: { enabled: captureSetting.enabled, source: captureSetting.source } })
    return
  }

  if (method === 'GET' && url.pathname === '/api/operator-actions') {
    const workspaceId = url.searchParams.get('workspaceId') || undefined
    const service = await createService(db, config, namespace, eventLogger)
    const actions = await service.listPendingOperatorActionsAsync(workspaceId)
    json(res, 200, { ok: true, namespace, actions })
    return
  }

  if (method === 'GET' && url.pathname === '/api/approvals/history') {
    const service = await createService(db, config, namespace, eventLogger)
    const workspaceId = url.searchParams.get('workspaceId') || undefined
    const statusParam = url.searchParams.get('status') || ''
    const validStatuses = new Set(['pending', 'approved', 'denied', 'expired'])
    const statuses = statusParam && statusParam !== 'all' ? statusParam.split(',').map((value) => value.trim()) : undefined
    if (statuses?.some((status) => !validStatuses.has(status))) {
      json(res, 400, { ok: false, error: 'status must be pending, approved, denied, expired, or all.' })
      return
    }
    const limit = clamp(toPositiveInt(url.searchParams.get('limit'), 25), 1, 100)
    const rawOffset = Number(url.searchParams.get('offset') || 0)
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? clamp(Math.floor(rawOffset), 0, 1_000_000) : 0
    try {
      const page = await service.listApprovalHistoryAsync({
        workspaceId,
        statuses: statuses as Array<'pending' | 'approved' | 'denied' | 'expired'> | undefined,
        from: url.searchParams.get('from') || undefined,
        to: url.searchParams.get('to') || undefined,
        query: url.searchParams.get('q') || undefined,
        idPrefix: url.searchParams.get('id') || undefined,
        limit,
        offset
      })
      json(res, 200, { ok: true, namespace, ...page })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/operator-actions/resolve') {
    const body = await readJsonBody(req)
    const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : ''
    const status = body.status === 'approved' || body.status === 'denied' ? body.status : ''
    const decidedBy = typeof body.decidedBy === 'string' && body.decidedBy.trim()
      ? body.decidedBy.trim()
      : 'operator-ui'
    if (!approvalId || !status) {
      json(res, 400, { ok: false, error: 'approvalId and status are required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const approval = await service.resolveApprovalRequestAsync({
      id: approvalId,
      status,
      decidedBy,
      metadata: { resolvedFrom: 'operator-ui' }
    }, { route: 'operator_ui' })
    json(res, 200, { ok: true, namespace, approval })
    return
  }

  // The operator CLI's approval-approve/approval-deny decide here, in this runtime's own backend and
  // namespace, never in whatever store the operator's shell environment would open (task 3f6ec8e2).
  if (method === 'POST' && url.pathname === '/api/approvals/operator-resolve') {
    const body = await readJsonBody(req)
    const reference = typeof body.reference === 'string' ? body.reference.trim() : ''
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const status = body.status === 'approved' || body.status === 'denied' ? body.status : ''
    const decidedBy = typeof body.decidedBy === 'string' && body.decidedBy.trim() ? body.decidedBy.trim() : 'operator-cli'
    if (!reference || !workspaceId || !status) {
      json(res, 400, { ok: false, error: 'reference, workspaceId and status are required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const approval = await resolveApprovalForOperator(service, {
        workspaceId,
        reference,
        status,
        decidedBy,
        osUser: typeof body.osUser === 'string' ? body.osUser : undefined
      })
      json(res, 200, { ok: true, namespace, approval })
    } catch (error) {
      const code = error instanceof ApprovalReferenceError ? error.code : undefined
      json(res, code === 'not_found' || code === 'wrong_workspace' ? 404 : 409, {
        ok: false,
        namespace,
        ...(code ? { code } : {}),
        error: error instanceof Error ? error.message : String(error)
      })
    }
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/restart/recovery') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const manifest = service.readPlannedRestartManifest(workspaceId)
      const plan = service.planPlannedRestartRecovery({ workspaceId })
      json(res, 200, { ok: true, namespace, workspaceId, manifest, plan })
    } catch (error) {
      json(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/restart/prepare') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId || !body.manifest || typeof body.manifest !== 'object') {
      json(res, 400, { ok: false, error: 'workspaceId and manifest are required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const prepared = await service.preparePlannedRestartAsync({
        workspaceId,
        manifest: body.manifest as Parameters<MemoryService['preparePlannedRestartAsync']>[0]['manifest'],
        dataDir: typeof body.dataDir === 'string' ? body.dataDir : undefined,
        checkpointTimeoutMs: typeof body.checkpointTimeoutMs === 'number' ? body.checkpointTimeoutMs : undefined
      })
      json(res, 200, { ok: true, namespace, ...prepared })
    } catch (error) {
      json(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/restart/recovery/apply') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger, { tmuxRunner: options.tmuxRunner })
    try {
      const dataDir = typeof body.dataDir === 'string' ? body.dataDir : undefined
      const manifest = service.readPlannedRestartManifest(workspaceId, dataDir)
      if (!manifest) {
        json(res, 404, { ok: false, error: `No planned restart manifest exists for ${workspaceId}` })
        return
      }
      const result = await service.applyPlannedRestartRecoveryAsync({
        workspaceId,
        dataDir,
        requiredSlotIds: Array.isArray(body.requiredSlotIds) ? body.requiredSlotIds.filter((id): id is string => typeof id === 'string') : undefined,
        acceptedNonDispatchableSlotIds: Array.isArray(body.acceptedNonDispatchableSlotIds)
          ? body.acceptedNonDispatchableSlotIds.filter((id): id is string => typeof id === 'string')
          : undefined,
        executor: plannedRestartTmuxExecutor(service, workspaceId, manifest.fleetRevision, manifest.restartGeneration, options.tmuxRunner, dataDir)
      })
      json(res, 200, { ok: true, namespace, workspaceId, result })
    } catch (error) {
      json(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/restart/recovery/decision') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const slotId = typeof body.slotId === 'string' ? body.slotId.trim() : ''
    const isRestartRecoveryDecision = (value: unknown): value is RestartRecoveryDecision =>
      value === 'retry' || value === 'replace' || value === 'skip' || value === 'abort'
    if (!workspaceId || !slotId || !isRestartRecoveryDecision(body.decision)) {
      json(res, 400, { ok: false, error: 'workspaceId, slotId, and decision (retry|replace|skip|abort) are required.' })
      return
    }
    const decision = body.decision
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const manifest = service.recordPlannedRestartRecoveryDecision({
        workspaceId,
        slotId,
        decision,
        decidedBy: 'operator-ui',
        note: typeof body.note === 'string' ? body.note : undefined
      })
      json(res, 200, { ok: true, namespace, workspaceId, manifest })
    } catch (error) {
      json(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/idle-report') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const report = await retryLockedRead(
      '/api/workspaces/idle-report',
      () => service.workspaceIdleReport(workspaceId),
      workspaceId
    )
    json(res, 200, { ok: true, namespace, report })
    return
  }

  if (method === 'GET' && url.pathname === '/api/overview') {
    const taskStats = await readTaskStats(db.getAdapter(), namespace)
    const memoryLogStats = summarizeMemoryEvents(
      readMemoryEvents(config.events.dir, {
        namespace,
        from: Date.now() - 24 * 60 * 60 * 1000,
        to: Date.now()
      })
    )
    json(res, 200, {
      ok: true,
      namespace,
      tasks: taskStats,
      memory: {
        docs: await countMemoryDocs(db.getAdapter()),
        events24h: memoryLogStats.total
      },
      channel: {
        localServerRunning: Boolean(channelState.server),
        socketReachable: await canConnectSocket(channelState.socketPath)
      }
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/tasks/lists') {
    const page = toPositiveInt(url.searchParams.get('page'), 1)
    const pageSize = clamp(toPositiveInt(url.searchParams.get('pageSize'), 25), 1, 200)
    const lists = await readTaskLists(db.getAdapter(), namespace)
    json(res, 200, {
      ok: true,
      namespace,
      ...paginate(lists, page, pageSize)
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/tasks/update') {
    const body = await readJsonBody(req)
    if (typeof body.id !== 'string' || !body.id.trim()) {
      json(res, 400, { ok: false, error: 'id is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      // This route is the local operator surface, after the shared request-safety checks above.
      // The authority is server-owned; a JSON field or agent:'human' cannot grant it elsewhere.
      const task = await service.withVerifiedOperator().updateTaskAsync(body)
      json(res, 200, { ok: true, task })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      json(res, 400, { ok: false, error: message })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/tasks/create') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const task = await service.createTaskAsync({
      listId: `${namespace}::workspace-${workspaceId}`,
      title: body.title,
      description: body.description,
      status: body.status,
      priority: body.priority,
      ownerAgent: 'human',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        kind: body.kind,
        assignedAgentId: body.assignedAgentId,
        requiredRoles: body.requiredRoles,
        acceptanceCriteria: body.acceptanceCriteria,
        testPlan: body.testPlan,
        completionPolicy: body.completionPolicy,
        deliveryPolicy: body.deliveryPolicy
      }
    })
    json(res, 200, { ok: true, task })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/terminal-audit') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const result = await service.createTerminalTranscriptAuditAsync({
        workspaceId,
        actorAgentId: typeof body.actorAgentId === 'string' ? body.actorAgentId : undefined,
        targetAgentId: typeof body.targetAgentId === 'string' ? body.targetAgentId : undefined,
        targetSessionId: typeof body.targetSessionId === 'string' ? body.targetSessionId : undefined,
        lookbackMinutes: typeof body.lookbackMinutes === 'number' ? body.lookbackMinutes : undefined,
        maxPanes: typeof body.maxPanes === 'number' ? body.maxPanes : undefined,
        maxLinesPerPane: typeof body.maxLinesPerPane === 'number' ? body.maxLinesPerPane : undefined,
        maxBytesPerPane: typeof body.maxBytesPerPane === 'number' ? body.maxBytesPerPane : undefined,
        createTask: body.previewOnly === true ? false : true
      })
      json(res, 200, { ok: true, ...result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      json(res, 400, { ok: false, error: message })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/workflows/start') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const summaryTaskId = typeof body.summaryTaskId === 'string' ? body.summaryTaskId.trim() : ''
    const taskKind = normalizeTaskKind(body.taskKind)
    const workflow = body.workflow ? normalizeWorkflowType(body.workflow) : inferWorkflowFromTaskKind(taskKind)
    const planningSlaSize = normalizePlanningSlaSize(body.planningSlaSize, 'medium')
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : `${workflow} package`
    const spec = typeof body.spec === 'string' ? body.spec.trim() : ''
    if (!workspaceId || !summaryTaskId) {
      json(res, 400, { ok: false, error: 'workspaceId and summaryTaskId are required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const result = startWorkflowPackage({
      service,
      namespace,
      workspaceId,
      summaryTaskId,
      workflow,
      taskKind,
      title,
      spec,
      planningSlaSize,
      roster: Array.isArray(body.roster) ? body.roster : [],
      actor: typeof body.createdBy === 'string' && body.createdBy.trim() ? body.createdBy.trim() : 'HUMAN'
    })
    json(res, 200, { ok: true, ...result })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workflows/approve') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const summaryTaskId = typeof body.summaryTaskId === 'string' ? body.summaryTaskId.trim() : ''
    if (!workspaceId || !summaryTaskId) {
      json(res, 400, { ok: false, error: 'workspaceId and summaryTaskId are required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const summaryTask = approveWorkflowPackage({
      service,
      summaryTaskId,
      actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'HUMAN'
    })
    json(res, 200, { ok: true, summaryTask })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workflows/release-execution') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const summaryTaskId = typeof body.summaryTaskId === 'string' ? body.summaryTaskId.trim() : ''
    if (!workspaceId || !summaryTaskId) {
      json(res, 400, { ok: false, error: 'workspaceId and summaryTaskId are required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const summaryTask = await releaseWorkflowExecution({
      service,
      summaryTaskId,
      actor: typeof body.actor === 'string' && body.actor.trim() ? body.actor.trim() : 'HUMAN'
    })
    json(res, 200, { ok: true, summaryTask })
    return
  }

  if (method === 'GET' && url.pathname === '/api/tasks/graph') {
    const listId = url.searchParams.get('listId') || ''
    if (!listId) {
      json(res, 400, { ok: false, error: 'Missing listId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const graph = await service.getTaskGraphAsync(listId)
    const metricAsOf = new Date().toISOString()
    const portfolio = await service.getTaskGraphPortfolioSummaryAsync(listId)
    const events = await service.listTaskEventsAsync(listId, 150)
    const metricEvents = url.searchParams.get('includeMetrics') === 'true' ? await service.listTaskMetricEventsAsync(listId, metricAsOf) : undefined
    json(res, 200, { ok: true, namespace, listId, graph, portfolio, events, metricEvents, metricAsOf })
    return
  }

  if (url.pathname === '/api/releases' || url.pathname.startsWith('/api/releases/') || url.pathname === '/api/tasks/release-move') {
    const service = await createService(db, config, namespace, eventLogger)
    const respondReleaseError = (error: unknown) => {
      if (error instanceof ReleaseError) {
        const status = error.code === 'RELEASE_NOT_FOUND' || error.code === 'TASK_NOT_FOUND' || error.code === 'WORKSPACE_NOT_FOUND'
          ? 404
          : error.code === 'RELEASE_REVISION_CONFLICT' || error.code === 'RELEASE_MEMBERSHIP_CONFLICT' || error.code === 'RELEASE_SCOPE_LOCKED'
            ? 409
            : 400
        json(res, status, { ok: false, error: { code: error.code, message: error.message, details: error.details } })
        return true
      }
      return false
    }
    try {
      if (method === 'GET' && url.pathname === '/api/releases') {
        const workspaceId = url.searchParams.get('workspaceId') || ''
        if (!workspaceId) {
          json(res, 400, { ok: false, error: 'Missing workspaceId.' })
          return
        }
        const listing = await service.listReleasesAsync({ workspaceId, includeCancelled: url.searchParams.get('includeCancelled') === 'true' })
        json(res, 200, { ok: true, ...listing })
        return
      }
      if (method === 'POST' && url.pathname === '/api/releases/create') {
        const release = await service.createReleaseAsync({ ...(await readJsonBody(req)), actorAgent: 'human' })
        json(res, 200, { ok: true, release })
        return
      }
      if (method === 'POST' && url.pathname === '/api/releases/update') {
        const release = await service.updateReleaseAsync({ ...(await readJsonBody(req)), actorAgent: 'human' })
        json(res, 200, { ok: true, release })
        return
      }
      if (method === 'POST' && url.pathname === '/api/releases/reorder') {
        const releases = await service.reorderReleasesAsync({ ...(await readJsonBody(req)), actorAgent: 'human' })
        json(res, 200, { ok: true, releases })
        return
      }
      if (method === 'POST' && url.pathname === '/api/tasks/release-move') {
        const receipt = await service.moveTasksToReleaseAsync({ ...(await readJsonBody(req)), actorAgent: 'human' })
        json(res, 200, { ...receipt })
        return
      }
    } catch (error) {
      if (respondReleaseError(error)) return
      const message = error instanceof Error ? error.message : String(error)
      json(res, 400, { ok: false, error: message })
      return
    }
  }

  if (method === 'GET' && url.pathname === '/api/tasks/get') {
    const taskId = url.searchParams.get('taskId') || ''
    if (!taskId) {
      json(res, 400, { ok: false, error: 'Missing taskId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const task = await service.getTaskDetailAsync(taskId)
    json(res, 200, { ok: Boolean(task), namespace, task })
    return
  }

  if (method === 'GET' && url.pathname === '/api/tasks/timeline') {
    const taskId = url.searchParams.get('taskId') || ''
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!taskId || !workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId or taskId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const timeline = await service.getTaskReviewTimelineAsync(workspaceId, taskId)
    json(res, 200, { ok: Boolean(timeline), namespace, timeline })
    return
  }

  if (method === 'GET' && url.pathname === '/api/tasks/resolve') {
    const idOrPrefix = url.searchParams.get('taskId') || ''
    if (!idOrPrefix) {
      json(res, 400, { ok: false, error: 'Missing taskId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const candidates = await service.resolveTaskIdCandidatesAsync(idOrPrefix)
    json(res, 200, { ok: true, namespace, candidates })
    return
  }

  if (method === 'PATCH' && url.pathname === '/api/tasks/operator-note') {
    const body = await readJsonBody(req)
    const { taskId, note } = body as { taskId: string; note: string }
    if (!taskId) {
      json(res, 400, { ok: false, error: 'Missing taskId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const task = await service.getTaskByIdAsync(taskId)
    if (!task) {
      json(res, 404, { ok: false, message: 'Task not found' })
      return
    }
    const metadata = task.metadata || {}
    metadata.operatorNote = note
    await service.updateTaskAsync({ id: taskId, metadata, actorAgentId: 'operator' })
    json(res, 200, { ok: true })
    return
  }

  if (method === 'GET' && url.pathname === '/api/repositories/review') {
    const service = await createService(db, config, namespace, eventLogger)
    const workspaces = await service.listWorkspacesAsync()
    
    const repoMap = new Map<string, { path: string; workspaces: any[] }>()
    for (const ws of workspaces) {
      const path = ws.primaryPath || ws.paths[0] || 'Unknown Repo'
      if (!repoMap.has(path)) {
        repoMap.set(path, { path, workspaces: [] })
      }
      const graph = await service.getTaskGraphAsync(`work::workspace-${ws.id}`)
      const agents = await service.listActiveAgentInstancesAsync(ws.id, { includeHistoricalRoster: true })
      repoMap.get(path)!.workspaces.push({
        id: ws.id,
        title: ws.title,
        status: ws.status,
        graph,
        agents: agents.map((agent) => ({ id: agent.id, displayName: agent.displayName }))
      })
    }
    
    json(res, 200, { ok: true, repositories: Array.from(repoMap.values()) })
    return
  }

  if (method === 'GET' && url.pathname === '/api/executions/plans') {
    const plans = await executionState.store.listExecutionPlans()
    json(res, 200, { ok: true, namespace, plans })
    return
  }

  if (method === 'GET' && url.pathname === '/api/executions/preflight') {
    const snapshot = executionPreflightCache.getSnapshot()
    json(res, 200, { ok: true, namespace, ...snapshot })
    return
  }

  if (method === 'POST' && url.pathname === '/api/executions/plans') {
    const body = await readJsonBody(req)
    const plan = await executionState.store.createExecutionPlan({
      workspaceId: body.workspaceId,
      summaryTaskId: body.summaryTaskId,
      title: body.title,
      taskKind: body.taskKind,
      spec: body.spec,
      cadenceProfile: body.cadenceProfile,
      worktreeStrategy: body.worktreeStrategy,
      createdBy: typeof body.createdBy === 'string' ? body.createdBy : 'human',
      metadata: { namespace }
    })
    json(res, 200, { ok: true, plan })
    return
  }

  if (method === 'GET' && url.pathname === '/api/executions/plan') {
    const planId = url.searchParams.get('planId') || ''
    if (!planId) {
      json(res, 400, { ok: false, error: 'Missing planId.' })
      return
    }
    const detail = await executionState.store.getExecutionPlan(planId)
    if (!detail) {
      json(res, 404, { ok: false, error: 'Execution plan not found.' })
      return
    }
    const runs = await executionState.store.listExecutionRuns(planId)
    json(res, 200, { ok: true, namespace, detail, runs })
    return
  }

  if (method === 'POST' && url.pathname === '/api/executions/agents') {
    const body = await readJsonBody(req)
    const agent = await executionState.store.addExecutionAgent({
      planId: body.planId,
      family: body.family,
      role: body.role,
      label: body.label,
      intervalSec: Number(body.intervalSec),
      model: typeof body.model === 'string' ? body.model : undefined,
      profile: typeof body.profile === 'string' ? body.profile : undefined,
      metadata: body.metadata
    })
    json(res, 200, { ok: true, agent })
    return
  }

  if (method === 'POST' && url.pathname === '/api/executions/start') {
    const body = await readJsonBody(req)
    const detail = await executionState.scheduler.startPlan(String(body.planId || ''))
    json(res, 200, { ok: true, detail })
    return
  }

  if (method === 'POST' && url.pathname === '/api/executions/pause') {
    const body = await readJsonBody(req)
    const detail = await executionState.scheduler.pausePlan(String(body.planId || ''))
    json(res, 200, { ok: true, detail })
    return
  }

  if (method === 'POST' && url.pathname === '/api/executions/resume') {
    const body = await readJsonBody(req)
    const detail = await executionState.scheduler.resumePlan(String(body.planId || ''))
    json(res, 200, { ok: true, detail })
    return
  }

  if (method === 'POST' && url.pathname === '/api/executions/stop') {
    const body = await readJsonBody(req)
    const detail = await executionState.scheduler.stopPlan(String(body.planId || ''))
    json(res, 200, { ok: true, detail })
    return
  }

  if (method === 'POST' && url.pathname === '/api/executions/run-now') {
    const body = await readJsonBody(req)
    await executionState.scheduler.runAgentNow(String(body.executionAgentId || ''))
    json(res, 200, { ok: true })
    return
  }

  if (method === 'GET' && url.pathname === '/api/executions/logs') {
    const runId = url.searchParams.get('runId') || ''
    if (!runId) {
      json(res, 400, { ok: false, error: 'Missing runId.' })
      return
    }
    const limit = clamp(toPositiveInt(url.searchParams.get('limit'), 500), 1, 5000)
    const logs = await executionState.store.listExecutionLogs(runId, limit)
    json(res, 200, { ok: true, namespace, logs })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces') {
    const service = await createService(db, config, namespace, eventLogger)
    const includeArchived = /^(1|true|yes)$/i.test(url.searchParams.get('includeArchived') || '')
    // Matches its sibling /api/workspaces/summaries: a transient SQLite lock right after a
    // runtime restart must surface as a retried read, not a bare exception the frontend cannot
    // tell apart from "genuinely zero workspaces" (task 43ea0a4f).
    const summaries = await retryLockedRead('/api/workspaces', () => service.getWorkspaceSummariesAsync())
    const activity = new Map(summaries.map((summary) => [summary.workspace.id, summary.lastActivity]))
    const workspaces = includeArchived
      ? await retryLockedRead('/api/workspaces', () => service.listWorkspacesAsync({ includeArchived: true }))
      : summaries.map((summary) => summary.workspace)
    const timestamp = (value?: string) => value ? Date.parse(value) || 0 : 0
    workspaces.sort((left, right) =>
      timestamp(activity.get(right.id)) - timestamp(activity.get(left.id)) || left.id.localeCompare(right.id))
    json(res, 200, { ok: true, namespace, workspaces })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/summaries') {
    const service = await createService(db, config, namespace, eventLogger)
    const summaries = await retryLockedRead('/api/workspaces/summaries', () => service.getWorkspaceSummariesAsync())
    json(res, 200, { ok: true, namespace, summaries })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/intake') {
    const body = await readJsonBody(req)
    const path = typeof body.path === 'string' ? body.path.trim() : ''
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    const summaryTitle = typeof body.summaryTitle === 'string' ? body.summaryTitle.trim() : ''
    const summaryDescription = typeof body.summaryDescription === 'string' ? body.summaryDescription.trim() : ''
    const taskKind = typeof body.taskKind === 'string' ? normalizeTaskKind(body.taskKind) : 'development'
    const executionMode = typeof body.executionMode === 'string' ? body.executionMode : 'task'
    const rosterStartupPolicy = typeof body.rosterStartupPolicy === 'string' ? body.rosterStartupPolicy : 'auto'

    if (!path || !title || !summaryTitle) {
      json(res, 400, { ok: false, error: 'path, title, and summaryTitle are required.' })
      return
    }
    if (!existsSync(path)) {
      json(res, 400, { ok: false, error: `Path does not exist: ${path}` })
      return
    }
    if (!statSync(path).isDirectory()) {
      json(res, 400, { ok: false, error: `Path must be a directory: ${path}` })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const workspaceId = slugifyWorkspaceId(title)
    const workspace = await service.upsertWorkspaceAsync({
      id: workspaceId,
      title,
      paths: [path],
      primaryPath: path
    })
    const listId = `${namespace}::workspace-${workspaceId}`
    await service.upsertTaskListAsync({
      id: listId,
      title: `${title} Workspace Tasks`,
      projectPath: path,
      metadata: { workspaceId }
    })
    const task = await service.createTaskAsync({
      listId,
      title: summaryTitle,
      description: summaryDescription || undefined,
      status: 'draft',
      priority: 1,
      metadata: {
        workspaceId,
        isSummaryTask: true,
        kind: taskKind,
        executionMode,
        rosterStartupPolicy,
        workflow: inferWorkflowFromTaskKind(taskKind),
        phase: inferWorkflowFromTaskKind(taskKind) === 'delivery' ? 'planning' : inferWorkflowFromTaskKind(taskKind),
        planStatus: inferWorkflowFromTaskKind(taskKind) === 'delivery' ? 'not_started' : undefined,
        executionReady: false,
        requiredRoles: ['lead']
      }
    })
    json(res, 200, { ok: true, namespace, workspace, task })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/bootstrap') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    if (!await readWorkspaceById(db.getAdapter(), workspaceId, namespace)) {
      json(res, 404, { ok: false, error: 'Workspace not found.' })
      return
    }
    const agentId = url.searchParams.get('agentId') || undefined
    const service = await createService(db, config, namespace, eventLogger)
    const runtimeLogger = config.logging.enabled
      ? createRuntimeLogger({
          dir: config.logging.dir,
          namespace,
          console: config.logging.console,
          minLevel: config.logging.minLevel,
          consoleMinLevel: config.logging.consoleMinLevel
        })
      : undefined
    const startedAt = Date.now()
    const bootstrap = await retryLockedRead(
      '/api/workspaces/bootstrap',
      () => service.workspaceBootstrap(workspaceId, agentId, { sections: UI_BOOTSTRAP_SECTIONS }),
      workspaceId,
      runtimeLogger
    )
    if (!bootstrap) {
      json(res, 404, { ok: false, error: 'Workspace not found.' })
      return
    }
    const execution = await executionState.store.getWorkspaceExecutionSummary(workspaceId)
    const { checks: consistencyChecks, rebalanceRecommendations } = await getCachedWorkspaceConsistencyChecks(service, workspaceId, runtimeLogger)
    runtimeLogger?.info('web', 'workspace-bootstrap-response', {
      workspaceId,
      durationMs: Date.now() - startedAt,
      consistencyChecks: consistencyChecks.length
    })
    json(res, 200, { ok: true, namespace, bootstrap: { ...bootstrap, consistencyChecks, rebalanceRecommendations, execution } })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/brief') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const brief = await service.workspaceBrief(workspaceId)
    if (!brief) {
      json(res, 404, { ok: false, error: 'Workspace not found.' })
      return
    }
    json(res, 200, { ok: true, namespace, brief })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/lead-transitions') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const limitRaw = Number(url.searchParams.get('limit') || '20')
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 20
    if (!await readWorkspaceById(db.getAdapter(), workspaceId, namespace)) {
      json(res, 404, { ok: false, error: 'Workspace not found.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const transitions = await service.listLeadTransitionsAsync(workspaceId, limit)
    // History names come from every agent record of this workspace, so a lead that has since
    // expired is still named; an id from another workspace is never given a name here.
    const agentNames: Record<string, string> = {}
    for (const transition of transitions) {
      for (const id of [transition.prevLeadAgentId, transition.newLeadAgentId, transition.actorAgentId]) {
        if (!id || id in agentNames) continue
        const agent = await service.getAgentInstanceByIdAsync(id)
        if (agent?.workspaceId === workspaceId && agent.displayName) agentNames[id] = agent.displayName
      }
    }
    json(res, 200, { ok: true, namespace, transitions, agentNames })
    return
  }

  if (method === 'GET' && url.pathname === '/api/summary-task/brief') {
    const summaryTaskId = url.searchParams.get('summaryTaskId') || ''
    if (!summaryTaskId) {
      json(res, 400, { ok: false, error: 'Missing summaryTaskId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const brief = await service.getSummaryTaskBriefAsync(summaryTaskId)
    json(res, 200, { ok: true, ...brief })
    return
  }

  if (method === 'POST' && url.pathname === '/api/summary-task/brief') {
    const body = await readJsonBody(req) as { summaryTaskId?: string; livingBrief?: string; actor?: string }
    if (!body.summaryTaskId || !body.livingBrief) {
      json(res, 400, { ok: false, error: 'Missing summaryTaskId or livingBrief.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const updated = await service.updateSummaryTaskBriefAsync(body as { summaryTaskId: string; livingBrief: string; actor?: string })
      json(res, 200, { ok: true, ...updated })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      json(res, 400, { ok: false, error: message })
    }
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/role-brief') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    const roleRaw = url.searchParams.get('role') || ''
    const agentId = url.searchParams.get('agentId') || ''
    const role = AGENT_ROLES.includes(roleRaw as typeof AGENT_ROLES[number])
      ? (roleRaw as typeof AGENT_ROLES[number])
      : null
    if (!workspaceId || !role || !agentId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId, role, or agentId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const brief = await service.roleBrief(workspaceId, role, agentId)
    if (!brief) {
      json(res, 404, { ok: false, error: 'Workspace not found.' })
      return
    }
    json(res, 200, { ok: true, namespace, brief })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/consistency') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const runtimeLogger = config.logging.enabled
      ? createRuntimeLogger({
          dir: config.logging.dir,
          namespace,
          console: config.logging.console,
          minLevel: config.logging.minLevel,
          consoleMinLevel: config.logging.consoleMinLevel
        })
      : undefined
    const { checks, rebalanceRecommendations } = await getCachedWorkspaceConsistencyChecks(service, workspaceId, runtimeLogger)
    json(res, 200, { ok: true, namespace, checks, rebalanceRecommendations })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/agent-brief') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    const agentId = url.searchParams.get('agentId') || ''
    if (!workspaceId || !agentId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId or agentId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const brief = await service.agentBrief(workspaceId, agentId)
    if (!brief) {
      json(res, 404, { ok: false, error: 'Agent or workspace not found.' })
      return
    }
    json(res, 200, { ok: true, namespace, brief })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/agents') {
    // An optional workspaceId scopes the roster; without it the namespace-wide inventory is kept.
    // Expired identities are history: only includeExpired=true reads them, so a live roster never
    // pays per-row task and availability work for thousands of ended sessions.
    const scopeWorkspaceId = url.searchParams.get('workspaceId') || undefined
    const includeExpired = url.searchParams.get('includeExpired') === 'true'
    const agents = await readActiveAgentsForNamespace(db.getAdapter(), namespace, config.agentHeartbeatTtlMs, scopeWorkspaceId, includeExpired)
    const service = await createService(db, config, namespace, eventLogger)
    for (const agent of agents) {
      if (!agent.terminalBinding) continue
      const observation = await service.getTerminalBindingAvailability(agent.id, agent.workspaceId)
      if (!observation.binding || observation.binding.id !== agent.terminalBinding.id) {
        agent.terminalBinding = null
        continue
      }
      agent.terminalBinding.status = observation.binding.status
      agent.terminalBinding.availability = observation.availability
      agent.terminalBinding.availabilityCheckedAt = observation.checkedAt
    }
    json(res, 200, { ok: true, namespace, agents })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workspaces/sessions') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const workspace = await readWorkspaceById(db.getAdapter(), workspaceId, namespace)
    if (!workspace) {
      json(res, 404, { ok: false, error: 'Workspace not found.' })
      return
    }
    const sessions = await readWorkspaceTerminalSessions(db.getAdapter(), config, namespace, eventLogger, workspace)
    json(res, 200, { ok: true, namespace, workspace, sessions })
    return
  }

  if (method === 'GET' && url.pathname === '/api/workflows/roster') {
    const summaryTaskId = url.searchParams.get('summaryTaskId') || ''
    const phase = url.searchParams.get('phase') || undefined
    if (!summaryTaskId) {
      json(res, 400, { ok: false, error: 'Missing summaryTaskId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const roster = await service.listSummaryWorkflowRosterSlotsForTaskAsync(summaryTaskId, phase)
    json(res, 200, { ok: true, summaryTaskId, phase: phase || null, roster })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workflows/roster/update') {
    const body = await readJsonBody(req)
    const slotId = typeof body.slotId === 'string' ? body.slotId.trim() : ''
    if (!slotId) {
      json(res, 400, { ok: false, error: 'slotId is required.' })
      return
    }
    const status = typeof body.status === 'string' && body.status.trim()
      ? body.status.trim()
      : undefined
    const assignedAgentId = typeof body.assignedAgentId === 'string'
      ? body.assignedAgentId.trim() || null
      : body.assignedAgentId === null
        ? null
        : undefined
    const service = await createService(db, config, namespace, eventLogger)
    const slot = await service.updateSummaryWorkflowRosterSlotAsync({
      slotId,
      status: status as 'expected' | 'assigned' | 'active' | 'cleared' | undefined,
      assignedAgentId
    })
    json(res, 200, { ok: true, slot })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/lead') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const agentId = typeof body.agentId === 'string' && body.agentId.trim()
      ? body.agentId.trim()
      : null
    const actorAgentId = typeof body.actorAgentId === 'string' && body.actorAgentId.trim()
      ? body.actorAgentId.trim()
      : undefined
    const service = await createService(db, config, namespace, eventLogger)
    const workspace = await service.setWorkspaceLeadAsync({ workspaceId, agentId, actorAgentId })
    try {
      const [latest] = await service.listLeadTransitionsAsync(workspaceId, 1)
      await sendChannelPost(channelState.socketPath, {
        topic: `workspace/${workspaceId}/lead`,
        sender: 'codorq',
        message: `Lead transition (${latest?.trigger || (agentId ? 'manual' : 'cleared')}): ${latest?.prevLeadAgentId || 'none'} -> ${latest?.newLeadAgentId || 'none'}`,
        metadata: {
          event: 'workspace_lead_transition',
          workspaceId,
          transition: latest || null
        }
      })
    } catch {
      // Best-effort channel bridge; primary lead transition path already succeeded.
    }
    json(res, 200, { ok: true, workspace })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/settings') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const leadWakeIntervalSec = typeof body.leadWakeIntervalSec === 'number' ? body.leadWakeIntervalSec : undefined
    const workerWakeIntervalSec = typeof body.workerWakeIntervalSec === 'number' ? body.workerWakeIntervalSec : undefined
    const leadRecoveryEnabled = typeof body.leadRecoveryEnabled === 'boolean' ? body.leadRecoveryEnabled : undefined
    const routineLeadWakeEnabled = typeof body.routineLeadWakeEnabled === 'boolean' ? body.routineLeadWakeEnabled : undefined
    const routineWorkerWakeEnabled = typeof body.routineWorkerWakeEnabled === 'boolean' ? body.routineWorkerWakeEnabled : undefined
    let leadRecoveryIntervalMin: number | undefined
    if (body.leadRecoveryIntervalMin !== undefined && body.leadRecoveryIntervalMin !== null) {
      try {
        leadRecoveryIntervalMin = normalizeLeadRecoveryIntervalMin(body.leadRecoveryIntervalMin)
      } catch (error) {
        json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
        return
      }
    }

    const service = await createService(db, config, namespace, eventLogger)
    const workspace = await service.updateWorkspaceSettingsAsync(workspaceId, {
      leadWakeIntervalSec,
      workerWakeIntervalSec,
      leadRecoveryIntervalMin,
      leadRecoveryEnabled,
      routineLeadWakeEnabled,
      routineWorkerWakeEnabled
    })

    json(res, 200, { ok: true, workspace })
    return
  }

  // The read side of family availability. The pause was write-only until now: an operator could
  // disable a family and then had no surface that said so, which is how an intentional policy
  // decision came to look like an unexplained dispatch failure.
  //
  // `configured` is what the operator set, `effective` is what the scheduler will do, and they are
  // reported separately because the two diverge as soon as a scope above the workspace exists.
  // With durable global policy landed, globalScopeSupported is true. Global disabled outranks
  // workspace overrides; workspace overrides can further restrict (or configure enabled if globally allowed).
  if (method === 'GET' && url.pathname === '/api/admin/agent-family-availability') {
    const workspaceId = (url.searchParams.get('workspaceId') || '').trim()
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    let pauses: Awaited<ReturnType<typeof service.listWorkspaceFamilyPausesAsync>>
    let workspacePolicy: Awaited<ReturnType<typeof service.getWorkspaceAgentFamilyPolicyAsync>>
    let effectivePolicy: Awaited<ReturnType<typeof service.getEffectiveAgentFamilyPolicyAsync>>
    let globalPolicy: Awaited<ReturnType<typeof service.getGlobalAgentFamilyPolicyAsync>>
    try {
      pauses = await service.listWorkspaceFamilyPausesAsync(workspaceId)
      workspacePolicy = await service.getWorkspaceAgentFamilyPolicyAsync(workspaceId)
      effectivePolicy = await service.getEffectiveAgentFamilyPolicyAsync(workspaceId)
      globalPolicy = await service.getGlobalAgentFamilyPolicyAsync()
    } catch (err) {
      json(res, 404, { ok: false, error: err instanceof Error ? err.message : 'Workspace not found.' })
      return
    }
    const families = EXECUTION_AGENT_FAMILIES.map((family) => {
      const record = pauses.find((pause) => pause.family === family)
      const wsEntry = workspacePolicy[family]
      const eff = effectivePolicy[family]
      const glob = globalPolicy[family]

      const configured: 'inherit' | 'enabled' | 'disabled' = wsEntry?.mode && wsEntry.mode !== 'inherit'
        ? wsEntry.mode
        : (record ? 'disabled' : 'inherit')

      const effective = eff
        ? eff.effectiveMode
        : (record || (glob && !glob.enabled) ? 'disabled' : 'enabled')

      let source: 'default' | 'workspace' | 'global' = 'default'
      if (glob && !glob.enabled) {
        source = 'global'
      } else if (configured === 'disabled' || configured === 'enabled' || record) {
        source = 'workspace'
      } else {
        source = 'default'
      }

      const reason = eff?.reason || wsEntry?.reason || record?.reason || glob?.reason

      return {
        family,
        configured,
        effective,
        source,
        reason,
        // Stored and echoed back, but nothing compares it against the clock, so a caller must not
        // present it as an expiry. Surfaced as an operator note instead of a schedule.
        until: record?.until,
        untilEnforced: false,
        updatedAt: eff?.updatedAt || wsEntry?.updatedAt || record?.updatedAt || glob?.updatedAt,
        updatedBy: eff?.updatedBy || wsEntry?.updatedBy || record?.updatedBy || glob?.updatedBy
      }
    })

    const globalFamilies = EXECUTION_AGENT_FAMILIES.map((family) => {
      const g = globalPolicy[family]
      const enabled = g ? g.enabled : true
      return {
        family,
        enabled,
        configured: enabled ? 'enabled' : 'disabled',
        reason: g?.reason,
        updatedAt: g?.updatedAt,
        updatedBy: g?.updatedBy
      }
    })

    json(res, 200, {
      ok: true,
      workspaceId,
      families,
      globalFamilies,
      global: globalPolicy,
      globalScopeSupported: true,
      appliesTo: 'future-dispatch'
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/family-pause') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const family = typeof body.family === 'string' ? normalizeAllowedAgent(body.family) : null
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    if (!family) {
      json(res, 400, { ok: false, error: 'valid family is required.' })
      return
    }
    if (action !== 'pause' && action !== 'resume') {
      json(res, 400, { ok: false, error: 'action must be pause or resume.' })
      return
    }

    const service = await createService(db, config, namespace, eventLogger)
    const result = await service.setWorkspaceFamilyPauseAsync({
      workspaceId,
      family,
      paused: action === 'pause',
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      until: typeof body.until === 'string' ? body.until : undefined,
      updatedBy: typeof body.updatedBy === 'string' ? body.updatedBy : 'cockpit'
    })
    await service.setWorkspaceAgentFamilyPolicyAsync({
      workspaceId,
      family: family as any,
      mode: action === 'pause' ? 'disabled' : 'inherit',
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      updatedBy: typeof body.updatedBy === 'string' ? body.updatedBy : 'cockpit'
    }).catch(() => {})

    json(res, 200, { ok: true, workspace: result.workspace, familyPauses: result.familyPauses })
    return
  }

  if (method === 'GET' && url.pathname === '/api/agent-family-policy') {
    const workspaceId = url.searchParams.get('workspaceId')?.trim() || undefined
    const service = await createService(db, config, namespace, eventLogger)
    const global = await service.getGlobalAgentFamilyPolicyAsync()
    let workspace = undefined
    let effective = undefined
    if (workspaceId) {
      workspace = await service.getWorkspaceAgentFamilyPolicyAsync(workspaceId)
      effective = await service.getEffectiveAgentFamilyPolicyAsync(workspaceId)
    }
    json(res, 200, { ok: true, global, workspaceId, workspace, effective })
    return
  }

  if (url.pathname === '/api/workspace-groups' || url.pathname.startsWith('/api/workspace-groups/')) {
    const service = await createService(db, config, namespace, eventLogger)
    if (method === 'GET' && url.pathname === '/api/workspace-groups') {
      json(res, 200, { ok: true, groups: await service.listWorkspaceGroupsAsync({ includeArchived: url.searchParams.get('includeArchived') === 'true' }) })
      return
    }
    const action = url.pathname.match(/^\/api\/workspace-groups\/([^/]+)\/(rename|archive|restore|members\/add|members\/remove)$/)
    if (method !== 'POST' || (url.pathname !== '/api/workspace-groups' && !action)) {
      json(res, 404, { ok: false, error: 'Not found' })
      return
    }
    // Groups scope fleet-wide holds, so only the verified operator boundary may change them.
    const hasOperatorHeader = req.headers['x-operator-authority'] === 'true' || req.headers['x-codorq-operator'] === 'true'
    if (!hasOperatorHeader) {
      json(res, 403, { ok: false, error: 'Operator authority is required to change workspace groups.' })
      return
    }
    const body = await readJsonBody(req)
    const actor = typeof body.actor === 'string' && body.actor.trim() ? `operator:${body.actor.trim()}` : 'operator'
    try {
      if (!action) {
        const members = Array.isArray(body.memberWorkspaceIds) ? body.memberWorkspaceIds.filter((id: unknown): id is string => typeof id === 'string') : []
        const group = await service.createWorkspaceGroupAsync({ title: typeof body.title === 'string' ? body.title : '', memberWorkspaceIds: members, actor })
        json(res, 201, { ok: true, group })
        return
      }
      const groupId = decodeURIComponent(action[1])
      const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
      if (action[2].startsWith('members/') && !workspaceId) {
        json(res, 400, { ok: false, error: 'workspaceId is required.' })
        return
      }
      const group = action[2] === 'rename'
        ? await service.renameWorkspaceGroupAsync({ groupId, title: typeof body.title === 'string' ? body.title : '', actor })
        : action[2] === 'archive' || action[2] === 'restore'
          ? await service.setWorkspaceGroupArchivedAsync({ groupId, archived: action[2] === 'archive', actor })
          : await service.setWorkspaceGroupMemberAsync({ groupId, workspaceId, member: action[2] === 'members/add', actor })
      json(res, 200, { ok: true, group })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (url.pathname === '/api/operator/holds' || url.pathname.startsWith('/api/operator/holds/')) {
    const service = await createService(db, config, namespace, eventLogger)
    const withInFlight = async (hold: OperatorHoldRecord) => ({
      ...hold,
      inFlight: hold.endedAt ? 0 : await service.getOperatorHoldInFlightCountAsync(hold)
    })
    if (method === 'GET' && url.pathname === '/api/operator/holds') {
      const holds = await service.listOperatorHoldsAsync({ includeEnded: url.searchParams.get('includeEnded') === 'true' })
      const items = []
      for (const hold of holds) items.push(await withInFlight(hold))
      json(res, 200, { ok: true, holds: items })
      return
    }
    const endMatch = url.pathname.match(/^\/api\/operator\/holds\/([^/]+)\/end$/)
    if (method !== 'POST' || (url.pathname !== '/api/operator/holds' && !endMatch)) {
      json(res, 404, { ok: false, error: 'Not found' })
      return
    }
    // Holds stop work fleet-wide, so the HTTP surface accepts only the verified operator boundary.
    const hasOperatorHeader = req.headers['x-operator-authority'] === 'true' || req.headers['x-codorq-operator'] === 'true'
    if (!hasOperatorHeader) {
      json(res, 403, { ok: false, error: 'Operator authority is required to set or end an operator hold.' })
      return
    }
    const body = await readJsonBody(req)
    const actor = typeof body.actor === 'string' && body.actor.trim() ? `operator:${body.actor.trim()}` : 'operator'
    const scope = body.scope === 'runtime' || body.scope === 'workspace' || body.scope === 'group' ? body.scope : null
    if (!endMatch && !scope) {
      json(res, 400, { ok: false, error: 'scope must be runtime, workspace or group.' })
      return
    }
    let hold: OperatorHoldRecord
    try {
      hold = endMatch
        ? await service.endOperatorHoldAsync({ holdId: decodeURIComponent(endMatch[1]), actor })
        : await service.createOperatorHoldAsync({
            scope: scope!,
            workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
            groupId: typeof body.groupId === 'string' ? body.groupId : undefined,
            families: Array.isArray(body.families) ? body.families.filter((family: unknown): family is string => typeof family === 'string') : undefined,
            reason: typeof body.reason === 'string' ? body.reason : undefined,
            expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : undefined,
            actor
          })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    json(res, endMatch ? 200 : 201, { ok: true, hold: await withInFlight(hold) })
    return
  }

  if (method === 'POST' && url.pathname === '/api/agent-family-policy') {
    const body = await readJsonBody(req)

    const service = await createService(db, config, namespace, eventLogger)
    const hasOperatorHeader =
      req.headers['x-operator-authority'] === 'true' ||
      req.headers['x-codorq-operator'] === 'true'

    const scope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'global'

    // Authority check (AC6)
    // Mutating policy over HTTP strictly requires the operator header
    // (x-operator-authority / x-codorq-operator). A caller cannot bypass this by
    // supplying body.actorAgentId. actorAgentId is only accepted as audit metadata
    // when the operator header is present.
    const authorityInput = {
      scope: scope as any,
      hasOperatorHeader,
      updatedBy: typeof body.updatedBy === 'string' ? body.updatedBy.trim() : undefined
    }
    if (!isAgentFamilyPolicyAuthorized(authorityInput)) {
      json(res, 403, {
        ok: false,
        error: 'Operator or admin authority is required to mutate agent-family policy.'
      })
      return
    }

    const actorAgentId = typeof body.actorAgentId === 'string' ? body.actorAgentId.trim() : undefined
    const actor = actorAgentId ? await service.getAgentInstanceByIdAsync(actorAgentId) : null
    const updatedBy = authorityInput.updatedBy || actor?.displayName || 'operator'

    const family = typeof body.family === 'string' ? body.family.trim().toLowerCase() : ''
    if (!['codex', 'claude', 'antigravity', 'opencode'].includes(family)) {
      json(res, 400, { ok: false, error: 'valid execution family is required (codex, claude, antigravity, opencode).' })
      return
    }
    if (scope === 'workspace') {
      const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
      const mode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : ''
      if (!workspaceId) {
        json(res, 400, { ok: false, error: 'workspaceId is required for workspace scope.' })
        return
      }
      if (!['inherit', 'enabled', 'disabled'].includes(mode)) {
        json(res, 400, { ok: false, error: 'mode must be inherit, enabled, or disabled.' })
        return
      }
      const outcome = await service.setWorkspaceAgentFamilyPolicyAsync({
        workspaceId,
        family: family as any,
        mode: mode as any,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        updatedBy,
        actorAgentId
      })
      await service.setWorkspaceFamilyPauseAsync({
        workspaceId,
        family,
        paused: mode === 'disabled',
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        updatedBy
      }).catch(() => {})
      json(res, 200, { ok: true, scope: 'workspace', workspaceId, workspace: outcome.workspacePolicy, effective: outcome.effectivePolicy })
      return
    } else {
      if (typeof body.enabled !== 'boolean') {
        json(res, 400, { ok: false, error: 'enabled boolean is required for global scope.' })
        return
      }
      const global = await service.setGlobalAgentFamilyPolicyAsync({
        family: family as any,
        enabled: body.enabled,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        updatedBy,
        actorAgentId
      })
      json(res, 200, { ok: true, scope: 'global', global })
      return
    }
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/sessions/plan-attach') {
    const body = await readJsonBody(req)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : ''
    
    if (!sessionId || !workspaceId || !agentId) {
      json(res, 400, { ok: false, error: 'sessionId, workspaceId, and agentId are required.' })
      return
    }

    const service = await createService(db, config, namespace, eventLogger)
    const session = await service.getRuntimeSessionByIdAsync(sessionId)
    if (!session) {
      json(res, 404, { ok: false, error: `Runtime session not found: ${sessionId}` })
      return
    }
    if (session.workspaceId !== workspaceId) {
      json(res, 400, { ok: false, error: 'Workspace mismatch.' })
      return
    }
    if (session.agentId !== agentId) {
      json(res, 400, { ok: false, error: 'Agent mismatch.' })
      return
    }

    const requestedKind = typeof body.hostKind === 'string' ? body.hostKind.trim().toLowerCase() : ''
    const overrideKind: TerminalHostKind | undefined =
      requestedKind === 'local' || requestedKind === 'wsl' ? requestedKind : undefined
    const overrideWslDistro = typeof body.wslDistro === 'string' && body.wslDistro.trim()
      ? body.wslDistro.trim()
      : undefined
    const overrideWindowLabel = typeof body.windowLabel === 'string' && body.windowLabel.trim()
      ? body.windowLabel.trim()
      : undefined
    const preferExisting = typeof body.preferExisting === 'boolean' ? body.preferExisting : true

    let host: TerminalHostDescriptor
    try {
      host = buildTerminalHostDescriptor({
        hostId: session.hostId,
        kind: overrideKind,
        wslDistro: overrideWslDistro
      })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }

    try {
      const plan = planSessionAttachFromIds({
        workspaceSlug: session.workspaceId,
        sessionId: session.sessionId,
        workspaceCwd: session.projectPath || '.',
        preferExisting,
        host,
        windowLabel: overrideWindowLabel
      })
      json(res, 200, { ok: true, plan })
    } catch (error) {
      json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/sessions/attach') {
    const body = await readJsonBody(req)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : ''
    if (!sessionId || !workspaceId || !agentId) {
      json(res, 400, { ok: false, error: 'sessionId, workspaceId, and agentId are required.' })
      return
    }

    const service = await createService(db, config, namespace, eventLogger)
    const session = await service.getRuntimeSessionByIdAsync(sessionId)
    if (!session) {
      json(res, 404, {
        ok: false,
        state: 'missing',
        error: `Runtime session not found: ${sessionId}. Start a session before attaching.`
      })
      return
    }
    if (session.workspaceId !== workspaceId) {
      json(res, 400, { ok: false, error: 'Workspace mismatch.' })
      return
    }
    if (session.agentId !== agentId) {
      json(res, 400, { ok: false, error: 'Agent mismatch.' })
      return
    }
    if (session.status === 'dead') {
      json(res, 409, {
        ok: false,
        state: 'dead',
        error:
          `Runtime session ${sessionId} is marked dead. Detached and active sessions can be attached; ` +
          `dead sessions must be re-created.`
      })
      return
    }

    const requestedKind = typeof body.hostKind === 'string' ? body.hostKind.trim().toLowerCase() : ''
    const overrideKind: TerminalHostKind | undefined =
      requestedKind === 'local' || requestedKind === 'wsl' ? requestedKind : undefined
    const overrideWslDistro = typeof body.wslDistro === 'string' && body.wslDistro.trim()
      ? body.wslDistro.trim()
      : undefined
    const overrideWindowLabel = typeof body.windowLabel === 'string' && body.windowLabel.trim()
      ? body.windowLabel.trim()
      : undefined
    const preferExisting = typeof body.preferExisting === 'boolean' ? body.preferExisting : true

    let host: TerminalHostDescriptor
    try {
      host = buildTerminalHostDescriptor({
        hostId: session.hostId,
        kind: overrideKind,
        wslDistro: overrideWslDistro
      })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }

    let request
    try {
      request = buildAttachRequestFromIds({
        workspaceSlug: session.workspaceId,
        sessionId: session.sessionId,
        workspaceCwd: session.projectPath || '.',
        preferExisting,
        host,
        windowLabel: overrideWindowLabel
      })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }

    const plan = new WezTermAttachProvider().planAttach(request)
    const outcome = executeAttachPlan({
      plan,
      tmuxSessionName: request.tmuxSessionName
    })
    const httpStatus = outcome.ok ? 200 : outcome.state === 'missing' ? 410 : 500
    json(res, httpStatus, {
      ok: outcome.ok,
      state: outcome.state,
      message: outcome.message,
      sessionStatus: session.status,
      tmuxSessionName: request.tmuxSessionName,
      ranCommand: outcome.ranCommand,
      paneId: outcome.paneId,
      diagnostic: outcome.diagnostic,
      plan
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/agents/unregister') {
    const body = await readJsonBody(req)
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : ''
    if (!agentId) {
      json(res, 400, { ok: false, error: 'agentId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const reason = body.reason === 'operator' || body.reason === 'exit' || body.reason === 'crash' || body.reason === 'rotate'
      ? body.reason
      : 'operator'
    const replacedByAgentId = typeof body.replacedByAgentId === 'string' && body.replacedByAgentId.trim()
      ? body.replacedByAgentId.trim()
      : undefined
    const current = await service.getAgentInstanceByIdAsync(agentId)
    const ownerWorkspace = current && await service.getWorkspaceByIdAsync(current.workspaceId)
    if (!current || ownerWorkspace?.namespace !== namespace) {
      json(res, 404, { ok: false, error: 'Agent not found in this Group.' })
      return
    }
    let ok: boolean
    if (body.inactiveOnly === true) {
      const result = await retireInactiveAgent(current, {
        readAgent: (id) => service.getAgentInstanceByIdAsync(id),
        unregister: (id, sessionId, status) => service.unregisterAgentInstanceAsync(id, reason, replacedByAgentId, 'explicit', sessionId, status)
      })
      if (result.kind === 'refused') {
        json(res, 409, { ok: false, error: result.error })
        return
      }
      ok = result.ok
    } else {
      ok = await service.unregisterAgentInstanceAsync(agentId, reason, replacedByAgentId, 'explicit', current.sessionId, current.status)
    }
    if (ok) {
      try {
        await sendChannelPost(channelState.socketPath, {
          topic: 'agents/presence',
          sender: 'codorq',
          message: `${agentId} left`,
          metadata: {
            event: 'agent_unregistered',
            reason,
            ...(replacedByAgentId ? { replacedByAgentId } : {}),
            agentId
          }
        })
      } catch {
        // Best-effort channel bridge; primary unregister path already succeeded.
      }
    }
    json(res, 200, { ok, agentId })
    return
  }

  if (method === 'POST' && url.pathname === '/api/workspaces/agents/update') {
    try {
      const body = await readJsonBody(req)
      const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : ''
      if (!agentId) {
        json(res, 400, { ok: false, error: 'agentId is required.' })
        return
      }
      if (body.roles !== undefined) {
        if (!Array.isArray(body.roles) || body.roles.length === 0) {
          json(res, 400, { ok: false, error: 'Agent must have at least one role.' })
          return
        }
        for (const role of body.roles) {
          if (typeof role !== 'string' || !role.trim()) {
            json(res, 400, { ok: false, error: 'All roles must be non-empty strings.' })
            return
          }
        }
      }
      const model = typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : undefined
      const displayName = typeof body.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim()
        : undefined
      if (body.displayName !== undefined && (!displayName || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(displayName))) {
        json(res, 400, { ok: false, error: 'Use letters, digits and hyphens. Start and end the display name with a letter or digit.' })
        return
      }
      const roles = Array.isArray(body.roles)
        ? Array.from(new Set(body.roles as string[]))
        : undefined
      const bodyMetadata = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
        ? body.metadata as Record<string, unknown>
        : undefined
      if (
        body.prReviewAspects !== undefined ||
        (bodyMetadata && (
          Object.prototype.hasOwnProperty.call(bodyMetadata, 'prReviewAuthorization') ||
          Object.prototype.hasOwnProperty.call(bodyMetadata, 'prReviewAspects')
        ))
      ) {
        json(res, 403, { ok: false, error: 'PR-reviewer authorization requires POST /api/operator/agents/pr-review-authorization with operator authority.' })
        return
      }
      const metadata = { ...bodyMetadata }
      if (displayName) {
        canonicalizeAgentUpdateIdentityMetadata(metadata, { displayName })
        metadata.operatorCallsignLiteral = true
        metadata.cockpitDisplayName = displayName
      }
      const service = await createService(db, config, namespace, eventLogger, { tmuxRunner: options.tmuxRunner })
      const agent = await service.updateAgentInstanceAsync({
        agentId,
        model,
        roles,
        metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
        canonicalizeIdentityLabels: displayName ? false : undefined
      })
      if (displayName) {
        try {
          const binding = await service.getTerminalBinding(agent.id, agent.workspaceId)
          if (binding?.status === 'live') {
            const target = await service.resolveOwnedPaneTitleTargetAsync(binding)
            if (target) {
              const title = binding.paneTitle || formatPaneTitle({ displayName: agent.displayName, roles: agent.roles, model: agent.model })
              setPaneTitleById(target, title, options.tmuxRunner)
            }
          }
        } catch {
          // A lost pane must not turn a committed rename into a failed save.
        }
      }
      json(res, 200, { ok: true, agent })
      return
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message.includes('not found') ? 404 : 400
      json(res, status, { ok: false, error: message })
      return
    }
  }

  if (method === 'GET' && url.pathname === '/api/operator/session') {
    json(res, 200, {
      ok: true,
      configured: operatorAuth.configured,
      authenticated: operatorAuth.verifyRequest(req)
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/operator/session') {
    if (!operatorAuth.configured) {
      json(res, 503, { ok: false, error: 'Operator control is unconfigured. Set CODORQ_OPERATOR_TOKEN_HASH on the Cockpit server.' })
      return
    }
    const body = await readJsonBody(req)
    const token = typeof body.token === 'string' ? body.token : extractOperatorTokenFromRequest(req)
    if (!operatorAuth.verifyToken(token)) {
      json(res, 403, { ok: false, error: 'Invalid operator control token.' })
      return
    }
    const sessionId = operatorAuth.sessions.issueSession()
    res.setHeader(
      'Set-Cookie',
      `${OPERATOR_SESSION_COOKIE}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/`
    )
    json(res, 200, { ok: true, authenticated: true })
    return
  }

  if (method === 'POST' && url.pathname === '/api/operator/session/logout') {
    operatorAuth.sessions.revokeCookieHeader(req.headers.cookie)
    res.setHeader(
      'Set-Cookie',
      `${OPERATOR_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
    )
    json(res, 200, { ok: true, authenticated: false })
    return
  }

  if (method === 'POST' && url.pathname === '/api/operator/agents/pr-review-authorization') {
    if (!operatorAuth.verifyRequest(req)) {
      json(res, 403, {
        ok: false,
        error: 'Verified operator session or isolated operator token is required to set or revoke PR-reviewer authorization.'
      })
      return
    }
    try {
      const body = await readJsonBody(req)
      const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : ''
      if (!agentId) {
        json(res, 400, { ok: false, error: 'agentId is required.' })
        return
      }
      const service = await createService(db, config, namespace, eventLogger)
      const existingAgent = await service.getAgentInstanceByIdAsync(agentId)
      if (!existingAgent) {
        json(res, 404, { ok: false, error: `Agent instance not found: ${agentId}` })
        return
      }
      const aspects = body.aspects
      if (aspects !== null && !Array.isArray(aspects)) {
        json(res, 400, { ok: false, error: 'aspects must be an array of PR-review aspects or null to revoke.' })
        return
      }
      if (Array.isArray(aspects) && aspects.length > 0 && !existingAgent.roles.includes('reviewer')) {
        json(res, 400, { ok: false, error: 'Agent must hold the reviewer role before granting PR-review aspect authorization.' })
        return
      }
      const auth = aspects === null || (Array.isArray(aspects) && aspects.length === 0)
        ? null
        : buildOperatorPrReviewAuthorization({
            workspaceId: existingAgent.workspaceId,
            roles: existingAgent.roles,
            aspects
          })
      if (Array.isArray(aspects) && aspects.length > 0 && !auth) {
        json(res, 400, { ok: false, error: 'At least one non-empty PR-review aspect is required.' })
        return
      }
      let agent: Awaited<ReturnType<typeof service.updateAgentInstanceAsync>>
      let workspace: Awaited<ReturnType<typeof service.getWorkspaceByIdAsync>>
      if (!auth) {
        const revoked = await service.revokePrReviewerAuthorizationAsync(agentId)
        agent = revoked.agent
        workspace = revoked.workspace
      } else {
        agent = await service.updateAgentInstanceAsync({
          agentId,
          metadata: { prReviewAuthorization: auth }
        }, { allowPrReviewAuthorizationWrite: true })
        workspace = await service.getWorkspaceByIdAsync(existingAgent.workspaceId)
      }
      const resolvedAuth = resolveOperatorPrReviewerAuthorization(agent, workspace ?? undefined)
      const effectiveAuthorization = resolvedAuth
        ? { workspaceId: resolvedAuth.workspaceId, aspects: resolvedAuth.aspects, source: resolvedAuth.source }
        : null
      json(res, 200, { ok: true, agent, effectiveAuthorization })
      return
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      json(res, message.includes('not found') ? 404 : 400, { ok: false, error: message })
      return
    }
  }

  if (method === 'GET' && url.pathname === '/api/reviews/findings') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const taskId = url.searchParams.get('taskId') || undefined
    const status = url.searchParams.get('status') || undefined
    const scopeParam = url.searchParams.get('scope')
    const scope = scopeParam === 'raw' ? 'raw' : 'actionable'
    const service = await createService(db, config, namespace, eventLogger)
    const findings = await service.listReviewFindingsAsync(workspaceId, {
      taskId,
      status: status as 'open' | 'accepted' | 'rejected' | 'fixed' | undefined,
      scope
    })
    json(res, 200, { ok: true, namespace, scope, findings })
    return
  }

  if (method === 'POST' && url.pathname === '/api/reviews/findings') {
    const body = await readJsonBody(req)
    const service = await createService(db, config, namespace, eventLogger)
    const finding = await service.createReviewFindingAsync(body)
    json(res, 200, { ok: true, finding })
    return
  }

  if (method === 'POST' && url.pathname === '/api/reviews/findings/update') {
    const body = await readJsonBody(req)
    const service = await createService(db, config, namespace, eventLogger)
    const finding = await service.updateReviewFindingAsync(body)
    json(res, 200, { ok: true, finding })
    return
  }

  if (method === 'GET' && url.pathname === '/api/qa/results') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const taskId = url.searchParams.get('taskId') || undefined
    const limit = clamp(toPositiveInt(url.searchParams.get('limit'), 100), 1, 500)
    const service = await createService(db, config, namespace, eventLogger)
    const results = await service.listQaResultsAsync(workspaceId, { taskId, limit })
    json(res, 200, { ok: true, namespace, results })
    return
  }

  if (method === 'POST' && url.pathname === '/api/qa/results') {
    const body = await readJsonBody(req)
    const service = await createService(db, config, namespace, eventLogger)
    const result = await service.addQaResultAsync(body)
    json(res, 200, { ok: true, result })
    return
  }

  if (method === 'GET' && url.pathname === '/api/tasks/events') {
    const listId = url.searchParams.get('listId') || undefined
    const taskId = url.searchParams.get('taskId') || undefined
    const from = parseEpoch(url.searchParams.get('from'))
    const to = parseEpoch(url.searchParams.get('to'))
    const page = toPositiveInt(url.searchParams.get('page'), 1)
    const pageSize = clamp(toPositiveInt(url.searchParams.get('pageSize'), 50), 1, 500)
    const { rows, truncated } = await readTaskEvents(db.getAdapter(), {
      namespace,
      listId,
      taskId,
      from,
      to
    })
    json(res, 200, {
      ok: true,
      namespace,
      listId,
      taskId,
      truncated,
      ...paginate(rows, page, pageSize)
    })
    return
  }

  if ((method === 'GET' || method === 'POST') && url.pathname.startsWith('/api/agents/')) {
    const service = await createService(db, config, namespace, eventLogger)
    const router = agentActionsRouter(service, { channelSocketPath: channelState.socketPath })
    const originalUrl = req.url || ''
    const normalizedUrl = originalUrl.replace(/^\/api\/agents/, '')
    req.url = normalizedUrl
    try {
      const normalizedRequestUrl = new URL(originalUrl, `http://${req.headers.host || 'localhost'}`)
      ;(req as any).query = Object.fromEntries(normalizedRequestUrl.searchParams.entries())
    } catch {}
    if (method === 'POST') {
      ;(req as any).body = await readJsonBody(req)
    }
    ;(req as any)._parsedUrl = undefined
    router(req as any, res as any, () => {})
    req.url = originalUrl
    return
  }

  if (method === 'GET' && url.pathname === '/api/channels/status') {
    json(res, 200, {
      ok: true,
      socketPath: channelState.socketPath,
      historyDir: channelState.historyDir,
      historySize: channelState.historySize,
      presenceTtlMs: channelState.presenceTtlMs,
      localServerRunning: Boolean(channelState.server),
      socketReachable: await canConnectSocket(channelState.socketPath)
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/channels/start') {
    const body = await readJsonBody(req)
    if (typeof body.socketPath === 'string' && body.socketPath.trim()) {
      channelState.socketPath = body.socketPath.trim()
    }
    if (typeof body.historyDir === 'string' && body.historyDir.trim()) {
      channelState.historyDir = body.historyDir.trim()
    }
    if (Number.isFinite(body.historySize)) {
      channelState.historySize = clamp(Math.floor(Number(body.historySize)), 10, 5000)
    }
    if (Number.isFinite(body.presenceTtlMs)) {
      channelState.presenceTtlMs = clamp(Math.floor(Number(body.presenceTtlMs)), 100, 600_000)
    }
    if (!channelState.server) {
      process.env.CODORQ_CHANNEL_SOCKET = channelState.socketPath
      channelState.server = await startChannelServer({
        socketPath: channelState.socketPath,
        historySize: channelState.historySize,
        presenceTtlMs: channelState.presenceTtlMs,
        persistenceDir: channelState.historyDir,
        activeStatePath: channelSocketStatePath(config.dataDir)
      })
      recordActiveChannelSocket(config.dataDir, channelState.socketPath, 'channel-server')
    }
    json(res, 200, { ok: true, started: true })
    return
  }

  if (method === 'POST' && url.pathname === '/api/channels/stop') {
    if (channelState.server) {
      await channelState.server.close()
      channelState.server = null
    }
    json(res, 200, { ok: true, stopped: true })
    return
  }

  if (method === 'GET' && url.pathname === '/api/channels/history') {
    const topic = url.searchParams.get('topic') || undefined
    const from = parseEpoch(url.searchParams.get('from'))
    const to = parseEpoch(url.searchParams.get('to'))
    const pageSize = clamp(toPositiveInt(url.searchParams.get('pageSize'), 50), 1, 500)
    const maxPage = Math.max(1, Math.floor(CHANNEL_HISTORY_MAX_RETAINED_ROWS / pageSize))
    const page = Math.min(toPositiveInt(url.searchParams.get('page'), 1), maxPage)
    const scan = await collectNewestChannelMessages(channelState.historyDir, { topic, from, to }, page * pageSize)
    noteChannelReadPressure(runtimeLogger, '/api/channels/history', scan.diagnostics)
    const totalPages = scan.total === 0 ? 0 : Math.ceil(scan.total / pageSize)
    const safePage = totalPages === 0 ? 1 : clamp(page, 1, totalPages)
    const start = (safePage - 1) * pageSize
    const items = safePage === page
      ? scan.rows.slice(start, start + pageSize)
      : scan.rows.slice(start, start + pageSize)
    json(res, 200, {
      ok: true,
      topic: topic || null,
      topics: scan.topics,
      page: safePage,
      pageSize,
      maxPage,
      total: scan.total,
      totalPages,
      items
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/channels/topics') {
    const from = parseEpoch(url.searchParams.get('from'))
    const to = parseEpoch(url.searchParams.get('to'))
    const filterWorkspaceId = url.searchParams.get('workspaceId') || undefined
    const topicScan = await summarizeChannelTopicsStreaming(channelState.historyDir, { from, to })
    noteChannelReadPressure(runtimeLogger, '/api/channels/topics', topicScan.diagnostics)
    const allTopics = topicScan.summaries
    const topics = filterWorkspaceId
      ? allTopics.filter((t) =>
        isWorkspaceTopic(t.topic) && t.topic.startsWith(`workspace/${filterWorkspaceId}/`)
          || isGlobalTopic(t.topic))
      : allTopics
    json(res, 200, {
      ok: true,
      topics,
      globalTopics: GLOBAL_TOPICS as unknown as string[]
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/channels/post') {
    const body = await readJsonBody(req)
    const topic = typeof body.topic === 'string' ? body.topic.trim() : ''
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!topic || !message) {
      json(res, 400, { ok: false, error: 'topic and message are required.' })
      return
    }
    const senderWorkspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : undefined
    const channelPostService = await createService(db, config, namespace, eventLogger)
    const resolution = await resolveChannelPost(topic, senderWorkspaceId, {
      workspaceExists: async (workspaceId) => Boolean(await channelPostService.getWorkspaceByIdAsync(workspaceId)),
      resolveAgent: async (workspaceId, agentId) => {
        const agent = await channelPostService.getAgentInstanceByIdAsync(agentId)
        if (!agent || agent.workspaceId !== workspaceId || agent.status === 'expired') return null
        return { displayName: agent.displayName, isLive: agent.isLive }
      }
    })
    if (!resolution.valid) {
      json(res, 400, { ok: false, error: resolution.reason })
      return
    }
    const sender = typeof body.sender === 'string' && body.sender.trim()
      ? body.sender.trim()
      : 'Operator'
    const audience = Array.isArray(body.audience) ? body.audience : undefined
    // Attention ranking reads metadata.type, never the message body, so an operator instruction
    // has to say so here or it ranks below a machine notice that does (task 0f418f6d).
    const isInstruction = body.type === 'instruction'
    const ack = await sendChannelPost(channelState.socketPath, {
      topic,
      sender,
      message,
      metadata: {
        source: 'web-operator',
        ...(isInstruction ? { type: 'instruction' } : {}),
        ...(audience ? { audience } : {})
      }
    })
    liveEventBus.publish({
      type: 'channel.posted',
      workspaceId: resolution.canonicalWorkspaceId || senderWorkspaceId || inferWorkspaceIdFromTopic(topic),
      payload: { topic, sender, message, audience: audience || null }
    })
    json(res, 200, {
      ok: true,
      messageId: ack.messageId,
      persisted: true,
      workspaceId: resolution.canonicalWorkspaceId ?? null,
      target: resolution.target ?? { type: 'broadcast' },
      acknowledgedByRecipient: false
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/memory/search') {
    const query = (url.searchParams.get('query') || '').trim()
    const scopeRaw = url.searchParams.get('scope')
    const scope = scopeRaw && (MEMORY_SCOPES as readonly string[]).includes(scopeRaw)
      ? (scopeRaw as MemoryScope)
      : undefined
    const memoryType = (url.searchParams.get('memoryType') || '').trim() || undefined
    const topic = (url.searchParams.get('topic') || '').trim() || undefined
    const agentRaw = url.searchParams.get('agent')
    const agent = agentRaw ? normalizeAllowedAgent(agentRaw) : null
    const days = toOptionalPositiveInt(url.searchParams.get('days'))
    const limit = clamp(toPositiveInt(url.searchParams.get('limit'), 25), 1, 100)
    const workspaceId = (url.searchParams.get('workspaceId') || '').trim() || undefined
    const searchLimit = workspaceId ? Math.max(limit * 4, 100) : limit

    if (!query) {
      json(res, 200, { ok: true, namespace, results: [] })
      return
    }

    const service = await createService(db, config, namespace, eventLogger)
    const results = await service.searchMemory(query, {
      namespace,
      scope,
      memoryType,
      topic,
      agent: agent || undefined,
      days,
      limit: searchLimit,
      includeArchived: true
    })

    if (workspaceId) {
      const workspace = await service.getWorkspaceByIdAsync(workspaceId)
      if (!workspace) {
        json(res, 404, { ok: false, error: `Workspace not found: ${workspaceId}` })
        return
      }
      const workspacePaths = workspaceMemoryPaths(workspace)
      json(res, 200, {
        ok: true,
        namespace,
        workspaceId,
        workspacePaths,
        results: annotateWorkspaceMemorySearchResults(results, workspaceId, workspacePaths, limit)
      })
      return
    }

    json(res, 200, { ok: true, namespace, results })
    return
  }

  if (method === 'GET' && url.pathname === '/api/memory/tree') {
    const workspaceId = (url.searchParams.get('workspaceId') || '').trim() || undefined
    const memoryNamespace = (url.searchParams.get('memoryNamespace') || url.searchParams.get('scope') || '').trim() || undefined
    const category = (url.searchParams.get('category') || '').trim() || undefined
    const service = await createService(db, config, namespace, eventLogger)
    const tree = await service.getMemoryTree({
      workspaceId,
      namespace: memoryNamespace,
      category
    })
    json(res, 200, { ok: true, namespace, ...tree })
    return
  }

  if (method === 'GET' && url.pathname === '/api/memory/records') {
    const workspaceId = (url.searchParams.get('workspaceId') || '').trim() || undefined
    const memoryNamespace = (url.searchParams.get('memoryNamespace') || url.searchParams.get('scope') || '').trim() || undefined
    const category = (url.searchParams.get('category') || '').trim() || undefined
    const cursor = (url.searchParams.get('cursor') || '').trim() || undefined
    const limit = clamp(toPositiveInt(url.searchParams.get('limit'), 50), 1, 200)
    const service = await createService(db, config, namespace, eventLogger)
    const records = await service.listMemoryRecords({
      workspaceId,
      namespace: memoryNamespace,
      category,
      limit,
      cursor
    })
    json(res, 200, { ok: true, namespace, ...records })
    return
  }

  if (method === 'GET' && url.pathname === '/api/memory/options') {
    const options = await readMemorySearchOptions(db.getAdapter(), config.events.dir, namespace)
    json(res, 200, {
      ok: true,
      namespace,
      ...options
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/memory/logs') {
    const page = toPositiveInt(url.searchParams.get('page'), 1)
    const pageSize = clamp(toPositiveInt(url.searchParams.get('pageSize'), 100), 1, 1000)
    const from = parseEpoch(url.searchParams.get('from'))
    const to = parseEpoch(url.searchParams.get('to'))
    const action = url.searchParams.get('action') || undefined
    const entity = url.searchParams.get('entity') || undefined
    const rows = readMemoryEvents(config.events.dir, {
      namespace,
      from,
      to,
      action,
      entity
    })
    json(res, 200, {
      ok: true,
      namespace,
      summary: summarizeMemoryEvents(rows),
      ...paginate(rows, page, pageSize)
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/memory/stats') {
    const service = await createService(db, config, namespace, eventLogger)
    const stats = await service.getMemoryStatsAsync()
    json(res, 200, { ok: true, stats })
    return
  }

  if (method === 'GET' && url.pathname === '/api/memory/recent-lessons') {
    const limit = toPositiveInt(url.searchParams.get('limit'), 10)
    const service = await createService(db, config, namespace, eventLogger)
    const lessons = await service.listRecentLessonsAsync(limit)
    json(res, 200, { ok: true, lessons })
    return
  }

  // Admin endpoints
  if (method === 'GET' && url.pathname === '/api/admin/diagnostics') {
    const service = await createService(db, config, namespace, eventLogger)
    const bundle = await buildDiagnosticsBundle(service, config, {
      workspace: url.searchParams.get('workspace') || undefined,
      source: url.searchParams.get('source') || undefined,
      severity: (url.searchParams.get('severity') as any) || undefined,
      since: url.searchParams.get('since') || undefined,
      includeRaw: url.searchParams.get('raw') === '1'
    })
    if (url.searchParams.get('format') === 'markdown') {
      const sectionsParam = url.searchParams.get('sections')
      const includedSections = sectionsParam ? new Set(sectionsParam.split(',').map(s => s.trim()).filter(Boolean)) : undefined
      const markdown = renderDiagnosticsMarkdown(bundle, includedSections)
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8')
      res.writeHead(200)
      res.end(markdown)
      return
    }
    json(res, 200, { ok: true, bundle })
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/diagnostics/export-bundle') {
    const service = await createService(db, config, namespace, eventLogger)
    const body = await readJsonBody(req)
    const bundle = await buildDiagnosticsBundle(service, config, {
      workspace: typeof body.workspace === 'string' ? body.workspace : undefined,
      source: typeof body.source === 'string' ? body.source : undefined,
      severity: typeof body.severity === 'string' ? body.severity as any : undefined,
      since: typeof body.since === 'string' ? body.since : undefined,
      includeRaw: body.raw === true
    })
    const outDir = join(config.dataDir, 'diagnostics')
    const paths = writeDiagnosticsBundle(bundle, outDir)
    json(res, 200, { ok: true, paths, incidentCount: bundle.incidents.length })
    return
  }

  if (method === 'GET' && url.pathname === '/api/admin/workspaces') {
    const service = await createService(db, config, namespace, eventLogger)
    const workspaces = await service.listWorkspacesAsync({ includeArchived: true })
    json(res, 200, { ok: true, workspaces })
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/workspaces/archive') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const workspace = await service.archiveWorkspaceAsync(workspaceId)
      json(res, 200, { ok: true, workspace })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/workspaces/restore') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const workspace = await service.restoreWorkspaceAsync(workspaceId)
      json(res, 200, { ok: true, workspace })
    } catch (error) {
      json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (method === 'GET' && url.pathname === '/api/admin/config') {
    json(res, 200, {
      ok: true,
      config: {
        namespace,
        dbEngine: db.getEngine(),
        loggingDir: config.logging.dir,
        eventsDir: config.events.dir,
        skillsDir: join(dirname(dirname(fileURLToPath(import.meta.url))), 'templates', 'skills'),
        agentNamePool: readAgentNamePool(config.dataDir),
        conversationCapture: { ...readConversationCaptureSetting(config.dataDir), applyMode: 'next-response' },
        agentHeartbeatTtlMs: config.agentHeartbeatTtlMs,
        agentHeartbeatTtlMinutes: config.agentHeartbeatTtlMs / 60_000,
        agentHeartbeatTtlEnvVar: AGENT_HEARTBEAT_TTL_ENV,
        agentHeartbeatTtlSource: runtimeConfigOverrides.has(config)
          ? 'runtime'
          : (process.env[AGENT_HEARTBEAT_TTL_ENV] ? 'env' : 'default'),
        agentHeartbeatTtlMinMinutes: MIN_AGENT_HEARTBEAT_TTL_MS / 60_000,
        agentHeartbeatTtlMaxMinutes: MAX_AGENT_HEARTBEAT_TTL_MS / 60_000,
        agentHeartbeatTtlApplyMode: 'immediate-runtime',
        jiraInProgressSync: {
          enabled: config.jiraInProgressSyncEnabled,
          envVar: JIRA_IN_PROGRESS_SYNC_ENV_VAR,
          source: runtimeConfigOverrides.has(config)
            ? 'runtime'
            : (process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR] ? 'env' : 'default'),
          applyMode: 'immediate-runtime'
        },
        operatorNotifications: {
          uiImmediate: true,
          pushEnabled: (process.env.CODORQ_NOTIFY_SLACK_ENABLED || 'false').toLowerCase() === 'true',
          slackConfigured: Boolean(process.env.CODORQ_NOTIFY_SLACK_WEBHOOK_URL),
          slackChannel: process.env.CODORQ_NOTIFY_SLACK_CHANNEL || '',
          dryRun: (process.env.CODORQ_NOTIFY_SLACK_DRY_RUN || 'false').toLowerCase() === 'true',
          delayMs: parseNotifyHumanActionDelayMs(process.env.CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS),
          delayEnvVar: 'CODORQ_NOTIFY_HUMAN_ACTION_DELAY_MS',
          defaultDelayMs: 60_000,
          cooldownMs: parseNotifyThrottleMs(process.env.CODORQ_NOTIFY_THROTTLE_MS),
          disabledByDefault: true
        }
      }
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/config') {
    const body = await readJsonBody(req)

    // Every supported field is validated on its own and only applied once all of them are valid, so
    // a combined request can neither silently drop a setting nor half-apply one (finding c20f5dd6).
    const responseConfig: Record<string, unknown> = {}
    const messages: string[] = []
    const auditEntries: Array<{ entityId: string; metadata: Record<string, unknown> }> = []
    const pending: Array<() => void> = []

    let agentNames: string[] | undefined
    if (body.agentNames !== undefined) {
      try {
        agentNames = validateAgentNames(body.agentNames)
      } catch (error) {
        json(res, 400, { ok: false, error: error instanceof Error ? error.message : 'Invalid agent names.' })
        return
      }
    }

    if (body.agentHeartbeatTtlMinutes !== undefined) {
      const rawMinutes = body.agentHeartbeatTtlMinutes
      const minutes = typeof rawMinutes === 'number'
        ? rawMinutes
        : (typeof rawMinutes === 'string' && rawMinutes.trim() ? Number(rawMinutes) : NaN)
      if (!Number.isFinite(minutes)) {
        json(res, 400, { ok: false, error: 'agentHeartbeatTtlMinutes must be a number.' })
        return
      }
      const requestedMs = Math.round(minutes * 60_000)
      const ttlMs = normalizeAgentHeartbeatTtlMs(requestedMs)
      const minMinutes = MIN_AGENT_HEARTBEAT_TTL_MS / 60_000
      const maxMinutes = MAX_AGENT_HEARTBEAT_TTL_MS / 60_000
      if (ttlMs !== requestedMs) {
        json(res, 400, {
          ok: false,
          error: `Agent heartbeat TTL must be between ${minMinutes} and ${maxMinutes} minutes.`
        })
        return
      }
      pending.push(() => {
        config.agentHeartbeatTtlMs = ttlMs
        options.applyRuntimeConfigChange?.({ agentHeartbeatTtlMs: ttlMs })
      })
      Object.assign(responseConfig, {
        agentHeartbeatTtlMs: ttlMs,
        agentHeartbeatTtlMinutes: ttlMs / 60_000,
        agentHeartbeatTtlEnvVar: AGENT_HEARTBEAT_TTL_ENV,
        agentHeartbeatTtlSource: 'runtime',
        agentHeartbeatTtlApplyMode: 'immediate-runtime'
      })
      messages.push(`Set ${AGENT_HEARTBEAT_TTL_ENV}=${ttlMs} before restart to persist it.`)
      auditEntries.push({
        entityId: AGENT_HEARTBEAT_TTL_ENV,
        metadata: {
          agentHeartbeatTtlMs: ttlMs,
          agentHeartbeatTtlMinutes: ttlMs / 60_000,
          applyMode: 'immediate-runtime',
          persistenceEnvVar: AGENT_HEARTBEAT_TTL_ENV
        }
      })
    }

    if (body.jiraInProgressSyncEnabled !== undefined) {
      if (typeof body.jiraInProgressSyncEnabled !== 'boolean') {
        json(res, 400, { ok: false, error: 'jiraInProgressSyncEnabled must be a boolean.' })
        return
      }
      const enabled = body.jiraInProgressSyncEnabled
      pending.push(() => {
        config.jiraInProgressSyncEnabled = enabled
        // The MCP runtime owns a different service instance in the `up` topology, so the toggle has
        // to reach it explicitly or an operator sees enabled:true while agent transitions still
        // write nothing (finding b0fc035a).
        options.applyRuntimeConfigChange?.({ jiraInProgressSyncEnabled: enabled })
      })
      Object.assign(responseConfig, {
        jiraInProgressSync: {
          enabled,
          envVar: JIRA_IN_PROGRESS_SYNC_ENV_VAR,
          source: 'runtime',
          applyMode: 'immediate-runtime'
        }
      })
      messages.push(`Set ${JIRA_IN_PROGRESS_SYNC_ENV_VAR}=${enabled} before restart to persist it.`)
      auditEntries.push({
        entityId: JIRA_IN_PROGRESS_SYNC_ENV_VAR,
        metadata: {
          jiraInProgressSyncEnabled: enabled,
          applyMode: 'immediate-runtime',
          persistenceEnvVar: JIRA_IN_PROGRESS_SYNC_ENV_VAR
        }
      })
    }

    // Capture is an operator decision for every agent in every workspace, so it needs the operator
    // header, unlike the other fields here. It is a second settings file, and two files cannot be
    // replaced in one atomic step, so a request that also saves agent names is refused before
    // anything is written.
    let conversationCaptureEnabled: boolean | undefined
    if (body.conversationCaptureEnabled !== undefined) {
      const hasOperatorHeader = req.headers['x-operator-authority'] === 'true' || req.headers['x-codorq-operator'] === 'true'
      if (!hasOperatorHeader) {
        json(res, 403, { ok: false, error: 'Changing conversation capture requires operator authority. No settings were applied.' })
        return
      }
      if (typeof body.conversationCaptureEnabled !== 'boolean') {
        json(res, 400, { ok: false, error: 'conversationCaptureEnabled must be a boolean.' })
        return
      }
      if (agentNames) {
        json(res, 400, { ok: false, error: 'Save conversation capture and agent names separately. No settings were applied.' })
        return
      }
      conversationCaptureEnabled = body.conversationCaptureEnabled
    }

    if (pending.length === 0 && !agentNames && conversationCaptureEnabled === undefined) {
      json(res, 400, { ok: false, error: 'agentHeartbeatTtlMinutes must be a number.' })
      return
    }

    if (conversationCaptureEnabled !== undefined) {
      try {
        responseConfig.conversationCapture = { ...saveConversationCaptureSetting(config.dataDir, conversationCaptureEnabled), applyMode: 'next-response' }
      } catch {
        json(res, 500, { ok: false, error: 'The conversation capture setting could not be saved. Check write access to the Codorq data directory. No settings were applied.' })
        return
      }
      messages.push(conversationCaptureEnabled
        ? 'Conversation capture is on for every agent in every workspace from the next response. Each transcript continues from where it was last read, so conversation from while it was off may still appear, subject to retention. No restart is needed.'
        : 'Conversation capture is off for every agent in every workspace from the next response. Stored history is kept. No restart is needed.')
      auditEntries.push({ entityId: 'conversationCapture', metadata: { enabled: conversationCaptureEnabled, applyMode: 'next-response', persisted: true } })
    }

    if (agentNames) {
      try {
        responseConfig.agentNamePool = saveAgentNamePool(config.dataDir, agentNames)
      } catch {
        json(res, 500, { ok: false, error: 'Agent names could not be saved. Check write access to the Codorq data directory. No settings were applied.' })
        return
      }
      messages.push('Agent names saved for this installation. The next new automatic agent uses the updated pool; existing names and resumed agents keep their names. No restart is needed.')
      auditEntries.push({ entityId: 'agentNames', metadata: { agentNames, applyMode: 'new-automatic-agent', persisted: true } })
    }
    for (const apply of pending) apply()
    if (pending.length > 0) runtimeConfigOverrides.add(config)
    for (const entry of auditEntries) {
      eventLogger?.log({ namespace, action: 'update', entity: 'admin_config', entityId: entry.entityId, metadata: entry.metadata })
    }

    json(res, 200, {
      ok: true,
      config: {
        ...responseConfig,
        message: pending.length > 0 || agentNames ? `Applied immediately for this web runtime. ${messages.join(' ')}` : messages.join(' ')
      }
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/context-lifecycle') {
    const workspaceId = url.searchParams.get('workspaceId')?.trim()
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const cycles = await service.listContextLifecycleCyclesAsync(workspaceId)
    // The operator reads callsigns, not instance ids; an agent that has since gone keeps its id.
    const displayNames = new Map<string, string | undefined>()
    for (const cycle of cycles) {
      if (!displayNames.has(cycle.agentId)) {
        displayNames.set(cycle.agentId, (await service.getAgentInstanceByIdAsync(cycle.agentId))?.displayName || undefined)
      }
    }
    json(res, 200, {
      ok: true,
      workspaceId,
      cycles: cycles.map((cycle) => ({ ...cycle, agentDisplayName: displayNames.get(cycle.agentId), displayName: displayNames.get(cycle.agentId) }))
    })
    return
  }

  if (method === 'POST' && url.pathname === '/api/context-lifecycle/resolve') {
    // Operator authority is the header, exactly as for agent-family policy; a body actorAgentId is
    // never authority, so an actorless or agent-claimed request cannot mutate a cycle through here
    // (findings 5035ecb1, 445c04c9).
    const hasOperatorHeader = req.headers['x-operator-authority'] === 'true' || req.headers['x-codorq-operator'] === 'true'
    if (!hasOperatorHeader) {
      json(res, 403, { ok: false, error: 'Operator authority is required to resolve a context lifecycle cycle.' })
      return
    }
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    const cycleId = typeof body.cycleId === 'string' ? body.cycleId.trim() : ''
    const resolution = body.resolution === 'retry' || body.resolution === 'retire' || body.resolution === 'complete' ? body.resolution : null
    if (!workspaceId || !cycleId || !resolution) {
      json(res, 400, { ok: false, error: 'workspaceId, cycleId and resolution (retry, retire or complete) are required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const cycle = await service.resolveContextLifecycleCycleAsync({ workspaceId, cycleId, resolution, route: 'operator' })
      json(res, 200, { ok: true, cycle })
    } catch (error) {
      json(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  if (url.pathname === '/api/admin/workspaces/context-policy/bulk' && (method === 'GET' || method === 'POST')) {
    // The local operator convention is additional request intent, not human authentication.
    if (method === 'POST' && req.headers['x-operator-authority'] !== 'true' && req.headers['x-codorq-operator'] !== 'true') {
      json(res, 403, { ok: false, error: 'An explicit local operator authority header is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const result = method === 'GET'
        ? await service.getBulkWorkspaceContextPolicyAsync()
        : await service.applyBulkWorkspaceContextPolicyAsync(await readJsonBody(req))
      // Partial outcomes stay in a successful transport body; the operator must see every row.
      json(res, 200, { ok: true, ...result })
    } catch (error) {
      if (error instanceof BulkContextPolicyRequestError) {
        json(res, error.status, { ok: false, error: error.message })
        return
      }
      throw error
    }
    return
  }

  if (method === 'GET' && url.pathname === '/api/admin/workspaces/context-policy') {
    const workspaceId = url.searchParams.get('workspaceId') || ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'Missing workspaceId.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const view = await service.getWorkspaceContextPolicyAsync(workspaceId)
    if (!view) {
      json(res, 404, { ok: false, error: `Workspace not found: ${workspaceId}` })
      return
    }
    json(res, 200, { ok: true, namespace, ...view })
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/workspaces/context-policy') {
    const body = await readJsonBody(req)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
    if (!workspaceId) {
      json(res, 400, { ok: false, error: 'workspaceId is required.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    try {
      const view = await service.updateWorkspaceContextPolicyAsync(workspaceId, body.policy)
      json(res, 200, { ok: true, namespace, ...view })
    } catch (error) {
      if (error instanceof ContextPolicyValidationError) {
        json(res, 400, { ok: false, error: error.message, errors: error.errors })
        return
      }
      throw error
    }
    return
  }

  if (method === 'GET' && url.pathname === '/api/admin/workspaces/impact') {
   const workspaceId = url.searchParams.get('workspaceId') || ''
   if (!workspaceId) {
     json(res, 400, { ok: false, error: 'workspaceId is required.' })
     return
   }
   const service = await createService(db, config, namespace, eventLogger)
   const impact = await service.workspaceImpactSummaryAsync(workspaceId)
   json(res, 200, { ok: true, workspaceId, impact })
   return
  }
  if (method === 'GET' && url.pathname === '/api/admin/skills') {
    const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
    const repoSkillsDir = join(rootDir, 'templates', 'skills')
    let skills: string[] = []
    if (existsSync(repoSkillsDir)) {
      skills = readdirSync(repoSkillsDir).filter((name) =>
        statSync(join(repoSkillsDir, name)).isDirectory() &&
        existsSync(join(repoSkillsDir, name, 'SKILL.md'))
      )
    }
    json(res, 200, { ok: true, skills })
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/skills/install') {
    const body = await readJsonBody(req)
    const { skillName, families, force, dryRun } = body
    if (!skillName || typeof skillName !== 'string') {
      json(res, 400, { ok: false, error: 'skillName is required.' })
      return
    }
    if (!Array.isArray(families) || families.length === 0) {
      json(res, 400, { ok: false, error: 'families array is required.' })
      return
    }

    const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
    const repoSkillsDir = join(rootDir, 'templates', 'skills')
    const sourceDir = join(repoSkillsDir, skillName)
    if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
      json(res, 404, { ok: false, error: `Skill directory not found: ${skillName}` })
      return
    }

    const reports: Array<{ family: string; status: string; error?: string }> = []
    for (const family of families) {
      if (!isSkillFamily(family)) {
        reports.push({ family, status: 'error', error: 'Invalid family' })
        continue
      }
      const targetBase = FAMILY_SKILL_DIRS[family]
      const targetDir = join(targetBase, skillName)
      if (existsSync(targetDir) && !force) {
        reports.push({ family, status: 'error', error: 'Already exists (use force to overwrite)' })
        continue
      }
      if (dryRun) {
        reports.push({ family, status: 'dry-run' })
        continue
      }
      try {
        mkdirSync(targetBase, { recursive: true })
        cpSync(sourceDir, targetDir, { recursive: true, force: true })
        reports.push({ family, status: 'success' })
      } catch (err) {
        reports.push({ family, status: 'error', error: String(err) })
      }
    }

    eventLogger?.log({
      namespace,
      action: 'install',
      entity: 'admin_action',
      entityId: `skill:${skillName}`,
      metadata: { skillName, families, reports, dryRun, force }
    })

    json(res, 200, { ok: true, skillName, reports })
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/skills/uninstall') {
    const body = await readJsonBody(req)
    const { skillName, families, dryRun } = body
    if (!skillName || typeof skillName !== 'string') {
      json(res, 400, { ok: false, error: 'skillName is required.' })
      return
    }
    if (!Array.isArray(families) || families.length === 0) {
      json(res, 400, { ok: false, error: 'families array is required.' })
      return
    }

    const protectedSkills = ['codorq', 'codorq-mcp', 'codorq-codex', 'codorq-claude', 'codorq-antigravity']
    const isProtected = protectedSkills.includes(skillName)

    const reports: Array<{ family: string; status: string; error?: string }> = []
    for (const family of families) {
      if (!isSkillFamily(family)) {
        reports.push({ family, status: 'error', error: 'Invalid family' })
        continue
      }
      const targetBase = FAMILY_SKILL_DIRS[family]
      const targetDir = join(targetBase, skillName)
      if (!existsSync(targetDir)) {
        reports.push({ family, status: 'not-installed' })
        continue
      }
      if (dryRun) {
        reports.push({ family, status: 'dry-run' })
        continue
      }
      try {
        rmSync(targetDir, { recursive: true, force: true })
        reports.push({ family, status: 'success' })
      } catch (err) {
        reports.push({ family, status: 'error', error: String(err) })
      }
    }

    eventLogger?.log({
      namespace,
      action: 'uninstall',
      entity: 'admin_action',
      entityId: `skill:${skillName}`,
      metadata: { skillName, families, reports, dryRun, isProtected }
    })

    json(res, 200, { ok: true, skillName, reports })
    return
  }

  if (method === 'GET' && url.pathname === '/api/admin/agent-capabilities') {
    const service = await createService(db, config, namespace, eventLogger)
    const capabilities = await service.listCapabilityMatrixAsync()
    json(res, 200, { ok: true, capabilities })
    return
  }

  if (method === 'POST' && url.pathname === '/api/admin/agent-capabilities') {
    const body = await readJsonBody(req)
    const { family, model, capabilityTier, notes, status } = body
    if (!family || typeof family !== 'string') {
      json(res, 400, { ok: false, error: 'family is required.' })
      return
    }
    if (!model || typeof model !== 'string') {
      json(res, 400, { ok: false, error: 'model is required.' })
      return
    }
    if (typeof capabilityTier !== 'number' || capabilityTier < 1 || capabilityTier > 6) {
      json(res, 400, { ok: false, error: 'capabilityTier must be a number between 1 and 6.' })
      return
    }
    if (status !== undefined && status !== 'active' && status !== 'retired') {
      json(res, 400, { ok: false, error: 'status must be active or retired.' })
      return
    }
    const service = await createService(db, config, namespace, eventLogger)
    const capability = await service.upsertCapabilityEntryAsync({
      family,
      model,
      capabilityTier,
      notes: typeof notes === 'string' ? notes : undefined,
      status: status as 'active' | 'retired' | undefined
    })
    json(res, 200, { ok: true, capability })
    return
  }

  if (method === 'GET' && url.pathname === '/api/runtime/logs') {
    const page = toPositiveInt(url.searchParams.get('page'), 1)
    const pageSize = clamp(toPositiveInt(url.searchParams.get('pageSize'), 100), 1, 500)
    const query = (url.searchParams.get('q') || '').trim()
    const level = (url.searchParams.get('level') || '').trim().toLowerCase()
    const component = (url.searchParams.get('component') || '').trim()
    const limitRaw = url.searchParams.get('limit')
    const limit = limitRaw !== null ? clamp(toPositiveInt(limitRaw, 0), 0, 1000) : undefined
    const { rows, scannedAll } = readRuntimeLogs(config.logging.dir, {
      namespace,
      q: query,
      level: level || undefined,
      component: component || undefined,
      limit
    })
    json(res, 200, {
      ok: true,
      namespace,
      query,
      level: level || null,
      component: component || null,
      truncated: !scannedAll,
      ...paginate(rows, page, pageSize)
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/live') {
    const from = Date.now() - 60 * 60 * 1000
    const to = Date.now()
    const topic = url.searchParams.get('topic') || undefined
    const rawFilter = (url.searchParams.get('q') || url.searchParams.get('filter') || '').trim()
    const filter = rawFilter.toLowerCase()
    const { rows: tasks } = await readTaskEvents(db.getAdapter(), { namespace, from, to, limit: 80 })
    const memory = readMemoryEvents(config.events.dir, { namespace, from, to }).slice(0, 80)
    const channelScan = await collectNewestChannelMessages(channelState.historyDir, { topic, from, to }, 80)
    noteChannelReadPressure(runtimeLogger, '/api/live', channelScan.diagnostics)
    const channels = channelScan.rows
    const taskTitlesById = await readTaskTitles(
      db.getAdapter(),
      [...new Set(tasks.map((item) => String(item.taskId || '')).filter(Boolean))]
    )
    const timeline = [
      ...tasks.map((item) => {
        const title = taskTitlesById.get(String(item.taskId || ''))
        return {
          source: 'task',
          timestamp: String(item.createdAt),
          payload: title && typeof item.taskTitle !== 'string' ? { ...item, taskTitle: title } : item
        }
      }),
      ...memory.map((item) => ({ source: 'memory', timestamp: item.timestamp, payload: item })),
      ...channels.map((item) => ({ source: 'channel', timestamp: item.timestamp, payload: item }))
    ]
      .filter((item) => {
        if (!filter) return true
        if (item.source.includes(filter)) return true
        const text = JSON.stringify(item.payload).toLowerCase()
        return text.includes(filter)
      })
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, 200)

    json(res, 200, {
      ok: true,
      namespace,
      filter: rawFilter,
      timeline
    })
    return
  }

  json(res, 404, { ok: false, error: 'Not found' })
}

async function serveFrontend(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  distDir: string
): Promise<void> {
  const pathname = url.pathname
  if (pathname === '/favicon.ico' && (req.method === 'GET' || req.method === 'HEAD')) {
    redirect(res, '/app/favicon.svg')
    return
  }
  if (!pathname.startsWith('/app')) {
    json(res, 404, { ok: false, error: 'Not found' })
    return
  }

  if (!existsSync(join(distDir, 'index.html'))) {
    text(
      res,
      500,
      'Frontend is not built. Run: npm run web:build, then start: npm run dev -- web'
    )
    return
  }

  const relativePath = pathname === '/app' || pathname === '/app/'
    ? 'index.html'
    : pathname.replace('/app/', '')

  const safePath = normalize(join(distDir, relativePath))
  if (!safePath.startsWith(normalize(distDir))) {
    json(res, 403, { ok: false, error: 'Invalid path' })
    return
  }

  if (existsSync(safePath) && statSync(safePath).isFile()) {
    const contentType = detectContentType(safePath)
    res.statusCode = 200
    res.setHeader('Content-Type', contentType)
    res.end(readFileSync(safePath))
    return
  }

  const indexPath = join(distDir, 'index.html')
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end(readFileSync(indexPath))
}

async function createWebService(
  memDb: MemoryDb,
  config: ReturnType<typeof loadConfig>,
  namespace: string,
  eventLogger: ReturnType<typeof createMemoryEventLogger> | undefined,
  options: { startIdleWakeTimer?: boolean; startupSweeps?: boolean; tmuxRunner?: TmuxRunner; lifetime?: ServiceLifetime; lifetimeOwner?: boolean } = {}
): Promise<MemoryService> {
  const runtimeLogger = config.logging.enabled
    ? createRuntimeLogger({
        dir: config.logging.dir,
        namespace,
        console: config.logging.console,
        minLevel: config.logging.minLevel,
        consoleMinLevel: config.logging.consoleMinLevel
      })
    : undefined
  const service = new MemoryService(memDb, {
    lifetime: options.lifetime,
    lifetimeOwner: options.lifetimeOwner,
    redactSensitive: config.redactSensitive,
    dataDir: config.dataDir,
    namespace,
    policy: config.policy,
    sensitivity: config.sensitivity,
    semantic: config.semantic,
    jiraInProgressSyncEnabled: config.jiraInProgressSyncEnabled,
    ...schedulerServiceOptions(config),
    backgroundTimersDisabled: options.startIdleWakeTimer !== true,
    // Only the server's long-lived service runs the startup sweeps; a service built for one
    // request must not write, or concurrent GETs deadlock on the rows they sweep (task d8d2d4e4).
    startupSweepsDisabled: options.startupSweeps !== true,
    wakeIdleIntervalMs: options.startIdleWakeTimer === true ? config.scheduler.idleWakeIntervalMs : 0,
    eventLogger,
    runtimeLogger,
    tmuxRunner: options.tmuxRunner
  })
  await service.init()
  return service
}

async function discoverNamespaces(
  adapter: StorageAdapter,
  config: ReturnType<typeof loadConfig>
): Promise<string[]> {
  const out = new Set<string>([config.namespace])
  const rows = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query<{ metadataJson: string | null }>(
        `
        SELECT metadata_json AS "metadataJson" FROM sessions
        UNION ALL
        SELECT metadata_json AS "metadataJson" FROM task_lists
        UNION ALL
        SELECT metadata_json AS "metadataJson" FROM tasks
        `
      )).rows
    : adapter.requireSqlite()
        .prepare(
          `
          SELECT metadata_json as metadataJson FROM sessions
          UNION ALL
          SELECT metadata_json as metadataJson FROM task_lists
          UNION ALL
          SELECT metadata_json as metadataJson FROM tasks
          `
        )
        .all() as Array<{ metadataJson: string | null }>

  for (const row of rows) {
    const meta = parseJsonObject(row.metadataJson)
    const namespace = readNamespace(meta)
    if (namespace) out.add(namespace)
  }
  return Array.from(out).sort()
}

async function readTaskLists(
  adapter: StorageAdapter,
  namespace: string
): Promise<Array<Record<string, unknown>>> {
  const rows = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query<TaskListRow>(
        `
        SELECT
          l.id AS id,
          l.title AS title,
          l.agent AS agent,
          l.project_path AS "projectPath",
          l.tags AS tags,
          l.created_at AS "createdAt",
          l.updated_at AS "updatedAt",
          l.metadata_json AS "metadataJson",
          COUNT(t.id)::int AS "totalTasks",
          SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END)::int AS "doneTasks",
          SUM(CASE WHEN t.status = 'in_progress' THEN 1 ELSE 0 END)::int AS "inProgressTasks",
          SUM(CASE WHEN t.status = 'blocked' THEN 1 ELSE 0 END)::int AS "blockedTasks"
        FROM task_lists l
        LEFT JOIN tasks t ON t.list_id = l.id
        GROUP BY l.id
        ORDER BY l.updated_at DESC
        `
      )).rows
    : adapter.requireSqlite()
        .prepare(
          `
          SELECT
            l.id as id,
            l.title as title,
            l.agent as agent,
            l.project_path as projectPath,
            l.tags as tags,
            l.created_at as createdAt,
            l.updated_at as updatedAt,
            l.metadata_json as metadataJson,
            COUNT(t.id) as totalTasks,
            SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) as doneTasks,
            SUM(CASE WHEN t.status = 'in_progress' THEN 1 ELSE 0 END) as inProgressTasks,
            SUM(CASE WHEN t.status = 'blocked' THEN 1 ELSE 0 END) as blockedTasks
          FROM task_lists l
          LEFT JOIN tasks t ON t.list_id = l.id
          GROUP BY l.id
          ORDER BY l.updated_at DESC
          `
        )
        .all() as TaskListRow[]

  return rows
    .filter((row) => readNamespace(parseJsonObject(row.metadataJson)) === namespace)
    .map((row) => ({
      id: row.id,
      title: row.title,
      agent: row.agent,
      projectPath: row.projectPath,
      tags: splitCsv(row.tags),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      taskStats: {
        total: Number(row.totalTasks || 0),
        done: Number(row.doneTasks || 0),
        inProgress: Number(row.inProgressTasks || 0),
        blocked: Number(row.blockedTasks || 0)
      }
    }))
}

function readRuntimeLogs(
  dir: string,
  filters: {
    namespace?: string
    q?: string
    level?: string
    component?: string
    limit?: number
  }
): { rows: RuntimeLogRecord[]; scannedAll: boolean } {
  if (!existsSync(dir)) return { rows: [], scannedAll: true }
  const files = readdirSync(dir)
    .filter((entry) => entry.endsWith('.jsonl'))
    .sort((a, b) => b.localeCompare(a))

  const out: RuntimeLogRecord[] = []
  const filterText = filters.q?.toLowerCase()
  const filterLevel = filters.level?.toLowerCase()
  const filterComponent = filters.component?.toLowerCase()
  const limit = filters.limit && filters.limit > 0 ? filters.limit : undefined
  let scannedAll = true

  outer: for (const file of files) {
    const fullPath = join(dir, file)
    const lines = readFileSync(fullPath, 'utf-8')
      .split(/\r?\n/g)
      .filter(Boolean)

    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const row = JSON.parse(lines[index]) as RuntimeLogRecord
        if (filters.namespace && row.namespace && row.namespace !== filters.namespace) continue
        if (filterLevel && row.level !== filterLevel) continue
        if (filterComponent && !row.component.toLowerCase().includes(filterComponent)) continue
        if (filterText) {
          const haystack = JSON.stringify({
            component: row.component,
            event: row.event,
            message: row.message,
            data: row.data
          }).toLowerCase()
          if (!haystack.includes(filterText)) continue
        }
        out.push(row)
        if (limit && out.length >= limit) {
          scannedAll = false
          break outer
        }
      } catch {
        continue
      }
    }
  }

  return { rows: out, scannedAll }
}

async function readTaskStats(adapter: StorageAdapter, namespace: string): Promise<TaskStats> {
  const rows = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query<{
        status: string
        count: number
        listMetadataJson: string | null
      }>(
        `
        SELECT
          t.status AS status,
          COUNT(*)::int AS count,
          l.metadata_json AS "listMetadataJson"
        FROM tasks t
        JOIN task_lists l ON l.id = t.list_id
        GROUP BY t.status, l.id
        `
      )).rows
    : adapter.requireSqlite()
        .prepare(
          `
          SELECT
            t.status as status,
            COUNT(*) as count,
            l.metadata_json as listMetadataJson
          FROM tasks t
          JOIN task_lists l ON l.id = t.list_id
          GROUP BY t.status, l.id
          `
        )
        .all() as Array<{
          status: string
          count: number
          listMetadataJson: string | null
        }>

  const out: TaskStats = {
    total: 0,
    done: 0,
    inProgress: 0,
    blocked: 0,
    todo: 0,
    cancelled: 0
  }

  for (const row of rows) {
    if (readNamespace(parseJsonObject(row.listMetadataJson)) !== namespace) continue
    const count = Number(row.count || 0)
    out.total += count
    if (row.status === 'done') out.done += count
    if (row.status === 'in_progress') out.inProgress += count
    if (row.status === 'blocked') out.blocked += count
    if (row.status === 'todo') out.todo += count
    if (row.status === 'cancelled') out.cancelled += count
  }
  return out
}

async function readWorkspaceById(
  adapter: StorageAdapter,
  workspaceId: string,
  namespace: string
): Promise<{ id: string; title: string; primaryPath?: string; paths: string[] } | null> {
  let row: { id: string; title: string; namespace: string; primaryPath: string | null } | undefined
  let pathRows: Array<{ path: string }>
  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    const result = await pool.query<{ id: string; title: string; namespace: string; primaryPath: string | null }>(
      `
      SELECT id, title, namespace, primary_path AS "primaryPath"
      FROM workspaces
      WHERE id = $1
      `,
      [workspaceId]
    )
    row = result.rows[0]
    if (!row || row.namespace !== namespace) return null
    const pathResult = await pool.query<{ path: string }>(
      `
      SELECT path
      FROM workspace_paths
      WHERE workspace_id = $1
      ORDER BY ord ASC
      `,
      [workspaceId]
    )
    pathRows = pathResult.rows
  } else {
    const db = adapter.requireSqlite()
    row = db.prepare(`
      SELECT id, title, namespace, primary_path as primaryPath
      FROM workspaces
      WHERE id = ?
    `).get(workspaceId) as { id: string; title: string; namespace: string; primaryPath: string | null } | undefined
    if (!row || row.namespace !== namespace) return null
    pathRows = db.prepare(`
      SELECT path
      FROM workspace_paths
      WHERE workspace_id = ?
      ORDER BY ord ASC
    `).all(workspaceId) as Array<{ path: string }>
  }
  return {
    id: row.id,
    title: row.title,
    primaryPath: row.primaryPath || undefined,
    paths: pathRows.map((entry) => entry.path)
  }
}

type AgentInstanceRow = {
  id: string
  family: string
  displayName: string
  roleJson: string
  sessionId: string | null
  isLead: number
  registeredAt: string
  metadataJson: string | null
}

type NamespaceAgentRow = {
  id: string
  workspaceId: string
  workspaceTitle: string
  workspaceMetadataJson: string | null
  family: string
  displayName: string
  roleJson: string
  isLead: number
  registeredAt: string
  metadataJson: string | null
  model: string | null
  updatedAt: string
  status: string
  sessionId: string | null
  sessionUpdatedAt: string | null
  sessionPid: number | null
  exitReason: string | null
  currentTaskTitle: string | null
  queueDepth: number
  terminalBindingId: string | null
  terminalSessionId: string | null
  tmuxSessionName: string | null
  tmuxWindowIndex: number | null
  tmuxPaneIndex: number | null
  tmuxPaneId: string | null
  weztermWindowId: string | null
  paneTitle: string | null
  terminalLastHeartbeatAt: string | null
  terminalBindingStatus: string | null
  terminalBindingUpdatedAt: string | null
  terminalContextUsageJson: string | null
}

export type NamespaceAgentEntry = {
  id: string
  workspaceId: string
  workspaceTitle: string
  namespace: string
  family: string
  displayName: string
  logicalName: string
  operatorLabel: string
  operatorCallsign: string
  roles: string[]
  isLead: boolean
  registeredAt: string
  model: string | null
  metadata?: Record<string, unknown>
  effectivePrReviewAuthorization?: {
    workspaceId: string
    aspects: string[]
    source: 'operator_web' | 'workspace_policy'
  } | null
  capacitySuppression?: Record<string, unknown>
  paused: boolean
  updatedAt: string
  lastHeartbeatAt?: string
  sessionUpdatedAt?: string
  isLive: boolean
  status: string
  exitReason?: string
  endState: AgentEndState
  sessionId: string | null
  currentTaskTitle?: string
  queueDepth: number
  terminalBinding?: {
    id: string
    status: 'live' | 'stale' | 'transport_dead' | 'replaced'
    availability?: 'verified' | 'unverified' | 'unavailable'
    availabilityCheckedAt?: string
    sessionId?: string
    tmuxSessionName?: string
    tmuxWindowIndex?: number
    tmuxPaneIndex?: number
    tmuxPaneId?: string
    weztermWindowId?: string
    paneTitle?: string
    lastHeartbeatAt?: string
    updatedAt?: string
    contextUsage?: {
      pct: number
      source: string
      measuredAt: string
      overWindow?: boolean
    }
  } | null
  familyPolicy?: {
    effective: boolean
    effectiveMode: 'enabled' | 'disabled'
    configuredGlobal?: boolean
    configuredWorkspace?: 'inherit' | 'enabled' | 'disabled'
    source: 'global' | 'workspace' | 'default'
    reason?: string
    updatedAt?: string
    updatedBy?: string
  }
}

async function readActiveAgentsForNamespace(
  adapter: StorageAdapter,
  namespace: string,
  agentHeartbeatTtlMs: number,
  workspaceId?: string,
  includeExpired = false
): Promise<NamespaceAgentEntry[]> {
  const statuses = includeExpired ? "'active', 'transport_dead', 'idle', 'expired'" : "'active', 'transport_dead', 'idle'"
  let rows: NamespaceAgentRow[]
  if (adapter.engine === 'postgres') {
    const result = await adapter.requirePostgres().query<NamespaceAgentRow>(
      `
      SELECT a.id, a.workspace_id AS "workspaceId", w.title AS "workspaceTitle", w.metadata_json AS "workspaceMetadataJson",
             a.family, a.display_name AS "displayName", a.role_json AS "roleJson",
             a.is_lead AS "isLead", a.registered_at AS "registeredAt",
             a.metadata_json AS "metadataJson", a.updated_at AS "updatedAt",
             a.model, a.status, a.exit_reason AS "exitReason", a.session_id AS "sessionId",
             s.updated_at AS "sessionUpdatedAt", s.pid AS "sessionPid",
             (
               SELECT title FROM tasks 
               WHERE (metadata_json::jsonb->>'assignedAgentId') = a.id 
                 AND status IN ('in_progress', 'review_in_progress', 'qa_in_progress')
               ORDER BY updated_at DESC LIMIT 1
             ) AS "currentTaskTitle",
             (
               SELECT COUNT(*) FROM tasks 
               WHERE (metadata_json::jsonb->>'assignedAgentId') = a.id AND status = 'ready'
             ) AS "queueDepth",
             tb.id AS "terminalBindingId", tb.session_id AS "terminalSessionId",
             tb.tmux_session_name AS "tmuxSessionName", tb.tmux_window_index AS "tmuxWindowIndex",
             tb.tmux_pane_index AS "tmuxPaneIndex", tb.tmux_pane_id AS "tmuxPaneId", tb.wezterm_window_id AS "weztermWindowId",
             tb.pane_title AS "paneTitle", tb.last_heartbeat_at AS "terminalLastHeartbeatAt",
             tb.status AS "terminalBindingStatus", tb.updated_at AS "terminalBindingUpdatedAt",
             tb.context_usage_json AS "terminalContextUsageJson"
      FROM agent_instances a
      JOIN workspaces w ON w.id = a.workspace_id
      LEFT JOIN sessions s ON s.id = a.session_id AND s.status = 'active'
      LEFT JOIN LATERAL (
        SELECT *
        FROM terminal_bindings
        WHERE agent_id = a.id AND workspace_id = a.workspace_id
        ORDER BY updated_at DESC
        LIMIT 1
      ) tb ON TRUE
      WHERE w.namespace = $1 AND a.status IN (${statuses})
        ${workspaceId ? 'AND a.workspace_id = $2' : ''}
      ORDER BY w.title ASC, a.is_lead DESC, a.display_name ASC
      `,
      workspaceId ? [namespace, workspaceId] : [namespace]
    )
    rows = result.rows.map((row) => ({ ...row, isLead: Number(row.isLead || 0) }))
  } else {
    rows = adapter.requireSqlite().prepare(`
      SELECT a.id, a.workspace_id as workspaceId, w.title as workspaceTitle, w.metadata_json as workspaceMetadataJson,
             a.family, a.display_name as displayName, a.role_json as roleJson,
             a.is_lead as isLead, a.registered_at as registeredAt,
             a.metadata_json as metadataJson, a.updated_at as updatedAt,
             a.model as model, a.status, a.exit_reason as exitReason, a.session_id as sessionId,
             s.updated_at as sessionUpdatedAt, s.pid as sessionPid,
             (
               SELECT title FROM tasks 
               WHERE json_extract(metadata_json, '$.assignedAgentId') = a.id 
                 AND status IN ('in_progress', 'review_in_progress', 'qa_in_progress')
               ORDER BY updated_at DESC LIMIT 1
             ) as currentTaskTitle,
             (
               SELECT COUNT(*) FROM tasks 
               WHERE json_extract(metadata_json, '$.assignedAgentId') = a.id AND status = 'ready'
             ) as queueDepth,
             tb.id as terminalBindingId, tb.session_id as terminalSessionId,
             tb.tmux_session_name as tmuxSessionName, tb.tmux_window_index as tmuxWindowIndex,
             tb.tmux_pane_index as tmuxPaneIndex, tb.tmux_pane_id as tmuxPaneId, tb.wezterm_window_id as weztermWindowId,
             tb.pane_title as paneTitle, tb.last_heartbeat_at as terminalLastHeartbeatAt,
             tb.status as terminalBindingStatus, tb.updated_at as terminalBindingUpdatedAt,
             tb.context_usage_json as terminalContextUsageJson
      FROM agent_instances a
      JOIN workspaces w ON w.id = a.workspace_id
      LEFT JOIN sessions s ON s.id = a.session_id AND s.status = 'active'
      LEFT JOIN terminal_bindings tb ON tb.id = (
        SELECT id
        FROM terminal_bindings
        WHERE terminal_bindings.agent_id = a.id AND terminal_bindings.workspace_id = a.workspace_id
        ORDER BY updated_at DESC
        LIMIT 1
      )
      WHERE w.namespace = ? AND a.status IN (${statuses})
        ${workspaceId ? 'AND a.workspace_id = ?' : ''}
      ORDER BY w.title ASC, a.is_lead DESC, a.display_name ASC
    `).all(...(workspaceId ? [namespace, workspaceId] : [namespace])) as NamespaceAgentRow[]
  }

  let globalPolicyRaw: unknown = null
  try {
    if (adapter.engine === 'sqlite') {
      const gRow = adapter.requireSqlite().prepare("SELECT value FROM schema_meta WHERE key = 'agent_family_policy:global'").get() as { value: string } | undefined
      globalPolicyRaw = gRow?.value ? JSON.parse(gRow.value) : null
    } else {
      const gRes = await adapter.requirePostgres().query<{ value: string }>("SELECT value FROM schema_meta WHERE key = 'agent_family_policy:global'")
      globalPolicyRaw = gRes.rows[0]?.value ? JSON.parse(gRes.rows[0].value) : null
    }
  } catch {
    globalPolicyRaw = null
  }
  const globalPolicy = parseGlobalAgentFamilyPolicy(globalPolicyRaw)
  const workspacePolicyCache = new Map<string, ReturnType<typeof evaluateEffectiveAgentFamilyPolicy>>()

  return rows.map((row) => {
    let roles: string[] = []
    try {
      const parsed = JSON.parse(row.roleJson || '[]')
      if (Array.isArray(parsed)) roles = parsed.map((entry) => String(entry))
    } catch {
      roles = []
    }
    let model: string | null = row.model || null
    let operatorLabel = row.displayName
    let metadata: Record<string, unknown> | undefined
    try {
      const meta = JSON.parse(row.metadataJson || '{}')
      metadata = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta as Record<string, unknown> : undefined
      if (!model && typeof meta?.model === 'string') model = meta.model
    } catch {
      model = row.model || null
    }
    operatorLabel = resolveOperatorCallsign({
      family: row.family,
      workspaceId: row.workspaceId,
      logicalName: row.displayName,
      metadata
    })
    let workspaceMetadata: Record<string, unknown> | undefined
    try {
      const parsedWorkspace = JSON.parse(row.workspaceMetadataJson || '{}')
      workspaceMetadata = parsedWorkspace && typeof parsedWorkspace === 'object' && !Array.isArray(parsedWorkspace)
        ? parsedWorkspace as Record<string, unknown>
        : undefined
    } catch {
      workspaceMetadata = undefined
    }
    const suppressionMap = workspaceMetadata?.capacitySuppressions
    const suppressions = suppressionMap && typeof suppressionMap === 'object' && !Array.isArray(suppressionMap)
      ? suppressionMap as Record<string, unknown>
      : undefined
    const agentSuppression = suppressions?.[`agent:${row.id}`]
    const familySuppression = suppressions?.[`family:${row.family}`]
    const activeCapacitySuppression = readProviderCapacitySuppression(
      { id: row.id, family: row.family },
      { metadata: workspaceMetadata }
    ) as Record<string, unknown> | null
    const capacitySuppression = activeCapacitySuppression || undefined

    let effectivePolicies = workspacePolicyCache.get(row.workspaceId)
    if (!effectivePolicies) {
      const wsPolicy = parseWorkspaceAgentFamilyPolicy(workspaceMetadata?.agentFamilyPolicy)
      effectivePolicies = evaluateEffectiveAgentFamilyPolicy(globalPolicy, wsPolicy)
      workspacePolicyCache.set(row.workspaceId, effectivePolicies)
    }
    const isExecutionFamily = EXECUTION_AGENT_FAMILIES.includes(row.family as ExecutionAgentFamily)
    const eff = isExecutionFamily ? effectivePolicies[row.family as ExecutionAgentFamily] : undefined
    const familyPolicy = eff ? {
      effective: eff.effective,
      effectiveMode: eff.effectiveMode,
      configuredGlobal: eff.configuredGlobal,
      configuredWorkspace: eff.configuredWorkspace,
      source: eff.source,
      reason: eff.reason,
      updatedAt: eff.updatedAt,
      updatedBy: eff.updatedBy
    } : undefined

    const lastHeartbeatAt = row.sessionUpdatedAt || row.updatedAt
    const isLive = row.status === 'active' && isRosterAgentLive({
      sessionPid: row.sessionPid,
      sessionUpdatedAt: row.sessionUpdatedAt,
      agentUpdatedAt: row.updatedAt,
      ttlMs: agentHeartbeatTtlMs
    })
    const terminalBinding = row.terminalBindingId
      ? {
          id: row.terminalBindingId,
          status: row.status === 'active'
            ? normalizeTerminalBindingStatus(row.terminalBindingStatus, row.terminalLastHeartbeatAt)
            : 'transport_dead' as const,
          sessionId: row.terminalSessionId || undefined,
          tmuxSessionName: row.tmuxSessionName || undefined,
          tmuxWindowIndex: row.tmuxWindowIndex ?? undefined,
          tmuxPaneIndex: row.tmuxPaneIndex ?? undefined,
          tmuxPaneId: row.tmuxPaneId || undefined,
          weztermWindowId: row.weztermWindowId || undefined,
          paneTitle: row.paneTitle || undefined,
          lastHeartbeatAt: row.terminalLastHeartbeatAt || undefined,
          updatedAt: row.terminalBindingUpdatedAt || undefined,
          contextUsage: parseTerminalContextUsage(row.terminalContextUsageJson)
        }
      : null
    const resolvedPrAuth = resolveOperatorPrReviewerAuthorization(
      { id: row.id, workspaceId: row.workspaceId, roles: roles as any, metadata, displayName: row.displayName, logicalName: row.displayName },
      { id: row.workspaceId, metadata: workspaceMetadata }
    )
    const effectivePrReviewAuthorization = resolvedPrAuth
      ? { workspaceId: resolvedPrAuth.workspaceId, aspects: resolvedPrAuth.aspects, source: resolvedPrAuth.source }
      : null
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      workspaceTitle: row.workspaceTitle,
      namespace,
      family: row.family,
      displayName: operatorLabel,
      logicalName: row.displayName,
      operatorLabel,
      operatorCallsign: operatorLabel,
      roles,
      isLead: Boolean(row.isLead),
      registeredAt: row.registeredAt,
      model,
      metadata,
      effectivePrReviewAuthorization,
      capacitySuppression,
      familyPolicy,
      paused: metadata?.paused === true,
      updatedAt: row.updatedAt,
      lastHeartbeatAt,
      sessionUpdatedAt: row.sessionUpdatedAt || undefined,
      isLive,
      status: row.status,
      exitReason: row.exitReason || undefined,
      endState: agentEndState(row),
      sessionId: row.sessionId,
      currentTaskTitle: row.currentTaskTitle || undefined,
      queueDepth: Number(row.queueDepth || 0),
      terminalBinding
    }
  })
}

// Slice 6: parse the binding row's context_usage_json for the dashboard context% column.
// Tolerant — a malformed/absent sample simply yields undefined (no column value).
function parseTerminalContextUsage(raw: string | null): {
  pct: number
  source: string
  measuredAt: string
  overWindow?: boolean
} | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return undefined
    const pct = (parsed as { pct?: unknown }).pct
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return undefined
    const source = (parsed as { source?: unknown }).source
    const measuredAt = (parsed as { measuredAt?: unknown }).measuredAt
    const overWindow = (parsed as { overWindow?: unknown }).overWindow
    return {
      pct,
      source: typeof source === 'string' ? source : 'unknown',
      measuredAt: typeof measuredAt === 'string' ? measuredAt : '',
      overWindow: overWindow === true ? true : undefined
    }
  } catch {
    return undefined
  }
}

function normalizeTerminalBindingStatus(
  status: string | null,
  lastHeartbeatAt: string | null
): 'live' | 'stale' | 'transport_dead' {
  if (status === 'transport_dead') return 'transport_dead'
  if (status === 'stale') return 'stale'
  if (status === 'live') return 'live'
  return lastHeartbeatAt ? 'live' : 'transport_dead'
}

function isRosterAgentLive(input: {
  sessionPid: number | null
  sessionUpdatedAt: string | null
  agentUpdatedAt: string
  ttlMs: number
}): boolean {
  if (!input.sessionUpdatedAt) return false
  const threshold = Date.now() - Math.max(1, input.ttlMs)
  return (
    new Date(input.sessionUpdatedAt).getTime() > threshold &&
    new Date(input.agentUpdatedAt).getTime() > threshold
  )
}

type SessionSummaryRow = {
  id: string
  title: string | null
  projectPath: string | null
  updatedAt: string
  status: 'active' | 'detached' | 'dead'
  hostId: string
}
type SessionMessageRow = { content: string; timestamp: string }

export async function readWorkspaceTerminalSessions(
  adapter: StorageAdapter,
  _config: ReturnType<typeof loadConfig>,
  _namespace: string,
  _eventLogger: MemoryEventLogger | undefined,
  workspace: { id: string; title: string; primaryPath?: string; paths: string[] }
): Promise<WorkspaceTerminalSessionView[]> {
  const fetchAgents = async (): Promise<AgentInstanceRow[]> => {
    if (adapter.engine === 'postgres') {
      const result = await adapter.requirePostgres().query<AgentInstanceRow>(
        `
        SELECT id, family, display_name AS "displayName", role_json AS "roleJson", session_id AS "sessionId", is_lead AS "isLead", registered_at AS "registeredAt", metadata_json AS "metadataJson"
        FROM agent_instances
        WHERE workspace_id = $1 AND status = 'active'
        ORDER BY is_lead DESC, registered_at ASC
        `,
        [workspace.id]
      )
      return result.rows.map((agent) => ({
        ...agent,
        isLead: Number(agent.isLead || 0)
      }))
    }
    return adapter.requireSqlite().prepare(`
      SELECT id, family, display_name as displayName, role_json as roleJson, session_id as sessionId, is_lead as isLead, registered_at as registeredAt, metadata_json as metadataJson
      FROM agent_instances
      WHERE workspace_id = ? AND status = 'active'
      ORDER BY is_lead DESC, registered_at ASC
    `).all(workspace.id) as AgentInstanceRow[]
  }

  const fetchSession = async (sessionId: string): Promise<SessionSummaryRow | undefined> => {
    if (adapter.engine === 'postgres') {
      const result = await adapter.requirePostgres().query<SessionSummaryRow>(
        `
        SELECT id, title, project_path AS "projectPath", updated_at AS "updatedAt",
               status, host_id AS "hostId"
        FROM sessions
        WHERE id = $1
        `,
        [sessionId]
      )
      return result.rows[0]
    }
    return adapter.requireSqlite().prepare(`
      SELECT id, title, project_path as projectPath, updated_at as updatedAt,
             status, host_id as hostId
      FROM sessions
      WHERE id = ?
    `).get(sessionId) as SessionSummaryRow | undefined
  }

  const fetchLastMessage = async (sessionId: string): Promise<SessionMessageRow | undefined> => {
    if (adapter.engine === 'postgres') {
      const result = await adapter.requirePostgres().query<SessionMessageRow>(
        `
        SELECT content, timestamp
        FROM messages
        WHERE session_id = $1
        ORDER BY timestamp DESC
        LIMIT 1
        `,
        [sessionId]
      )
      return result.rows[0]
    }
    return adapter.requireSqlite().prepare(`
      SELECT content, timestamp
      FROM messages
      WHERE session_id = ?
      ORDER BY timestamp DESC
      LIMIT 1
    `).get(sessionId) as SessionMessageRow | undefined
  }

  const agents = await fetchAgents()
  const results: WorkspaceTerminalSessionView[] = []
  for (const agent of agents) {
    const roles = parseJsonArray(agent.roleJson).filter((value): value is string => typeof value === 'string')
    const session = agent.sessionId ? await fetchSession(agent.sessionId) : undefined
    const message = agent.sessionId ? await fetchLastMessage(agent.sessionId) : undefined

    let sessionStatus: 'active' | 'detached' | 'dead' | 'missing' | 'stale' = 'missing'
    if (agent.sessionId && session) {
      if (isStaleSession(session.updatedAt)) {
        sessionStatus = 'stale'
      } else {
        sessionStatus = session.status
      }
    }

    const roleText = roles.join(', ') || 'dev'
    const cwd = workspace.primaryPath || workspace.paths[0] || '.'
    const metadata = parseJsonObject(agent.metadataJson) || undefined
    const logicalName = readOptionalString(metadata?.logicalDisplayName) || agent.displayName
    const operatorLabel = resolveOperatorCallsign({
      family: agent.family,
      workspaceId: workspace.id,
      logicalName,
      metadata
    })
    const activityState = readAgentActivityState(metadata)
    const workspaceMetadata = (workspace as { metadata?: Record<string, unknown> }).metadata
    const capacityMap = workspaceMetadata?.capacitySuppressions
    const records = capacityMap && typeof capacityMap === 'object' && !Array.isArray(capacityMap)
      ? capacityMap as Record<string, unknown>
      : {}
    const suppression = (records[`agent:${agent.id}`] || records[`family:${agent.family}`]) as Record<string, unknown> | undefined
    const retryAtMs = typeof suppression?.nextRetryAt === 'string' ? Date.parse(suppression.nextRetryAt) : Number.NaN
    const capacitySuppressed = suppression?.active === true &&
      (typeof suppression.nextRetryAt !== 'string' || !Number.isFinite(retryAtMs) || retryAtMs > Date.now())

    results.push({
      agentId: agent.id,
      displayName: operatorLabel,
      family: agent.family,
      model: readOptionalString(metadata?.model),
      roles,
      isLead: agent.isLead === 1,
      sessionId: agent.sessionId || undefined,
      sessionStatus,
      hostId: session?.hostId,
      sessionTitle: session?.title || undefined,
      sessionUpdatedAt: session?.updatedAt,
      projectPath: session?.projectPath || cwd,
      lastMessage: message ? truncateText(message.content, 220) : undefined,
      activityState,
      activityReason: readAgentActivityReason(metadata, activityState),
      activityUpdatedAt: readOptionalString(metadata?.activityUpdatedAt),
      capacitySuppressed: capacitySuppressed || undefined,
      capacitySuppressionReason: capacitySuppressed ? readOptionalString(suppression?.reason) : undefined,
      capacityNextRetryAt: capacitySuppressed ? readOptionalString(suppression?.nextRetryAt) : undefined,
      launchCommand: buildTerminalLaunchCommand({
        family: agent.family,
        cwd,
        workspaceId: workspace.id,
        agentId: agent.id,
        codorqSessionId: agent.sessionId || undefined,
        model: readOptionalString(metadata?.model),
        runtimeRoot: runtimeRootDir
      }),
      startupPrompt: buildStartupPrompt({
        workspaceId: workspace.id,
        workspaceTitle: workspace.title,
        agentId: agent.id,
        roles: roleText,
        primaryRole: roles[0] || 'dev'
      })
    })
  }
  return results
}

function readAgentActivityState(metadata: Record<string, unknown> | undefined): 'waiting_for_human' | 'blocked' | 'idle' | 'active' | undefined {
  const value = readOptionalString(metadata?.activityState) || readOptionalString(metadata?.runtimeState)
  return value === 'waiting_for_human' || value === 'blocked' || value === 'idle' || value === 'active'
    ? value
    : undefined
}

function readAgentActivityReason(
  metadata: Record<string, unknown> | undefined,
  activityState: 'waiting_for_human' | 'blocked' | 'idle' | 'active' | undefined
): string | undefined {
  return readOptionalString(metadata?.activityReason) ||
    (activityState === 'waiting_for_human' ? readOptionalString(metadata?.waitingForHumanReason) : undefined) ||
    (activityState === 'blocked' ? readOptionalString(metadata?.blockedReason) : undefined)
}

// Newest events a single read may return. The table spans every workspace and has grown past two
// million rows; reading it whole and filtering in JavaScript built millions of row objects and ran
// the runtime out of its heap whenever a task inspector or the Timeline opened (task 787ffe05).
const TASK_EVENTS_READ_LIMIT = 5_000

export async function readTaskEvents(
  adapter: StorageAdapter,
  input: {
    namespace: string
    listId?: string
    taskId?: string
    from?: number
    to?: number
    limit?: number
  }
): Promise<{ rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const limit = Math.min(input.limit ?? TASK_EVENTS_READ_LIMIT, TASK_EVENTS_READ_LIMIT)
  // The namespace lives on the task list, and there are a handful of lists, so it is resolved here
  // with the same rule as before and the event query filters by list id.
  const lists = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query<{ id: string; metadataJson: string | null }>(
        'SELECT id, metadata_json AS "metadataJson" FROM task_lists'
      )).rows
    : adapter.requireSqlite().prepare('SELECT id, metadata_json AS metadataJson FROM task_lists')
        .all() as Array<{ id: string; metadataJson: string | null }>
  const listIds = lists
    .filter((list) => readNamespace(parseJsonObject(list.metadataJson)) === input.namespace)
    .map((list) => list.id)
    .filter((id) => !input.listId || id === input.listId)
  if (listIds.length === 0) return { rows: [], truncated: false }

  const conditions: string[] = []
  const params: unknown[] = []
  const param = (value: unknown) => {
    params.push(value)
    return adapter.engine === 'postgres' ? `$${params.length}` : '?'
  }
  conditions.push(adapter.engine === 'postgres'
    ? `e.list_id = ANY(${param(listIds)}::text[])`
    : `e.list_id IN (${listIds.map((id) => param(id)).join(', ')})`)
  if (input.taskId) conditions.push(`e.task_id = ${param(input.taskId)}`)
  if (input.from !== undefined) {
    conditions.push(adapter.engine === 'postgres'
      ? `e.created_at >= ${param(new Date(input.from).toISOString())}::timestamptz`
      : `e.created_at >= ${param(new Date(input.from).toISOString())}`)
  }
  if (input.to !== undefined) {
    conditions.push(adapter.engine === 'postgres'
      ? `e.created_at <= ${param(new Date(input.to).toISOString())}::timestamptz`
      : `e.created_at <= ${param(new Date(input.to).toISOString())}`)
  }
  const query = `
    SELECT
      e.id AS id,
      e.list_id AS "listId",
      e.task_id AS "taskId",
      e.event_type AS "eventType",
      e.actor_agent AS "actorAgent",
      e.actor_agent_id AS "actorAgentId",
      ai.display_name AS "actorAgentDisplayName",
      ai.role_json AS "actorAgentRoleJson",
      ai.workspace_id AS "actorAgentWorkspaceId",
      ai.family AS "actorAgentFamily",
      ai.metadata_json AS "actorAgentMetadataJson",
      e.payload_json AS "payloadJson",
      e.created_at AS "createdAt"
    FROM task_events e
    LEFT JOIN agent_instances ai ON ai.id = e.actor_agent_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY e.id DESC
    LIMIT ${param(limit + 1)}
  `
  const fetched = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query<TaskEventRow>(query, params)).rows
    : adapter.requireSqlite().prepare(query).all(...params) as TaskEventRow[]
  const truncated = fetched.length > limit

  const rows = (truncated ? fetched.slice(0, limit) : fetched)
    .map((row) => {
      const roles = parseJsonArray(row.actorAgentRoleJson).filter((value): value is string => typeof value === 'string')
      const metadata = parseJsonObject(row.actorAgentMetadataJson)
      const logicalName = (metadata?.logicalDisplayName as string) || row.actorAgentDisplayName || row.actorAgentId || ''
      const resolvedDisplayName = (row.actorAgentId && row.actorAgentFamily && row.actorAgentWorkspaceId)
        ? resolveOperatorCallsign({
            family: row.actorAgentFamily,
            workspaceId: row.actorAgentWorkspaceId,
            logicalName,
            metadata: metadata || undefined
          })
        : row.actorAgentDisplayName

      const actorLabel = formatTaskEventActorLabel(
        resolvedDisplayName ? { displayName: resolvedDisplayName, roles } : null,
        row.actorAgent,
        row.actorAgentId
      )
      return {
        id: row.id,
        listId: row.listId,
        taskId: row.taskId,
        eventType: row.eventType,
        actorAgent: row.actorAgent,
        actorAgentId: row.actorAgentId,
        actorAgentDisplayName: resolvedDisplayName,
        actorAgentRoles: roles,
        actorAgentLabel: actorLabel,
        createdAt: row.createdAt,
        payload: parseJsonObject(row.payloadJson)
      }
    })
  return { rows, truncated }
}

async function readTaskTitles(adapter: StorageAdapter, taskIds: string[]): Promise<Map<string, string>> {
  if (taskIds.length === 0) return new Map()
  const rows = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query<{ id: string; title: string | null }>(
        `SELECT id, title FROM tasks WHERE id = ANY($1::text[])`,
        [taskIds]
      )).rows
    : adapter.requireSqlite()
        .prepare(`SELECT id, title FROM tasks WHERE id IN (${taskIds.map(() => '?').join(', ')})`)
        .all(...taskIds) as Array<{ id: string; title: string | null }>
  return new Map(
    rows
      .filter((row): row is { id: string; title: string } => typeof row.title === 'string' && row.title.trim().length > 0)
      .map((row) => [row.id, row.title])
  )
}

function readMemoryEvents(
  eventsDir: string,
  filter: {
    namespace: string
    from?: number
    to?: number
    action?: string
    entity?: string
  }
): MemoryEventRecord[] {
  if (!existsSync(eventsDir)) return []
  const files = readdirSync(eventsDir)
    .filter((file) => file.endsWith('.jsonl'))
    .sort()

  const out: MemoryEventRecord[] = []
  for (const file of files) {
    const text = readFileSync(join(eventsDir, file), 'utf-8')
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    for (const line of lines) {
      const parsed = parseJsonObject(line) as MemoryEventRecord | null
      if (!parsed || typeof parsed.timestamp !== 'string') continue
      if (parsed.namespace !== filter.namespace) continue
      if (filter.action && parsed.action !== filter.action) continue
      if (filter.entity && parsed.entity !== filter.entity) continue
      if (!withinRange(parsed.timestamp, filter.from, filter.to)) continue
      out.push(parsed)
    }
  }
  out.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  return out
}

/**
 * Streams persisted channel history in ascending (file, line) order, parsing one line at a time and
 * retaining nothing. Every reader below is built on this.
 *
 * This replaces a reader that readFileSync'd every daily file, parsed every line, globally sorted the
 * result and held the whole array in a module-level cache. On an install carrying months of history
 * that is the operator-web process holding the entire archive resident between requests, which is the
 * retention that walked it to the V8 heap ceiling (task d1374f16, review finding 2ebfe54d).
 */
async function streamChannelHistory(
  historyDir: string,
  onRow: (row: ChannelMessage) => void
): Promise<ChannelReadDiagnostics> {
  channelHistoryScanCount += 1
  const diagnostics: ChannelReadDiagnostics = {
    filesScanned: 0,
    filesSkipped: 0,
    linesParsed: 0,
    bytesRead: 0
  }
  if (!existsSync(historyDir)) return diagnostics
  const files = readdirSync(historyDir)
    .filter((file) => file.endsWith('.jsonl'))
    .sort()
  for (const file of files) {
    diagnostics.filesScanned += 1
    const filePath = join(historyDir, file)
    diagnostics.bytesRead += statSync(filePath).size
    const input = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity })
    for await (const raw of input) {
      const line = raw.trim()
      if (!line) continue
      diagnostics.linesParsed += 1
      const parsed = parseJsonObject(line) as ChannelMessage | null
      if (parsed && parsed.type === 'message'
        && typeof parsed.timestamp === 'string' && typeof parsed.topic === 'string') {
        onRow(parsed)
      }
    }
  }
  return diagnostics
}

/**
 * Emits the pre-OOM signal from the process that actually died.
 *
 * The same warning already existed on the MCP `channel_read` path, but the OOM was the operator-web
 * process: it grew for ~44 minutes and exited 134, leaving empty proxy responses as the only
 * symptom and nothing naming memory. A warning on the MCP side would not have been seen, so every
 * web route that scans channel history reports its own read cost (review finding 2ebfe54d).
 */
function noteChannelReadPressure(
  runtimeLogger: ReturnType<typeof createRuntimeLogger> | undefined,
  route: string,
  diagnostics: ChannelReadDiagnostics
): void {
  const pressure = evaluateChannelReadPressure(diagnostics)
  if (pressure.level !== 'warn') return
  runtimeLogger?.warn('web', 'channel-read-window-pressure', {
    route,
    filesScanned: pressure.filesScanned,
    linesParsed: pressure.linesParsed,
    bytesRead: pressure.bytesRead
  }, pressure.reason)
}

/**
 * Largest number of message objects a single scan held at once, and the metric the memory soak
 * asserts on. Retention is invisible from outside the process, which is why the previous unbounded
 * cache survived a green soak.
 */
function noteRetained(count: number): void {
  if (count > channelHistoryPeakRetainedRows) channelHistoryPeakRetainedRows = count
}

function matchesChannelFilter(
  row: ChannelMessage,
  filter: { topic?: string; from?: number; to?: number }
): boolean {
  if (filter.topic && row.topic !== filter.topic) return false
  return withinRange(row.timestamp, filter.from, filter.to)
}

/**
 * Newest `limit` matching rows, holding at most `limit` of them. An asynchronous line stream feeds a
 * bounded min-heap, keeping selection O(N log K) without materialising a whole file/window or
 * blocking the web event loop on a large archive.
 */
async function collectNewestChannelMessages(
  historyDir: string,
  filter: { topic?: string; from?: number; to?: number },
  limit: number,
  extra?: (row: ChannelMessage) => boolean
): Promise<{ rows: ChannelMessage[]; total: number; topics: string[]; diagnostics: ChannelReadDiagnostics }> {
  const cap = Math.max(0, limit)
  const retained: Array<{ row: ChannelMessage; order: number }> = []
  const topics = new Set<string>()
  let total = 0
  let nextOrder = 0

  const isWorse = (left: { row: ChannelMessage; order: number }, right: { row: ChannelMessage; order: number }): boolean =>
    left.row.timestamp < right.row.timestamp || (left.row.timestamp === right.row.timestamp && left.order > right.order)
  const swap = (left: number, right: number): void => {
    const value = retained[left]
    retained[left] = retained[right]
    retained[right] = value
  }

  const diagnostics = await streamChannelHistory(historyDir, (row) => {
    if (!matchesChannelFilter(row, filter)) return
    if (extra && !extra(row)) return
    total += 1
    topics.add(row.topic)
    if (cap === 0) return
    const candidate = { row, order: nextOrder++ }
    if (retained.length < cap) {
      retained.push(candidate)
      let index = retained.length - 1
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2)
        if (!isWorse(retained[index], retained[parent])) break
        swap(index, parent)
        index = parent
      }
    } else if (retained[0] && isWorse(retained[0], candidate)) {
      retained[0] = candidate
      let index = 0
      while (true) {
        const left = index * 2 + 1
        const right = left + 1
        let oldest = index
        if (left < retained.length && isWorse(retained[left], retained[oldest])) oldest = left
        if (right < retained.length && isWorse(retained[right], retained[oldest])) oldest = right
        if (oldest === index) break
        swap(index, oldest)
        index = oldest
      }
    }
    noteRetained(retained.length)
  })

  retained.sort((left, right) => right.row.timestamp.localeCompare(left.row.timestamp) || left.order - right.order)
  noteRetained(retained.length)
  return { rows: retained.map(({ row }) => row), total, topics: Array.from(topics).sort(), diagnostics }
}

/**
 * Aggregates topic summaries by streaming, retaining one entry per distinct topic rather than every
 * message. Distinct topics are bounded by the workspace's shape; messages are not.
 */
async function summarizeChannelTopicsStreaming(
  historyDir: string,
  filter: { topic?: string; from?: number; to?: number }
): Promise<{ summaries: ChannelTopicSummary[]; diagnostics: ChannelReadDiagnostics }> {
  const map = new Map<string, ChannelTopicSummary>()
  const diagnostics = await streamChannelHistory(historyDir, (row) => {
    if (!matchesChannelFilter(row, filter)) return
    const existing = map.get(row.topic)
    if (!existing) {
      map.set(row.topic, {
        topic: row.topic,
        totalMessages: 1,
        lastTimestamp: row.timestamp,
        lastSender: row.sender || null,
        lastMessage: row.message
      })
      return
    }
    existing.totalMessages += 1
    if (row.timestamp > existing.lastTimestamp) {
      existing.lastTimestamp = row.timestamp
      existing.lastSender = row.sender || null
      existing.lastMessage = row.message
    }
  })
  return {
    summaries: Array.from(map.values()).sort((a, b) => b.lastTimestamp.localeCompare(a.lastTimestamp)),
    diagnostics
  }
}

async function readMemorySearchOptions(
  adapter: StorageAdapter,
  eventsDir: string,
  namespace: string
): Promise<MemorySearchOptions> {
  // Event history can be large on a cold host. Search options are advisory filters, so cache the
  // expensive 90-day scan briefly rather than making every first Memory-tab visit compete with
  // the overview requests and startup work.
  const cacheKey = `${adapter.engine}:${eventsDir}:${namespace}`
  const now = Date.now()
  const cached = memorySearchOptionsCache.get(cacheKey)
  if (cached && cached.expiresAt > now) return cached.value
  let scopeRows: Array<{ scope: string | null }>
  let sessionRows: Array<{ agent: string | null; metadataJson: string | null }>
  let memoryTypeRows: Array<{ memoryType: string | null }>
  let topicRows: Array<{ topic: string | null }>

  if (adapter.engine === 'postgres') {
    const pool = adapter.requirePostgres()
    scopeRows = (await pool.query<{ scope: string | null }>(
      'SELECT DISTINCT scope AS scope FROM memory_docs ORDER BY scope ASC'
    )).rows
    sessionRows = (await pool.query<{ agent: string | null; metadataJson: string | null }>(
      'SELECT agent AS agent, metadata_json AS "metadataJson" FROM sessions'
    )).rows
    memoryTypeRows = (await pool.query<{ memoryType: string | null }>(
      'SELECT DISTINCT memory_type AS "memoryType" FROM memory_docs WHERE memory_type IS NOT NULL AND memory_type != \'\' ORDER BY memory_type ASC'
    )).rows
    topicRows = (await pool.query<{ topic: string | null }>(
      'SELECT DISTINCT topic AS topic FROM memory_docs WHERE topic IS NOT NULL AND topic != \'\' ORDER BY topic ASC'
    )).rows
  } else {
    const db = adapter.requireSqlite()
    scopeRows = db.prepare('SELECT DISTINCT scope as scope FROM memory_docs ORDER BY scope ASC')
      .all() as Array<{ scope: string | null }>
    sessionRows = db.prepare('SELECT agent as agent, metadata_json as metadataJson FROM sessions')
      .all() as Array<{ agent: string | null; metadataJson: string | null }>
    memoryTypeRows = db.prepare('SELECT DISTINCT memory_type as memoryType FROM memory_docs WHERE memory_type IS NOT NULL AND memory_type != \'\' ORDER BY memory_type ASC')
      .all() as Array<{ memoryType: string | null }>
    topicRows = db.prepare('SELECT DISTINCT topic as topic FROM memory_docs WHERE topic IS NOT NULL AND topic != \'\' ORDER BY topic ASC')
      .all() as Array<{ topic: string | null }>
  }

  const scopes = scopeRows
    .map((row) => row.scope || '')
    .filter((scope): scope is string => (MEMORY_SCOPES as readonly string[]).includes(scope))

  const agents = new Set<string>()
  for (const row of sessionRows) {
    if (!row.agent) continue
    const meta = parseJsonObject(row.metadataJson)
    if (readNamespace(meta) !== namespace) continue
    const normalized = normalizeAllowedAgent(row.agent)
    if (normalized) agents.add(normalized)
  }

  const recentEvents = readMemoryEvents(eventsDir, {
    namespace,
    from: Date.now() - 90 * 24 * 60 * 60 * 1000
  })
  for (const entry of recentEvents) {
    if (!entry.actorAgent) continue
    const normalized = normalizeAllowedAgent(entry.actorAgent)
    if (normalized) agents.add(normalized)
  }

  const value = {
    scopes: Array.from(new Set(scopes)).sort(),
    agents: Array.from(agents).sort(),
    memoryTypes: memoryTypeRows.map((row) => row.memoryType || '').filter(Boolean),
    topics: topicRows.map((row) => row.topic || '').filter(Boolean),
    dayOptions: [1, 3, 7, 14, 30, 90]
  }
  memorySearchOptionsCache.set(cacheKey, { value, expiresAt: now + MEMORY_SEARCH_OPTIONS_CACHE_TTL_MS })
  return value
}

function summarizeMemoryEvents(rows: MemoryEventRecord[]): Record<string, unknown> {
  const byAction: Record<string, number> = {}
  const byEntity: Record<string, number> = {}
  for (const row of rows) {
    byAction[row.action] = (byAction[row.action] || 0) + 1
    byEntity[row.entity] = (byEntity[row.entity] || 0) + 1
  }
  return {
    total: rows.length,
    byAction,
    byEntity
  }
}

async function countMemoryDocs(adapter: StorageAdapter): Promise<number> {
  if (adapter.engine === 'postgres') {
    const result = await adapter.requirePostgres().query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM memory_docs'
    )
    return Number(result.rows[0]?.count || 0)
  }
  const row = adapter.requireSqlite()
    .prepare('SELECT COUNT(*) as count FROM memory_docs')
    .get() as { count: number }
  return Number(row.count || 0)
}

function splitCsv(input: string | null): string[] {
  if (!input) return []
  return input.split(',').map((item) => item.trim()).filter(Boolean)
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function isStaleSession(updatedAt: string): boolean {
  const updated = Date.parse(updatedAt)
  if (!Number.isFinite(updated)) return true
  return Date.now() - updated > 10 * 60 * 1000
}

function truncateText(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, max)}...`
}

function buildTerminalLaunchCommand(input: {
  family: string
  cwd: string
  workspaceId: string
  agentId: string
  codorqSessionId?: string
  model?: string
  runtimeRoot: string
}): string {
  return buildAgentLaunchCommand(input)
}

function buildStartupPrompt(input: {
  workspaceId: string
  workspaceTitle: string
  agentId: string
  roles: string
  primaryRole: string
}): string {
  return [
    `You are the ${input.primaryRole} terminal agent for Codorq workspace ${input.workspaceId} (${input.workspaceTitle}).`,
    `Your Codorq agent instance id is ${input.agentId}. Your assigned roles are: ${input.roles}.`,
    'First, load Codorq workspace bootstrap for this workspace and align with the current summary task and workflow gate.',
    'If you have not yet registered your live terminal session in Codorq memory, do that now and keep Codorq updated as you work.',
    'Codorq MCP is your source of truth; do not rely on terminal chat history or guessed SQL for state.',
    'Durable discipline is mandatory: persist all task updates, review findings, or QA results through MCP tools BEFORE reporting completion in the terminal.'
  ].join(' ')
}

async function startWorkflowPackage(input: {
  service: MemoryService
  namespace: string
  workspaceId: string
  summaryTaskId: string
  workflow: WorkflowType
  taskKind: TaskKind
  title: string
  spec: string
  planningSlaSize: PlanningSlaSize
  roster: unknown[]
  actor: string
}) {
  const existingMetadata = (await input.service.getTaskDetailAsync(input.summaryTaskId))?.metadata
  const workflowState = defaultWorkflowStateForStart({
    workflow: input.workflow,
    title: input.title,
    spec: input.spec,
    roster: normalizeRoster(input.roster)
  })
  const planningSla = input.workflow === 'delivery'
    ? buildPlanningSlaWindow(input.planningSlaSize)
    : undefined
  const summaryTask = await input.service.updateTaskAsync({
    id: input.summaryTaskId,
    actorAgent: 'human',
    metadata: writeWorkflowState(
      {
        ...(existingMetadata || {}),
        workspaceId: input.workspaceId,
        planningSlaSize: planningSla?.size,
        planningStartedAt: planningSla?.startAt,
        decisionGateAt: planningSla?.decisionGateAt,
        lockGateAt: planningSla?.lockGateAt,
        planningDeadlineAt: planningSla?.planningDeadlineAt,
        planningSlaIsMaxWindow: planningSla ? true : undefined
      },
      workflowState
    )
  })
  await input.service.upsertSummaryWorkflowStateAsync({
    summaryTaskId: input.summaryTaskId,
    workspaceId: input.workspaceId,
    state: workflowState,
    metadata: {
      actor: input.actor,
      taskKind: input.taskKind,
      planningSla
    }
  })
  await input.service.replaceSummaryWorkflowRosterSlotsAsync({
    summaryTaskId: input.summaryTaskId,
    workspaceId: input.workspaceId,
    phase: workflowState.phase,
    roster: workflowState.starterRoster || []
  })

  const templates = workflowTemplates(input.workflow, input.taskKind)
  const createdTasks = await Promise.all(templates.map((template) =>
    input.service.createTaskAsync({
      listId: `${input.namespace}::workspace-${input.workspaceId}`,
      title: template.title,
      description: template.description,
      status: 'draft',
      priority: template.priority,
      ownerAgent: 'human',
      actorAgent: 'human',
      metadata: {
        workspaceId: input.workspaceId,
        parentTaskId: input.summaryTaskId,
        kind: template.kind,
        requiredRoles: template.requiredRoles,
        acceptanceCriteria: template.acceptanceCriteria,
        testPlan: template.testPlan,
        workflow: workflowState.workflow,
        starterTitle: input.title,
        starterSpec: input.spec || undefined,
        planningSlaSize: planningSla?.size,
        planningStartedAt: planningSla?.startAt,
        decisionGateAt: planningSla?.decisionGateAt,
        lockGateAt: planningSla?.lockGateAt,
        planningDeadlineAt: planningSla?.planningDeadlineAt,
        planningSlaIsMaxWindow: planningSla ? true : undefined
      }
    })
  ))

  const createdByKind = new Map(createdTasks.map((task) => [String(task.metadata?.kind || ''), task]))
  const dependencyPairs = workflowDependencies(input.workflow, createdByKind)
  for (const [taskId, dependsOnTaskId] of dependencyPairs) {
    await input.service.addTaskDependencyAsync({
      taskId,
      dependsOnTaskId,
      depType: 'blocks',
      actorAgent: 'human'
    })
  }

  return { summaryTask, createdTasks }
}

async function approveWorkflowPackage(input: {
  service: MemoryService
  summaryTaskId: string
  actor: string
}) {
  const summary = await input.service.getTaskDetailAsync(input.summaryTaskId)
  const metadata = summary?.metadata || {}
  const workflowState = await input.service.getSummaryWorkflowStateAsync(input.summaryTaskId, metadata)
  const workflow = workflowState?.workflow || 'delivery'
  if (workflow !== 'delivery') {
    throw new Error('Only delivery workflows require explicit plan approval.')
  }
  const children = summary
    ? (await input.service.getTaskGraphAsync(summary.listId)).tasks
        .filter((task) => task.metadata?.parentTaskId === input.summaryTaskId)
        .map((task) => ({
          id: task.id,
          title: task.title,
          status: task.status,
          metadata: task.metadata || undefined
        }))
    : []
  if (children.length === 0) {
    throw new Error('No planning child tasks found for this summary task.')
  }
  const incomplete = children.filter(
    (task) => isPlanningPrerequisiteTaskKind(task.metadata?.kind) && task.status !== 'done' && task.status !== 'cancelled'
  )
  if (incomplete.length > 0) {
    throw new Error(`Planning is not complete. Remaining tasks: ${incomplete.map((task) => task.title).join(', ')}`)
  }
  const workspaceId =
    readOptionalString(metadata.workspaceId) ||
    children.map((child) => readOptionalString(child.metadata?.workspaceId)).find(Boolean)
  if (!workspaceId) {
    throw new Error('Unable to resolve workspaceId for summary workflow approval.')
  }
  const nextState = {
    workflow: 'delivery' as const,
    phase: 'planning' as const,
    planStatus: 'approved' as const,
    executionReady: false,
    starterSpec: workflowState?.starterSpec,
    starterTitle: workflowState?.starterTitle,
    starterRoster: workflowState?.starterRoster
  }
  const task = await input.service.updateTaskAsync({
    id: input.summaryTaskId,
    actorAgent: 'human',
    metadata: writeWorkflowState(
      {
        ...metadata,
        approvedAt: new Date().toISOString(),
        approvedBy: input.actor
      },
      {
        workflow: 'delivery',
        phase: 'planning',
        planStatus: 'approved',
        executionReady: false
      }
    )
  })
  await input.service.upsertSummaryWorkflowStateAsync({
    summaryTaskId: input.summaryTaskId,
    workspaceId,
    state: nextState,
    metadata: {
      approvedAt: new Date().toISOString(),
      approvedBy: input.actor
    }
  })
  return task
}

async function releaseWorkflowExecution(input: {
  service: MemoryService
  summaryTaskId: string
  actor: string
}) {
  const summary = await input.service.getTaskDetailAsync(input.summaryTaskId)
  const metadata = summary?.metadata || {}
  const workflowState = await input.service.getSummaryWorkflowStateAsync(input.summaryTaskId, metadata)
  const workflow = workflowState?.workflow || 'delivery'
  const workspaceId = readOptionalString(metadata.workspaceId) || workflowState?.workspaceId
  if (workflow !== 'delivery') {
    throw new Error('Release execution is only valid for delivery workflows.')
  }
  if (!workspaceId) {
    throw new Error('Unable to resolve workspaceId for workflow execution release.')
  }
  if (workflowState?.planStatus !== 'approved') {
    throw new Error('The plan must be approved before execution can be released.')
  }
  const nextState = {
    workflow: 'delivery' as const,
    phase: 'execution' as const,
    planStatus: 'approved' as const,
    executionReady: true,
    starterSpec: workflowState?.starterSpec,
    starterTitle: workflowState?.starterTitle,
    starterRoster: workflowState?.starterRoster
  }
  const task = await input.service.updateTaskAsync({
    id: input.summaryTaskId,
    actorAgent: 'human',
    metadata: writeWorkflowState(
      {
        ...metadata,
        releasedAt: new Date().toISOString(),
        releasedBy: input.actor
      },
      {
        workflow: 'delivery',
        phase: 'execution',
        planStatus: 'approved',
        executionReady: true
      }
    )
  })
  await input.service.upsertSummaryWorkflowStateAsync({
    summaryTaskId: input.summaryTaskId,
    workspaceId,
    state: nextState,
    metadata: {
      releasedAt: new Date().toISOString(),
      releasedBy: input.actor
    }
  })
  // The operator release releases the summary's planned children too, like summary_workflow_release
  // (task e342a021).
  const children = await releasePlannedSummaryChildrenAsync(input.service, { summaryTaskId: input.summaryTaskId, listId: task.listId, actorAgent: 'human' })
  return { ...task, releasedChildTaskIds: children.released, refusedChildReleases: children.refused }
}

function normalizeRoster(roster: unknown[]): WorkflowRosterEntry[] {
  return roster
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => ({
      family: typeof entry.family === 'string' ? entry.family : 'codex',
      role: typeof entry.role === 'string' ? entry.role : 'dev',
      label: typeof entry.label === 'string' ? entry.label : undefined,
      intervalSec: typeof entry.intervalSec === 'string' || typeof entry.intervalSec === 'number' ? entry.intervalSec : undefined,
      model: typeof entry.model === 'string' ? entry.model : undefined,
      profile: typeof entry.profile === 'string' ? entry.profile : undefined
    }))
}

function slugifyWorkspaceId(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || `workspace-${Date.now()}`
}

function workflowTemplates(workflow: WorkflowType, taskKind: TaskKind) {
  if (workflow === 'review') {
    return [
      {
        kind: taskKind,
        title: 'Perform primary review',
        description: 'Inspect the review target, record findings, and highlight concrete risks or issues.',
        requiredRoles: ['reviewer', 'lead'],
        acceptanceCriteria: ['Primary review completed', 'Findings recorded in Codorq'],
        testPlan: ['Review the target artifact and capture actionable findings'],
        priority: 1
      },
      {
        kind: 'qa_validation',
        title: 'Validate review coverage',
        description: 'Check whether the review covered test, regression, and acceptance risk areas.',
        requiredRoles: ['qa', 'reviewer'],
        acceptanceCriteria: ['Coverage gaps identified or explicitly ruled out'],
        testPlan: ['Inspect changed areas and verify coverage expectations'],
        priority: 2
      },
      {
        kind: 'coordination',
        title: 'Prepare review synthesis',
        description: 'Summarize findings, unresolved questions, and recommended next actions.',
        requiredRoles: ['lead', 'reviewer'],
        acceptanceCriteria: ['Synthesis prepared', 'Open questions called out'],
        testPlan: ['Ensure all findings are represented in the synthesis'],
        priority: 2
      }
    ]
  }

  if (workflow === 'analysis') {
    return [
      {
        kind: 'spec_prep',
        title: 'Prepare analysis packet',
        description: 'Clarify the question, collect context, and define the analysis scope.',
        requiredRoles: ['lead', 'reviewer'],
        acceptanceCriteria: ['Scope defined', 'Inputs clarified'],
        testPlan: ['Verify the analysis scope matches the summary task'],
        priority: 1
      },
      {
        kind: 'research',
        title: 'Produce analysis findings',
        description: 'Investigate the topic and capture concrete findings, risks, and options.',
        requiredRoles: ['lead', 'reviewer', 'qa'],
        acceptanceCriteria: ['Findings documented', 'Options compared'],
        testPlan: ['Check that major risks and tradeoffs are covered'],
        priority: 2
      }
    ]
  }

  return [
    {
      kind: 'plan_prep',
      title: 'Prepare implementation plan',
      description: 'Lead prepares the initial delivery plan, work breakdown, and role mapping.',
      requiredRoles: ['lead'],
      acceptanceCriteria: ['Initial plan drafted', 'Execution tasks identified'],
      testPlan: ['Plan covers scope, dependencies, and role split'],
      priority: 1
    },
    {
      kind: 'plan_review',
      title: 'Review implementation plan',
      description: 'Review the plan for gaps, sequencing issues, and delivery risks.',
      requiredRoles: ['reviewer', 'lead'],
      acceptanceCriteria: ['Plan review feedback recorded'],
      testPlan: ['Review for missing steps, risks, and weak assumptions'],
      priority: 2
    },
    {
      kind: 'qa_strategy',
      title: 'Define QA strategy',
      description: 'Prepare the test strategy, acceptance criteria, and validation approach before implementation starts.',
      requiredRoles: ['qa'],
      acceptanceCriteria: ['QA strategy documented', 'Acceptance checks defined'],
      testPlan: ['Ensure validation covers unit, integration, and acceptance expectations where relevant'],
      priority: 2
    },
    {
      kind: 'spec_prep',
      title: 'Clarify open spec questions',
      description: 'Resolve unclear requirements, dependencies, or architectural questions before execution.',
      requiredRoles: ['lead', 'reviewer'],
      acceptanceCriteria: ['Open questions tracked', 'Clarifications recorded'],
      testPlan: ['Confirm ambiguities are explicit and assigned'],
      priority: 2
    },
    {
      kind: 'approval',
      title: 'Approve execution plan',
      description: 'Human and lead confirm that planning is complete and execution may start.',
      requiredRoles: ['lead'],
      acceptanceCriteria: ['Approval decision recorded', 'Execution readiness updated'],
      testPlan: ['Verify all planning tasks are complete before approval'],
      priority: 3
    }
  ]
}

function workflowDependencies(
  workflow: WorkflowType,
  createdByKind: Map<string, { id: string }>
): Array<[string, string]> {
  const out: Array<[string, string]> = []
  if (workflow === 'delivery') {
    const planPrep = createdByKind.get('plan_prep')?.id
    const planReview = createdByKind.get('plan_review')?.id
    const qaStrategy = createdByKind.get('qa_strategy')?.id
    const specPrep = createdByKind.get('spec_prep')?.id
    const approval = createdByKind.get('approval')?.id
    if (planPrep && planReview) out.push([planReview, planPrep])
    if (planPrep && qaStrategy) out.push([qaStrategy, planPrep])
    if (planPrep && specPrep) out.push([specPrep, planPrep])
    if (approval && planReview) out.push([approval, planReview])
    if (approval && qaStrategy) out.push([approval, qaStrategy])
    if (approval && specPrep) out.push([approval, specPrep])
  } else if (workflow === 'review') {
    const primary = createdByKind.get('pr_review')?.id || createdByKind.get('doc_review')?.id
    const qaValidation = createdByKind.get('qa_validation')?.id
    const synthesis = createdByKind.get('coordination')?.id
    if (primary && qaValidation) out.push([qaValidation, primary])
    if (primary && synthesis) out.push([synthesis, primary])
    if (qaValidation && synthesis) out.push([synthesis, qaValidation])
  } else {
    const specPrep = createdByKind.get('spec_prep')?.id
    const research = createdByKind.get('research')?.id
    if (specPrep && research) out.push([research, specPrep])
  }
  return out
}

function readNamespace(metadata: Record<string, unknown> | null): string {
  const raw = metadata?.namespace
  if (typeof raw !== 'string' || !raw.trim()) return 'work'
  return normalizeNamespace(raw)
}

export function normalizeNamespace(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized || 'work'
}

function parseEpoch(raw: string | null): number | undefined {
  if (!raw) return undefined
  const asNumber = Number(raw)
  if (Number.isFinite(asNumber) && asNumber > 0) return Math.floor(asNumber)
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return undefined
  return parsed
}

function withinRange(timestamp: string, from?: number, to?: number): boolean {
  const value = Date.parse(timestamp)
  if (!Number.isFinite(value)) return false
  if (from !== undefined && value < from) return false
  if (to !== undefined && value > to) return false
  return true
}

export function toPositiveInt(raw: string | null, fallback: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.floor(parsed)
}

function toOptionalPositiveInt(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return Math.floor(parsed)
}

const WORKSPACE_GLOBAL_MEMORY_SCOPES = new Set(['global', 'preferences', 'lessons'])

type MemorySearchVisibility = 'workspace' | 'global'

function normalizeWorkspaceMemoryPath(value: string): string {
  return value.replace(/\/+$/, '')
}

function workspaceMemoryPaths(workspace: { paths?: string[]; primaryPath?: string | null }): string[] {
  return Array.from(new Set([
    ...(workspace.paths ?? []),
    workspace.primaryPath ?? undefined
  ]
    .filter((value): value is string => Boolean(value?.trim()))
    .map((value) => normalizeWorkspaceMemoryPath(value))))
}

function memoryProjectPathInWorkspace(projectPath: string | undefined, workspacePaths: string[]): boolean {
  if (!projectPath) return false
  const normalized = normalizeWorkspaceMemoryPath(projectPath)
  return workspacePaths.some((workspacePath) => normalized === workspacePath || normalized.startsWith(`${workspacePath}/`))
}

function annotateWorkspaceMemorySearchResults<T extends { scope?: string; projectPath?: string }>(
  results: T[],
  workspaceId: string,
  workspacePaths: string[],
  limit: number
): Array<T & { visibility: MemorySearchVisibility; visibilityReason: string; workspaceId: string }> {
  const annotated: Array<T & { visibility: MemorySearchVisibility; visibilityReason: string; workspaceId: string }> = []
  for (const result of results) {
    if (memoryProjectPathInWorkspace(result.projectPath, workspacePaths)) {
      annotated.push({
        ...result,
        workspaceId,
        visibility: 'workspace',
        visibilityReason: `projectPath is inside workspace ${workspaceId}`
      })
      continue
    }
    if (!result.projectPath && result.scope && WORKSPACE_GLOBAL_MEMORY_SCOPES.has(result.scope)) {
      annotated.push({
        ...result,
        workspaceId,
        visibility: 'global',
        visibilityReason: `${result.scope} memory is cross-workspace`
      })
    }
  }
  return annotated.slice(0, limit)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function paginate<T>(items: T[], page: number, pageSize: number): Paged<T> {
  const total = items.length
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize)
  const safePage = totalPages === 0 ? 1 : clamp(page, 1, totalPages)
  const start = (safePage - 1) * pageSize
  const end = start + pageSize
  return {
    page: safePage,
    pageSize,
    total,
    totalPages,
    items: items.slice(start, end)
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks = await readBodyWithinLimit(req)
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf-8').trim()
  if (!text) return {}
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body.')
  }
  return parsed as Record<string, unknown>
}

async function canConnectSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath)
    const timeout = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, 300)
    socket.once('error', () => {
      clearTimeout(timeout)
      resolve(false)
    })
    socket.once('connect', () => {
      clearTimeout(timeout)
      socket.end()
      resolve(true)
    })
  })
}

function detectContentType(path: string): string {
  const extension = extname(path).toLowerCase()
  if (extension === '.html') return 'text/html; charset=utf-8'
  if (extension === '.css') return 'text/css; charset=utf-8'
  if (extension === '.js') return 'application/javascript; charset=utf-8'
  if (extension === '.mjs') return 'application/javascript; charset=utf-8'
  if (extension === '.json') return 'application/json; charset=utf-8'
  if (extension === '.svg') return 'image/svg+xml'
  if (extension === '.png') return 'image/png'
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg'
  if (extension === '.woff') return 'font/woff'
  if (extension === '.woff2') return 'font/woff2'
  return 'application/octet-stream'
}

export function json(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body, null, 2))
}

function text(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.end(body)
}

function redirect(res: ServerResponse, location: string): void {
  res.statusCode = 302
  res.setHeader('Location', location)
  res.end('')
}

function serveShippedDoc(res: ServerResponse, pathname: string): void {
  const doc = resolveShippedDoc(runtimeRootDir, pathname)
  if (!doc) {
    text(res, 404, 'This document is not part of this installation.')
    return
  }
  res.statusCode = 200
  res.setHeader('Content-Type', doc.contentType)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(readFileSync(doc.path))
}

function serveQuickStartArtifact(res: ServerResponse, pathname: string): void {
  const fileName = pathname.endsWith('.html') ? 'QUICK_START.html' : 'QUICK_START.md'
  const artifactPath = join(runtimeRootDir, 'docs', 'user', fileName)
  if (!existsSync(artifactPath) || !statSync(artifactPath).isFile()) {
    text(res, 404, 'Quick Start artifact is not present in this installation.')
    return
  }
  res.statusCode = 200
  res.setHeader('Content-Type', fileName.endsWith('.html')
    ? 'text/html; charset=utf-8'
    : 'text/markdown; charset=utf-8')
  res.end(readFileSync(artifactPath))
}

export async function overlayConversationMessageSenders(
  service: Pick<MemoryService, 'getAgentInstanceByIdAsync'>,
  workspaceId: string,
  messages: Array<{ role: string; agentId: string; displayName?: string | null }>
): Promise<void> {
  // Capture can store a message without a display name, or with the raw id / internal logical name
  // in its place. Name the sender from its agent record, only when that record belongs to this workspace.
  const agentsById = new Map<string, { displayName: string; logicalName: string } | null>()
  for (const message of messages) {
    if (message.role !== 'agent') continue
    if (!agentsById.has(message.agentId)) {
      const agent = await service.getAgentInstanceByIdAsync(message.agentId)
      agentsById.set(message.agentId, agent?.workspaceId === workspaceId ? agent : null)
    }
    const agent = agentsById.get(message.agentId)
    if (!agent?.displayName) continue
    if (!message.displayName || message.displayName === message.agentId || message.displayName === agent.logicalName) {
      message.displayName = agent.displayName
    }
  }
}
