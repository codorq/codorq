import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { MemoryConfig } from '../config.js'
import { MemoryService } from '../core/service.js'
import { MemoryDb } from '../db/index.js'
import { ensureMemoryFiles } from '../memory/files.js'

export type SimulationPersistenceMode = 'sqlite-temp-file' | 'sqlite-memory'

export interface BenchmarkIsolationOptions {
  simulationRunId?: string
  rootDir?: string
  artifactRootDir?: string
  namespacePrefix?: string
  workspaceIdPrefix?: string
  persistenceMode?: SimulationPersistenceMode
  keepRuntimeRoot?: boolean
}

export interface BenchmarkResultArtifactInput {
  scenarioConfig: unknown
  kpiReport: unknown
  rawEvents?: unknown[]
  failureFindings?: unknown[]
  metadata?: Record<string, unknown>
}

export interface BenchmarkResultArtifacts {
  metadataPath: string
  scenarioConfigPath: string
  kpiReportPath: string
  rawEventLogPath: string
  failureFindingsPath: string
}

export interface BenchmarkIsolation {
  simulationRunId: string
  namespace: string
  workspaceId: string
  runRoot: string
  runtimeRoot: string
  dataDir: string
  memoryDir: string
  longTermMemoryPath: string
  artifactDir: string
  dbPath: string
  env: Record<string, string>
  config: MemoryConfig
  db: MemoryDb
  service: MemoryService
  writeResultArtifacts(input: BenchmarkResultArtifactInput): Promise<BenchmarkResultArtifacts>
  cleanup(): Promise<void>
}

export async function createBenchmarkIsolation(
  options: BenchmarkIsolationOptions = {}
): Promise<BenchmarkIsolation> {
  const simulationRunId = normalizeSimulationRunId(options.simulationRunId || makeSimulationRunId())
  const runRoot = options.rootDir
    ? join(options.rootDir, simulationRunId)
    : await mkdtemp(join(tmpdir(), 'codorq-simulation-'))
  const runtimeRoot = join(runRoot, 'runtime')
  const dataDir = join(runtimeRoot, 'codorq-home')
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const artifactBase = options.artifactRootDir || runRoot
  const artifactDir = join(artifactBase, options.artifactRootDir ? simulationRunId : 'artifacts')
  const persistenceMode = options.persistenceMode || 'sqlite-temp-file'
  const dbPath = persistenceMode === 'sqlite-memory' ? ':memory:' : join(dataDir, 'memory.db')
  const namespace = `${options.namespacePrefix || 'simulation'}-${simulationRunId}`
  const workspaceId = `${options.workspaceIdPrefix || 'simulation'}-${simulationRunId}`

  await mkdir(dataDir, { recursive: true })
  await mkdir(artifactDir, { recursive: true })
  ensureMemoryFiles(memoryDir, longTermMemoryPath)

  const config = createBenchmarkMemoryConfig({
    dataDir,
    dbPath,
    memoryDir,
    longTermMemoryPath,
    namespace
  })
  const db = new MemoryDb(config)
  await db.init()
  const service = new MemoryService(db, {
    redactSensitive: config.redactSensitive,
    dataDir: config.dataDir,
    memoryDir: config.memoryDir,
    longTermMemoryPath: config.longTermMemoryPath,
    namespace: config.namespace,
    agentHeartbeatTtlMs: config.agentHeartbeatTtlMs,
    semantic: config.semantic,
    policy: config.policy,
    sensitivity: config.sensitivity,
    schedulerDisabled: true,
    backgroundTimersDisabled: true
  })

  let cleaned = false

  return {
    simulationRunId,
    namespace,
    workspaceId,
    runRoot,
    runtimeRoot,
    dataDir,
    memoryDir,
    longTermMemoryPath,
    artifactDir,
    dbPath,
    env: {
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_NAMESPACE: namespace,
      CODORQ_EVENTS_DIR: join(dataDir, 'events'),
      CODORQ_SIMULATION_RUN_ID: simulationRunId
    },
    config,
    db,
    service,
    writeResultArtifacts: (input) => writeBenchmarkResultArtifacts({
      ...input,
      simulationRunId,
      workspaceId,
      namespace,
      artifactDir
    }),
    cleanup: async () => {
      if (cleaned) return
      cleaned = true
      await service.close()
      await db.close()
      if (!options.keepRuntimeRoot) {
        await rm(runtimeRoot, { recursive: true, force: true })
      }
    }
  }
}

export async function withBenchmarkIsolation<T>(
  options: BenchmarkIsolationOptions,
  fn: (isolation: BenchmarkIsolation) => Promise<T>
): Promise<T> {
  const isolation = await createBenchmarkIsolation(options)
  try {
    return await fn(isolation)
  } finally {
    await isolation.cleanup()
  }
}

export function createBenchmarkMemoryConfig(input: {
  dataDir: string
  dbPath: string
  memoryDir: string
  longTermMemoryPath: string
  namespace: string
}): MemoryConfig {
  return {
    dataDir: input.dataDir,
    dbPath: input.dbPath,
    dbEngine: 'sqlite',
    localDev: false,
    postgres: {
      host: 'localhost',
      port: 5432,
      database: 'codorq-simulation'
    },
    memoryDir: input.memoryDir,
    longTermMemoryPath: input.longTermMemoryPath,
    namespace: input.namespace,
    policy: 'strict',
    sensitivity: 'private',
    profile: 'default',
    retentionPolicy: 'forever',
    redactSensitive: false,
    ttlDays: 0,
    agentHeartbeatTtlMs: 10 * 60 * 1000,
    jiraInProgressSyncEnabled: false,
    watcher: { enabled: false, debounceMs: 250, pollMs: 1000 },
    semantic: {
      enabled: false,
      provider: 'local-hash',
      model: 'local-hash-v1',
      dims: 384,
      minScore: 0.22,
      maxCandidates: 400,
      scoreWeight: 2,
      vectorWeight: 0.7,
      ftsWeight: 0.3,
      commandTimeoutMs: 8000,
      httpTimeoutMs: 8000
    },
    events: { enabled: false, dir: join(input.dataDir, 'events') },
    logging: { enabled: false, dir: join(input.dataDir, 'runtime-logs'), console: false, minLevel: 'info', consoleMinLevel: 'warn' },
    scheduler: {
      disabled: true,
      autoContinueDisabled: true,
      preStaleHeartbeatDisabled: true,
      preStaleHeartbeatMarginMs: 240000,
      idleWakeIntervalMs: 0,
      leadWakeDebounceMs: 2000,
      leadActivityWindowMs: 120000,
      leadWakeCooldownMs: 0,
      wakeAckTimeoutMs: 30000,
      wakeAckMaxRetries: 5,
      wakeRetryCapQuietMs: 600000,
      wakeInputRecheckDelayMs: 150,
      panePromptMaxBytes: 4096,
      assignedNotClaimedTimeoutMs: 120000,
      workConservationGraceMs: 90000,
      leadMissingAlertThresholdMs: 600000,
      leadWakeFloorMs: 120000,
      workerWakeFloorMs: 240000,
      leadWakeBackoffMaxMultiplier: 30,
      leadWakePendingExpiryMs: 1200000,
      readyLowWatermark: 1,
      runwayMinReadyPerLane: 1
    },
    snapshots: { dir: join(input.dataDir, 'snapshots') },
    distillation: {
      enabled: false,
      schedule: '02:30',
      timezone: 'local',
      scope: 'workspace',
      agentFamilies: ['claude', 'antigravity', 'codex'],
      maxSessions: 100,
      requireReview: true,
      agent: 'claude',
      locksDir: join(input.dataDir, 'locks'),
      logsDir: join(input.dataDir, 'logs', 'distill')
    },
    worktree: {
      policy: 'never',
      roleDefaults: {}
    },
    capability: {
      downwardFenceDelta: 1
    },
    cleanup: {
      tmpChatsDays: 7,
      tmpToolOutputsDays: 7,
      payloadCacheDays: 7,
      channelEventsDays: 7,
      diagnosticBundlesDays: 7,
      maxSizeChatsBytes: 100 * 1024 * 1024,
      maxSizeToolOutputsBytes: 100 * 1024 * 1024,
      maxSizePayloadCacheBytes: 100 * 1024 * 1024,
      maxSizeChannelEventsBytes: 100 * 1024 * 1024,
      maxSizeDiagnosticsBytes: 100 * 1024 * 1024,
      maxSizeLogsBytes: 100 * 1024 * 1024
    }
  }
}

async function writeBenchmarkResultArtifacts(input: BenchmarkResultArtifactInput & {
  simulationRunId: string
  workspaceId: string
  namespace: string
  artifactDir: string
}): Promise<BenchmarkResultArtifacts> {
  await mkdir(input.artifactDir, { recursive: true })
  const createdAt = new Date().toISOString()
  const metadata = {
    simulationRunId: input.simulationRunId,
    workspaceId: input.workspaceId,
    namespace: input.namespace,
    createdAt,
    ...input.metadata
  }
  const artifacts: BenchmarkResultArtifacts = {
    metadataPath: join(input.artifactDir, 'run-metadata.json'),
    scenarioConfigPath: join(input.artifactDir, 'scenario-config.json'),
    kpiReportPath: join(input.artifactDir, 'kpi-report.json'),
    rawEventLogPath: join(input.artifactDir, 'raw-events.jsonl'),
    failureFindingsPath: join(input.artifactDir, 'failure-findings.json')
  }

  await writeJson(artifacts.metadataPath, metadata)
  await writeJson(artifacts.scenarioConfigPath, input.scenarioConfig)
  await writeJson(artifacts.kpiReportPath, input.kpiReport)
  await writeFile(
    artifacts.rawEventLogPath,
    (input.rawEvents || []).map((event) => JSON.stringify(event)).join('\n') + '\n',
    'utf-8'
  )
  await writeJson(artifacts.failureFindingsPath, input.failureFindings || [])

  return artifacts
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function makeSimulationRunId(): string {
  return `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
}

function normalizeSimulationRunId(input: string): string {
  const normalized = input.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!normalized) {
    throw new Error('simulationRunId must contain at least one alphanumeric character.')
  }
  return normalized
}
