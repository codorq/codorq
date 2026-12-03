import { homedir } from 'node:os'
import { join } from 'node:path'
import { normalizePolicy, type MemoryPolicy } from './memory/policy.js'
import { normalizeSensitivity, type MemorySensitivity } from './memory/sensitivity.js'
import type { SemanticProvider } from './semantic/provider.js'
import { activatePrivateRuntimePermissions } from './runtime/file-permissions.js'
import type { MemoryServiceOptions } from './core/service.js'

export interface PostgresConfig {
  url?: string
  host: string
  port: number
  user?: string
  password?: string
  database: string
  schema?: string
  ssl?: boolean
  sslRejectUnauthorized?: boolean
  ftsConfig?: string
}

export type WorktreePolicy = 'per-role' | 'always' | 'never' | 'manual'
export type WorktreeMode = 'none' | 'shared' | 'isolated'

export const DEFAULT_AGENT_HEARTBEAT_TTL_MS = 10 * 60 * 1000
export const MIN_AGENT_HEARTBEAT_TTL_MS = 60 * 1000
export const MAX_AGENT_HEARTBEAT_TTL_MS = 24 * 60 * 60 * 1000

export const JIRA_IN_PROGRESS_SYNC_ENV_VAR = 'CODORQ_JIRA_IN_PROGRESS_SYNC_ENABLED'

export interface MemoryConfig {
  dataDir: string
  dbPath: string
  dbEngine: 'sqlite' | 'postgres'
  localDev: boolean
  postgres: PostgresConfig
  memoryDir: string
  longTermMemoryPath: string
  namespace: string
  policy: MemoryPolicy
  sensitivity: MemorySensitivity
  profile: 'default' | 'clawd'
  retentionPolicy: 'ttl' | 'forever'
  redactSensitive: boolean
  ttlDays: number
  agentHeartbeatTtlMs: number
  jiraInProgressSyncEnabled: boolean
  watcher: {
    enabled: boolean
    debounceMs: number
    pollMs: number
  }
  semantic: {
    enabled: boolean
    provider: SemanticProvider
    model: string
    dims: number
    minScore: number
    maxCandidates: number
    scoreWeight: number
    vectorWeight: number
    ftsWeight: number
    embedCommand?: string
    endpoint?: string
    apiKey?: string
    commandTimeoutMs: number
    httpTimeoutMs: number
  }
  events: {
    enabled: boolean
    dir: string
  }
  logging: {
    enabled: boolean
    dir: string
    console: boolean
    minLevel: 'debug' | 'info' | 'warn' | 'error'
    consoleMinLevel?: 'debug' | 'info' | 'warn' | 'error'
  }
  scheduler: {
    disabled: boolean
    autoContinueDisabled: boolean
    preStaleHeartbeatDisabled: boolean
    preStaleHeartbeatMarginMs: number
    idleWakeIntervalMs: number
    leadWakeDebounceMs: number
    leadActivityWindowMs: number
    leadWakeCooldownMs: number
    wakeAckTimeoutMs: number
    wakeAckMaxRetries: number
    wakeRetryCapQuietMs: number
    wakeInputRecheckDelayMs: number
    panePromptMaxBytes: number
    assignedNotClaimedTimeoutMs: number
    workConservationGraceMs: number
    leadMissingAlertThresholdMs: number
    leadWakeFloorMs: number
    workerWakeFloorMs: number
    leadWakeBackoffMaxMultiplier: number
    leadWakePendingExpiryMs: number
    readyLowWatermark: number
    runwayMinReadyPerLane: number
  }
  snapshots: {
    dir: string
  }
  distillation: {
    enabled: boolean
    schedule: string
    timezone: string
    scope: string
    agentFamilies: string[]
    maxSessions: number
    requireReview: boolean
    agent: string
    command?: string
    locksDir: string
    logsDir: string
  }
  worktree: {
    policy: WorktreePolicy
    roleDefaults: Record<string, WorktreeMode>
  }
  capability: {
    downwardFenceDelta: number
  }
  cleanup: {
    tmpChatsDays: number
    tmpToolOutputsDays: number
    payloadCacheDays: number
    channelEventsDays: number
    diagnosticBundlesDays: number
    maxSizeChatsBytes: number
    maxSizeToolOutputsBytes: number
    maxSizePayloadCacheBytes: number
    maxSizeChannelEventsBytes: number
    maxSizeDiagnosticsBytes: number
    maxSizeLogsBytes: number
  }
}

export function loadConfig(options?: { migratePrivateState?: boolean }): MemoryConfig {
  const dataDir = process.env.CODORQ_DIR || join(homedir(), '.codorq')
  const dbPath = join(dataDir, 'memory.db')
  const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase()
  const dbEngine = normalizeDbEngine(process.env.CODORQ_DB_ENGINE, nodeEnv)
  const localDev = normalizeBoolean(process.env.CODORQ_LOCAL_DEV, false)
  const pgUrl = process.env.CODORQ_PG_URL
  const pgHost = process.env.CODORQ_PG_HOST || '127.0.0.1'
  const pgPort = Number(process.env.CODORQ_PG_PORT || '5432')
  const pgUser = process.env.CODORQ_PG_USER
  const pgPassword = process.env.CODORQ_PG_PASSWORD
  const pgDatabase = process.env.CODORQ_PG_DATABASE || 'codorq'
  const pgSsl = normalizeBoolean(process.env.CODORQ_PG_SSL, true)
  const pgSslRejectUnauthorized = normalizeBoolean(
    process.env.CODORQ_PG_SSL_REJECT_UNAUTHORIZED,
    true
  )
  const pgFtsConfig = normalizePostgresFtsConfig(process.env.CODORQ_PG_FTS_CONFIG)

  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const namespace = normalizeNamespace(process.env.CODORQ_NAMESPACE || 'work')
  const profile = (process.env.CODORQ_PROFILE || 'default').toLowerCase() === 'clawd'
    ? 'clawd'
    : 'default'
  const policy = normalizePolicy(
    process.env.CODORQ_POLICY || (profile === 'clawd' ? 'wide' : 'strict')
  )
  const sensitivity = normalizeSensitivity(
    process.env.CODORQ_SENSITIVITY,
    profile === 'clawd' ? 'confidential' : 'private'
  )
  const retentionPolicy = normalizeRetentionPolicy(
    process.env.CODORQ_RETENTION_POLICY,
    profile
  )
  const redactSensitive = (process.env.CODORQ_REDACT || 'true').toLowerCase() !== 'false'
  const ttlDays = Number(process.env.CODORQ_TTL_DAYS || '90')
  const agentHeartbeatTtlMs = normalizeAgentHeartbeatTtlMs(process.env.CODORQ_AGENT_HEARTBEAT_TTL_MS)
  const jiraInProgressSyncEnabled = normalizeBoolean(
    process.env[JIRA_IN_PROGRESS_SYNC_ENV_VAR],
    false
  )
  const watcherEnabled = normalizeBoolean(
    process.env.CODORQ_WATCH_ENABLED,
    profile === 'clawd'
  )
  const watcherDebounceMs = Number(process.env.CODORQ_WATCH_DEBOUNCE_MS || '600')
  const watcherPollMs = Number(
    process.env.CODORQ_WATCH_POLL_MS || (profile === 'clawd' ? '2500' : '0')
  )
  const semanticEnabled = (process.env.CODORQ_SEMANTIC_ENABLED || 'false').toLowerCase() === 'true'
  const semanticEmbedCommand = process.env.CODORQ_SEMANTIC_EMBED_CMD
  const semanticProvider = normalizeSemanticProvider(
    process.env.CODORQ_SEMANTIC_PROVIDER,
    semanticEmbedCommand
  )
  const semanticModel = process.env.CODORQ_SEMANTIC_MODEL || defaultSemanticModel(semanticProvider)
  const semanticDims = Number(process.env.CODORQ_SEMANTIC_DIMS || '384')
  const semanticMinScore = Number(process.env.CODORQ_SEMANTIC_MIN_SCORE || '0.22')
  const semanticMaxCandidates = Number(process.env.CODORQ_SEMANTIC_MAX_CANDIDATES || '400')
  const semanticScoreWeight = Number(process.env.CODORQ_SEMANTIC_SCORE_WEIGHT || '2')
  const semanticVectorWeight = Number(process.env.CODORQ_SEMANTIC_VECTOR_WEIGHT || '0.7')
  const semanticFtsWeight = Number(process.env.CODORQ_SEMANTIC_FTS_WEIGHT || '0.3')
  const semanticEndpoint = process.env.CODORQ_SEMANTIC_ENDPOINT || process.env.CODORQ_SEMANTIC_URL
  const semanticApiKey = process.env.CODORQ_SEMANTIC_API_KEY
  const semanticCommandTimeoutMs = Number(process.env.CODORQ_SEMANTIC_COMMAND_TIMEOUT_MS || '20000')
  const semanticHttpTimeoutMs = Number(process.env.CODORQ_SEMANTIC_HTTP_TIMEOUT_MS || '20000')
  const eventsEnabled = normalizeBoolean(
    process.env.CODORQ_EVENTS_ENABLED,
    true
  )
  const eventsDir = process.env.CODORQ_EVENTS_DIR || join(dataDir, 'events')
  const loggingEnabled = normalizeBoolean(process.env.CODORQ_LOGGING_ENABLED, true)
  const loggingDir = process.env.CODORQ_LOGGING_DIR || join(dataDir, 'runtime-logs')
  const loggingConsole = normalizeBoolean(process.env.CODORQ_LOGGING_CONSOLE, true)
  const loggingMinLevel = normalizeLogLevel(process.env.CODORQ_LOGGING_LEVEL)
  const loggingConsoleMinLevel = normalizeLogLevel(process.env.CODORQ_LOGGING_CONSOLE_LEVEL || 'warn')
  const schedulerDisabled = normalizeBoolean(process.env.CODORQ_SCHEDULER_DISABLED, false)
  const schedulerAutoContinueDisabled = normalizeBoolean(process.env.CODORQ_SCHEDULER_AUTO_CONTINUE_DISABLED, false)
  const schedulerPreStaleHeartbeatDisabled = normalizeBoolean(process.env.CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_DISABLED, false)
  const schedulerPreStaleHeartbeatMarginMs = Number(process.env.CODORQ_SCHEDULER_PRESTALE_HEARTBEAT_MARGIN_MS || '240000')
  const schedulerIdleWakeIntervalMs = Number(process.env.CODORQ_SCHEDULER_IDLE_WAKE_INTERVAL_MS || '120000')
  const schedulerLeadWakeDebounceMs = Number(process.env.CODORQ_SCHEDULER_LEAD_WAKE_DEBOUNCE_MS || '2000')
  const schedulerLeadActivityWindowMs = Number(process.env.CODORQ_SCHEDULER_LEAD_ACTIVITY_WINDOW_MS || '120000')
  const schedulerLeadWakeCooldownMs = Number(process.env.CODORQ_SCHEDULER_LEAD_WAKE_COOLDOWN_MS || '30000')
  const schedulerWakeAckTimeoutMs = Number(process.env.CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS || '30000')
  const schedulerWakeAckMaxRetries = Number(process.env.CODORQ_SCHEDULER_WAKE_ACK_MAX_RETRIES || '5')
  const schedulerWakeRetryCapQuietMs = Number(process.env.CODORQ_SCHEDULER_WAKE_RETRY_CAP_QUIET_MS || '600000')
  const schedulerWakeInputRecheckDelayMs = Number(process.env.CODORQ_SCHEDULER_WAKE_INPUT_RECHECK_DELAY_MS || '150')
  const panePromptMaxBytes = Number(process.env.CODORQ_PANE_PROMPT_MAX_BYTES || '4096')
  const schedulerAssignedNotClaimedTimeoutMs = Number(process.env.CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS || '120000')
  const schedulerWorkConservationGraceMs = Number(process.env.CODORQ_SCHEDULER_WORK_CONSERVATION_GRACE_MS || '90000')
  const schedulerLeadMissingAlertThresholdMs = Number(process.env.CODORQ_SCHEDULER_LEAD_MISSING_ALERT_THRESHOLD_MS || '600000')
  // Unlike the other timing knobs these bound wake delivery itself, so a mistyped value stops startup
  // instead of silently falling back (task 8cffb07b). Tests keep their historical zero floors.
  const schedulerLeadWakeFloorMs = readStrictIntegerEnv('CODORQ_SCHEDULER_LEAD_WAKE_FLOOR_MS', 0, 86_400_000, 'milliseconds')
    ?? (nodeEnv === 'test' ? 0 : 120_000)
  const schedulerWorkerWakeFloorMs = readStrictIntegerEnv('CODORQ_SCHEDULER_WORKER_WAKE_FLOOR_MS', 0, 86_400_000, 'milliseconds')
    ?? (nodeEnv === 'test' ? 0 : 240_000)
  const schedulerLeadWakeBackoffMaxMultiplier = readStrictIntegerEnv('CODORQ_SCHEDULER_LEAD_WAKE_BACKOFF_MAX_MULTIPLIER', 1, 1000, 'times the lead cooldown')
    ?? 30
  const schedulerLeadWakePendingExpiryMs = readStrictIntegerEnv('CODORQ_SCHEDULER_LEAD_WAKE_PENDING_EXPIRY_MS', 0, 86_400_000, 'milliseconds')
    ?? 1_200_000
  const schedulerReadyLowWatermark = Number(process.env.CODORQ_SCHEDULER_READY_LOW_WATERMARK || '1')
  const schedulerRunwayMinReadyPerLane = Number(process.env.CODORQ_SCHEDULER_RUNWAY_MIN_READY_PER_LANE || '1')
  const snapshotsDir = process.env.CODORQ_SNAPSHOTS_DIR || join(dataDir, 'snapshots')
  const distillationEnabled = normalizeBoolean(
    process.env.CODORQ_DISTILL_ENABLED ?? process.env.CODORQ_DREAMING_ENABLED,
    false
  )
  const distillationSchedule = process.env.CODORQ_DISTILL_SCHEDULE || process.env.CODORQ_DREAMING_SCHEDULE || '02:30'
  const distillationTimezone = process.env.CODORQ_DISTILL_TIMEZONE || process.env.CODORQ_DREAMING_TIMEZONE || 'local'
  const distillationScope = process.env.CODORQ_DISTILL_SCOPE || process.env.CODORQ_DREAMING_SCOPE || 'workspace'
  const distillationAgentFamilies = (
    process.env.CODORQ_DISTILL_AGENT_FAMILIES ||
    process.env.CODORQ_DREAMING_AGENT_FAMILIES ||
    'claude,antigravity,codex'
  ).split(',').map((s) => s.trim()).filter(Boolean)
  const distillationMaxSessions = Number(process.env.CODORQ_DISTILL_MAX_SESSIONS || process.env.CODORQ_DREAMING_MAX_SESSIONS || '100')
  const distillationRequireReview = normalizeBoolean(
    process.env.CODORQ_DISTILL_REQUIRE_REVIEW ?? process.env.CODORQ_DREAMING_REQUIRE_REVIEW,
    true
  )
  const distillationAgent = process.env.CODORQ_DISTILL_AGENT || process.env.CODORQ_DREAMING_AGENT || 'claude'
  const distillationCommand = process.env.CODORQ_DISTILL_COMMAND || process.env.CODORQ_DREAMING_COMMAND
  const distillationLocksDir = join(dataDir, 'locks')
  const distillationLogsDir = join(dataDir, 'logs', 'distill')

  const capabilityDownwardFenceDelta = (() => {
    const raw = Number(process.env.CODORQ_CAPABILITY_DOWNWARD_FENCE_DELTA ?? '2')
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 2
  })()

  const cleanupTmpChatsDays = Number(process.env.CODORQ_CLEANUP_TMP_CHATS_DAYS || '14')
  const cleanupTmpToolOutputsDays = Number(process.env.CODORQ_CLEANUP_TMP_TOOL_OUTPUTS_DAYS || '14')
  const cleanupPayloadCacheDays = Number(process.env.CODORQ_CLEANUP_PAYLOAD_CACHE_DAYS || '30')
  const cleanupChannelEventsDays = Number(process.env.CODORQ_CLEANUP_CHANNEL_EVENTS_DAYS || '30')
  const cleanupDiagnosticBundlesDays = Number(process.env.CODORQ_CLEANUP_DIAGNOSTIC_BUNDLES_DAYS || '30')
  const cleanupMaxSizeChatsBytes = Number(process.env.CODORQ_CLEANUP_MAX_SIZE_CHATS_BYTES || String(2 * 1024 * 1024 * 1024))
  const cleanupMaxSizeToolOutputsBytes = Number(process.env.CODORQ_CLEANUP_MAX_SIZE_TOOL_OUTPUTS_BYTES || String(500 * 1024 * 1024))
  const cleanupMaxSizePayloadCacheBytes = Number(process.env.CODORQ_CLEANUP_MAX_SIZE_PAYLOAD_CACHE_BYTES || String(500 * 1024 * 1024))
  const cleanupMaxSizeChannelEventsBytes = Number(process.env.CODORQ_CLEANUP_MAX_SIZE_CHANNEL_EVENTS_BYTES || String(500 * 1024 * 1024))
  const cleanupMaxSizeDiagnosticsBytes = Number(process.env.CODORQ_CLEANUP_MAX_SIZE_DIAGNOSTICS_BYTES || String(500 * 1024 * 1024))
  const cleanupMaxSizeLogsBytes = Number(process.env.CODORQ_CLEANUP_MAX_SIZE_LOGS_BYTES || String(500 * 1024 * 1024))

  const worktreePolicy = normalizeWorktreePolicy(process.env.CODORQ_WORKTREE_POLICY || 'per-role')
  const worktreeRoleDefaults: Record<string, WorktreeMode> = {
    lead: 'none',
    reviewer: 'shared',
    qa: 'shared',
    dev: 'isolated',
    maintenance_dev: 'isolated',
    docs_dev: 'isolated',
    backend_dev: 'isolated',
    frontend_dev: 'isolated'
  }

  activatePrivateRuntimePermissions(dataDir, ({ path, previousMode, mode }) => {
    console.warn(
      `[codorq][info][security:file-mode-tightened] path=${path} mode=${formatMode(previousMode)}->${formatMode(mode)}`
    )
  }, { migrate: options?.migratePrivateState })

  return {
    dataDir,
    dbPath,
    dbEngine,
    localDev,
    postgres: {
      url: pgUrl,
      host: pgHost,
      port: pgPort,
      user: pgUser,
      password: pgPassword,
      database: pgDatabase,
      schema: process.env.CODORQ_PG_SCHEMA,
      ssl: pgSsl,
      sslRejectUnauthorized: pgSslRejectUnauthorized,
      ftsConfig: pgFtsConfig
    },
    memoryDir,
    longTermMemoryPath,
    namespace,
    policy,
    sensitivity,
    profile,
    retentionPolicy,
    redactSensitive,
    ttlDays: retentionPolicy === 'forever' ? 0 : ttlDays,
    agentHeartbeatTtlMs,
    jiraInProgressSyncEnabled,
    watcher: {
      enabled: watcherEnabled,
      debounceMs: Number.isFinite(watcherDebounceMs) && watcherDebounceMs > 0
        ? watcherDebounceMs
        : 600,
      pollMs: Number.isFinite(watcherPollMs) && watcherPollMs >= 0
        ? watcherPollMs
        : (profile === 'clawd' ? 2500 : 0)
    },
    semantic: {
      enabled: semanticEnabled,
      provider: semanticProvider,
      model: semanticModel,
      dims: Number.isFinite(semanticDims) && semanticDims > 0 ? semanticDims : 384,
      minScore: Number.isFinite(semanticMinScore) ? semanticMinScore : 0.22,
      maxCandidates: Number.isFinite(semanticMaxCandidates) && semanticMaxCandidates > 0
        ? semanticMaxCandidates
        : 400,
      scoreWeight: Number.isFinite(semanticScoreWeight) && semanticScoreWeight > 0
        ? semanticScoreWeight
        : 2,
      vectorWeight: Number.isFinite(semanticVectorWeight) && semanticVectorWeight >= 0
        ? semanticVectorWeight
        : 0.7,
      ftsWeight: Number.isFinite(semanticFtsWeight) && semanticFtsWeight >= 0
        ? semanticFtsWeight
        : 0.3,
      embedCommand: semanticEmbedCommand,
      endpoint: semanticEndpoint,
      apiKey: semanticApiKey,
      commandTimeoutMs: Number.isFinite(semanticCommandTimeoutMs) && semanticCommandTimeoutMs > 0
        ? semanticCommandTimeoutMs
        : 8000,
      httpTimeoutMs: Number.isFinite(semanticHttpTimeoutMs) && semanticHttpTimeoutMs > 0
        ? semanticHttpTimeoutMs
        : 8000
    },
    events: {
      enabled: eventsEnabled,
      dir: eventsDir
    },
    logging: {
      enabled: loggingEnabled,
      dir: loggingDir,
      console: loggingConsole,
      minLevel: loggingMinLevel,
      consoleMinLevel: loggingConsoleMinLevel
    },
    scheduler: {
      disabled: schedulerDisabled,
      autoContinueDisabled: schedulerAutoContinueDisabled,
      preStaleHeartbeatDisabled: schedulerPreStaleHeartbeatDisabled,
      preStaleHeartbeatMarginMs: Number.isFinite(schedulerPreStaleHeartbeatMarginMs) && schedulerPreStaleHeartbeatMarginMs >= 0
        ? schedulerPreStaleHeartbeatMarginMs
        : 240000,
      idleWakeIntervalMs: Number.isFinite(schedulerIdleWakeIntervalMs) && schedulerIdleWakeIntervalMs >= 0
        ? schedulerIdleWakeIntervalMs
        : 120000,
      leadWakeDebounceMs: Number.isFinite(schedulerLeadWakeDebounceMs) && schedulerLeadWakeDebounceMs >= 0
        ? schedulerLeadWakeDebounceMs
        : 2000,
      leadActivityWindowMs: Number.isFinite(schedulerLeadActivityWindowMs) && schedulerLeadActivityWindowMs >= 0
        ? schedulerLeadActivityWindowMs
        : 120000,
      leadWakeCooldownMs: Number.isFinite(schedulerLeadWakeCooldownMs) && schedulerLeadWakeCooldownMs >= 0
        ? schedulerLeadWakeCooldownMs
        : 30000,
      wakeAckTimeoutMs: Number.isFinite(schedulerWakeAckTimeoutMs) && schedulerWakeAckTimeoutMs > 0
        ? schedulerWakeAckTimeoutMs
        : 30000,
      wakeAckMaxRetries: Number.isFinite(schedulerWakeAckMaxRetries) && schedulerWakeAckMaxRetries > 0
        ? Math.floor(schedulerWakeAckMaxRetries)
        : 5,
      wakeRetryCapQuietMs: Number.isFinite(schedulerWakeRetryCapQuietMs) && schedulerWakeRetryCapQuietMs > 0
        ? Math.floor(schedulerWakeRetryCapQuietMs)
        : 600000,
      wakeInputRecheckDelayMs: Number.isFinite(schedulerWakeInputRecheckDelayMs) && schedulerWakeInputRecheckDelayMs >= 0
        ? schedulerWakeInputRecheckDelayMs
        : 150,
      panePromptMaxBytes: Number.isFinite(panePromptMaxBytes) && panePromptMaxBytes > 0
        ? Math.floor(panePromptMaxBytes)
        : 4096,
      assignedNotClaimedTimeoutMs: Number.isFinite(schedulerAssignedNotClaimedTimeoutMs) && schedulerAssignedNotClaimedTimeoutMs >= 0
        ? schedulerAssignedNotClaimedTimeoutMs
        : 120000,
      workConservationGraceMs: Number.isFinite(schedulerWorkConservationGraceMs) && schedulerWorkConservationGraceMs >= 0
        ? schedulerWorkConservationGraceMs
        : 90000,
      leadMissingAlertThresholdMs: Number.isFinite(schedulerLeadMissingAlertThresholdMs) && schedulerLeadMissingAlertThresholdMs > 0
        ? schedulerLeadMissingAlertThresholdMs
        : 600000,
      leadWakeFloorMs: schedulerLeadWakeFloorMs,
      workerWakeFloorMs: schedulerWorkerWakeFloorMs,
      leadWakeBackoffMaxMultiplier: schedulerLeadWakeBackoffMaxMultiplier,
      leadWakePendingExpiryMs: schedulerLeadWakePendingExpiryMs,
      readyLowWatermark: Number.isFinite(schedulerReadyLowWatermark) && schedulerReadyLowWatermark >= 0
        ? Math.floor(schedulerReadyLowWatermark)
        : 1,
      runwayMinReadyPerLane: Number.isFinite(schedulerRunwayMinReadyPerLane) && schedulerRunwayMinReadyPerLane >= 0
        ? Math.floor(schedulerRunwayMinReadyPerLane)
        : 1
    },
    snapshots: {
      dir: snapshotsDir
    },
    distillation: {
      enabled: distillationEnabled,
      schedule: distillationSchedule,
      timezone: distillationTimezone,
      scope: distillationScope,
      agentFamilies: distillationAgentFamilies,
      maxSessions: Number.isFinite(distillationMaxSessions) && distillationMaxSessions > 0 ? distillationMaxSessions : 100,
      requireReview: distillationRequireReview,
      agent: distillationAgent,
      command: distillationCommand,
      locksDir: distillationLocksDir,
      logsDir: distillationLogsDir
    },
    worktree: {
      policy: worktreePolicy,
      roleDefaults: worktreeRoleDefaults
    },
    capability: {
      downwardFenceDelta: capabilityDownwardFenceDelta
    },
    cleanup: {
      tmpChatsDays: Number.isFinite(cleanupTmpChatsDays) && cleanupTmpChatsDays > 0 ? cleanupTmpChatsDays : 14,
      tmpToolOutputsDays: Number.isFinite(cleanupTmpToolOutputsDays) && cleanupTmpToolOutputsDays > 0 ? cleanupTmpToolOutputsDays : 14,
      payloadCacheDays: Number.isFinite(cleanupPayloadCacheDays) && cleanupPayloadCacheDays > 0 ? cleanupPayloadCacheDays : 30,
      channelEventsDays: Number.isFinite(cleanupChannelEventsDays) && cleanupChannelEventsDays > 0 ? cleanupChannelEventsDays : 30,
      diagnosticBundlesDays: Number.isFinite(cleanupDiagnosticBundlesDays) && cleanupDiagnosticBundlesDays > 0 ? cleanupDiagnosticBundlesDays : 30,
      maxSizeChatsBytes: Number.isFinite(cleanupMaxSizeChatsBytes) && cleanupMaxSizeChatsBytes > 0 ? cleanupMaxSizeChatsBytes : 2 * 1024 * 1024 * 1024,
      maxSizeToolOutputsBytes: Number.isFinite(cleanupMaxSizeToolOutputsBytes) && cleanupMaxSizeToolOutputsBytes > 0 ? cleanupMaxSizeToolOutputsBytes : 500 * 1024 * 1024,
      maxSizePayloadCacheBytes: Number.isFinite(cleanupMaxSizePayloadCacheBytes) && cleanupMaxSizePayloadCacheBytes > 0 ? cleanupMaxSizePayloadCacheBytes : 500 * 1024 * 1024,
      maxSizeChannelEventsBytes: Number.isFinite(cleanupMaxSizeChannelEventsBytes) && cleanupMaxSizeChannelEventsBytes > 0 ? cleanupMaxSizeChannelEventsBytes : 500 * 1024 * 1024,
      maxSizeDiagnosticsBytes: Number.isFinite(cleanupMaxSizeDiagnosticsBytes) && cleanupMaxSizeDiagnosticsBytes > 0 ? cleanupMaxSizeDiagnosticsBytes : 500 * 1024 * 1024,
      maxSizeLogsBytes: Number.isFinite(cleanupMaxSizeLogsBytes) && cleanupMaxSizeLogsBytes > 0 ? cleanupMaxSizeLogsBytes : 500 * 1024 * 1024
    }
  }
}

function formatMode(mode: number): string {
  return `0o${mode.toString(8).padStart(3, '0')}`
}

export interface SharedRuntimeEngineGuardInput {
  dbEngine: 'sqlite' | 'postgres'
  nodeEnv?: string
  localDev?: boolean
  entrypoint?: string
}

export function assertSharedRuntimeDbEngine(input: SharedRuntimeEngineGuardInput): void {
  if (input.dbEngine !== 'sqlite') return
  if ((input.nodeEnv || '').trim().toLowerCase() === 'test') return

  const entrypoint = input.entrypoint || 'shared runtime'
  throw new Error(
    [
      `Refusing to start ${entrypoint} with CODORQ_DB_ENGINE=sqlite.`,
      'Shared Codorq runtime requires Postgres because SQLite has a single-writer ceiling and times out under multi-agent coordination load.',
      'Configure Postgres via CODORQ_PG_URL or CODORQ_PG_HOST/CODORQ_PG_PORT/CODORQ_PG_USER/CODORQ_PG_PASSWORD/CODORQ_PG_DATABASE.',
      'SQLite is only allowed for isolated automated tests (NODE_ENV=test). CODORQ_LOCAL_DEV does not enable a SQLite runtime.',
      'See docs/user/CONFIGURATION.md and docs/user/BACKUP_AND_RESTORE.md for the Postgres cutover.'
    ].join(' ')
  )
}

function normalizeWorktreePolicy(raw: string | undefined): WorktreePolicy {
  const lowered = (raw || 'per-role').trim().toLowerCase()
  if (lowered === 'always' || lowered === 'never' || lowered === 'manual') return lowered
  return 'per-role'
}

function normalizeDbEngine(raw: string | undefined, nodeEnv: string): 'sqlite' | 'postgres' {
  const lowered = (raw || '').trim().toLowerCase()
  if (!lowered) return nodeEnv === 'test' ? 'sqlite' : 'postgres'
  if (lowered === 'sqlite' || lowered === 'postgres') return lowered
  throw new Error(
    `Invalid CODORQ_DB_ENGINE=${JSON.stringify(raw)}. Expected "postgres", "sqlite", or an empty value.`
  )
}

function normalizePostgresFtsConfig(raw: string | undefined): string {
  const normalized = (raw || 'simple').trim()
  if (!normalized) return 'simple'
  return normalized
}

function normalizeSemanticProvider(
  raw: string | undefined,
  embedCommand: string | undefined
): SemanticProvider {
  const lowered = (raw || '').trim().toLowerCase()
  if (
    lowered === 'local-hash' ||
    lowered === 'external-cmd' ||
    lowered === 'ollama' ||
    lowered === 'openai-compatible'
  ) {
    return lowered
  }
  if (embedCommand) return 'external-cmd'
  return 'ollama'
}

function defaultSemanticModel(provider: SemanticProvider): string {
  if (provider === 'ollama') return 'nomic-embed-text'
  if (provider === 'openai-compatible') return 'text-embedding-3-small'
  if (provider === 'external-cmd') return 'external-cmd'
  return 'local-hash-v1'
}

// Every MemoryService that can run scheduler or liveness logic takes its timing from here, so an
// operator setting reaches the MCP, web and execution services alike (task 9f26afb4). Callers still
// decide whether their service runs the idle-wake timer at all.
export function schedulerServiceOptions(config: MemoryConfig): Pick<MemoryServiceOptions,
  | 'agentHeartbeatTtlMs'
  | 'capabilityDownwardFenceDelta'
  | 'schedulerDisabled'
  | 'autoContinueDisabled'
  | 'preStaleHeartbeatDisabled'
  | 'preStaleHeartbeatMarginMs'
  | 'wakeIdleIntervalMs'
  | 'wakeLeadDebounceMs'
  | 'wakeLeadActivityWindowMs'
  | 'wakeLeadCooldownMs'
  | 'wakeAckTimeoutMs'
  | 'wakeAckMaxRetries'
  | 'wakeRetryCapQuietMs'
  | 'wakeInputRecheckDelayMs'
  | 'panePromptMaxBytes'
  | 'wakeAssignedNotClaimedTimeoutMs'
  | 'workConservationGraceMs'
  | 'leadMissingAlertThresholdMs'
  | 'wakeLeadFloorMs'
  | 'wakeWorkerFloorMs'
  | 'wakeLeadBackoffMaxMultiplier'
  | 'wakeLeadPendingExpiryMs'
  | 'wakeReadyLowWatermark'
  | 'wakeRunwayMinReadyPerLane'
> {
  const scheduler = config.scheduler
  return {
    agentHeartbeatTtlMs: config.agentHeartbeatTtlMs,
    capabilityDownwardFenceDelta: config.capability.downwardFenceDelta,
    schedulerDisabled: scheduler.disabled,
    autoContinueDisabled: scheduler.autoContinueDisabled,
    preStaleHeartbeatDisabled: scheduler.preStaleHeartbeatDisabled,
    preStaleHeartbeatMarginMs: scheduler.preStaleHeartbeatMarginMs,
    wakeIdleIntervalMs: scheduler.idleWakeIntervalMs,
    wakeLeadDebounceMs: scheduler.leadWakeDebounceMs,
    wakeLeadActivityWindowMs: scheduler.leadActivityWindowMs,
    wakeLeadCooldownMs: scheduler.leadWakeCooldownMs,
    wakeAckTimeoutMs: scheduler.wakeAckTimeoutMs,
    wakeAckMaxRetries: scheduler.wakeAckMaxRetries,
    wakeRetryCapQuietMs: scheduler.wakeRetryCapQuietMs,
    wakeInputRecheckDelayMs: scheduler.wakeInputRecheckDelayMs,
    panePromptMaxBytes: scheduler.panePromptMaxBytes,
    wakeAssignedNotClaimedTimeoutMs: scheduler.assignedNotClaimedTimeoutMs,
    workConservationGraceMs: scheduler.workConservationGraceMs,
    leadMissingAlertThresholdMs: scheduler.leadMissingAlertThresholdMs,
    wakeLeadFloorMs: scheduler.leadWakeFloorMs,
    wakeWorkerFloorMs: scheduler.workerWakeFloorMs,
    wakeLeadBackoffMaxMultiplier: scheduler.leadWakeBackoffMaxMultiplier,
    wakeLeadPendingExpiryMs: scheduler.leadWakePendingExpiryMs,
    wakeReadyLowWatermark: scheduler.readyLowWatermark,
    wakeRunwayMinReadyPerLane: scheduler.runwayMinReadyPerLane
  }
}

export function normalizeAgentHeartbeatTtlMs(raw: unknown): number {
  const value = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && raw.trim() ? Number(raw) : DEFAULT_AGENT_HEARTBEAT_TTL_MS)
  if (!Number.isFinite(value)) return DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const rounded = Math.round(value)
  if (rounded < MIN_AGENT_HEARTBEAT_TTL_MS) return MIN_AGENT_HEARTBEAT_TTL_MS
  if (rounded > MAX_AGENT_HEARTBEAT_TTL_MS) return MAX_AGENT_HEARTBEAT_TTL_MS
  return rounded
}

function readStrictIntegerEnv(name: string, min: number, max: number, unit: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw.trim())
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}=${JSON.stringify(raw)}. Expected a whole number from ${min} to ${max} (${unit}).`)
  }
  return value
}

function normalizeBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  const lowered = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'y', 'on'].includes(lowered)) return true
  if (['0', 'false', 'no', 'n', 'off'].includes(lowered)) return false
  return fallback
}

function normalizeRetentionPolicy(
  raw: string | undefined,
  profile: 'default' | 'clawd'
): 'ttl' | 'forever' {
  if (!raw) {
    return profile === 'clawd' ? 'forever' : 'ttl'
  }
  const lowered = raw.trim().toLowerCase()
  if (lowered === 'forever') return 'forever'
  return 'ttl'
}

function normalizeNamespace(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized || 'work'
}

function normalizeLogLevel(raw: string | undefined): 'debug' | 'info' | 'warn' | 'error' {
  const lowered = (raw || 'info').trim().toLowerCase()
  if (lowered === 'debug' || lowered === 'warn' || lowered === 'error') return lowered
  return 'info'
}
