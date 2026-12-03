import type { MemoryLoopVectorConfig } from './memory-loop-search.js'
import type { MemoryEventLogger } from '../memory/events.js'
import type { MemoryPolicy } from '../memory/policy.js'
import type { MemorySensitivity } from '../memory/sensitivity.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import type { ServiceLifetime } from '../runtime/service-lifetime.js'
import type { SemanticRuntimeConfig } from '../semantic/provider.js'
import type { PaneProcessLister, TmuxRunner, AsyncTmuxRunner } from '../terminal/tmux-orchestrator.js'
import type { ContextResetOpenFile } from './context-reset-source.js'

export interface MemoryServiceOptions {
  // Internal lifetime sharing only; never carries operator/actor/session authority.
  lifetime?: ServiceLifetime
  lifetimeOwner?: boolean
  redactSensitive: boolean
  dataDir?: string
  memoryDir?: string
  longTermMemoryPath?: string
  namespace: string
  agentHeartbeatTtlMs?: number
  jiraInProgressSyncEnabled?: boolean
  agentActivityTtlMs?: number
  semantic: SemanticRuntimeConfig
  policy: MemoryPolicy
  sensitivity: MemorySensitivity
  eventLogger?: MemoryEventLogger
  runtimeLogger?: RuntimeLogger
  mcpSessionId?: string
  // The agent occupying the calling MCP transport, resolved by the MCP layer from a verified binding.
  // Never taken from tool arguments; floor overrides and protected downgrades read this authority.
  verifiedActorAgentId?: string
  /** Explicit programmatic opt-in only; absent by default, never accepted from MCP input. */
  memoryLoopVector?: MemoryLoopVectorConfig
  // Internal authority granted only by the origin-checked local operator HTTP route.
  verifiedOperator?: boolean
  mcpRuntimeSessionId?: string
  channelSocketPath?: string
  agentWorktree?: {
    enabled: boolean
    // Explicit legacy root (`<baseDir>/<workspaceId>/<agentId>`); without it the worktree goes under
    // the workspace's own permitted root.
    baseDir?: string
  }
  capabilityDownwardFenceDelta?: number
  // Pair a custom synchronous delivery adapter with an explicitly asynchronous capture adapter.
  tmuxRunnerAsync?: AsyncTmuxRunner
  tmuxRunner?: TmuxRunner
  processLister?: PaneProcessLister
  processStartTimeReader?: (pid: number) => string | null
  // Internal read-only reset source evidence; never exposed through tool input.
  contextResetOpenFiles?: (pid: number) => readonly ContextResetOpenFile[]
  contextResetCodexSessionsRoot?: string
  // Internal probe injection for isolated crash-recovery tests; never accepted from tool input.
  hostBootTimeReader?: () => number | null
  hostMachineIdReader?: () => string | null
  // Pair a synchronous simulated terminal with a simulated settle clock in tests.
  // Real terminal callers omit this and retain the production delivery delays.
  tmuxDeliverySleeper?: (ms: number) => void
  schedulerDisabled?: boolean
  autoContinueDisabled?: boolean
  preStaleHeartbeatDisabled?: boolean
  preStaleHeartbeatMarginMs?: number
  wakeIdleIntervalMs?: number
  wakeLeadDebounceMs?: number
  wakeLeadActivityWindowMs?: number
  wakeAckTimeoutMs?: number
  wakeAckMaxRetries?: number
  // A retry cap is a delivery-epoch safeguard, not a permanent identity penalty.
  wakeRetryCapQuietMs?: number
  backgroundTimersDisabled?: boolean
  // Skips the startup sweeps in init (stale-agent expiry, duplicate-binding collapse, mirror
  // backfill). The web server builds one service per request, and running these writes from every
  // GET let concurrent requests deadlock on agent_instances rows; the long-lived runtime service
  // and its reaper still run them.
  startupSweepsDisabled?: boolean
  wakeLeadCooldownMs?: number
  // How long an eligible idle actor may sit on a dispatched task before the
  // watchdog stops reading its availability as progress (AC2, default 90s).
  workConservationGraceMs?: number
  wakeAssignedNotClaimedTimeoutMs?: number
  wakeInputRecheckDelayMs?: number
  panePromptMaxBytes?: number
  wakeReadyLowWatermark?: number
  // Ready work each lane (dev/review/qa) should hold while it has live agents; see capacity-runway.ts.
  wakeRunwayMinReadyPerLane?: number
  curatedMemoryBudgetChars?: number
  // How long (ms) leadState='missing' must persist before a consistency alert
  // fires. Defaults to 10 minutes (600_000 ms). Set to 0 to disable.
  leadMissingAlertThresholdMs?: number
  // Production floors on lead and worker wake spacing and the cap on the lead no-op backoff
  // (task 8cffb07b); unset means the built-in 120 s / 240 s / 30x, and zero floors under test.
  wakeLeadFloorMs?: number
  wakeWorkerFloorMs?: number
  wakeLeadBackoffMaxMultiplier?: number
  // A routine lead wake still unacknowledged after this long is redelivered once, then notified
  // once (task 88e6a549); unset means 20 minutes, 0 disables both.
  wakeLeadPendingExpiryMs?: number
}
