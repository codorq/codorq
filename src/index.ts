import { SHARED_SKILL_NAMES, FAMILY_SKILL_NAMES } from './shared-skill-manifest.js'
import { refreshCodexModelFromPane } from './core/codex-model-observation.js'
import { resolveTerminalEvidence } from './core/terminal-evidence.js'
import { cleanupConversationAttachmentFiles, conversationAttachmentSourceRoots } from './core/conversation-attachments.js'
import { deliverLargePayload, payloadCacheDir } from './mcp/response-budget.js'
import { DEFAULT_CONVERSATION_RETENTION, antigravityTranscriptConversationId, createAntigravityStepReader, createCodexRolloutReader, createCodexRolloutSummarizer, createTranscriptReader, type ConversationMessage } from './core/conversation-log.js'
import { DEFAULT_CAPTURE_WINDOW_BYTES, checkpointPath, readAppendedLines, readCheckpoint, writeCheckpoint } from './core/conversation-tail.js'
import { conversationCaptureDataDir, readConversationCaptureSetting } from './core/conversation-capture-setting.js'
import { pruneConversationMessagesAsync, recordConversationCaptureConfiguredAsync, recordConversationCaptureStateAsync, recordConversationMessagesAsync, recordConversationTruncationMarkersAsync } from './core/conversation-store.js'
import { Command, Option } from 'commander'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync, unlinkSync, openSync, closeSync, fstatSync, readSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { retireTaskWorktree } from './core/worktree-retire.js'
import { buildWorktreeDiskReport } from './core/worktree-disk-report.js'
import { isAgentOwnedTaskWorktree, PROJECT_LOCAL_EVIDENCE_DIR, PROJECT_LOCAL_WORKTREES_DIR, reserveTaskEvidenceRun, resolveWorkspaceWorkRoots, taskEvidencePath, taskWorktreePath } from './core/workspace-work-roots.js'
import { createTaskWorktree, ensureProjectLocalIgnored } from './git-worktree.js'
import { bootstrapCodexIdentity } from './core/codex-bootstrap.js'
import { resolveCurrentTmuxPaneEvidence } from '../scripts/lib/current-tmux-pane.mjs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig, assertSharedRuntimeDbEngine, schedulerServiceOptions } from './config.js'
import { assertSafeHttpBind } from './core/http-bind-safety.js'
import { MemoryDb } from './db/index.js'
import { openAdmittedDatabase } from './core/credentials/ordinary-app-admission.js'
import { bindServiceAdmission, serviceAdmission } from './core/credentials/process-admission.js'
import { registerPrivateIssuerHostCommand } from './core/credentials/issuer-command-host.js'
import { registerCoreHostCommand } from './core/credentials/core-host-command-host.js'
import { registerCoreAdapterCommand } from './core/credentials/adapter-launch-host.js'
import { productionUpCoreHttpPorts, startUpCoreHttp } from './core/credentials/up-core-http-composition.js'
import { startMcpHttpServer, startMcpServer } from './mcp/server.js'
import { parseToolProfileId, type ToolProfileId } from './mcp/tool-profiles.js'
import { startWebServer } from './web/server.js'
import { buildDiagnosticsBundle, renderDiagnosticsMarkdown, renderGithubIssueMarkdown } from './runtime/diagnostics.js'
import { writeFeedbackBundle } from './runtime/feedback.js'
import { createRuntimeLogger } from './runtime/logger.js'
import { createAsyncDrain, createRuntimeShutdown, installShutdownSignals } from './runtime/shutdown.js'
import { setActiveMemoryTelemetry, startMemoryTelemetry } from './runtime/memory-telemetry.js'
import { MemoryService, TAKEOVER_APPROVAL_TYPE, EXECUTION_AGENT_FAMILIES } from './core/service.js'
import { startSessionOrRetireFreshRegistration } from './core/registration-refusal.js'
import { APPROVAL_ID_PREFIX_MIN_LENGTH, cockpitBaseUrl } from './core/approval-operator-links.js'
import { assertCompleteRuntimeForPendingRestart } from './core/planned-restart-boot.js'
import { measureContextUsage, modelHasLargeWindowMarker, resolveMeasurementModel, type ContextMeasurementDeps } from './core/context-measurement.js'
import { backfillUntypedMemoryType } from './core/memory.js'
import { collectClaudeSessions } from './ingest/claude.js'
import { syncClaudeMemoryMarkdown } from './ingest/claude-memory.js'
import { collectCodexSessions } from './ingest/codex.js'
import { collectAntigravitySessions, collectGeminiSessions } from './ingest/antigravity.js'
import { AGENT_ROLES, ALLOWED_AGENTS, AgentRoleSchema } from './agents.js'
import { normalizeRoleList, parseCheckInRoleRequest, resolvePlainCheckInOnboarding } from './agents/onboarding.js'
import { resolveTaskListId } from './tasks/adapters.js'
import { TASK_STATUSES } from './tasks/status.js'
import { loadBenchmarkDataset, runSemanticBenchmark } from './benchmark/tuning.js'
import { runSimulationScenario } from './benchmark/simulation.js'
import {
  buildSimulationRunReport,
  renderSimulationMarkdownReport,
  simulationReportFileStem
} from './benchmark/simulation-report.js'
import { createMemoryEventLogger } from './memory/events.js'
import { ExecutionStore } from './execution/store.js'
import { createSnapshot, restoreSnapshot } from './memory/snapshots.js'
import { migrateSqliteToPostgres } from './db/migrate_sqlite_to_postgres.js'
import { applyPendingMigrations, getMigrationStatus, MIGRATIONS } from './db/migrations.js'
import { runTaskWorkflowUpgrade } from './db/task-workflow-upgrade.js'
import { getInstallationState, recordInstalledVersionAfterVerifiedSetup } from './core/installation-state-runtime.js'
import { CODORQ_VERSION } from './version.js'
import { cleanupRuntimeArtifacts } from './core/cleanup.js'
import {
  doctorHooks,
  HOOK_AGENTS,
  installHooks,
  removeHooks,
  type HookAgent
} from './hooks/wiring.js'
import {
  appendDailyMemoryEntry,
  appendLongTermMemory,
  ensureMemoryFiles,
  listMarkdownMemoryDocs,
  readMemorySlice
} from './memory/files.js'
import { MEMORY_SCOPES } from './memory/scopes.js'
import { MEMORY_SENSITIVITIES } from './memory/sensitivity.js'
import { MEMORY_POLICIES } from './memory/policy.js'
import {
  ACTIVE_SKILL_FAMILIES,
  FAMILY_SKILL_DIRS,
  type SkillFamily
} from './shared-skill-paths.js'
import { buildSkillsToUseSection } from './shared-skills-guidance.js'
import {
  channelSocketStatePath,
  DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS,
  heartbeatChannelAgent,
  isTemporaryChannelSocketPath,
  recordActiveChannelSocket,
  registerChannelAgent,
  resolveChannelSocketPath,
  resolveRuntimeChannelSocketPath,
  sendChannelPost,
  startChannelServer,
  subscribeChannel,
  unregisterChannelAgent
} from './channel/socket.js'
import { tokenizeDistillCommand } from './execution/tokenize-distill-command.js'
import {
  buildVisibleDistillSessionName,
  buildVisibleDistillTitle,
  buildVisibleDistillTmuxCommand
} from './execution/visible-distill.js'
import {
  buildManualLaunchPlan,
  formatManualLaunchPlan,
  type ManualLaunchPlanInput
} from './terminal/manual-launch-planner.js'
import { detectManualTmuxBinding, type ManualTmuxBinding } from './terminal/manual-tmux-binding.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const repoRootDir = join(__dirname, '..')
const agentTabTitleScript = join(repoRootDir, 'scripts', 'agent-tab-title.mjs')

let exitOnUncaughtError = false
let handlingFatalError = false

function handleProcessError(label: string, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (!exitOnUncaughtError) {
    if (code !== 'EPIPE') console.error(`${label}:`, err instanceof Error ? err.stack || err.message : err)
    return
  }
  if (code === 'EPIPE' || handlingFatalError) {
    process.exit(1)
  }
  handlingFatalError = true
  try {
    const detail = err instanceof Error ? err.stack || err.message : String(err)
    process.stderr.write(`${label}: ${detail}\n`, () => process.exit(1))
    setTimeout(() => process.exit(1), 50).unref()
  } catch {
    process.exit(1)
  }
}

process.stdout.on('error', (err) => handleProcessError('STDOUT ERROR', err))
// A diagnostic may itself hit a closed stderr. Never try to log a stderr error to stderr again.
process.stderr.on('error', () => {
  if (exitOnUncaughtError) process.exit(1)
})
process.on('uncaughtException', (err) => {
  handleProcessError('UNCAUGHT EXCEPTION', err)
})
process.on('unhandledRejection', (err) => {
  handleProcessError('UNHANDLED REJECTION', err)
})

const program = new Command()
program
  .name('codorq')
  .description(`Local coordination runtime for coding agents (${ALLOWED_AGENTS.join(', ')}).`)

function enforceSafeHttpBind(host: string, allowRemoteWithoutAuthentication: boolean) {
  try {
    assertSafeHttpBind({ host, allowRemoteWithoutAuthentication })
  } catch (error) {
    program.error(error instanceof Error ? error.message : String(error))
  }
}

program
  .command('skills-sync')
  .option('--root <path>', 'Project root (where skills/ lives)', process.cwd())
  .option('--agents <csv>', 'Comma-separated families: codex,claude,antigravity', 'codex,claude,antigravity')
  .option('--dry-run', 'Preview skill sync without writing files.')
  .option('--clean', 'Remove previously synced Codorq skills that no longer belong to the selected family set.')
  .description('Sync repo Codorq skills into local Codex/Claude/Antigravity skill directories.')
  .action(async (opts) => {
    const report = syncAgentSkills(opts.root, {
      agents: parseSkillFamiliesCsv(opts.agents),
      dryRun: opts.dryRun === true,
      clean: opts.clean === true
    })
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  })

program
  .command('agent-setup')
  .requiredOption('--agent <agent>', 'Agent family to configure')
  .option('--root <path>', 'Project root (where scripts/hooks and skills live)', process.cwd())
  .option('--mcp-url <url>', 'Codorq MCP HTTP URL', 'http://127.0.0.1:8787/mcp')
  .option('--dry-run', 'Preview changes without writing files.')
  .option('--clean-skills', 'Remove stale synced Codorq skills in user skill directories.')
  .description('Configure one user-level agent family with Codorq MCP, hooks, and skills.')
  .action(async (opts) => {
    const family = parseSkillFamily(opts.agent)
    const hookAgent = parseHookAgent(opts.agent)
    const hookReport = installHooks(opts.root, {
      agents: [hookAgent],
      dryRun: opts.dryRun === true
    })
    const skillReport = syncAgentSkills(opts.root, {
      agents: [family],
      dryRun: opts.dryRun === true,
      clean: opts.cleanSkills === true
    })
    const mcpReport = setupAgentMcpConfig(family, {
      mcpUrl: opts.mcpUrl,
      dryRun: opts.dryRun === true
    })
    const guidanceReport = syncAgentGuidance(family, {
      dryRun: opts.dryRun === true
    })
    const report = {
      ok: hookReport.ok && skillReport.ok && mcpReport.ok && guidanceReport.ok,
      family,
      dryRun: opts.dryRun === true,
      hookReport,
      skillReport,
      mcpReport,
      guidanceReport
    }
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  })

program
  .command('agent-teardown')
  .requiredOption('--agent <agent>', 'Agent family to remove')
  .option('--root <path>', 'Project root (where scripts/hooks and skills live)', process.cwd())
  .option('--dry-run', 'Preview changes without writing files.')
  .description('Remove one user-level agent family Codorq MCP entry, hooks, and synced skills.')
  .action(async (opts) => {
    const family = parseSkillFamily(opts.agent)
    const hookAgent = parseHookAgent(opts.agent)
    const hookReport = removeHooks(opts.root, {
      agents: [hookAgent],
      dryRun: opts.dryRun === true
    })
    const skillReport = removeAgentSkills(opts.root, {
      agents: [family],
      dryRun: opts.dryRun === true
    })
    const mcpReport = removeAgentMcpConfig(family, {
      dryRun: opts.dryRun === true
    })
    const guidanceReport = removeAgentGuidance(family, {
      dryRun: opts.dryRun === true
    })
    const report = {
      ok: hookReport.ok && skillReport.ok && mcpReport.ok && guidanceReport.ok,
      family,
      dryRun: opts.dryRun === true,
      hookReport,
      skillReport,
      mcpReport,
      guidanceReport
    }
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  })

program
  .command('init')
  .description('Initialize local database.')
  .action(async () => {
    const { config, db } = await openAppContext()
    db.close()
    console.log(`Initialized DB at ${config.dbPath}`)
  })

program
  .command('db-migrate')
  .description('Apply pending versioned database migrations.')
  .option('--dry-run', 'Show pending migrations without applying them')
  .action(async (opts) => {
    const config = loadConfig()
    const db = new MemoryDb(config)
    await db.init({ skipMigrations: true })
    const engine = db.getEngine()
    const rawDb = engine === 'postgres' ? db.getAdapter().requirePostgres() : db.getAdapter().requireSqlite()
    const status = await getMigrationStatus(engine, rawDb, MIGRATIONS)
    const pending = status.filter((m) => m.status === 'pending')
    if (opts.dryRun) {
      if (pending.length === 0) {
        console.log('All migrations applied. Nothing to do.')
      } else {
        console.log(`${pending.length} pending migration(s):`)
        for (const m of pending) console.log(`  ${m.id}  ${m.description}`)
      }
      await db.close()
      return
    }
    if (pending.length === 0) {
      console.log('All migrations applied. Nothing to do.')
    } else {
      const result = await applyPendingMigrations(engine, rawDb, MIGRATIONS)
      if (result.applied.length > 0) {
        console.log(`Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`)
      } else {
        console.log('No new migrations to apply.')
      }
    }
    await recordInstalledVersionAfterVerifiedSetup(config.dataDir, CODORQ_VERSION, engine, rawDb)
    await db.close()
  })

program
  .command('task-workflow-upgrade')
  .description('Map tasks to the five-phase model in additive tables and print the mapping and exception report. Normal upgrade runs this once; re-run it after reconciling reported tasks. Never changes task rows.')
  .option('--dry-run', 'Report proposed mappings without writing anything')
  .action(async (opts) => {
    const config = loadConfig()
    const db = new MemoryDb(config)
    // A dry run reads the database as it is: initialization would add the current schema (and
    // without skipMigrations, apply the upgrade), so it is skipped and only the connection is used.
    if (!opts.dryRun) await db.init()
    const engine = db.getEngine()
    const rawDb = engine === 'postgres' ? db.getAdapter().requirePostgres() : db.getAdapter().requireSqlite()
    try {
      const report = await runTaskWorkflowUpgrade(engine, rawDb, { dryRun: Boolean(opts.dryRun) })
      console.log(JSON.stringify(report, null, 2))
    } finally {
      await db.close()
    }
  })

program
  .command('db-status')
  .description('Show applied and pending database migrations.')
  .action(async () => {
    const config = loadConfig()
    const db = new MemoryDb(config)
    await db.init({ skipMigrations: true })
    const engine = db.getEngine()
    const rawDb = engine === 'postgres' ? db.getAdapter().requirePostgres() : db.getAdapter().requireSqlite()
    const status = await getMigrationStatus(engine, rawDb, MIGRATIONS)
    if (status.length === 0) {
      console.log('No migrations registered.')
    } else {
      for (const m of status) {
        const tag = m.status === 'applied' ? `[applied ${m.appliedAt ?? ''}]` : '[pending]'
        console.log(`  ${m.id}  ${tag}  ${m.description}`)
      }
    }
    await db.close()
  })

program
  .command('installation-state')
  .description('Inspect installation version, database reachability and the read-only upgrade plan.')
  .option('--json', 'Print the complete state as JSON')
  .action(async (opts) => {
    const state = await getInstallationState({ repoRoot: repoRootDir })
    if (opts.json) {
      console.log(JSON.stringify(state, null, 2))
      return
    }
    console.log(`Installation: ${state.status}`)
    const installedLabel = state.installedVersion ?? (state.possibleInstalledVersions.length > 0
      ? state.possibleInstalledVersions.join(' or ')
      : 'unknown')
    console.log(`Installed version: ${installedLabel} (${state.installedVersionSource})`)
    console.log(`Target version: ${state.targetVersion}`)
    console.log(`Database: ${state.database.reachable ? 'reachable' : 'unavailable'}`)
    if (state.database.message) console.log(`  ${state.database.message}`)
    if (state.pendingMigrations === null) {
      console.log('Pending migrations: unknown until the database is reachable')
    } else {
      console.log(`Pending migrations: ${state.pendingMigrations.length}`)
      for (const migration of state.pendingMigrations) console.log(`  ${migration.id}  ${migration.description}`)
    }
    if (state.upgradePlan.releaseHistoryNote) console.log(state.upgradePlan.releaseHistoryNote)
    if (state.upgradePlan.releases.length > 0) {
      console.log('Release history:')
      for (const release of state.upgradePlan.releases) {
        const note = release.applicability === 'possible_already_installed' ? ' (possibly already installed)' : ''
        console.log(`  ${release.version} — ${release.title}${note}`)
      }
    }
    console.log(`Backup required: ${state.upgradePlan.backupRequired ? 'yes' : 'no'}`)
    console.log(`Restart required: ${state.upgradePlan.restartRequired ? 'yes' : 'no'}`)
  })

program
  .command('migrate-sqlite-to-postgres')
  .option('--sqlite-path <path>', 'Source SQLite DB path (defaults to CODORQ_DIR/memory.db)')
  .option('--force-reset', 'Truncate target Postgres runtime tables before import')
  .option('--dry-run', 'Validate connectivity/schema and report source row counts without writing')
  .description('Copy runtime data from SQLite into the configured Postgres database.')
  .action(async (opts) => {
    const config = loadConfig()
    const report = await migrateSqliteToPostgres({
      sqlitePath: opts.sqlitePath || config.dbPath,
      postgres: config.postgres,
      forceReset: opts.forceReset === true,
      dryRun: opts.dryRun === true
    })
    console.log(JSON.stringify(report, null, 2))
  })

program
  .command('mcp')
  .description('Start MCP stdio server.')
  .option('--profile <id>', 'Tool discovery profile (default: legacy-full)')
  .action(async (options: { profile?: string }) => {
    let toolProfile: ToolProfileId | undefined
    if (options.profile !== undefined) {
      try {
        toolProfile = parseToolProfileId(options.profile)
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }
    }
    const { config, service } = await openAppContext({ entrypoint: 'MCP stdio server' })
    await startMcpServer(service, {
      dataDir: config.dataDir,
      memoryDir: config.memoryDir,
      longTermMemoryPath: config.longTermMemoryPath
    }, {
      watcher: config.watcher,
      namespace: config.namespace,
      toolProfile
    })
  })

program
  .command('mcp-http')
  .option('--host <host>', 'Bind host', '127.0.0.1')
  .option(
    '--allow-remote-without-authentication',
    'Acknowledge that a non-loopback MCP bind exposes an unauthenticated control plane'
  )
  .option('--port <n>', 'Bind port', '8787')
  .option('--path <path>', 'MCP endpoint path', '/mcp')
  .option('--health-path <path>', 'Health endpoint path', '/health')
  .description('Start shared MCP Streamable HTTP server.')
  .action(async (opts) => {
    enforceSafeHttpBind(opts.host, opts.allowRemoteWithoutAuthentication === true)
    const startupConfig = loadConfig()
    assertCompleteRuntimeForPendingRestart('mcp-http', startupConfig.dataDir)
    const { config, service } = await openAppContext({ entrypoint: 'shared MCP HTTP server' })
    const port = Number(opts.port)
    const runtime = await startMcpHttpServer(service, {
      dataDir: config.dataDir,
      memoryDir: config.memoryDir,
      longTermMemoryPath: config.longTermMemoryPath
    }, {
      watcher: config.watcher,
      namespace: config.namespace,
      host: opts.host,
      port: Number.isFinite(port) && port > 0 ? port : 8787,
      path: opts.path,
      healthPath: opts.healthPath
    })

    const close = () => {
      void runtime.close()
    }
    process.once('SIGINT', close)
    process.once('SIGTERM', close)

    console.log(
      JSON.stringify(
        {
          ok: true,
          host: runtime.host,
          port: runtime.port,
          path: runtime.path,
          healthPath: runtime.healthPath,
          url: `http://${runtime.host}:${runtime.port}${runtime.path}`,
          healthUrl: `http://${runtime.host}:${runtime.port}${runtime.healthPath}`
        },
        null,
        2
      )
    )
  })


program
  .command('diagnostics')
  .option('--out <path>', 'Output file path (defaults to current dir)')
  .option('--json', 'Output raw JSON instead of Markdown')
  .option('--workspace <id>', 'Filter incidents to one workspace')
  .option('--source <source>', 'Filter incidents by source substring')
  .option('--severity <level>', 'Filter incidents by severity: low, medium, high')
  .option('--since <iso>', 'Filter incidents since ISO timestamp')
  .option('--raw', 'Include raw preview details in JSON/markdown output')
  .option('--issue', 'Output a GitHub-ready issue report (sanitized) instead of the full diagnostics report')
  .option('--title <title>', 'Issue title override (used with --issue)')
  .description('Generate a local diagnostics report for troubleshooting. Outputs Markdown by default.')
  .action(async (opts) => {
    const { config, service, db } = await openAppContext({ skipSync: true })
    try {
      const bundle = await buildDiagnosticsBundle(service, config, {
        workspace: opts.workspace,
        source: opts.source,
        severity: opts.severity,
        since: opts.since,
        includeRaw: Boolean(opts.raw)
      })
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      if (opts.json) {
        const outPath = opts.out ?? `./codorq-diagnostics-${ts}.json`
        writeFileSync(outPath, JSON.stringify(bundle, null, 2))
        console.log(`Diagnostics bundle generated: ${outPath}`)
      } else if (opts.issue) {
        const outPath = opts.out ?? `./codorq-issue-${ts}.md`
        writeFileSync(outPath, renderGithubIssueMarkdown(bundle, { title: opts.title }))
        console.log(`GitHub-ready issue report generated: ${outPath}`)
        console.log('Review and edit before sending to maintainers; nothing was uploaded automatically.')
      } else {
        const outPath = opts.out ?? `./codorq-diagnostics-${ts}.md`
        writeFileSync(outPath, renderDiagnosticsMarkdown(bundle))
        console.log(`Diagnostics report generated: ${outPath}`)
      }
    } finally {
      await db.close()
    }
  })

program
  .command('feedback')
  .option('--out-dir <path>', 'Output directory (defaults to ${CODORQ_DIR}/feedback)')
  .option('--notes <text>', 'Operator notes to include in the bundle')
  .option('--notes-file <path>', 'Read operator notes from a local text file')
  .option('--workspace <id>', 'Filter diagnostics to one workspace')
  .option('--source <source>', 'Filter incidents by source substring')
  .option('--severity <level>', 'Filter incidents by severity: low, medium, high')
  .option('--since <iso>', 'Filter incidents since ISO timestamp')
  .description('Generate a local, reviewable Codorq feedback bundle. Nothing is uploaded automatically.')
  .action(async (opts) => {
    const { config, service, db } = await openAppContext({ skipSync: true })
    try {
      const notesParts = []
      if (opts.notes) notesParts.push(String(opts.notes))
      if (opts.notesFile) notesParts.push(readFileSync(opts.notesFile, 'utf8'))
      const diagnostics = await buildDiagnosticsBundle(service, config, {
        workspace: opts.workspace,
        source: opts.source,
        severity: opts.severity,
        since: opts.since,
        includeRaw: false
      })
      const outDir = opts.outDir || join(config.dataDir, 'feedback')
      const paths = writeFeedbackBundle(diagnostics, outDir, {
        notes: notesParts.join('\n\n')
      })
      console.log(`Feedback bundle generated: ${paths.markdownPath}`)
      console.log(`Diagnostics sidecar generated: ${paths.diagnosticsJsonPath}`)
      console.log('Review both files before sharing; nothing was uploaded automatically.')
    } finally {
      await db.close()
    }
  })

program
  .command('web')
  .option('--host <host>', 'Bind host', '127.0.0.1')
  .option(
    '--allow-remote-without-authentication',
    'Acknowledge that a non-loopback Web bind exposes an unauthenticated operator cockpit'
  )
  .option('--port <n>', 'Web UI port', '4173')
  .option('--frontend-dist <path>', 'Built frontend directory (defaults to web/dist)')
  .description('Start local web dashboard (API + UI) for monitoring memory/tasks/channels.')
  .action(async (opts) => {
    enforceSafeHttpBind(opts.host, opts.allowRemoteWithoutAuthentication === true)
    const startupConfig = loadConfig()
    assertCompleteRuntimeForPendingRestart('web', startupConfig.dataDir)
    const port = Number(opts.port)
    const runtime = await startWebServer({
      host: opts.host,
      port: Number.isFinite(port) && port > 0 ? port : 4173,
      frontendDistDir: opts.frontendDist
    })
    console.log(
      JSON.stringify(
        {
          ok: true,
          host: runtime.host,
          port: runtime.port,
          url: `http://${runtime.host}:${runtime.port}/app`
        },
        null,
        2
      )
    )
  })

program
  .command('up')
  .option('--host <host>', 'Bind host for MCP and Web', '127.0.0.1')
  .option(
    '--allow-remote-without-authentication',
    'Acknowledge that non-loopback MCP and Web binds expose an unauthenticated control plane'
  )
  .option('--mcp-port <n>', 'MCP HTTP port', '8787')
  .option('--mcp-path <path>', 'MCP endpoint path', '/mcp')
  .option('--mcp-health-path <path>', 'MCP health endpoint path', '/health')
  .option('--web-port <n>', 'Web UI port', '4173')
  .option('--frontend-dist <path>', 'Built frontend directory (defaults to web/dist)')
  .option('--socket <path>', 'Unix socket path for channel server')
  .option('--channel-history <n>', 'Channel history buffer size', '400')
  .option('--channel-history-retention-days <n>', 'Days of channel history kept in the live read path; older daily files move to channel-events/archive (0 disables)', '14')
  .option('--channel-presence-ttl-ms <n>', 'Channel presence TTL in milliseconds', '120000')
  .description('Start MCP HTTP + Web dashboard + Channel server in one process.')
  .action(async (opts) => {
    enforceSafeHttpBind(opts.host, opts.allowRemoteWithoutAuthentication === true)
    const startupConfig = loadConfig()
    try {
      assertSharedRuntimeDbEngine({
        dbEngine: startupConfig.dbEngine,
        nodeEnv: process.env.NODE_ENV,
        localDev: startupConfig.localDev,
        entrypoint: 'npm run up'
      })
    } catch (error) {
      console.error(`[codorq][error] ${(error as Error).message}`)
      process.exit(1)
    }
    const mcpPort = Number(opts.mcpPort)
    const webPort = Number(opts.webPort)
    const resolvedMcpPort = Number.isFinite(mcpPort) && mcpPort > 0 ? mcpPort : 8787
    const resolvedWebPort = Number.isFinite(webPort) && webPort > 0 ? webPort : 4173
    const socketSelection = resolveRuntimeChannelSocketPath({
      explicitSocketPath: opts.socket,
      env: process.env,
      dataDir: startupConfig.dataDir,
      mcpPort: resolvedMcpPort,
      webPort: resolvedWebPort
    })
    const socketPath = socketSelection.socketPath
    const { config, service, db } = await openAppContext({
      skipSync: true,
      skipCleanup: true,
      channelSocketPath: socketPath
    })
    const channelHistory = Number(opts.channelHistory)
    const channelHistoryRetentionDays = Number(opts.channelHistoryRetentionDays)
    const channelPresenceTtlMs = Number(opts.channelPresenceTtlMs)
    const channelHistoryDir = join(config.dataDir, 'channel-events')
    warnForTemporaryChannelSocket(socketSelection)

    // Keep Web API channel checks aligned with the socket started by this command.
    process.env.CODORQ_CHANNEL_SOCKET = socketPath

    // Every listener starts inside one span: a failure releases whatever already started,
    // including the core runtime, primary service and database, before rethrowing.
    const channelPosts = createAsyncDrain()
    let coreHttp: Awaited<ReturnType<typeof startUpCoreHttp>> | undefined
    let channelServer: Awaited<ReturnType<typeof startChannelServer>> | undefined
    let webRuntime: Awaited<ReturnType<typeof startWebServer>> | undefined
    let mcpRuntime: Awaited<ReturnType<typeof startMcpHttpServer>>
    try {
      // Before any listener: an installation carrying a core reader marker refuses here while the
      // feature is gated, and never falls back to legacy. Without a marker nothing is started.
      coreHttp = await startUpCoreHttp([resolvedMcpPort, resolvedWebPort], {
        dataDir: config.dataDir,
        engine: config.dbEngine,
        owner: serviceAdmission(service),
        ports: productionUpCoreHttpPorts(config, service)
      })
      channelServer = await startChannelServer({
        socketPath,
        historySize: Number.isFinite(channelHistory) ? channelHistory : 400,
        historyRetentionDays: Number.isFinite(channelHistoryRetentionDays)
          ? channelHistoryRetentionDays
          : DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS,
        presenceTtlMs: Number.isFinite(channelPresenceTtlMs) ? channelPresenceTtlMs : 120_000,
        persistenceDir: channelHistoryDir,
        activeStatePath: channelSocketStatePath(config.dataDir),
        onPost: (message) => {
          void channelPosts.run(() => service.handleChannelAttentionWakeAsync(message)).catch((error) => {
            console.warn(`[codorq][warn] channel attention wake failed: ${error instanceof Error ? error.message : String(error)}`)
          })
        }
      })
      // Keep Web API channel checks aligned with the socket this command actually started.
      recordActiveChannelSocket(config.dataDir, socketPath, 'up')

      webRuntime = await startWebServer({
        host: opts.host,
        port: resolvedWebPort,
        frontendDistDir: opts.frontendDist,
        startIdleWakeTimer: false,
        // The MCP server below runs on this long-lived service, built from its own config snapshot.
        // Without this the Admin toggle would only ever change the web server's copy (finding
        // b0fc035a).
        applyRuntimeConfigChange: (change) => service.applyRuntimeConfigChange(change)
      })
      // Approval links the MCP server below hands to agents point at the Cockpit this command serves.
      process.env.CODORQ_WEB_BASE_URL = cockpitBaseUrl(webRuntime.host, webRuntime.port)

      mcpRuntime = await startMcpHttpServer(service, {
        dataDir: config.dataDir,
        memoryDir: config.memoryDir,
        longTermMemoryPath: config.longTermMemoryPath
      }, {
        watcher: config.watcher,
        namespace: config.namespace,
        host: opts.host,
        port: resolvedMcpPort,
        path: opts.mcpPath,
        healthPath: opts.mcpHealthPath,
        legacyCoexistence: coreHttp.coexistence ? { adapter: service.getAdapter() } : undefined
      })
    } catch (error) {
      try {
        await createRuntimeShutdown({
          stopTelemetry: () => undefined,
          closeChannel: async () => {
            await channelServer?.close()
            await channelPosts.close()
          },
          closeWeb: () => webRuntime?.close(),
          closeMcp: () => undefined,
          closeCoreHttp: () => coreHttp?.close(),
          closeService: () => service.close(),
          closeDatabase: () => db.close()
        })()
      } catch (closeError) {
        console.error('[codorq][error] startup cleanup incomplete:', closeError)
      }
      throw error
    }

    const memoryTelemetry = config.logging.enabled
      ? startMemoryTelemetry({
          logger: createRuntimeLogger({
            dir: config.logging.dir,
            namespace: config.namespace,
            console: config.logging.console,
            minLevel: config.logging.minLevel,
            consoleMinLevel: config.logging.consoleMinLevel
          })
        })
      : undefined
    setActiveMemoryTelemetry(memoryTelemetry)

    const startedCoreHttp = coreHttp
    const startedChannelServer = channelServer
    const startedWebRuntime = webRuntime
    const closeAll = createRuntimeShutdown({
      stopTelemetry: () => {
        setActiveMemoryTelemetry(undefined)
        memoryTelemetry?.stop()
      },
      closeChannel: async () => {
        await startedChannelServer.close()
        await channelPosts.close()
      },
      closeWeb: () => startedWebRuntime.close(),
      closeMcp: () => mcpRuntime.close(),
      closeCoreHttp: () => startedCoreHttp.close(),
      closeService: () => service.close(),
      closeDatabase: () => db.close()
    })
    installShutdownSignals(process, closeAll, (error) => {
      console.error('[codorq][error] runtime shutdown incomplete:', error)
      process.exitCode = 1
    }, () => {
      // A promise alone does not keep Node alive when its pending work uses
      // unref'ed timers. This is a lifetime hold, never a cleanup deadline.
      const timer = setInterval(() => undefined, 1_000)
      return () => clearInterval(timer)
    })

    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'all-in-one',
          mcp: {
            host: mcpRuntime.host,
            port: mcpRuntime.port,
            path: mcpRuntime.path,
            healthPath: mcpRuntime.healthPath,
            url: `http://${mcpRuntime.host}:${mcpRuntime.port}${mcpRuntime.path}`,
            healthUrl: `http://${mcpRuntime.host}:${mcpRuntime.port}${mcpRuntime.healthPath}`
          },
          web: {
            host: webRuntime.host,
            port: webRuntime.port,
            url: `http://${webRuntime.host}:${webRuntime.port}/app`
          },
          channel: {
            socket: socketPath,
            socketSource: socketSelection.source,
            historyDir: channelHistoryDir,
            historySize: Number.isFinite(channelHistory) ? channelHistory : 400,
            presenceTtlMs: Number.isFinite(channelPresenceTtlMs) ? channelPresenceTtlMs : 120_000
          }
        },
        null,
        2
      )
    )
  })

program
  .command('hooks-doctor')
  .option('--root <path>', 'Project root (where scripts/hooks live)', process.cwd())
  .description('Check hook-based channel polling wiring for Claude/Codex/Antigravity.')
  .action(async (opts) => {
    const report = doctorHooks(opts.root)
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  })

program
  .command('hooks-install')
  .option('--root <path>', 'Project root (where scripts/hooks live)', process.cwd())
  .option('--agents <csv>', `Comma-separated agents: ${HOOK_AGENTS.join(',')}`, HOOK_AGENTS.join(','))
  .option('--dry-run', 'Preview changes without writing files.')
  .description('Install hook wiring for Claude/Antigravity and notify fallback for Codex.')
  .action(async (opts) => {
    const agents = parseHookAgentsCsv(opts.agents)
    const report = installHooks(opts.root, {
      agents,
      dryRun: opts.dryRun === true
    })
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  })

program
  .command('save-session')
  .requiredOption('--id <id>')
  .addOption(
    new Option('--agent <agent>', 'Agent name')
      .choices([...ALLOWED_AGENTS])
      .makeOptionMandatory()
  )
  .addOption(
    new Option('--sensitivity <level>', 'Sensitivity label')
      .choices([...MEMORY_SENSITIVITIES])
  )
  .option('--project <path>')
  .option('--title <title>')
  .description('Save or update a session.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    await service.upsertSessionAsync({
      id: opts.id,
      agent: opts.agent,
      projectPath: opts.project,
      title: opts.title,
      sensitivity: opts.sensitivity
    })
    db.close()
    console.log(`Saved session ${opts.id}`)
  })

program
  .command('add-message')
  .requiredOption('--session <id>')
  .requiredOption('--role <role>')
  .requiredOption('--content <content>')
  .description('Append a message to a session.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    await service.addMessageAsync({
      sessionId: opts.session,
      role: opts.role,
      content: opts.content
    })
    db.close()
    console.log(`Added message to ${opts.session}`)
  })

program
  .command('search <query>')
  .option('--limit <n>', 'result limit', '5')
  .option('--project <path>')
  .option('--namespace <name>', 'Namespace override (default from CODORQ_NAMESPACE)')
  .addOption(new Option('--agent <agent>', 'Filter by agent').choices([...ALLOWED_AGENTS]))
  .addOption(new Option('--scope <scope>', 'Filter by memory scope').choices([...MEMORY_SCOPES]))
  .addOption(new Option('--policy <policy>', 'Search policy').choices([...MEMORY_POLICIES]))
  .addOption(
    new Option('--sensitivity <level>', 'Max sensitivity to return')
      .choices([...MEMORY_SENSITIVITIES])
  )
  .option('--include-archived', 'Include archived markdown docs')
  .option('--semantic-min-score <n>', 'Override semantic minimum score for this query')
  .option('--semantic-score-weight <n>', 'Override semantic score weight for this query')
  .option('--semantic-vector-weight <n>', 'Override semantic vector weight for this query')
  .option('--semantic-fts-weight <n>', 'Override semantic FTS weight for this query')
  .description('Search local memory.')
  .action(async (query, opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const out = await service.searchMemory(query, {
      limit: Number(opts.limit),
      projectPath: opts.project,
      namespace: opts.namespace,
      agent: opts.agent,
      scope: opts.scope,
      policy: opts.policy,
      sensitivity: opts.sensitivity,
      includeArchived: Boolean(opts.includeArchived),
      semanticMinScore: parseOptionalNumber(opts.semanticMinScore),
      semanticScoreWeight: parseOptionalNumber(opts.semanticScoreWeight),
      semanticVectorWeight: parseOptionalNumber(opts.semanticVectorWeight),
      semanticFtsWeight: parseOptionalNumber(opts.semanticFtsWeight)
    })
    db.close()
    console.log(JSON.stringify(out, null, 2))
  })

program
  .command('context <sessionId>')
  .option('--limit <n>', 'message limit', '20')
  .description('Get latest context from a session.')
  .action(async (sessionId, opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const out = await service.getSessionContextAsync(sessionId, Number(opts.limit))
    db.close()
    console.log(JSON.stringify(out, null, 2))
  })

program
  .command('save-lesson')
  .requiredOption('--category <name>')
  .requiredOption('--title <title>')
  .requiredOption('--insight <text>')
  .option('--session <id>')
  .option('--confidence <n>', 'confidence between 0 and 1')
  .option('--importance <n>', 'importance 0..3')
  .addOption(
    new Option('--sensitivity <level>', 'Sensitivity label')
      .choices([...MEMORY_SENSITIVITIES])
  )
  .option('--supersedes <id>', 'Lesson id superseded by this entry')
  .option('--metadata <json>', 'Optional JSON object metadata')
  .addOption(new Option('--agent <agent>', 'Agent name').choices([...ALLOWED_AGENTS]))
  .option('--namespace <name>', 'Namespace override (default from CODORQ_NAMESPACE)')
  .option('--project <path>')
  .option('--tags <csv>', 'Comma-separated tags')
  .description('Save one reusable lesson and mirror it into lessons markdown scope.')
  .action(async (opts) => {
    const { config, db, service } = await openAppContext({ skipSync: true })
    const confidence =
      opts.confidence !== undefined ? Number(opts.confidence) : undefined
    const importance = parseOptionalImportance(opts.importance)

    const metadata = parseJsonObjectOption(opts.metadata, '--metadata')
    const lessonId = await service.saveLessonAsync({
      sessionId: opts.session,
      category: opts.category,
      title: opts.title,
      insight: opts.insight,
      confidence,
      importance,
      sensitivity: opts.sensitivity,
      supersedesId: opts.supersedes,
      metadata
    })

    const tags = typeof opts.tags === 'string'
      ? opts.tags.split(',').map((s: string) => s.trim()).filter(Boolean)
      : undefined
    const note = `[${opts.category}] ${opts.title} - ${opts.insight}`
    appendDailyMemoryEntry(config.memoryDir, {
      note,
      scope: 'global',
      agent: opts.agent,
      sessionId: opts.session,
      projectPath: opts.project,
      tags,
      importance,
      sensitivity: opts.sensitivity,
      supersedes: opts.supersedes,
      type: 'lesson'
    })
    await service.syncMarkdownDocs(
      listMarkdownMemoryDocs(config.dataDir, config.memoryDir, config.longTermMemoryPath)
    )

    db.close()
    console.log(JSON.stringify({ ok: true, lessonId }, null, 2))
  })

program
  .command('benchmark-semantic')
  .requiredOption('--dataset <path>', 'JSON or JSONL dataset with benchmark queries')
  .option('--limit <n>', 'Search limit per query', '5')
  .option('--min-scores <csv>', 'Comma-separated min score grid', '0.12,0.18,0.22,0.28,0.35')
  .option('--score-weights <csv>', 'Comma-separated score-weight grid', '1,1.5,2,2.5,3')
  .description('Benchmark semantic retrieval tuning on local memory data.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({
      semantic: { enabled: true }
    })
    const dataset = loadBenchmarkDataset(opts.dataset)
    if (dataset.length === 0) {
      db.close()
      throw new Error('Benchmark dataset is empty.')
    }
    const minScores = parseNumberCsv(opts.minScores, '--min-scores')
    const scoreWeights = parseNumberCsv(opts.scoreWeights, '--score-weights')
    const limit = Number(opts.limit)
    if (!Number.isFinite(limit) || limit <= 0) {
      db.close()
      throw new Error('--limit must be a positive number.')
    }

    const rows = await runSemanticBenchmark(service, dataset, {
      minScores,
      scoreWeights,
      limit
    })
    const best = rows[0] || null
    db.close()
    console.log(
      JSON.stringify(
        {
          ok: true,
          totalRows: rows.length,
          best,
          results: rows
        },
        null,
        2
      )
    )
  })

const simCommand = program
  .command('sim')
  .description('Run deterministic in-memory Codorq simulations.')

simCommand
  .command('run <scenario>')
  .option('--out-dir <path>', 'Directory for generated report files', '.')
  .option('--json-out <path>', 'Explicit JSON report path')
  .option('--markdown-out <path>', 'Explicit Markdown report path')
  .option('--seed <n>', 'Override scenario seed for deterministic reruns')
  .option('--expect-complete', 'Fail if the scenario does not complete all non-cancelled tasks')
  .option('--persistent', 'Reserved persistent mode flag; omitted by default for non-mutating in-memory execution')
  .option('--simulation-run-id <id>', 'Required when persistent mode is enabled')
  .description('Run a simulation scenario file and write JSON plus Markdown reports.')
  .action(async (scenarioPath, opts) => {
    if (opts.persistent && !opts.simulationRunId) {
      throw new Error('--simulation-run-id is required when --persistent is set.')
    }
    if (opts.persistent) {
      throw new Error('Persistent simulation mode is not implemented yet. Omit --persistent for default non-mutating/in-memory execution.')
    }

    const raw = JSON.parse(readFileSync(scenarioPath, 'utf8'))
    const scenario = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : raw
    const seed = parseOptionalNumber(opts.seed)
    if (seed !== undefined) {
      if (!Number.isInteger(seed)) throw new Error('--seed must be an integer.')
      const mutableScenario = scenario as Record<string, unknown>
      mutableScenario.seed = seed
    }

    const result = runSimulationScenario(scenario)
    const report = buildSimulationRunReport(result, {
      expectComplete: opts.expectComplete === true,
      simulationRunId: opts.simulationRunId
    })
    const stem = simulationReportFileStem(report.scenarioId)
    const outDir = opts.outDir || '.'
    const jsonPath = opts.jsonOut || join(outDir, `${stem}.json`)
    const markdownPath = opts.markdownOut || join(outDir, `${stem}.md`)
    mkdirSync(dirname(jsonPath), { recursive: true })
    mkdirSync(dirname(markdownPath), { recursive: true })
    writeFileSync(jsonPath, JSON.stringify(report, null, 2))
    writeFileSync(markdownPath, renderSimulationMarkdownReport(report))

    console.log(JSON.stringify({
      ok: report.ok,
      scenarioId: report.scenarioId,
      completed: report.completed,
      stalled: report.stalled,
      mode: report.mode,
      coverageMode: report.coverage.coverageMode,
      runnerMode: report.coverage.runnerMode,
      jsonReportPath: jsonPath,
      markdownReportPath: markdownPath,
      invariantFailures: report.invariantFailures
    }, null, 2))
    if (!report.ok) {
      process.exitCode = 1
    }
  })

program
  .command('workspace-upsert')
  .requiredOption('--id <id>', 'Workspace id')
  .requiredOption('--title <title>', 'Workspace title')
  .requiredOption('--path <path...>', 'One or more workspace paths')
  .option('--primary-path <path>', 'Primary workspace path')
  .option('--namespace <name>', 'Namespace override (default from CODORQ_NAMESPACE)')
  .option('--metadata <json>', 'Optional JSON object metadata')
  .description('Create or update one workspace.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const metadata = parseJsonObjectOption(opts.metadata, '--metadata')
    const paths = Array.isArray(opts.path) ? opts.path : [opts.path]
    const workspace = await service.upsertWorkspaceAsync({
      id: opts.id,
      title: opts.title,
      namespace: opts.namespace || undefined,
      paths,
      primaryPath: opts.primaryPath,
      metadata
    })
    db.close()
    console.log(JSON.stringify({ ok: true, workspace }, null, 2))
  })

program
  .command('workspace-list')
  .description('List workspaces in the active namespace.')
  .action(async () => {
    const { db, service } = await openAppContext({ skipSync: true })
    const workspaces = await service.listWorkspacesAsync()
    db.close()
    console.log(JSON.stringify({ ok: true, workspaces }, null, 2))
  })

program
  .command('workspace-resolve')
  .requiredOption('--project <path>', 'Project path to resolve')
  .description('Resolve a workspace from a project path.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const resolution = await service.workspaceResolutionByPathAsync(opts.project)
    const workspace = resolution?.workspaceId ? await service.getWorkspaceByIdAsync(resolution.workspaceId) : null
    db.close()
    if (resolution?.workspaceId === null) {
      console.log(JSON.stringify({
        ok: false,
        workspace: null,
        ambiguousWorkspaceIds: resolution.ambiguousWorkspaceIds,
        error: `Project path ${opts.project} belongs equally to workspaces ${resolution.ambiguousWorkspaceIds.join(', ')}; pass the workspace explicitly or make one of them its primary path.`
      }, null, 2))
      return
    }
    console.log(JSON.stringify({ ok: Boolean(workspace), workspace }, null, 2))
  })

program
  .command('agent-family-policy-get')
  .description('Get global and optional per-workspace agent-family availability policy without secrets.')
  .option('-w, --workspace <workspaceId>', 'Workspace ID to retrieve workspace overrides and effective policy')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const global = await service.getGlobalAgentFamilyPolicyAsync()
    let workspacePolicy = undefined
    let effective = undefined
    if (opts.workspace) {
      workspacePolicy = await service.getWorkspaceAgentFamilyPolicyAsync(opts.workspace)
      effective = await service.getEffectiveAgentFamilyPolicyAsync(opts.workspace)
    }
    await db.close()
    console.log(JSON.stringify({ ok: true, global, workspaceId: opts.workspace, workspace: workspacePolicy, effective }, null, 2))
  })

program
  .command('agent-family-policy-set')
  .description('Set global or per-workspace agent-family availability policy. Requires operator/admin authority.')
  .requiredOption('-f, --family <family>', 'Supported agent family (codex, claude, antigravity, opencode)')
  .option('-s, --scope <scope>', 'Policy scope: "global" or "workspace"', 'global')
  .option('-w, --workspace <workspaceId>', 'Workspace ID (required when scope is "workspace")')
  .option('--enabled <boolean>', 'Enable or disable family globally (true/false, required for global scope)')
  .option('-m, --mode <mode>', 'Workspace mode: inherit, enabled, or disabled (required for workspace scope)')
  .option('-r, --reason <reason>', 'Reason for the policy change')
  .option('--actor <actor>', 'Actor / operator identity', 'operator')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const family = opts.family.trim().toLowerCase()
    if (!EXECUTION_AGENT_FAMILIES.includes(family as any)) {
      console.error(`Invalid family: ${opts.family}. Must be one of: ${EXECUTION_AGENT_FAMILIES.join(', ')}`)
      process.exit(1)
    }
    const scope = (opts.scope || 'global').trim().toLowerCase()
    if (scope === 'workspace') {
      if (!opts.workspace) {
        console.error('--workspace is required when scope is "workspace"')
        process.exit(1)
      }
      if (!opts.mode || !['inherit', 'enabled', 'disabled'].includes(opts.mode)) {
        console.error('--mode must be "inherit", "enabled", or "disabled"')
        process.exit(1)
      }
      const outcome = await service.setWorkspaceAgentFamilyPolicyAsync({
        workspaceId: opts.workspace,
        family: family as any,
        mode: opts.mode as any,
        reason: opts.reason,
        updatedBy: opts.actor || 'operator'
      })
      await db.close()
      console.log(JSON.stringify({ ok: true, scope: 'workspace', workspaceId: opts.workspace, workspace: outcome.workspacePolicy, effective: outcome.effectivePolicy }, null, 2))
    } else {
      if (typeof opts.enabled === 'undefined') {
        console.error('--enabled (true/false) is required when scope is "global"')
        process.exit(1)
      }
      const enabled = opts.enabled === 'true' || opts.enabled === true
      const global = await service.setGlobalAgentFamilyPolicyAsync({
        family: family as any,
        enabled,
        reason: opts.reason,
        updatedBy: opts.actor || 'operator'
      })
      await db.close()
      console.log(JSON.stringify({ ok: true, scope: 'global', global }, null, 2))
    }
  })

program
  .command('operator-hold-set')
  .description('Start an operator hold (drains, then pauses new work) at runtime, group or workspace scope. Local operator authority.')
  .requiredOption('-s, --scope <scope>', 'Hold scope: "runtime", "group" or "workspace"')
  .option('-w, --workspace <workspaceId>', 'Workspace ID (required when scope is "workspace")')
  .option('-g, --group <groupId>', 'Workspace group ID (required when scope is "group")')
  .option('-f, --family <family...>', 'Agent families to hold; omit for every family')
  .option('-r, --reason <reason>', 'Reason shown with the hold')
  .option('--expires-at <iso>', 'Future ISO timestamp at which the hold ends itself')
  .option('--actor <actor>', 'Operator identity recorded in the audit trail', 'operator')
  .action(async (opts) => {
    const scope = String(opts.scope || '').trim().toLowerCase()
    if (scope !== 'runtime' && scope !== 'workspace' && scope !== 'group') {
      console.error('--scope must be "runtime", "group" or "workspace"')
      process.exit(1)
    }
    const { db, service } = await openAppContext({ skipSync: true })
    const hold = await service.createOperatorHoldAsync({
      scope,
      workspaceId: opts.workspace,
      groupId: opts.group,
      families: opts.family,
      reason: opts.reason,
      expiresAt: opts.expiresAt,
      actor: `operator:${opts.actor}`
    })
    const inFlight = await service.getOperatorHoldInFlightCountAsync(hold)
    await db.close()
    console.log(JSON.stringify({ ok: true, hold, inFlight }, null, 2))
  })

program
  .command('workspace-group-list')
  .description('List operator-managed workspace groups and their member workspaces.')
  .option('--include-archived', 'Include archived groups')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const groups = await service.listWorkspaceGroupsAsync({ includeArchived: opts.includeArchived === true })
    await db.close()
    console.log(JSON.stringify({ ok: true, groups }, null, 2))
  })

program
  .command('workspace-group-create')
  .description('Create a workspace group (it may start empty). Local operator authority.')
  .requiredOption('-t, --title <title>', 'Display title')
  .option('-w, --workspace <workspaceId...>', 'Initial member workspace IDs')
  .option('--actor <actor>', 'Operator identity recorded in the audit trail', 'operator')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const group = await service.createWorkspaceGroupAsync({ title: opts.title, memberWorkspaceIds: opts.workspace, actor: `operator:${opts.actor}` })
    await db.close()
    console.log(JSON.stringify({ ok: true, group }, null, 2))
  })

program
  .command('workspace-group-rename')
  .description('Change a workspace group display title; its id stays the same. Local operator authority.')
  .requiredOption('--id <groupId>', 'Workspace group ID')
  .requiredOption('-t, --title <title>', 'New display title')
  .option('--actor <actor>', 'Operator identity recorded in the audit trail', 'operator')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const group = await service.renameWorkspaceGroupAsync({ groupId: opts.id, title: opts.title, actor: `operator:${opts.actor}` })
    await db.close()
    console.log(JSON.stringify({ ok: true, group }, null, 2))
  })

for (const [command, archived] of [['workspace-group-archive', true], ['workspace-group-restore', false]] as const) {
  program
    .command(command)
    .description(archived
      ? 'Archive a workspace group: it stops scoping holds; no workspace, task or memory is deleted. Refused while the group has an active hold.'
      : 'Restore an archived workspace group.')
    .requiredOption('--id <groupId>', 'Workspace group ID')
    .option('--actor <actor>', 'Operator identity recorded in the audit trail', 'operator')
    .action(async (opts) => {
      const { db, service } = await openAppContext({ skipSync: true })
      const group = await service.setWorkspaceGroupArchivedAsync({ groupId: opts.id, archived, actor: `operator:${opts.actor}` })
      await db.close()
      console.log(JSON.stringify({ ok: true, group }, null, 2))
    })
}

for (const [command, member] of [['workspace-group-add', true], ['workspace-group-remove', false]] as const) {
  program
    .command(command)
    .description(member ? 'Add a workspace to a group.' : 'Remove a workspace from a group.')
    .requiredOption('--id <groupId>', 'Workspace group ID')
    .requiredOption('-w, --workspace <workspaceId>', 'Workspace ID')
    .option('--actor <actor>', 'Operator identity recorded in the audit trail', 'operator')
    .action(async (opts) => {
      const { db, service } = await openAppContext({ skipSync: true })
      const group = await service.setWorkspaceGroupMemberAsync({ groupId: opts.id, workspaceId: opts.workspace, member, actor: `operator:${opts.actor}` })
      await db.close()
      console.log(JSON.stringify({ ok: true, group }, null, 2))
    })
}

program
  .command('operator-hold-end')
  .description('Resume by ending one operator hold; other holds, workspace status and family policy stay unchanged.')
  .requiredOption('--id <holdId>', 'Operator hold id')
  .option('--actor <actor>', 'Operator identity recorded in the audit trail', 'operator')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const hold = await service.endOperatorHoldAsync({ holdId: opts.id, actor: `operator:${opts.actor}` })
    await db.close()
    console.log(JSON.stringify({ ok: true, hold }, null, 2))
  })

program
  .command('operator-hold-list')
  .description('List operator holds with their state and in-flight work count.')
  .option('--include-ended', 'Include ended holds')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const holds = await service.listOperatorHoldsAsync({ includeEnded: opts.includeEnded === true })
    const items = []
    for (const hold of holds) {
      items.push({ ...hold, inFlight: hold.endedAt ? 0 : await service.getOperatorHoldInFlightCountAsync(hold) })
    }
    await db.close()
    console.log(JSON.stringify({ ok: true, holds: items }, null, 2))
  })

program
  .command('agent-register')
  .hook('preAction', () => {
    // A hook-invoked registration is a one-shot command. Serving commands keep logging and running.
    exitOnUncaughtError = true
  })
  .requiredOption('--workspace <id>', 'Workspace id')
  .addOption(
    new Option('--family <agent>', 'Agent family')
      .choices([...ALLOWED_AGENTS])
      .makeOptionMandatory()
  )
  .requiredOption('--roles <csv>', 'Comma-separated agent roles')
  .option('--session <id>', 'Agent session id')
  .option('--model <id>', 'Selected model identity string')
  .option('--metadata <json>', 'Optional JSON object metadata')
  .option('--display-name <name>', 'Stable identity hint for cold-start reclaim (sets metadata.displayName).')
  .option('--warm-start-from <agentId>', 'Prior agent id to reclaim on cold-start (sets metadata.warmStartFrom).')
  .option('--session-source <source>', 'SessionStart source that triggered this registration, for example clear (sets metadata.sessionStartSource).')
  .option('--replace-roles', 'On reclaim, replace the existing agent roles with --roles instead of merging them.')
  .option('--primary-pane-id <id>', 'Current tmux pane id to bind during registration, for example %1321.')
  .option('--tmux-session <name>', 'Current tmux session name to bind during registration.')
  .option('--tmux-window-index <number>', 'Current tmux window index to bind during registration.')
  .description('Register one agent instance in a workspace and return bootstrap context.')
  .action(async (opts) => {
    const { config, db, service } = await openAppContext({ skipSync: true, skipInit: true, disableBackgroundTimers: true })
    try {
      const executionStore = new ExecutionStore(db.getAdapter(), config.namespace)
      const baseMetadata = parseJsonObjectOption(opts.metadata, '--metadata')
      const displayNameHint = typeof opts.displayName === 'string' && opts.displayName.trim()
        ? opts.displayName.trim()
        : undefined
      const warmStartFromHint = typeof opts.warmStartFrom === 'string' && opts.warmStartFrom.trim()
        ? opts.warmStartFrom.trim()
        : undefined
      const sessionSourceHint = typeof opts.sessionSource === 'string' && opts.sessionSource.trim()
        ? opts.sessionSource.trim()
        : undefined
      const metadata = displayNameHint || warmStartFromHint || sessionSourceHint
        ? {
            ...(baseMetadata ?? {}),
            ...(displayNameHint ? { displayName: displayNameHint } : {}),
            ...(warmStartFromHint ? { warmStartFrom: warmStartFromHint } : {}),
            ...(sessionSourceHint ? { sessionStartSource: sessionSourceHint } : {})
          }
        : baseMetadata
      const roles = parseRoleCsv(opts.roles)
      const tmuxBinding = resolveCliTmuxBinding(opts)
      // Pane coordinates must reach registerAgentInstance, not just the binding written
      // afterwards: pane-coordinate reclaim is what keeps one pane on one agentId across a
      // pid change (resume / post-compact SessionStart mints a fresh session id, so the
      // id/session/roster signals all miss and registration would churn to the next label).
      const paneCoordinates = tmuxBinding.binding?.primaryPaneId
        ? await service.resolveTmuxPaneByIdAsync(tmuxBinding.binding.primaryPaneId)
        : null
      const paneConflict = opts.session && tmuxBinding.binding?.primaryPaneId
        ? await service.findPaneOwnershipConflictAsync({
            workspaceId: opts.workspace,
            tmuxPaneId: tmuxBinding.binding.primaryPaneId,
            family: opts.family,
            sessionId: opts.session
          })
        : null
      if (paneConflict) {
        console.log(JSON.stringify({ ok: false, error: 'pane_identity_conflict', conflict: paneConflict }, null, 2))
        process.exitCode = 1
        return
      }
      const registration = { created: false }
      const agent = await service.registerAgentInstance({
        workspaceId: opts.workspace,
        family: opts.family,
        roles,
        sessionId: opts.session,
        model: opts.model,
        metadata,
        ...(opts.replaceRoles === true ? { replaceRoles: true } : {}),
        // A new Antigravity conversation keeps its client and pane. Coordinates alone cannot prove
        // that against an older pane binding, so a declared rotation names the pane, and
        // registration keeps the identity only if the pane still runs the incumbent's process
        // (task 8dca9687).
        ...(sessionSourceHint === 'clear' && opts.family === 'antigravity' && tmuxBinding.binding?.primaryPaneId
          ? { primaryPaneId: tmuxBinding.binding.primaryPaneId }
          : {}),
        ...(paneCoordinates
          ? {
              tmuxSessionName: paneCoordinates.tmuxSessionName,
              tmuxPaneIndex: paneCoordinates.tmuxPaneIndex,
              ...(paneCoordinates.tmuxWindowIndex !== undefined ? { tmuxWindowIndex: paneCoordinates.tmuxWindowIndex } : {})
            }
          : {})
      }, { outcome: registration })
      if (opts.session) {
        await startSessionOrRetireFreshRegistration(service, agent, registration, () => service.startRuntimeSessionAsync({
          workspaceId: opts.workspace,
          agentId: agent.id,
          sessionId: agent.sessionId || opts.session,
          nativeSessionId: opts.session,
          projectPath: process.cwd(),
          title: agent.displayName,
          ...runtimeSessionTmuxFields(tmuxBinding, 'agent_register_cli')
        }, { route: 'agent' }, sessionSourceHint === 'clear' && opts.family === 'claude' ? { callerPid: process.pid } : {}))
        refreshAgentPaneTitle({
          workspaceId: opts.workspace,
          agentId: agent.id,
          family: opts.family,
          tmuxBinding
        })
      }
      if (displayNameHint || warmStartFromHint) {
        const reclaimed = Boolean(warmStartFromHint && agent.id === warmStartFromHint)
        console.error(`[agent-register] resolved=${agent.id} displayName=${agent.displayName}${warmStartFromHint ? ` warmStartFrom=${warmStartFromHint}` : ''}${displayNameHint ? ` requestedDisplayName=${displayNameHint}` : ''}${reclaimed ? ' reclaimed=true' : ''}`)
      }
      const bootstrap = await service.workspaceBootstrap(opts.workspace, agent.id)
      const execution = await executionStore.getWorkspaceExecutionSummary(opts.workspace)
      console.log(JSON.stringify({ ok: true, agent, bootstrap: bootstrap ? { ...bootstrap, execution } : null }, null, 2))
    } finally {
      await db.close()
    }
  })

program
  .command('agent-unregister')
  .option('--id <agentId>', 'Agent instance id')
  .option('--session <sessionId>', 'Agent session id (expires all active instances for this session)')
  .option('--expected-session <sessionId>', 'Close only if this agent still owns the departing runtime session')
  .option('--reason <reason>', 'Exit reason (e.g. exit, crash, operator, rotate)')
  .description('Mark one agent instance as expired.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    if (opts.id) {
      const ok = await service.unregisterAgentInstanceAsync(opts.id, opts.reason, undefined, 'explicit', opts.expectedSession)
      db.close()
      console.log(JSON.stringify({ ok, agentId: opts.id }, null, 2))
    } else if (opts.session) {
      const count = await service.unregisterAgentInstanceBySessionAsync(opts.session, opts.reason)
      db.close()
      console.log(JSON.stringify({ ok: true, session: opts.session, unregisteredCount: count }, null, 2))
    } else {
      db.close()
      console.error('Error: Either --id or --session must be provided.')
      process.exit(1)
    }
  })

program
  .command('checkin-role-parse')
  .requiredOption('--text <text>', 'Check-in text to read a role request from')
  .option('--require-checkin-prefix', 'Return nothing unless the text begins with a `c` check-in token. Required when the text is an arbitrary prompt.')
  .description('Read the role(s) a check-in line names. Used by the Claude UserPromptSubmit hook; parsing stays in one tested place.')
  .action((opts) => {
    const parsed = parseCheckInRoleRequest(opts.text, { requireCheckInPrefix: opts.requireCheckinPrefix === true })
    console.log(JSON.stringify(parsed, null, 2))
    if (!parsed.ok) process.exitCode = 1
  })

program
  .command('agent-update')
  .requiredOption('--id <agentId>', 'Agent instance id')
  .option('--roles <csv>', 'Replace the agent role set')
  .option('--model <model>', 'Replace the registered model')
  .option('--model-source <source>', 'Where the model was read from (recorded as metadata.modelSource)')
  .description('Update one agent instance. Used by the Claude UserPromptSubmit hook to apply a role the operator named in a check-in, and by the Stop hook to follow a mid-session /model switch.')
  .action(async (opts) => {
    const roles = opts.roles ? normalizeRoleList(opts.roles, { allowLead: true }) : undefined
    if (opts.roles ? roles!.length === 0 : !opts.model) {
      console.error('Error: pass --roles with at least one valid Codorq role, or --model.')
      process.exitCode = 1
      return
    }
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    try {
      const before = await service.getAgentInstanceByIdAsync(opts.id)
      const updated = await service.updateAgentInstanceAsync({
        agentId: opts.id,
        ...(roles ? { roles } : {}),
        ...(opts.model ? { model: opts.model, ...(opts.modelSource ? { metadata: { modelSource: opts.modelSource } } : {}) } : {})
      })
      // `changed` lets a caller stay silent when the roster already says this, instead of
      // announcing a write that did nothing.
      const rolesChanged = JSON.stringify([...(before?.roles || [])].sort()) !== JSON.stringify([...(updated.roles || [])].sort())
      const modelChanged = Boolean(opts.model) && before?.metadata?.model !== updated.metadata?.model
      console.log(JSON.stringify({ ok: true, agentId: updated.id, roles: updated.roles, changed: rolesChanged || modelChanged }, null, 2))
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
      process.exitCode = 1
    } finally {
      await db.close()
    }
  })

program
  .command('session-takeover-request')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <agentId>', 'Agent instance id whose identity would be taken over')
  .requiredOption('--session-id <sessionId>', 'New runtime session id that would own the identity')
  .option('--reason <text>', 'Why the identity has to change hands')
  .option('--ttl-minutes <n>', 'How long the approval stays usable', '30')
  .description('Raise an operator approval for an identity takeover. Creates nothing but a pending request: the operator approves it in the Cockpit, and only then can session-takeover use it.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    try {
      const agent = await service.getAgentInstanceByIdAsync(opts.agentId)
      if (!agent) throw new Error(`Agent instance not found: ${opts.agentId}`)
      const incumbentSessionId = agent.sessionId
      if (!incumbentSessionId) throw new Error(`Agent ${opts.agentId} holds no live session; no takeover is needed.`)
      // Refuse at creation as well as at consumption. The authorization gate is the one that must
      // hold, but an approval that can never be consumed is worse than no approval: it puts a
      // decision in front of the operator that grants nothing (task 4b15c039).
      if (incumbentSessionId === opts.sessionId) {
        throw new Error(
          `Agent ${opts.agentId} already holds session ${incumbentSessionId}; a takeover would displace nothing. ` +
          'A pane resuming its own session after a restart needs a planned-restart recovery, not an identity takeover.'
        )
      }

      const parsedTtl = Number(opts.ttlMinutes)
      const ttlMinutes = Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : 30
      const approval = await service.createApprovalRequestAsync({
        workspaceId: opts.workspace,
        sessionId: incumbentSessionId,
        agentId: opts.agentId,
        requestType: TAKEOVER_APPROVAL_TYPE,
        description:
          `Take the identity ${agent.displayName || agent.id} (${agent.id}) over from session ${incumbentSessionId} ` +
          `and give it to session ${opts.sessionId}.` + (opts.reason ? ` Reason: ${opts.reason}` : ''),
        expiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString(),
        // Scoped to one displacement so an approval cannot be replayed against a different pane.
        metadata: {
          takeover: {
            workspaceId: opts.workspace,
            agentId: opts.agentId,
            incumbentSessionId,
            targetSessionId: opts.sessionId
          }
        }
      })
      console.log(JSON.stringify({
        ok: true,
        approvalId: approval.id,
        expiresAt: approval.expiresAt,
        next: 'Approve it in the Cockpit, then run session-takeover with --approval-id.'
      }, null, 2))
    } finally {
      await db.close()
    }
  })

program
  .command('session-takeover')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <agentId>', 'Agent instance id whose identity is being taken over')
  .requiredOption('--session-id <sessionId>', 'New runtime session id that should own the identity')
  .requiredOption('--approval-id <id>', 'Operator approval raised by session-takeover-request and approved in the Cockpit')
  .option('--pane <paneId>', 'Top-level tmux pane id of the new pane (e.g. %42)')
  .option('--tmux-session <name>', 'tmux session name of the new pane')
  .option('--window-index <n>', 'tmux window index of the new pane')
  .description('Take a live agent identity over from another pane, using an approval the operator has granted. The old pane must already be closed: the takeover verifies its process is gone, releases its terminal binding, and only then binds the new pane. If any step fails, nothing changes and the new pane stays unbound.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    try {
      const session = await service.startRuntimeSessionAsync({
        workspaceId: opts.workspace,
        agentId: opts.agentId,
        sessionId: opts.sessionId,
        primaryPaneId: opts.pane,
        tmuxSessionName: opts.tmuxSession,
        primaryWindowIndex: parseOptionalNumber(opts.windowIndex),
        metadata: { operatorApprovedRotation: true, takeoverApprovalId: opts.approvalId }
      }, { route: 'operator_ui', callerPid: process.pid })
      console.log(JSON.stringify({ ok: true, agentId: opts.agentId, sessionId: session.sessionId }, null, 2))
    } finally {
      await db.close()
    }
  })

for (const [verb, status] of [['approve', 'approved'], ['deny', 'denied']] as const) {
  program
    .command(`approval-${verb}`)
    .argument('<approval>', `Approval id, or at least ${APPROVAL_ID_PREFIX_MIN_LENGTH} leading characters of one`)
    .requiredOption('--workspace <id>', 'Workspace the approval must belong to')
    .requiredOption('--runtime <url>', 'Cockpit address of the runtime that raised the approval; it decides in its own backend')
    .option('--namespace <name>', 'Namespace of that runtime\'s workspace')
    .option('--decided-by <name>', 'Who decided, recorded on the approval', 'operator-cli')
    .description(`Operator path: ${verb} one pending Codorq workflow approval of the given workspace through the runtime that raised it, recorded as an operator CLI decision. This is not a native client command permission.`)
    .action(async (reference: string, opts) => {
      try {
        const runtime = new URL(opts.runtime)
        if (runtime.protocol !== 'http:' && runtime.protocol !== 'https:') throw new Error(`--runtime must be an http(s) Cockpit address, got ${opts.runtime}.`)
        const endpoint = new URL('/api/approvals/operator-resolve', runtime)
        if (opts.namespace) endpoint.searchParams.set('namespace', opts.namespace)
        let response: Response
        try {
          response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reference, workspaceId: opts.workspace, status, decidedBy: opts.decidedBy, osUser: userInfo().username })
          })
        } catch (error) {
          throw new Error(`Runtime ${runtime.origin} is not reachable, so nothing was decided: ${error instanceof Error ? error.message : String(error)}`)
        }
        const body = await response.json().catch(() => ({ ok: false, error: `Runtime ${runtime.origin} answered HTTP ${response.status} without a JSON body; nothing was decided.` })) as Record<string, any>
        if (!response.ok || body.ok !== true) {
          console.log(JSON.stringify({ ok: false, ...(body.code ? { code: body.code } : {}), error: body.error || `HTTP ${response.status}` }, null, 2))
          process.exitCode = 1
          return
        }
        const resolved = body.approval
        console.log(JSON.stringify({ ok: true, runtime: runtime.origin, namespace: body.namespace, approval: { id: resolved.id, workspaceId: resolved.workspaceId, status: resolved.status, decidedBy: resolved.decidedBy, decidedByKind: resolved.decidedByKind } }, null, 2))
      } catch (error) {
        console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2))
        process.exitCode = 1
      }
    })
}

program
  .command('session-touch')
  .requiredOption('--id <sessionId>', 'Session id')
  .description('Touch a session to prevent it from becoming stale.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const touch = await service.touchLivenessAsync(opts.id)
    const ok = true
    db.close()
    console.log(JSON.stringify({ ok, sessionId: opts.id, touched: touch.sessionTouched }, null, 2))
  })

program
  .command('session-heartbeat')
  .requiredOption('--session-id <sessionId>', 'Runtime session id')
  .requiredOption('--agent-id <agentId>', 'Agent instance id')
  .option('--context-usage-json <json>', 'Optional contextUsage sample as JSON (Pillar 2 measurement)')
  .description('Send a runtime session heartbeat, optionally carrying a contextUsage sample.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    let contextUsage: unknown
    if (opts.contextUsageJson) {
      try {
        contextUsage = JSON.parse(opts.contextUsageJson)
      } catch {
        contextUsage = undefined
      }
    }
    let ok = true
    let error: string | undefined
    try {
      await service.heartbeatRuntimeSessionAsync({ sessionId: opts.sessionId, agentId: opts.agentId, contextUsage })
    } catch (err) {
      ok = false
      error = err instanceof Error ? err.message : String(err)
    }
    db.close()
    console.log(JSON.stringify({ ok, sessionId: opts.sessionId, agentId: opts.agentId, error }, null, 2))
  })

program
  .command('context-reset-observed')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <id>', 'Pane-bound agent id')
  .requiredOption('--session <id>', 'Current client session id')
  .addOption(new Option('--action <action>', 'Observed SessionStart source').choices(['compact', 'clear']).makeOptionMandatory())
  .requiredOption('--tmux-pane <pane>', 'Process-owned tmux pane')
  .option('--source-path <path>', 'Client transcript containing the explicit compact boundary')
  .description('Installed SessionStart hook reset reconciliation; requires current client process ancestry.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true, disableBackgroundTimers: true })
    try {
      console.log(JSON.stringify(await service.observeContextResetAsync({
        workspaceId: opts.workspace, agentId: opts.agentId, sessionId: opts.session,
        action: opts.action, source: 'session_start', sourcePath: opts.sourcePath,
        tmuxPaneId: opts.tmuxPane, callerPid: process.pid
      })))
    } finally { db.close() }
  })

program
  .command('measure-context')
  .requiredOption('--session-id <sessionId>', 'Runtime session id')
  .option('--agent-id <agentId>', 'Agent instance id (required unless --codex-thread resolves it)')
  .option('--family <family>', 'Agent family (claude|codex|antigravity|gemini)')
  .option('--transcript-path <path>', 'Transcript JSONL path (Claude/antigravity)')
  .option('--rollout-path <path>', 'Codex rollout JSONL path')
  .option('--tmux-pane <pane>', 'Verify the current Codex binding before attributing notify usage')
  .option('--codex-thread <threadId>', 'Without pane evidence, attribute Codex notify usage to the live identity whose runtime session is this thread')
  .option('--model <model>', 'Model string, for window-size resolution')
  .option('--no-send', 'Compute the sample only; do not send a heartbeat')
  .description('Sample per-agent context-window usage (Pillar 2 measurement) and heartbeat it onto the binding row.')
  .action(async (opts) => {
    // Measurement must never disrupt the agent: swallow every failure and exit 0.
    let measured: unknown = null
    let resetObservation: { ok: boolean; reason?: string; completedCycleIds: string[] } | undefined
    let ok = true
    let sent = false
    let error: string | undefined
    let status = 'missing_source'
    try {
      const { db, service } = await openAppContext({ skipSync: true, skipInit: true, disableBackgroundTimers: true })
      let agentId: string | undefined = opts.agentId
      let measurementOnly = false
      if (opts.family === 'codex' && opts.send !== false) {
        if (opts.tmuxPane) {
          const identity = await service.resolveAgentForPaneEvidenceAsync({ family: 'codex', tmuxPane: opts.tmuxPane })
          if (!identity?.ok || !identity.evidence?.includes('runtime_session.primaryPaneId') || identity.agentId !== agentId || identity.sessionId !== opts.sessionId) {
            db.close()
            console.log(JSON.stringify({ ok: false, measured: null, sent: false, status: 'identity_mismatch' }))
            return
          }
        } else {
          const identity = opts.codexThread ? await service.resolveCodexThreadIdentityAsync(opts.codexThread) : { ok: false as const, reason: 'missing_identity' }
          if (!identity.ok || identity.sessionId !== opts.sessionId || (agentId && agentId !== identity.agentId)) {
            db.close()
            console.log(JSON.stringify({ ok: false, measured: null, sent: false, status: 'identity_mismatch', reason: identity.ok ? 'thread_identity_conflict' : identity.reason }))
            return
          }
          agentId = identity.agentId
          measurementOnly = true
        }
      }
      if (!agentId) throw new Error('--agent-id is required')
      const deps: ContextMeasurementDeps = {
        readFileText: (path) => {
          let fd: number | undefined
          try {
            if (opts.family === 'codex') {
              fd = openSync(path, 'r')
              const size = fstatSync(fd).size
              const length = Math.min(size, 2 * 1024 * 1024)
              const tail = Buffer.alloc(length)
              const bytes = readSync(fd, tail, 0, length, size - length)
              return tail.subarray(0, bytes).toString('utf8')
            }
            return readFileSync(path, 'utf8')
          } catch {
            return null
          } finally {
            if (fd !== undefined) closeSync(fd)
          }
        },
        now: () => Date.now()
      }
      // The hook usually supplies no model at all, so the agent record is the only place the
      // identity exists — resolveMeasurementModel documents why and decides which one wins.
      if (opts.family === 'codex' && opts.send !== false && agentId) {
        const agent = await service.getAgentInstanceByIdAsync(agentId)
        if (agent && agent.sessionId === opts.sessionId) await service.refreshCodexModelFromOwnedThreadAsync(agent.workspaceId, agentId, opts.codexThread)
      }
      let effectiveModel: string | undefined = opts.model
      if (!modelHasLargeWindowMarker(effectiveModel)) {
        const agent = await service.getAgentInstanceByIdAsync(agentId)
        effectiveModel = resolveMeasurementModel(effectiveModel, agent?.model)
      }
      const usage = measureContextUsage(deps, {
        family: opts.family,
        transcriptPath: opts.transcriptPath,
        rolloutPath: opts.rolloutPath,
        model: effectiveModel
      })
      measured = usage
      if (usage) status = 'measured'
      if (usage && opts.send !== false) {
        if (measurementOnly) {
          sent = await service.recordContextUsageOnlyAsync({ sessionId: opts.sessionId, agentId, contextUsage: usage })
          if (!sent) status = 'no_live_binding'
        } else {
          await service.heartbeatRuntimeSessionAsync({ sessionId: opts.sessionId, agentId, contextUsage: usage })
          sent = true
        }
      }
      const nativeBoundaryPath = opts.family === 'codex' ? opts.rolloutPath : opts.family === 'claude' ? opts.transcriptPath : undefined
      if (nativeBoundaryPath && opts.send !== false && agentId) {
        const agent = await service.getAgentInstanceByIdAsync(agentId)
        if (agent) resetObservation = await service.observeContextResetAsync({
          workspaceId: agent.workspaceId, agentId, sessionId: opts.sessionId,
          source: 'native_boundary', action: 'compact', sourcePath: nativeBoundaryPath
        })
      }
      db.close()
    } catch (err) {
      ok = false
      error = err instanceof Error ? err.message : String(err)
    }
    console.log(JSON.stringify({ ok, measured, sent, status: ok ? status : 'measurement_failed', error, ...(resetObservation ? { resetObservation } : {}) }, null, 2))
  })

program
  .command('workspace-bootstrap')
  .requiredOption('--workspace <id>', 'Workspace id')
  .option('--agent-id <id>', 'Agent instance id')
  .option('--lite', 'Lite mode (minimal deterministic payload)')
  .description('Load workspace coordination context.')
  .action(async (opts) => {
    const { config, db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const executionStore = new ExecutionStore(db.getAdapter(), config.namespace)
    const bootstrap = await service.workspaceBootstrap(opts.workspace, opts.agentId, { lite: opts.lite })
    const execution = await executionStore.getWorkspaceExecutionSummary(opts.workspace)
    db.close()
    console.log(JSON.stringify({ ok: Boolean(bootstrap), bootstrap: bootstrap ? { ...bootstrap, execution } : null }, null, 2))
  })

program
  .command('workspace-my-work')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <id>', 'Agent instance id')
  .option('--channel-limit <number>', 'Number of channel messages to fetch', '10')
  .option('--observe-model-pane <paneId>', 'Observe the current Codex footer in this already-owned stable pane')
  .description('Get a compact agent-specific work queue.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    if (opts.observeModelPane && /^%\d+$/.test(opts.observeModelPane)) {
      await refreshCodexModelFromPane(service, opts.workspace, opts.agentId, undefined, opts.observeModelPane)
    }
    const myWork = await service.workspaceMyWork(opts.workspace, opts.agentId, Number(opts.channelLimit), { callerVerified: false, observeCurrentModel: false })
    db.close()
    console.log(JSON.stringify(myWork, null, 2))
  })

program
  .command('pane-agent-resolve')
  .option('--workspace <id>', 'Workspace id')
  .option('--family <family>', 'Agent family hint')
  .option('--tmux-pane <paneId>', 'Stable tmux pane id, for example %481')
  .option('--tmux-session <name>', 'tmux session name for coordinate matching')
  .option('--tmux-window-index <number>', 'tmux window index for coordinate matching')
  .option('--tmux-pane-index <number>', 'tmux pane index for coordinate matching')
  .description('Resolve one live agent from runtime/session/binding evidence for a physical tmux pane.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const result = await service.resolveAgentForPaneEvidenceAsync({
      workspaceId: opts.workspace,
      family: opts.family,
      tmuxPane: opts.tmuxPane || detectManualTmuxBinding(process.env, undefined, true).binding?.primaryPaneId,
      tmuxSessionName: opts.tmuxSession,
      tmuxWindowIndex: opts.tmuxWindowIndex !== undefined ? Number(opts.tmuxWindowIndex) : undefined,
      tmuxPaneIndex: opts.tmuxPaneIndex !== undefined ? Number(opts.tmuxPaneIndex) : undefined
    })
    db.close()
    console.log(JSON.stringify(result, null, 2))
  })

program
  .command('pane-identity-check')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--tmux-pane <paneId>', 'Stable tmux pane id of the calling pane, for example %481')
  .requiredOption('--session <id>', 'Conversation session id the caller would identify with')
  .option('--family <family>', 'Agent family')
  .description('Report whether this pane belongs to an identity other than the one this conversation session names. Read-only.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const conflict = await service.findPaneOwnershipConflictAsync({
      workspaceId: opts.workspace,
      tmuxPaneId: opts.tmuxPane,
      family: opts.family,
      sessionId: opts.session
    })
    db.close()
    console.log(JSON.stringify({ ok: true, conflict }, null, 2))
  })

program
  .command('pane-rotation-retire')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <id>', 'Cached agent id')
  .requiredOption('--cached-session <id>', 'Session id in the channel-state file')
  .option('--tmux-pane <id>', 'Pane id in the channel-state file')
  .option('--wezterm-pane <id>', 'WezTerm pane id in the channel-state file')
  .description('Retire a cached same-pane identity only while its authoritative ownership still matches.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })
    try {
      const retired = await service.retireRotatedPaneOccupantAsync({
        agentId: opts.agentId,
        workspaceId: opts.workspace,
        cachedSessionId: opts.cachedSession,
        tmuxPane: opts.tmuxPane,
        weztermPane: opts.weztermPane
      })
      console.log(JSON.stringify({ ok: true, retired, agentId: opts.agentId }))
    } finally {
      await db.close()
    }
  })

program
  .command('codex-bootstrap')
  .option('--workspace <id>', 'Workspace id; otherwise resolve this project or launch environment')
  .option('--session <id>', 'Current conversation id; defaults to CODEX_THREAD_ID, never a stale launch session')
  .option('--project <path>', 'Project path for workspace resolution; defaults to cwd')
  .option('--roles <roles>', 'Comma-separated requested roles for a verified fresh pane; existing identity roles stay unchanged', 'dev')
  .description('Prepare verified fresh Codex pane registration or mint the existing pane identity proof for the first MCP check-in. Resolves this process ancestry and current thread; never registers locally or binds a transport. If inspection is denied, retry this exact command once with scoped own-process approval.')
  .action(async (opts) => {
    // The app context (and its PostgreSQL admission) opens only when the bootstrap first needs the
    // database: a local pane or ancestry refusal reads nothing and must not depend on admission.
    let context: Awaited<ReturnType<typeof openAppContext>> | undefined
    try {
      const roles = AgentRoleSchema.array().min(1).parse(opts.roles.split(',').map((role: string) => role.trim()))
      const result = await bootstrapCodexIdentity(
        async () => (context ??= await openAppContext({ skipSync: true, skipInit: true, identityOnly: true })).service,
        { workspaceId: opts.workspace, sessionId: opts.session, projectPath: opts.project, roles })
      console.log(JSON.stringify(result))
      if (!result.ok) process.exitCode = 1
    } finally {
      await context?.db.close()
    }
  })

program
  .command('terminal-evidence')
  .description('Read-only process-owned tmux pane discovery, including client tool shells without TMUX/TMUX_PANE. No identity, session or pane override; no focused-pane fallback. This does not authenticate a transport.')
  .action(() => {
    const result = resolveTerminalEvidence()
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 1
  })

program
  .command('identity-proof-mint')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <id>', 'Agent instance id the pane is bound to')
  .requiredOption('--tmux-pane <paneId>', 'Stable tmux pane id of the calling pane, for example %481')
  .requiredOption('--session <id>', 'SessionStart hook session id')
  .description('Mint a short-lived single-use proof for atomic workspace_my_work onboarding or identity_adopt recovery. A recorded native session may identify its canonical runtime session. Exact same-session/same-live-pane continuity may recreate a missing session row; an existing same session may move to an unoccupied live pane when the old pane is absent or local boot/server evidence proves its earlier lifetime ended. Unrecorded session changes require the operator-approved takeover flow. Legacy reservations without machine/socket provenance require bounded operator recovery, not duplicate registration.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true, identityOnly: true })
    const result = await service.mintIdentityProofAsync({
      workspaceId: opts.workspace,
      agentId: opts.agentId,
      tmuxPaneId: opts.tmuxPane,
      hookSessionId: opts.session,
      callerPid: process.pid
    })
    db.close()
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 1
  })

program
  .command('c')
  .alias('check-in')
  .description('Lightweight check-in: auto-resolves workspace from cwd and auto-registers agent if needed.')
  .argument('[request...]', 'Optional check-in text naming a role, e.g. "as reviewer"')
  .option('--workspace <id>', 'Optional workspace id override')
  .option('--agent-id <id>', 'Optional agent instance id override')
  .option('--family <family>', 'Agent family for auto-registration')
  .option('--model <model>', 'Agent model for auto-registration')
  .option('--roles <csv>', 'Roles for auto-registration (if needed)')
  .option('--channel-limit <number>', 'Number of messages', '10')
  .action(async (request: string[] | undefined, opts) => {
    const { db, service } = await openAppContext({ skipSync: true, skipInit: true })

    let workspaceId = opts.workspace
    const envWorkspaceId = process.env.CODORQ_WORKSPACE_ID
    let agentId = opts.agentId || process.env.CODORQ_AGENT_ID
    const sessionId = process.env.CODORQ_SESSION_ID
    const envFamily = process.env.CODORQ_AGENT_FAMILY || process.env.ASSISTANT_AGENT_FAMILY
    const envModel = process.env.CODORQ_AGENT_MODEL || process.env.ASSISTANT_AGENT_MODEL
    // An explicit role in this check-in outranks the pane's launch environment. Otherwise the
    // generic role captured at launch can silently defeat the operator's typed request.
    const requestedRoleParse = parseCheckInRoleRequest((request || []).join(' '))
    if (!requestedRoleParse.ok) {
      db.close()
      console.error(requestedRoleParse.message)
      process.exitCode = 1
      return
    }
    const rolesRaw = requestedRoleParse.roles.length > 0
      ? requestedRoleParse.roles.join(',')
      : (opts.roles || process.env.CODORQ_AGENT_ROLES || process.env.CODORQ_AGENT_ROLE)
    const model = opts.model || envModel
    const tmuxBinding = detectManualTmuxBinding(process.env, undefined, true)
    let onboarding: Record<string, unknown> | undefined

    // 1. Auto-resolve workspace. Explicit --workspace wins; otherwise the
    // current cwd wins over env/remembered workspace hints so old panes do not
    // jump to the operator's last-used workspace from another project.
    if (!workspaceId) {
      const cwdResolution = await service.workspaceResolutionByPathAsync(process.cwd())
      if (cwdResolution?.workspaceId === null) {
        // Equal claims on this path: an inherited workspace hint must not pick one silently.
        db.close()
        console.error(`Error: ${process.cwd()} belongs equally to workspaces ${cwdResolution.ambiguousWorkspaceIds.join(', ')}. Pass --workspace <id> explicitly.`)
        process.exit(1)
      }
      const cwdWorkspace = cwdResolution?.workspaceId ? await service.getWorkspaceByIdAsync(cwdResolution.workspaceId) : null
      if (cwdWorkspace) {
        workspaceId = cwdWorkspace.id
        onboarding = {
          ...(onboarding || {}),
          workspaceResolutionSource: 'cwd',
          workspaceResolutionPath: process.cwd()
        }
      } else if (envWorkspaceId) {
        workspaceId = envWorkspaceId
        onboarding = {
          ...(onboarding || {}),
          workspaceResolutionSource: 'env_fallback',
          workspaceResolutionPath: process.cwd()
        }
      } else {
        db.close()
        console.error('Error: No workspace matches current path. Please provide --workspace or register a workspace for this path.')
        process.exit(1)
      }
    } else {
      onboarding = {
        ...(onboarding || {}),
        workspaceResolutionSource: 'explicit',
        workspaceResolutionPath: process.cwd()
      }
    }

    // 2. Resolve agentId or auto-register with stable reclaim hints.
    if (!agentId && workspaceId) {
      if (tmuxBinding.binding?.primaryPaneId) {
        const paneOwner = await service.resolveAgentForPaneEvidenceAsync({ workspaceId, tmuxPane: tmuxBinding.binding.primaryPaneId })
        if (paneOwner.ok && paneOwner.agentId) {
          agentId = paneOwner.agentId
          await service.startRuntimeSessionAsync({ workspaceId, agentId, sessionId: paneOwner.sessionId, projectPath: process.cwd(), ...runtimeSessionTmuxFields(tmuxBinding, 'plain_c_pane_recovery') })
        } else if (paneOwner.ambiguousAgentIds?.length) {
          db.close()
          throw new Error('Current pane has conflicting live identities. Repair its binding before checking in.')
        }
      }
      if (!agentId && sessionId) {
        const instances = await service.listActiveAgentInstancesBySessionAsync(workspaceId, sessionId)
        if (instances.length > 0) {
          agentId = instances[0].id
          await service.startRuntimeSessionAsync({
            workspaceId,
            agentId,
            sessionId,
            projectPath: process.cwd(),
            ...runtimeSessionTmuxFields(tmuxBinding, 'plain_c_existing_session')
          })
        }
      }

      if (!agentId) {
        try {
          const resolved = resolvePlainCheckInOnboarding({
            family: opts.family,
            envFamily,
            model: opts.model,
            envModel,
            requestedRoles: rolesRaw
          })
          if (!resolved.ok) {
            throw new Error(resolved.message)
          }
          onboarding = {
            ...(onboarding || {}),
            familySource: resolved.familySource,
            roleSource: resolved.roleSource,
            modelSource: resolved.modelSource,
            modelClass: resolved.modelClass,
            identitySource: sessionId ? 'session' : 'defaulted',
            roles: resolved.roles
          }
          const registerInput: Record<string, unknown> = {
            workspaceId,
            family: resolved.family,
            roles: resolved.roles,
            ...(tmuxBinding.binding || {}),
            ...(resolved.model ? { model: resolved.model } : {}),
            metadata: { onboarding }
          }
          if (sessionId) {
            registerInput.sessionId = sessionId
          } else {
            registerInput.metadata = {
              ...(registerInput.metadata as Record<string, unknown>),
              autoLogicalResume: true
            }
          }
          const registration = { created: false }
          const agent = await service.registerAgentInstance(registerInput, { outcome: registration })
          agentId = agent.id
          if (sessionId || tmuxBinding.binding?.primaryPaneId) {
            await startSessionOrRetireFreshRegistration(service, agent, registration, () => service.startRuntimeSessionAsync({
              workspaceId,
              agentId,
              sessionId: agent.sessionId || sessionId,
              projectPath: process.cwd(),
              ...runtimeSessionTmuxFields(tmuxBinding, 'plain_c_auto_register')
            }))
          }
          onboarding = {
            ...onboarding,
            agentId,
            isLead: agent.isLead,
            leadHint: agent.isLead
              ? undefined
              : 'No lead is claimed by default during plain c onboarding; use an explicit lead role and claimLeadIfMissing only when lead intent is deliberate.'
          }
        } catch (err: any) {
          db.close()
          console.error(`Error during auto-registration: ${err.message}`)
          process.exit(1)
        }
      }
    }

    if (!workspaceId || !agentId) {
      db.close()
      console.error('Error: Could not resolve workspaceId or agentId. Provide them explicitly or ensure CODORQ_SESSION_ID and path-based resolution are available.')
      process.exit(1)
    }

    let myWork = await service.workspaceMyWork(workspaceId, agentId, Number(opts.channelLimit), { callerVerified: false })

    // 3. Self-heal stale identity on lightweight check-in.
    if (myWork && !myWork.ok && 'reconnectRequired' in myWork && myWork.reconnectRequired && workspaceId && sessionId) {
      const activeBySession = await service.listActiveAgentInstancesBySessionAsync(workspaceId, sessionId)
      if (activeBySession.length > 0) {
        agentId = activeBySession[0].id
        await service.startRuntimeSessionAsync({
          workspaceId,
          agentId,
          sessionId,
          projectPath: process.cwd(),
          ...runtimeSessionTmuxFields(tmuxBinding, 'plain_c_session_rebind')
        })
        myWork = await service.workspaceMyWork(workspaceId, agentId, Number(opts.channelLimit), { callerVerified: false })
      }

      if (myWork && !myWork.ok && 'reconnectRequired' in myWork && myWork.reconnectRequired) {
        try {
          const prior = await service.getAgentInstanceByIdAsync(agentId)
          const resolved = resolvePlainCheckInOnboarding({
            family: opts.family,
            envFamily,
            model: opts.model,
            envModel,
            requestedRoles: rolesRaw,
            reclaimedRoles: prior?.roles
          })
          if (!resolved.ok) {
            throw new Error(resolved.message)
          }
          onboarding = {
            ...(onboarding || {}),
            familySource: resolved.familySource,
            roleSource: resolved.roleSource,
            modelSource: resolved.modelSource,
            modelClass: resolved.modelClass,
            identitySource: 'reclaimed',
            roles: resolved.roles
          }
          const registration = { created: false }
          const agent = await service.registerAgentInstance({
            workspaceId,
            family: resolved.family,
            roles: resolved.roles,
            sessionId,
            metadata: {
              onboarding
            },
            ...(model ? { model } : {})
          }, { outcome: registration })
          agentId = agent.id
          await startSessionOrRetireFreshRegistration(service, agent, registration, () => service.startRuntimeSessionAsync({
            workspaceId,
            agentId,
            sessionId,
            projectPath: process.cwd(),
            ...runtimeSessionTmuxFields(tmuxBinding, 'plain_c_reclaimed_session')
          }))
          myWork = await service.workspaceMyWork(workspaceId, agentId, Number(opts.channelLimit), { callerVerified: false })
          onboarding = {
            ...onboarding,
            agentId,
            isLead: agent.isLead
          }
        } catch (err: any) {
          db.close()
          console.error(`Error during stale-session auto-reconnect: ${err.message}`)
          process.exit(1)
        }
      }
    }

    refreshAgentPaneTitle({
      workspaceId,
      agentId,
      family: opts.family || envFamily,
      tmuxBinding
    })

    const workspace = await service.getWorkspaceByIdAsync(workspaceId)
    const leadHint = onboarding && workspace?.leadState !== 'locked'
      ? 'Plain c did not claim lead. Use explicit lead intent/claimLeadIfMissing if this terminal should lead.'
      : undefined
    const output = onboarding
      ? {
          ok: myWork.ok,
          onboarding: {
            ...onboarding,
            ...terminalCheckInInfo(tmuxBinding),
            ...(leadHint ? { leadHint } : {})
          },
          work: myWork
        }
      : {
          ...myWork,
          onboarding: terminalCheckInInfo(tmuxBinding)
        }
    db.close()
    console.log(JSON.stringify(output, null, 2))
  })

function runtimeSessionTmuxFields(tmuxBinding: ManualTmuxBinding, source: string): Record<string, unknown> {
  return tmuxBinding.binding
    ? {
        ...tmuxBinding.binding,
        metadata: {
          tmuxBindingSource: source,
          tmuxBindingMode: 'auto_from_current_terminal'
        }
      }
    : {
        metadata: {
          tmuxBindingSource: source,
          tmuxBindingMode: 'non_tmux_terminal'
        }
      }
}

function resolveCliTmuxBinding(opts: {
  primaryPaneId?: string
  tmuxSession?: string
  tmuxWindowIndex?: string
}): ManualTmuxBinding {
  const primaryPaneId = typeof opts.primaryPaneId === 'string' && opts.primaryPaneId.trim()
    ? opts.primaryPaneId.trim()
    : undefined
  if (!primaryPaneId) return detectManualTmuxBinding()
  const tmuxSessionName = typeof opts.tmuxSession === 'string' && opts.tmuxSession.trim()
    ? opts.tmuxSession.trim()
    : undefined
  const primaryWindowIndex = typeof opts.tmuxWindowIndex === 'string' && /^\d+$/.test(opts.tmuxWindowIndex.trim())
    ? Number(opts.tmuxWindowIndex.trim())
    : undefined
  const windowIndex = Number.isSafeInteger(primaryWindowIndex) && primaryWindowIndex !== undefined && primaryWindowIndex >= 0
    ? primaryWindowIndex
    : undefined
  return {
    inTmux: true,
    binding: {
      backend: 'tmux',
      primaryPaneId,
      ...(tmuxSessionName ? { tmuxSessionName } : {}),
      ...(windowIndex !== undefined ? { primaryWindowIndex: windowIndex } : {})
    }
  }
}

function terminalCheckInInfo(tmuxBinding: ManualTmuxBinding): Record<string, unknown> {
  if (!tmuxBinding.binding) {
    return {
      terminalMode: 'non_tmux',
      terminalMessage: 'This check-in is not running inside tmux; Codorq did not attempt pane binding or title updates.'
    }
  }
  return {
    terminalMode: 'tmux',
    tmuxPane: tmuxBinding.binding.primaryPaneId,
    tmuxSessionName: tmuxBinding.binding.tmuxSessionName,
    tmuxWindowIndex: tmuxBinding.binding.primaryWindowIndex
  }
}

function refreshAgentPaneTitle(input: {
  workspaceId?: string
  agentId?: string
  family?: string
  tmuxBinding: ManualTmuxBinding
}) {
  if (!input.tmuxBinding.binding || !input.workspaceId || !input.agentId) return
  if (!existsSync(agentTabTitleScript)) return
  spawnSync(process.execPath, [
    agentTabTitleScript,
    '--workspace',
    input.workspaceId,
    '--agent-id',
    input.agentId,
    ...(input.family ? ['--family', input.family] : [])
  ], {
    cwd: repoRootDir,
    env: {
      ...process.env,
      CODORQ_WORKSPACE_ID: input.workspaceId,
      CODORQ_AGENT_ID: input.agentId,
      ...(input.family ? { CODORQ_AGENT_FAMILY: input.family } : {})
    },
    stdio: 'ignore'
  })
}

program
  .command('workspace-claim-lead')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <id>', 'Agent instance id to promote to lead')
  .description('Set one active agent instance as the locked lead for a workspace.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const workspace = await service.setWorkspaceLeadAsync({
      workspaceId: opts.workspace,
      agentId: opts.agentId
    })
    db.close()
    console.log(JSON.stringify({ ok: true, workspace }, null, 2))
  })

program
  .command('workspace-clear-lead')
  .requiredOption('--workspace <id>', 'Workspace id')
  .description('Clear the current lead for a workspace.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const workspace = await service.setWorkspaceLeadAsync({
      workspaceId: opts.workspace,
      agentId: null
    })
    db.close()
    console.log(JSON.stringify({ ok: true, workspace }, null, 2))
  })

program
  .command('terminal-launch-plan')
  .requiredOption('--spec <path>', 'JSON spec with workspaceId, projectPath, roster, and optional task context')
  .option('--json', 'Print the structured plan instead of markdown')
  .description('Generate a manual tmux launch assistant plan without starting agent CLIs or killing sessions.')
  .action(async (opts) => {
    const spec = parseManualLaunchSpec(opts.spec)
    const plan = buildManualLaunchPlan({ ...spec, runtimeRoot: repoRootDir })
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, plan }, null, 2))
    } else {
      console.log(formatManualLaunchPlan(plan))
    }
  })

program
  .command('review-finding-create')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--task <id>', 'Task id')
  .requiredOption('--author-agent-id <id>', 'Author agent instance id')
  .requiredOption('--severity <level>', 'critical|high|medium|low')
  .requiredOption('--category <name>', 'bug|risk|test_gap|design|docs|security')
  .requiredOption('--title <title>', 'Finding title')
  .requiredOption('--detail <text>', 'Finding detail')
  .option('--file-path <path>', 'Related file path')
  .option('--line <n>', 'Related line number')
  .option('--proposed-fix <text>', 'Proposed fix')
  .option('--status <status>', 'open|accepted|rejected|fixed')
  .description('Create one structured review finding.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const finding = await service.createReviewFindingAsync({
      workspaceId: opts.workspace,
      taskId: opts.task,
      authorAgentId: opts.authorAgentId,
      severity: opts.severity,
      category: opts.category,
      title: opts.title,
      detail: opts.detail,
      filePath: opts.filePath,
      line: parseOptionalNumber(opts.line),
      proposedFix: opts.proposedFix,
      status: opts.status
    })
    db.close()
    console.log(JSON.stringify({ ok: true, finding }, null, 2))
  })

program
  .command('review-finding-update')
  .requiredOption('--id <id>', 'Review finding id')
  .option('--actor-agent-id <id>', 'Agent performing the update')
  .option('--title <title>', 'Updated title')
  .option('--detail <text>', 'Updated detail')
  .option('--proposed-fix <text>', 'Updated proposed fix')
  .option('--status <status>', 'open|accepted|rejected|fixed')
  .option('--file-path <path>', 'Updated file path')
  .option('--line <n>', 'Updated line number')
  .description('Update one structured review finding.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const finding = await service.updateReviewFindingAsync({
      id: opts.id,
      actorAgentId: opts.actorAgentId,
      title: opts.title,
      detail: opts.detail,
      proposedFix: opts.proposedFix,
      status: opts.status,
      filePath: opts.filePath,
      line: opts.line ? parseInt(opts.line) : undefined
    })

    db.close()
    console.log(JSON.stringify({ ok: true, finding }, null, 2))
  })

program
  .command('review-findings')
  .requiredOption('--workspace <id>', 'Workspace id')
  .option('--task <id>', 'Task id filter')
  .option('--status <status>', 'open|accepted|rejected|fixed')
  .description('List structured review findings.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const findings = await service.listReviewFindingsAsync(opts.workspace, {
      status: opts.status,
      taskId: opts.task
    })

    db.close()
    console.log(JSON.stringify({ ok: true, findings }, null, 2))
  })

program
  .command('qa-result-add')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--task <id>', 'Task id')
  .requiredOption('--agent-id <id>', 'QA agent instance id')
  .requiredOption('--outcome <outcome>', 'pass|fail')
  .requiredOption('--executed-checks <csv>', 'Comma-separated executed checks')
  .option('--failing-checks <csv>', 'Comma-separated failing checks')
  .option('--notes <text>', 'QA notes')
  .option('--candidate-commit <sha>', 'Full Git commit the QA checks executed; required for a Git PASS to reach tested')
  .description('Record one QA result for a task.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const result = await service.addQaResultAsync({
      workspaceId: opts.workspace,
      taskId: opts.task,
      agentId: opts.agentId,
      outcome: opts.outcome,
      executedChecks: parseStringCsv(opts.executedChecks, '--executed-checks'),
      failingChecks: opts.failingChecks ? parseStringCsv(opts.failingChecks, '--failing-checks') : undefined,
      notes: opts.notes,
      candidateCommit: opts.candidateCommit
    })
    db.close()
    console.log(JSON.stringify({ ok: true, result }, null, 2))
  })

program
  .command('task-worktree-retire')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--task <id>', 'Tested task whose worktree is retired')
  .requiredOption('--agent-id <id>', 'Agent that owns the worktree and records the cleanup receipt')
  .requiredOption('--path <dir>', 'Task worktree path')
  .option('--base-dir <dir>', 'Explicit legacy agent worktree base directory (<dir>/<workspace>/<agent>); default: the workspace worktree root or ~/.codorq/worktrees')
  .option('--dry-run', 'Validate and print the plan without removing anything')
  .description('Safely retire a tested task worktree (owned, clean, unused, branch retained) and record the cleanup receipt.')
  .action(async (opts) => {
    const { db, service, config } = await openAppContext({
      skipSync: true,
      skipInit: true,
      skipCleanup: true,
      identityOnly: true,
      disableBackgroundTimers: true
    })
    try {
      const result = await retireTaskWorktree(service, {
        workspaceId: opts.workspace,
        taskId: opts.task,
        agentId: opts.agentId,
        worktreePath: opts.path,
        baseDir: opts.baseDir,
        legacyBaseDir: join(process.env.CODORQ_DIR || join(homedir(), '.codorq'), 'worktrees'),
        namespace: config.namespace,
        dryRun: Boolean(opts.dryRun)
      })
      console.log(JSON.stringify(result, null, 2))
      if (!result.ok) process.exitCode = 1
    } finally {
      await db.close()
    }
  })

program
  .command('worktree-report')
  .requiredOption('--workspace <id>', 'Workspace id')
  .option('--json', 'Print full JSON report', false)
  .description('Read-only report of every task worktree and evidence campaign directory with task status, size, commit reachability, and safety flags.')
  .action(async (opts) => {
    const { db, service, config } = await openAppContext({
      skipSync: true,
      skipInit: true,
      skipCleanup: true,
      identityOnly: true,
      disableBackgroundTimers: true
    })
    try {
      const report = await buildWorktreeDiskReport(service, {
        workspaceId: opts.workspace,
        namespace: config.namespace
      })
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(`Worktrees: ${report.summary.totalWorktrees} (${report.summary.totalWorktreesKb} KiB total, ${report.summary.safeToRetireCount} safe to retire / ${report.summary.safeToRetireKb} KiB)`)
        for (const wt of report.worktrees) {
          const flags = wt.safeToRetire ? 'safe_to_retire' : wt.blockReasons.join(',')
          console.log(`  [wt] ${wt.path} | task=${wt.taskId ?? '-'} (${wt.taskStatus ?? 'unknown'}) | ${wt.sizeKb ?? '?'} KiB | head=${wt.head?.slice(0, 8) ?? '-'} | reachable=${wt.reachableFromRef} | ${flags}`)
        }
        console.log(`Evidence campaigns: ${report.summary.totalEvidenceDirs} (${report.summary.totalEvidenceKb} KiB total)`)
        for (const ev of report.evidenceCampaigns) {
          console.log(`  [ev] ${ev.path} | task=${ev.taskId ?? '-'} (${ev.taskStatus ?? 'unknown'}) | ${ev.sizeKb ?? '?'} KiB | inUse=${ev.inUse}`)
        }
      }
    } finally {
      await db.close()
    }
  })

program
  .command('task-worktree-create')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--task <id>', 'Task the worktree is for')
  .requiredOption('--agent-id <id>', 'Agent that owns the worktree')
  .requiredOption('--branch <name>', 'New task branch')
  .requiredOption('--base <commit>', 'Accepted commit the branch starts from')
  .option('--worktrees-dir <dir>', 'Explicit worktree root instead of the workspace container or project-local .worktrees')
  .description('Create a task worktree at <worktree root>/<agent>/<task> inside the workspace\'s permitted root.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    try {
      const workspace = await service.getWorkspaceByIdAsync(opts.workspace)
      if (!workspace) throw new Error(`workspace ${opts.workspace} not found`)
      const roots = resolveWorkspaceWorkRoots(workspace, { worktreesDir: opts.worktreesDir })
      const path = taskWorktreePath(roots, opts.agentId, opts.task)
      const ignored = roots.layout === 'project-local'
        ? ensureProjectLocalIgnored(roots.repoPath, [PROJECT_LOCAL_WORKTREES_DIR, PROJECT_LOCAL_EVIDENCE_DIR])
        : { added: [] }
      if ('error' in ignored) throw new Error(ignored.error)
      const task = await service.getTaskByIdAsync(opts.task).catch(() => null)
      const sameWorkspaceTask = task && task.metadata?.workspaceId === opts.workspace ? task : null
      const recordedOwner = typeof sameWorkspaceTask?.metadata?.assignedAgentId === 'string'
        ? sameWorkspaceTask.metadata.assignedAgentId
        : undefined
      const rawRecordedWt = typeof sameWorkspaceTask?.metadata?.worktreePath === 'string'
        ? sameWorkspaceTask.metadata.worktreePath
        : undefined
      const verifiedRecordedWt = rawRecordedWt && (!recordedOwner || recordedOwner === opts.agentId) &&
        isAgentOwnedTaskWorktree(roots, opts.agentId, rawRecordedWt, opts.task, true)
        ? rawRecordedWt
        : undefined
      const result = createTaskWorktree({
        repoPath: roots.repoPath,
        worktreePath: path,
        branch: opts.branch,
        base: opts.base,
        existingWorktreePath: verifiedRecordedWt
      })
      if ('code' in result) {
        console.log(JSON.stringify({ ok: false, code: result.code, error: result.error, layout: roots.layout, path }, null, 2))
        process.exitCode = 1
        return
      }
      console.log(JSON.stringify({ ok: true, layout: roots.layout, path: result.path, created: result.created, reused: Boolean(result.reused), branch: opts.branch, ignoredAdded: ignored.added }, null, 2))
    } finally {
      await db.close()
    }
  })

program
  .command('task-evidence-dir')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--task <id>', 'Task the evidence belongs to')
  .requiredOption('--agent-id <id>', 'Agent that owns the evidence')
  .requiredOption('--run <id>', 'Unique run id; an existing run directory is never reused')
  .option('--evidence-dir <dir>', 'Explicit evidence root instead of the workspace container or project-local .evidence')
  .description('Create a fresh evidence directory at <evidence root>/<agent>/<task>/<run> inside the workspace\'s permitted root.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    try {
      const workspace = await service.getWorkspaceByIdAsync(opts.workspace)
      if (!workspace) throw new Error(`workspace ${opts.workspace} not found`)
      const roots = resolveWorkspaceWorkRoots(workspace, { evidenceDir: opts.evidenceDir })
      taskEvidencePath(roots, opts.agentId, opts.task, opts.run)
      if (roots.layout === 'project-local') {
        const ignored = ensureProjectLocalIgnored(roots.repoPath, [PROJECT_LOCAL_WORKTREES_DIR, PROJECT_LOCAL_EVIDENCE_DIR])
        if ('error' in ignored) throw new Error(ignored.error)
      }
      const reserved = reserveTaskEvidenceRun(roots, opts.agentId, opts.task, opts.run)
      if (!reserved.ok) {
        console.log(JSON.stringify({ ok: false, code: reserved.code, error: `${reserved.path} already exists; use a new run id`, layout: roots.layout, path: reserved.path }, null, 2))
        process.exitCode = 1
        return
      }
      console.log(JSON.stringify({ ok: true, layout: roots.layout, path: reserved.path }, null, 2))
    } finally {
      await db.close()
    }
  })

program
  .command('qa-results')
  .requiredOption('--workspace <id>', 'Workspace id')
  .option('--task <id>', 'Task id filter')
  .option('--limit <n>', 'Result limit', '100')
  .description('List QA results for a workspace or task.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const results = await service.listQaResultsAsync(opts.workspace, {
      taskId: opts.task,
      limit: Number(opts.limit)
    })
    db.close()
    console.log(JSON.stringify({ ok: true, results }, null, 2))
  })

program
  .command('task-list')
  .option('--id <id>', 'Task list id (optional; auto-resolved when omitted)')
  .option('--title <title>')
  .addOption(new Option('--agent <agent>', 'Agent name').choices([...ALLOWED_AGENTS]))
  .option('--workspace <id>', 'Workspace id for workspace-scoped task list resolution')
  .option('--project <path>')
  .option('--session <id>')
  .option('--metadata <json>', 'Optional JSON object metadata')
  .description('Create or update one task list.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const metadata = parseJsonObjectOption(opts.metadata, '--metadata')
    const listId = resolveTaskListFromOpts({
      ...opts,
      workspace: opts.workspace || readWorkspaceIdFromMetadata(metadata)
    })
    const list = await service.upsertTaskListAsync({
      id: listId,
      title: opts.title,
      agent: opts.agent,
      projectPath: opts.project,
      metadata
    })
    db.close()
    console.log(JSON.stringify({ ok: true, listId, list }, null, 2))
  })

program
  .command('task-create')
  .requiredOption('--title <title>')
  .option('--list <id>', 'Task list id (optional; auto-resolved when omitted)')
  .option('--description <text>')
  .addOption(new Option('--status <status>', 'Task status').choices([...TASK_STATUSES]))
  .option('--priority <n>', 'Priority 0..4 (P0 highest, P4 lowest)', '2')
  .addOption(new Option('--agent <agent>', 'Agent actor').choices([...ALLOWED_AGENTS]))
  .addOption(new Option('--owner-agent <agent>', 'Task owner agent').choices([...ALLOWED_AGENTS]))
  .option('--namespace <name>', 'Namespace override (default from CODORQ_NAMESPACE)')
  .option('--workspace <id>', 'Workspace id for workspace-scoped task list resolution')
  .option('--project <path>')
  .option('--session <id>')
  .option('--metadata <json>', 'Optional JSON object metadata')
  .description('Create one task.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    try {
      const metadata = parseJsonObjectOption(opts.metadata, '--metadata')
      const listId = resolveTaskListFromOpts({
        id: opts.list,
        agent: opts.agent,
        namespace: opts.namespace,
        workspace: opts.workspace || readWorkspaceIdFromMetadata(metadata),
        project: opts.project,
        session: opts.session
      })
      const task = await service.createTaskAsync({
        listId,
        title: opts.title,
        description: opts.description,
        status: opts.status,
        priority: Number(opts.priority),
        ownerAgent: opts.ownerAgent,
        actorAgent: opts.agent,
        metadata
      })
      console.log(JSON.stringify({ ok: true, listId, task }, null, 2))
    } finally {
      await service.close()
      await db.close()
    }
  })

program
  .command('task-update')
  .requiredOption('--id <id>', 'Task id')
  .option('--title <title>')
  .option('--description <text>')
  .addOption(new Option('--status <status>', 'Task status').choices([...TASK_STATUSES]))
  .option('--priority <n>', 'Priority 0..4 (P0 highest, P4 lowest)')
  .addOption(new Option('--agent <agent>', 'Agent actor').choices([...ALLOWED_AGENTS]))
  .addOption(new Option('--owner-agent <agent>', 'Task owner agent').choices([...ALLOWED_AGENTS]))
  .option('--actor-agent-id <id>', 'Agent instance id performing the claim/start')
  .option('--metadata <json>', 'Optional JSON object metadata')
  .description('Update one task.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    try {
      const metadata = parseJsonObjectOption(opts.metadata, '--metadata')
      const task = await service.updateTaskAsync({
        id: opts.id,
        title: opts.title,
        description: opts.description,
        status: opts.status,
        priority: parseOptionalNumber(opts.priority),
        ownerAgent: opts.ownerAgent,
        actorAgent: opts.agent,
        actorAgentId: opts.actorAgentId,
        metadata
      })
      console.log(JSON.stringify({ ok: true, task }, null, 2))
    } finally {
      await service.close()
      await db.close()
    }
  })

program
  .command('task-dep-add')
  .requiredOption('--task <id>', 'Task that depends on another task')
  .requiredOption('--depends-on <id>', 'Dependency parent task id')
  .option('--type <type>', 'Dependency type', 'blocks')
  .addOption(new Option('--agent <agent>', 'Agent actor').choices([...ALLOWED_AGENTS]))
  .description('Add dependency edge between tasks.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const dependency = await service.addTaskDependencyAsync({
      taskId: opts.task,
      dependsOnTaskId: opts.dependsOn,
      depType: opts.type,
      actorAgent: opts.agent
    })
    db.close()
    console.log(JSON.stringify({ ok: true, dependency }, null, 2))
  })

program
  .command('task-ready')
  .option('--list <id>', 'Task list id (optional; auto-resolved when omitted)')
  .addOption(new Option('--agent <agent>', 'Agent name').choices([...ALLOWED_AGENTS]))
  .option('--namespace <name>', 'Namespace override (default from CODORQ_NAMESPACE)')
  .option('--workspace <id>', 'Workspace id for workspace-scoped task list resolution')
  .option('--project <path>')
  .option('--session <id>')
  .option('--limit <n>', 'Result limit', '20')
  .description('List tasks that currently have no open blockers.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const listId = resolveTaskListFromOpts({
      id: opts.list,
      agent: opts.agent,
      namespace: opts.namespace,
      workspace: opts.workspace,
      project: opts.project,
      session: opts.session
    })
    const tasks = await service.listReadyTasksAsync(listId, Number(opts.limit))
    db.close()
    console.log(JSON.stringify({ ok: true, listId, tasks }, null, 2))
  })

program
  .command('task-graph')
  .option('--list <id>', 'Task list id (optional; auto-resolved when omitted)')
  .addOption(new Option('--agent <agent>', 'Agent name').choices([...ALLOWED_AGENTS]))
  .option('--namespace <name>', 'Namespace override (default from CODORQ_NAMESPACE)')
  .option('--workspace <id>', 'Workspace id for workspace-scoped task list resolution')
  .option('--project <path>')
  .option('--session <id>')
  .option('--events-limit <n>', 'Number of latest task events', '10')
  .option('--lite', 'Strip heavy fields (description, metadata, tags)', true)
  .option('--no-lite', 'Return full task payload')
  .description('Get task graph and latest event trail.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const listId = resolveTaskListFromOpts({
      id: opts.list,
      agent: opts.agent,
      namespace: opts.namespace,
      workspace: opts.workspace,
      project: opts.project,
      session: opts.session
    })
    const graph = await service.getTaskGraphAsync(listId)
    const events = await service.listTaskEventsAsync(listId, Number(opts.eventsLimit))

    if (opts.lite) {
      graph.tasks = graph.tasks.map((task: any) => ({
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
        createdAt: task.createdAt,
        updatedAt: task.updatedAt
      }))
    }

    db.close()
    console.log(JSON.stringify({ ok: true, listId, graph, events }, null, 2))
  })

program
  .command('ingest-claude [path]')
  .option('--limit <n>', 'max jsonl files', '200')
  .description('Ingest Claude JSONL sessions from local filesystem.')
  .action(async (path, opts) => {
    const rootPath = path || join(homedir(), '.claude', 'projects')
    const { db, service } = await openAppContext({ skipSync: true })
    const sessions = collectClaudeSessions(rootPath, Number(opts.limit))
    const stats = await ingestSessions(service, sessions)
    db.close()
    console.log(JSON.stringify({ rootPath, ...stats }, null, 2))
  })

program
  .command('sync-claude-memory')
  .option('--project-path <path>', 'Project path used for project-scoped Claude memory sync', process.cwd())
  .option('--claude-dir <path>', 'Claude home directory', join(homedir(), '.claude'))
  .option('--no-user', 'Disable sync of user-level Claude memory (e.g. ~/.claude/CLAUDE.md)')
  .option('--no-project', 'Disable sync of project-level Claude memory (e.g. CLAUDE.md, .claude/rules)')
  .option('--no-local', 'Disable sync of CLAUDE.local.md files')
  .option('--no-rules', 'Disable sync of rules markdown directories')
  .option('--max-files <n>', 'Maximum markdown files per scope', '300')
  .option('--max-import-depth <n>', 'Maximum recursive @import depth', '5')
  .description('Sync Claude markdown memory into Codorq memory docs for cross-agent retrieval.')
  .action(async (opts) => {
    const { config, db, service } = await openAppContext({ skipSync: true })
    const result = syncClaudeMemoryMarkdown({
      memoryDir: config.memoryDir,
      projectPath: opts.projectPath,
      claudeDir: opts.claudeDir,
      includeUser: Boolean(opts.user),
      includeProject: Boolean(opts.project),
      includeLocal: Boolean(opts.local),
      includeRules: Boolean(opts.rules),
      maxFiles: Number(opts.maxFiles),
      maxImportDepth: Number(opts.maxImportDepth)
    })
    const sync = await service.syncMarkdownDocs(
      listMarkdownMemoryDocs(config.dataDir, config.memoryDir, config.longTermMemoryPath)
    )
    db.close()
    console.log(JSON.stringify({ ok: true, ...result, markdownSync: sync }, null, 2))
  })

program
  .command('ingest-codex [path]')
  .option('--limit <n>', 'max jsonl files', '200')
  .description('Ingest Codex JSONL sessions from local filesystem.')
  .action(async (path, opts) => {
    const rootPath = path || join(homedir(), '.codex', 'sessions')
    const { db, service } = await openAppContext({ skipSync: true })
    const sessions = collectCodexSessions(rootPath, Number(opts.limit))
    const stats = await ingestSessions(service, sessions)
    db.close()
    console.log(JSON.stringify({ rootPath, ...stats }, null, 2))
  })

program
  .command('ingest-antigravity [path]')
  .option('--limit <n>', 'max logs.json files', '200')
  .description('Ingest Antigravity session logs from local filesystem.')
  .action(async (path, opts) => {
    const rootPath = path || join(homedir(), '.antigravity', 'tmp')
    const { db, service } = await openAppContext({ skipSync: true })
    const sessions = collectAntigravitySessions(rootPath, Number(opts.limit))
    const stats = await ingestSessions(service, sessions)
    db.close()
    console.log(JSON.stringify({ rootPath, ...stats }, null, 2))
  })

program
  .command('ingest-gemini [path]')
  .option('--limit <n>', 'max logs.json files', '200')
  .description('Deprecated alias: ingest Gemini-format session logs as Antigravity sessions.')
  .action(async (path, opts) => {
    const rootPath = path || join(homedir(), '.gemini', 'tmp')
    const { db, service } = await openAppContext({ skipSync: true })
    const sessions = collectGeminiSessions(rootPath, Number(opts.limit))
    const stats = await ingestSessions(service, sessions)
    db.close()
    console.log(JSON.stringify({ rootPath, deprecatedAlias: 'ingest-gemini', ...stats }, null, 2))
  })

program
  .command('memory-note')
  .requiredOption('--note <text>')
  .addOption(new Option('--scope <scope>', 'Memory scope').choices([...MEMORY_SCOPES]))
  .addOption(new Option('--agent <agent>', 'Agent name').choices([...ALLOWED_AGENTS]))
  .option('--session <id>')
  .option('--project <path>')
  .option('--tags <csv>', 'Comma-separated tags')
  .option('--importance <n>', 'importance 0..3')
  .addOption(
    new Option('--sensitivity <level>', 'Sensitivity label')
      .choices([...MEMORY_SENSITIVITIES])
  )
  .option('--supersedes <id>', 'Superseded item id')
  .option('--type <label>', 'Memory type label')
  .option('--long-title <title>', 'Optional long-term memory heading')
  .option('--long-content <content>', 'Optional long-term memory body')
  .description('Append one note to daily markdown memory, with optional long-term entry.')
  .action(async (opts) => {
    const config = loadConfig()
    ensureMemoryFiles(config.memoryDir, config.longTermMemoryPath)
    const importance = parseOptionalImportance(opts.importance)
    const tags = typeof opts.tags === 'string'
      ? opts.tags.split(',').map((s: string) => s.trim()).filter(Boolean)
      : undefined
    const daily = appendDailyMemoryEntry(config.memoryDir, {
      note: opts.note,
      scope: opts.scope,
      agent: opts.agent,
      sessionId: opts.session,
      projectPath: opts.project,
      tags,
      importance,
      sensitivity: opts.sensitivity,
      supersedes: opts.supersedes,
      type: opts.type
    })
    const longTerm =
      opts.longTitle && opts.longContent
        ? appendLongTermMemory(config.longTermMemoryPath, opts.longTitle, opts.longContent)
        : null

    console.log(
      JSON.stringify(
        {
          ok: true,
          dailyPath: daily.path,
          longTermPath: longTerm?.path || null
        },
        null,
        2
      )
    )
  })

program
  .command('capture-checkpoint')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--trigger <trigger>', 'session_end|pre_compact|stale_recovery|manual_clear|context_overflow')
  .option('--recent-changes <csv>', 'Comma-separated changes')
  .option('--open-blockers <csv>', 'Comma-separated blockers')
  .option('--handoffs <csv>', 'Comma-separated handoffs')
  .option('--next-steps <csv>', 'Comma-separated next steps')
  .option('--recovery-note <text>', 'Stale recovery details')
  .option('--auto-digest', 'Auto-derive recent changes/blockers/handoffs/next steps from task state')
  .option('--agent <focus>', 'Focus agent id (e.g. claude-codorq-runtime-52) or family hint (e.g. claude) — prioritizes matching handoffs in auto-digest')
  .option('--hours-back <n>', 'Lookback window for auto-digest events (default 4)')
  .option('--actor-agent-id <id>', 'Agent id to persist the structured per-agent checkpoint under (Slice 6 compact-resume)')
  .option('--active-task-id <id>', 'Active task id for the per-agent checkpoint')
  .option('--status <status>', 'Active task status for the per-agent checkpoint')
  .option('--touched-files <csv>', 'Comma-separated files touched this session')
  .option('--open-questions <csv>', 'Comma-separated open questions')
  .description('Capture a workspace last-activity digest.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const splitCsv = (value: string | undefined): string[] | undefined =>
      value ? value.split(',').map((s) => s.trim()).filter((s) => s.length > 0) : undefined
    let recentChanges = splitCsv(opts.recentChanges)
    let openBlockers = splitCsv(opts.openBlockers)
    let handoffs = splitCsv(opts.handoffs)
    let nextSteps = splitCsv(opts.nextSteps)
    if (opts.autoDigest) {
      const hoursBack = opts.hoursBack ? Number(opts.hoursBack) : undefined
      const auto = await service.buildSessionDigest({
        workspaceId: opts.workspace,
        agentId: opts.agent,
        hoursBack
      })
      recentChanges = recentChanges ?? auto.recentChanges
      openBlockers = openBlockers ?? auto.openBlockers
      handoffs = handoffs ?? auto.handoffs
      nextSteps = nextSteps ?? auto.nextSteps
    }
    const digest = await service.captureCheckpoint({
      workspaceId: opts.workspace,
      trigger: opts.trigger,
      recentChanges,
      openBlockers,
      handoffs,
      nextSteps,
      staleRecoveryNote: opts.recoveryNote,
      actorAgentId: opts.actorAgentId,
      activeTaskId: opts.activeTaskId,
      status: opts.status,
      touchedFiles: splitCsv(opts.touchedFiles),
      openQuestions: splitCsv(opts.openQuestions)
    })
    db.close()
    console.log(JSON.stringify({ ok: true, digest }, null, 2))
  })

program
  .command('agent-checkpoint-get')
  .requiredOption('--workspace <id>', 'Workspace id')
  .requiredOption('--agent-id <id>', 'Agent id whose latest structured checkpoint to read')
  .option('--session <id>', 'Current runtime session for provenance reconciliation only; never identity authority')
  .option('--delivery', 'Return complete continuation inline or an explicit full-file reference')
  .description('Read the complete latest agent checkpoint with stable record and lifecycle correlation.')
  .action(async (opts) => {
    const { db, service, config } = await openAppContext({ skipSync: true })
    const continuation = await service.getAgentContinuationAsync({ workspaceId: opts.workspace, agentId: opts.agentId, runtimeSessionId: opts.session })
    const delivery = opts.delivery ? deliverLargePayload(
      { ...continuation, checkpoint: undefined, instruction: 'Read cachedPath completely before resuming or claiming work. Retrieve the latest own checkpoint again if the file expired; reconcile stale or superseded records with current durable tasks.' },
      continuation, { toolName: 'agent_checkpoint_get', cacheDir: payloadCacheDir(config.dataDir) }
    ) : undefined
    db.close()
    console.log(JSON.stringify(opts.delivery ? { ok: true, continuation: delivery } : { ok: true, checkpoint: continuation.checkpoint ?? null, continuation }, null, 2))
  })

program
  .command('lifecycle-capture')
  .requiredOption('--trigger <trigger>', 'session_end|pre_compact|stale_recovery|manual_clear|context_overflow|operator')
  .option('--workspace <id>', 'Workspace id')
  .option('--session <id>', 'Source session id')
  .option('--project <path>', 'Project path')
  .option('--agent-id <id>', 'Agent instance id')
  .option('--family <agent>', 'Agent family')
  .option('--note <text>', 'Optional agent-authored capture note')
  .option('--tag <tag...>', 'Capture tag; may be repeated')
  .option('--auto-digest', 'Auto-derive recent changes/blockers/handoffs/next steps from task state')
  .option('--hours-back <n>', 'Lookback window for auto-digest events')
  .description('Capture a structured lifecycle record and stage it as a memory candidate.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const hoursBack = opts.hoursBack ? Number(opts.hoursBack) : undefined
    const result = await service.runLifecycleCaptureAsync({
      workspaceId: opts.workspace,
      sessionId: opts.session,
      projectPath: opts.project,
      agentId: opts.agentId,
      family: opts.family,
      trigger: opts.trigger,
      note: opts.note,
      tags: opts.tag,
      autoDigest: opts.autoDigest,
      hoursBack: Number.isFinite(hoursBack) ? hoursBack : undefined
    })
    db.close()
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
  })

program
  .command('conversation-capture')
  .option('--workspace <id>', 'Workspace id (required unless --codex-thread resolves it)')
  .option('--agent-id <id>', 'Logical agent instance id (required unless --codex-thread resolves it)')
  .option('--codex-thread <threadId>', 'Codex only: attribute the rollout to the live identity whose runtime session is this thread')
  .option('--claude-session <sessionId>', 'Claude native Stop session; resolve the existing identity from this process and its bound client')
  .option('--antigravity-conversation <conversationId>', 'Antigravity only: the native conversation the transcript path must belong to')
  .option('--project <path>', 'Native hook project path, checked against the existing bound workspace')
  .requiredOption('--transcript <path>', 'Path to the agent transcript or Codex rollout (JSONL)')
  .option('--format <shape>', 'Transcript shape: claude (default), codex or antigravity', 'claude')
  .option('--stats-only', 'Print counts about what WOULD be captured and store nothing. No message text is read out, so a transcript owner can validate the extractor without disclosing its content.')
  .option('--tail-bytes <n>', 'With --stats-only, sample only the last n bytes instead of scanning the whole transcript')
  .option('--window-bytes <n>', `Maximum bytes to ingest in one pass (default ${DEFAULT_CAPTURE_WINDOW_BYTES}). The rest is picked up by the next capture.`)
  .option('--display-name <name>', 'Operator-facing callsign for this agent')
  .option('--max-age-days <n>', 'Retention window in days')
  .option('--max-messages <n>', 'Retained messages per logical agent')
  .option('--capture-progress', 'Emit fixed capture phase codes for bounded hook diagnostics')
  .description('Mirror operator and agent prose from a transcript into the conversation view. Tool calls, tool results, hidden reasoning and runtime-injected prompts are never stored.')
  .action(async (opts) => {
    // The operator's global switch is checked before loadConfig and the app context, so a disabled
    // capture opens no database and touches no transcript, cursor or attachment. --stats-only stores
    // nothing and stays available.
    if (!opts.statsOnly) {
      const setting = readConversationCaptureSetting(conversationCaptureDataDir())
      if (!setting.enabled) {
        console.log(JSON.stringify({ ok: false, status: 'disabled', reason: setting.source === 'invalid-file' ? 'capture_setting_invalid' : 'capture_disabled' }))
        return
      }
    }
    const phase = (name: 'startup' | 'identity' | 'read' | 'store' | 'checkpoint' | 'retention' | 'complete') => {
      if (opts.captureProgress) process.stderr.write(`codorq_capture_phase:${name}\n`)
    }
    phase('startup')
    // Stats-only reads nothing but the transcript, so it runs before any database or admission:
    // it must work, and store nothing, even when PostgreSQL is unavailable.
    if (opts.statsOnly) {
      // Counts only, and nothing is written - not even a checkpoint. This exists so the owner of a
      // transcript can check the extractor against their own rollout and report the numbers,
      // without anyone else reading what was said (finding 0a47fab5).
      if (opts.format !== 'codex') {
        console.log(JSON.stringify({ ok: false, error: '--stats-only currently covers --format codex' }, null, 2))
        return
      }
      const tailBytes = positiveNumberOr(opts.tailBytes, 0)
      const summarizer = createCodexRolloutSummarizer()
      const scan = readAppendedLines({
        path: opts.transcript,
        // Without an explicit sample the whole rollout is scanned - bounded in memory now, so a
        // multi-gigabyte file is slow rather than impossible.
        windowBytes: tailBytes > 0 ? tailBytes : Number.MAX_SAFE_INTEGER,
        tailOnly: tailBytes > 0,
        onLine: (line) => summarizer.push(line)
      })
      console.log(JSON.stringify({
        ok: true,
        sampled: { bytes: scan.bytesRead, tailOnly: tailBytes > 0 },
        stats: summarizer.stats
      }, null, 2))
      return
    }
    // The serving runtime owns schema setup and global maintenance. Like identity
    // bootstrap, capture uses the existing workspace without reaping agents,
    // refreshing every mirror, migrating private state or running TTL cleanup.
    const { config, db, service } = await openAppContext({ skipSync: true, skipInit: true, identityOnly: true })
    try {
      const windowBytes = positiveNumberOr(opts.windowBytes, DEFAULT_CAPTURE_WINDOW_BYTES)

      // The installed Codex notify has no pane and no CODORQ_* identity, only the thread id, so the
      // live identity holding that thread is resolved here, the same way measure-context does. The
      // rollout must name the same thread in its own session_meta: a filename is only a locator.
      let workspaceId: string | undefined = opts.workspace
      let agentId: string | undefined = opts.agentId
      phase('identity')
      if (opts.claudeSession) {
        if (opts.format !== 'claude' || opts.codexThread) throw new Error('--claude-session requires --format claude without --codex-thread')
        const pane = resolveCurrentTmuxPaneEvidence({
          env: {}, pid: process.pid, ppid: process.ppid, allowMissingTmuxEnv: true,
          spawnSync: (command, args, options) => spawnSync(command, args, { encoding: 'utf8', timeout: options?.timeout })
        })
        if (!pane.paneId || pane.reason) {
          console.log(JSON.stringify({ ok: false, status: 'identity_mismatch', reason: 'capture_process_evidence_unavailable' }))
          return
        }
        const identity = await service.resolveClaudeCaptureIdentityAsync({
          nativeSessionId: opts.claudeSession, projectPath: opts.project || process.cwd(),
          callerPid: process.pid, tmuxPaneId: pane.paneId,
          expectedAgentId: agentId, expectedWorkspaceId: workspaceId
        })
        if (!identity.ok) {
          console.log(JSON.stringify({ ok: false, status: 'identity_mismatch', reason: identity.reason }))
          return
        }
        if (readClaudeTranscriptSessionId(opts.transcript) !== opts.claudeSession) {
          console.log(JSON.stringify({ ok: false, status: 'source_identity_mismatch', reason: 'capture_source_session_mismatch' }))
          return
        }
        agentId = identity.agentId
        workspaceId = identity.workspaceId
      }
      if (opts.codexThread) {
        if (opts.format !== 'codex') throw new Error('--codex-thread requires --format codex')
        const identity = await service.resolveCodexThreadIdentityAsync(opts.codexThread)
        if (!identity.ok || (agentId && agentId !== identity.agentId) || (workspaceId && workspaceId !== identity.workspaceId)) {
          console.log(JSON.stringify({ ok: false, status: 'identity_mismatch', reason: identity.ok ? 'thread_identity_conflict' : identity.reason }))
          return
        }
        if (readCodexRolloutThreadId(opts.transcript) !== opts.codexThread) {
          console.log(JSON.stringify({ ok: false, status: 'source_identity_mismatch' }))
          return
        }
        agentId = identity.agentId
        workspaceId = identity.workspaceId
      }
      // An Antigravity transcript is bound to its native conversation by its fixed path; a path from
      // another conversation or layout is never read on this identity's behalf.
      if ((opts.format === 'antigravity') !== Boolean(opts.antigravityConversation)) throw new Error('--format antigravity requires --antigravity-conversation')
      if (opts.antigravityConversation && antigravityTranscriptConversationId(opts.transcript) !== opts.antigravityConversation) {
        console.log(JSON.stringify({ ok: false, status: 'source_identity_mismatch', reason: 'capture_source_session_mismatch' }))
        return
      }
      if (!workspaceId || !agentId) throw new Error('--workspace and --agent-id are required unless --codex-thread resolves them')
      if (!(await service.getWorkspaceByIdAsync(workspaceId))) throw new Error('Conversation workspace is unavailable in this namespace')

      const deps = { getAdapter: () => service.getAdapter(), dataDir: config.dataDir, namespace: config.namespace, attachmentSourceRoots: conversationAttachmentSourceRoots(opts.transcript) }
      const statePath = checkpointPath(config.dataDir, {
        workspaceId: workspaceId,
        agentId: agentId,
        transcriptPath: opts.transcript
      })
      const initialCheckpoint = readCheckpoint(statePath)
      const initialWakeState = {
        pendingGenericWake: initialCheckpoint?.pendingGenericWake,
        pendingGenericWakeSessionId: initialCheckpoint?.pendingGenericWakeSessionId
      }
      const reader = opts.format === 'codex'
        ? createCodexRolloutReader(readCodexRolloutThreadId(opts.transcript), initialWakeState)
        : opts.format === 'antigravity'
          ? createAntigravityStepReader(opts.antigravityConversation, initialWakeState)
          : createTranscriptReader(initialWakeState)
      const messages: ConversationMessage[] = []
      const truncationPositions: number[] = []
      phase('read')
      const pass = readAppendedLines({
        path: opts.transcript,
        checkpoint: initialCheckpoint,
        windowBytes,
        onRestart: () => reader.resetWakeState?.(),
        onLine: (line, position) => {
          const message = reader.push(line, position)
          if (message) messages.push(message)
        },
        onSkippedOversizedRecord: (position) => {
          truncationPositions.push(position)
          reader.resetWakeState?.()
        }
      })
      if (reader.pendingGenericWake && reader.pendingGenericWakeSessionId) {
        pass.checkpoint.pendingGenericWake = true
        pass.checkpoint.pendingGenericWakeSessionId = reader.pendingGenericWakeSessionId
      }

      if (opts.claudeSession && messages.some(message => message.sessionId !== opts.claudeSession)) {
        console.log(JSON.stringify({ ok: false, status: 'source_identity_mismatch', reason: 'capture_source_session_mismatch' }))
        return
      }
      phase('store')
      await recordConversationCaptureConfiguredAsync(deps, {
        workspaceId: workspaceId,
        agentId: agentId,
        displayName: opts.displayName
      })

      // The device/inode belongs to the capture pass, rather than to a JSONL event. Persisting it
      // alongside the byte position lets a later truncation marker be anchored only among rows from
      // this exact append-only source; timestamps remain the cross-source presentation order.
      for (const message of messages) message.sourceStream = pass.checkpoint.source

      const { inserted } = await recordConversationMessagesAsync(deps, {
        workspaceId: workspaceId,
        agentId: agentId,
        displayName: opts.displayName,
        messages
        // No redact flag: conversation redaction is unconditional in the store now. It used to be
        // wired to config.redactSensitive, so turning the general switch off silently stored
        // operator prose verbatim (contract gap G2, task 5568c23f).
      })
      const { inserted: truncationMarkers } = await recordConversationTruncationMarkersAsync(deps, {
        workspaceId: workspaceId,
        agentId: agentId,
        displayName: opts.displayName,
        sourceStream: pass.checkpoint.source,
        sourcePositions: truncationPositions
      })
      // Only now: a checkpoint advanced before the rows are stored would skip the turns it covers
      // for good, whereas one advanced after can at worst replay bytes that dedupe absorbs.
      phase('checkpoint')
      writeCheckpoint(statePath, pass.checkpoint)

      phase('retention')
      const { purged } = await pruneConversationMessagesAsync(deps, {
        workspaceId: workspaceId,
        agentId: agentId,
        displayName: opts.displayName,
        policy: {
          maxAgeDays: positiveNumberOr(opts.maxAgeDays, DEFAULT_CONVERSATION_RETENTION.maxAgeDays),
          maxPerAgent: positiveNumberOr(opts.maxMessages, DEFAULT_CONVERSATION_RETENTION.maxPerAgent)
        }
      })
      await cleanupConversationAttachmentFiles(deps)
      await recordConversationCaptureStateAsync(deps, {
        workspaceId: workspaceId,
        agentId: agentId,
        displayName: opts.displayName,
        sourceStream: pass.checkpoint.source,
        restarted: pass.restarted,
        retentionPurged: purged > 0,
        windowSkippedPrefix: pass.windowSkippedPrefix,
        lastSuccessfulCaptureAt: pass.checkpoint.updatedAt
      })
      phase('complete')
      console.log(JSON.stringify({
        ok: true,
        scanned: messages.length,
        inserted,
        truncationMarkers,
        purged,
        bytesRead: pass.bytesRead,
        hasMore: pass.hasMore,
        restarted: pass.restarted
      }, null, 2))
    } finally {
      await db.close()
    }
  })

program
  .command('memory-promote')
  .requiredOption('--title <title>', 'Long-term memory section title')
  .option('--content <text>', 'Content to promote (if omitted, read from --from-path)')
  .option('--from-path <path>', 'Source markdown path', `memory/session/${isoDate(new Date())}.md`)
  .option('--from-start <line>', 'Source start line (1-based)')
  .option('--from-end <line>', 'Source end line (1-based)')
  .addOption(new Option('--agent <agent>', 'Agent name').choices([...ALLOWED_AGENTS]))
  .option('--session <id>')
  .option('--project <path>')
  .option('--tags <csv>', 'Comma-separated tags')
  .description('Promote a curated note from daily/session memory into MEMORY.md.')
  .action(async (opts) => {
    const { config, db, service } = await openAppContext({ skipSync: true })
    const source = readPromotionSource(config, {
      content: opts.content,
      fromPath: opts.fromPath,
      fromStart: parseOptionalNumber(opts.fromStart),
      fromEnd: parseOptionalNumber(opts.fromEnd)
    })
    const longTerm = appendLongTermMemory(config.longTermMemoryPath, opts.title, source.content)
    const tags = typeof opts.tags === 'string'
      ? opts.tags.split(',').map((s: string) => s.trim()).filter(Boolean)
      : undefined
    const daily = appendDailyMemoryEntry(config.memoryDir, {
      note: `Promoted to MEMORY.md: ${opts.title}`,
      scope: 'global',
      agent: opts.agent,
      sessionId: opts.session,
      projectPath: opts.project,
      tags: ['promotion', 'memory', ...(tags || [])],
      type: 'promotion'
    })
    await service.syncMarkdownDocs(
      listMarkdownMemoryDocs(config.dataDir, config.memoryDir, config.longTermMemoryPath)
    )
    db.close()
    console.log(
      JSON.stringify(
        {
          ok: true,
          sourcePath: source.path,
          dailyPath: daily.path,
          longTermPath: longTerm.path
        },
        null,
        2
      )
    )
  })

program
  .command('session-bootstrap')
  .option('--list <id>', 'Task list id (optional; auto-resolved when omitted)')
  .addOption(new Option('--agent <agent>', 'Agent name').choices([...ALLOWED_AGENTS]))
  .option('--namespace <name>', 'Namespace override (default from CODORQ_NAMESPACE)')
  .option('--project <path>')
  .option('--session <id>')
  .option('--task-limit <n>', 'Ready task limit', '20')
  .option('--tail-lines <n>', 'Tail lines for daily/collaboration docs', '80')
  .description('Load startup context: today+yesterday session memory, collaboration, and ready tasks.')
  .action(async (opts) => {
    const { config, db, service } = await openAppContext({ skipSync: true, skipInit: true })
    const today = isoDate(new Date())
    const yesterday = isoDate(new Date(Date.now() - 24 * 60 * 60 * 1000))
    const tailLines = Number(opts.tailLines)
    const lineCount = Number.isFinite(tailLines) && tailLines > 0 ? Math.floor(tailLines) : 80
    const todayPath = `memory/session/${today}.md`
    const yesterdayPath = `memory/session/${yesterday}.md`
    const collaborationPath = 'memory/collaboration.md'
    const listId = resolveTaskListFromOpts({
      id: opts.list,
      agent: opts.agent,
      namespace: opts.namespace,
      project: opts.project,
      session: opts.session
    })
    const tasks = await service.listReadyTasksAsync(listId, Number(opts.taskLimit))
    const out = {
      ok: true,
      date: today,
      memory: {
        today: readMemoryTail(config, todayPath, lineCount),
        yesterday: readMemoryTail(config, yesterdayPath, lineCount),
        collaboration: readMemoryTail(config, collaborationPath, lineCount)
      },
      tasks: {
        listId,
        ready: tasks
      }
    }
    db.close()
    console.log(JSON.stringify(out, null, 2))
  })

program
  .command('runtime-cleanup')
  .option('--dry-run', 'Simulate cleanup without deleting files')
  .description('Run daily cleanup for expired tmp chats, tool outputs, and stale runtime artifacts.')
  .action(async (opts) => {
    const config = loadConfig()
    console.log(`Running retention cleanup (dry-run: ${!!opts.dryRun})...`)
    const result = await cleanupRuntimeArtifacts(config, !!opts.dryRun)
    console.log(`Cleanup complete. Scanned: ${result.scannedFiles} files/dirs.`)
    console.log(`Deleted: ${result.deletedFiles} items (${(result.deletedBytes / 1024 / 1024).toFixed(2)} MB).`)
    if (result.errors > 0) {
      console.warn(`Encountered ${result.errors} errors during cleanup.`)
    }
    if (opts.dryRun) {
      console.log('DRY RUN log:\n' + result.log.slice(0, 100).join('\n') + (result.log.length > 100 ? '\n... (truncated)' : ''))
    }
  })

program
  .command('memory-get [path]')
  .option('--start <line>', 'Start line (1-based)')
  .option('--end <line>', 'End line (1-based)')
  .description('Read markdown memory (`MEMORY.md`, `daily.md`, or `memory/session/YYYY-MM-DD.md`).')
  .action(async (path, opts) => {
    const { config } = await openAppContext()
    const out = readMemorySlice(
      config.dataDir,
      config.memoryDir,
      config.longTermMemoryPath,
      path,
      opts.start ? Number(opts.start) : undefined,
      opts.end ? Number(opts.end) : undefined
    )
    if (!out) {
      console.error('Memory file not found or invalid path. Allowed: MEMORY.md, daily.md, memory/*.md (including memory/session/YYYY-MM-DD.md). Channel logs are not readable via memory-get.')
      process.exitCode = 1
      return
    }
    console.log(JSON.stringify(out, null, 2))
  })

program
  .command('memory-snapshot')
  .option('--id <id>', 'Snapshot id override (default: timestamp)')
  .option('--note <text>', 'Optional snapshot note')
  .description('Create a snapshot of memory state (memory, db, events).')
  .action(async (opts) => {
    const config = loadConfig()
    ensureMemoryFiles(config.memoryDir, config.longTermMemoryPath)
    const result = createSnapshot({
      dataDir: config.dataDir,
      memoryDir: config.memoryDir,
      longTermMemoryPath: config.longTermMemoryPath,
      dbPath: config.dbPath,
      eventsDir: config.events.dir,
      snapshotsDir: config.snapshots.dir,
      namespace: config.namespace,
      id: opts.id,
      note: opts.note
    })
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
  })

program
  .command('memory-restore <snapshot>')
  .option('--force', 'Overwrite existing memory state')
  .option('--dry-run', 'Print planned restore actions only')
  .description('Restore memory state from a snapshot (requires --force unless dry-run).')
  .action(async (snapshot, opts) => {
    if (!opts.force && !opts.dryRun) {
      throw new Error('memory-restore requires --force (or use --dry-run).')
    }
    const config = loadConfig()
    const result = restoreSnapshot({
      snapshotIdOrPath: snapshot,
      dataDir: config.dataDir,
      memoryDir: config.memoryDir,
      longTermMemoryPath: config.longTermMemoryPath,
      dbPath: config.dbPath,
      eventsDir: config.events.dir,
      snapshotsDir: config.snapshots.dir,
      force: Boolean(opts.force),
      dryRun: Boolean(opts.dryRun)
    })
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
  })

program
  .command('memory-rebuild-index')
  .option('--semantic', 'Backfill semantic vectors after this rebuild')
  .description('Rebuild markdown indexes from memory files.')
  .action(async (opts) => {
    const overrides = opts.semantic ? { semantic: { enabled: true } } : undefined
    const { config, db, service } = await openAppContext({ ...overrides, skipSync: true })
    const docs = listMarkdownMemoryDocs(config.dataDir, config.memoryDir, config.longTermMemoryPath)
    const result = await service.syncMarkdownDocs(docs)
    const vectorBackfill = opts.semantic
      ? await service.backfillMemoryDocVectors({
        onProgress: (progress) => {
          process.stderr.write(`[codorq] vector backfill batch ${progress.batch}: ${progress.processed}/${progress.total} processed, ${progress.embedded} embedded, ${progress.failed} failed\n`)
        }
      })
      : undefined
    db.close()
    console.log(JSON.stringify({ ok: true, ...result, vectorBackfill }, null, 2))
  })

program
  .command('memory-backfill-embeddings')
  .option('--batch-size <n>', 'Docs to embed per progress batch', '50')
  .option('--limit <n>', 'Max docs to backfill')
  .option('--dry-run', 'Count docs and report progress without writing vectors')
  .description('Backfill memory_doc_vectors for already indexed memory_docs.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({
      semantic: { enabled: true },
      skipSync: true
    })
    const result = await service.backfillMemoryDocVectors({
      batchSize: Number(opts.batchSize),
      limit: parseOptionalNumber(opts.limit),
      dryRun: Boolean(opts.dryRun),
      onProgress: (progress) => {
        process.stderr.write(`[codorq] vector backfill batch ${progress.batch}: ${progress.processed}/${progress.total} processed, ${progress.embedded} embedded, ${progress.failed} failed\n`)
      }
    })
    db.close()
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
  })

program
  .command('memory-gc')
  .option('--days <n>', 'Archive docs older than N days', '30')
  .option('--max-importance <n>', 'Max importance to archive', '1')
  .option('--max-access <n>', 'Max access count to archive', '3')
  .option('--limit <n>', 'Max documents to archive', '200')
  .option('--dry-run', 'List candidates without archiving')
  .description('Archive stale markdown memory docs based on recency/importance/access.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const result = await service.gcMemoryDocsAsync({
      olderThanDays: Number(opts.days),
      maxImportance: Number(opts.maxImportance),
      maxAccessCount: Number(opts.maxAccess),
      limit: Number(opts.limit),
      dryRun: Boolean(opts.dryRun)
    })
    db.close()
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
  })

program
  .command('memory-archive')
  .requiredOption('--path <path...>', 'Memory doc path (MEMORY.md or memory/...)')
  .option('--unarchive', 'Clear archived flag')
  .description('Archive or unarchive specific markdown memory docs by path.')
  .action(async (opts) => {
    const { db, service } = await openAppContext({ skipSync: true })
    const paths = Array.isArray(opts.path) ? opts.path : [opts.path]
    const changes = await service.archiveMemoryDocsAsync(paths, !opts.unarchive)
    db.close()
    console.log(JSON.stringify({ ok: true, changes }, null, 2))
  })

program
  .command('channel-server')
  .option('--socket <path>', 'Unix socket path')
  .option('--history <n>', 'Messages to replay on subscribe', '100')
  .option('--presence-ttl-ms <n>', 'Presence TTL in milliseconds', '120000')
  .option('--history-dir <path>', 'Persistent channel history directory (JSONL)')
  .description('Start a local push channel server (Unix socket).')
  .action(async (opts) => {
    const config = loadConfig()
    const history = Number(opts.history)
    const presenceTtlMs = Number(opts.presenceTtlMs)
    const historyDir = opts.historyDir || join(config.dataDir, 'channel-events')
    const socketSelection = resolveRuntimeChannelSocketPath({
      explicitSocketPath: opts.socket,
      env: process.env,
      dataDir: config.dataDir
    })
    const socketPath = socketSelection.socketPath
    warnForTemporaryChannelSocket(socketSelection)
    process.env.CODORQ_CHANNEL_SOCKET = socketPath
    const server = await startChannelServer({
      socketPath,
      historySize: Number.isFinite(history) ? history : 100,
      presenceTtlMs: Number.isFinite(presenceTtlMs) ? presenceTtlMs : 120_000,
      persistenceDir: historyDir,
      activeStatePath: channelSocketStatePath(config.dataDir)
    })
    recordActiveChannelSocket(config.dataDir, socketPath, 'channel-server')
    const close = () => server.close()
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
    console.log(
      JSON.stringify(
        {
          ok: true,
          socket: socketPath,
          historyDir,
          historySize: Number.isFinite(history) ? history : 100,
          presenceTtlMs: Number.isFinite(presenceTtlMs) ? presenceTtlMs : 120_000
        },
        null,
        2
      )
    )
  })

function warnForTemporaryChannelSocket(selection: { socketPath: string; source: string }): void {
  if (!['explicit', 'env'].includes(selection.source) || !isTemporaryChannelSocketPath(selection.socketPath)) return
  console.warn(
    `[codorq][warn][security:temporary-channel-socket] Using explicitly configured temporary socket ${selection.socketPath} (source=${selection.source}); prefer the socket under CODORQ_DIR.`
  )
}

program
  .command('channel-register')
  .addOption(
    new Option('--agent <agent>', 'Agent family')
      .choices([...ALLOWED_AGENTS])
      .makeOptionMandatory()
  )
  .option('--topic <name>', 'Registration topic', 'agents/presence')
  .option('--session <id>', 'Session id for presence metadata')
  .option('--socket <path>', 'Unix socket path')
  .description('Register one agent instance and get a unique display name.')
  .action(async (opts) => {
    const config = loadConfig()
    const socket = resolveChannelSocketPath({
      explicitSocketPath: opts.socket,
      env: process.env,
      dataDir: config.dataDir
    })
    const registration = await registerChannelAgent(socket, {
      topic: opts.topic,
      agent: opts.agent,
      sessionId: opts.session
    })
    console.log(JSON.stringify({ ok: true, socket: socket.socketPath, socketSource: socket.source, registration }, null, 2))
  })

program
  .command('channel-unregister')
  .requiredOption('--id <registrationId>', 'Registration id returned by channel-register')
  .option('--socket <path>', 'Unix socket path')
  .description('Unregister one agent instance from channel presence.')
  .action(async (opts) => {
    const config = loadConfig()
    const socket = resolveChannelSocketPath({
      explicitSocketPath: opts.socket,
      env: process.env,
      dataDir: config.dataDir
    })
    const result = await unregisterChannelAgent(socket, {
      registrationId: opts.id
    })
    console.log(JSON.stringify({ ok: true, socket: socket.socketPath, socketSource: socket.source, result }, null, 2))
  })

program
  .command('channel-heartbeat')
  .requiredOption('--id <registrationId>', 'Registration id returned by channel-register')
  .option('--socket <path>', 'Unix socket path')
  .description('Refresh TTL for one active channel presence registration.')
  .action(async (opts) => {
    const config = loadConfig()
    const socket = resolveChannelSocketPath({
      explicitSocketPath: opts.socket,
      env: process.env,
      dataDir: config.dataDir
    })
    const result = await heartbeatChannelAgent(socket, {
      registrationId: opts.id
    })
    console.log(JSON.stringify({ ok: result.ok, socket: socket.socketPath, socketSource: socket.source, result }, null, 2))
  })

program
  .command('channel-post')
  .requiredOption('--topic <name>', 'Channel topic')
  .option('--sender <name>', 'Sender label (defaults to CODORQ_CHANNEL_SENDER or user@host)')
  .option('--message <text>', 'Message text (optional; reads stdin if omitted)')
  .option('--socket <path>', 'Unix socket path')
  .description('Post a message to the local channel server.')
  .action(async (opts) => {
    const config = loadConfig()
    const socket = resolveChannelSocketPath({
      explicitSocketPath: opts.socket,
      env: process.env,
      dataDir: config.dataDir
    })
    const message = opts.message ?? await readStdin()
    const sender = opts.sender
      || process.env.CODORQ_CHANNEL_SENDER
      || defaultSender()
    await sendChannelPost(socket, {
      topic: opts.topic,
      sender,
      message
    })
    console.log(JSON.stringify({ ok: true, socket: socket.socketPath, socketSource: socket.source }, null, 2))
  })

program
  .command('channel-tail')
  .requiredOption('--topic <name>', 'Channel topic')
  .option('--socket <path>', 'Unix socket path')
  .option('--replay <n>', 'Replay last N messages', '20')
  .option('--json', 'Print raw JSON lines')
  .description('Subscribe to a channel topic and print messages.')
  .action(async (opts) => {
    const config = loadConfig()
    const socketSelection = resolveChannelSocketPath({
      explicitSocketPath: opts.socket,
      env: process.env,
      dataDir: config.dataDir
    })
    const replay = Number(opts.replay)
    const socket = subscribeChannel(
      socketSelection,
      { topic: opts.topic, replay: Number.isFinite(replay) ? replay : 0 },
      (message) => {
        if (opts.json) {
          console.log(JSON.stringify(message))
          return
        }
        const sender = message.sender ? `${message.sender}: ` : ''
        console.log(`[${message.timestamp}] ${message.topic} ${sender}${message.message}`)
      },
      (error) => {
        console.error(error instanceof Error ? error.stack || error.message : String(error))
        process.exitCode = 1
        socket.destroy()
      }
    )
    const close = () => socket.end()
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
  })

program
  .command('distill-run')
  .alias('dream-run')
  .option('--workspace <id>', 'Workspace id')
  .option('--scope <scope>', 'Distillation scope: workspace|global', 'workspace')
  .option('--catch-up', 'Force catch-up mode (tags run as source=catchup)')
  .option('--dry-run', 'Check state without starting a distillation run')
  .option('--force', 'Run even if CODORQ_DISTILL_ENABLED=false')
  .option('--visible', 'Run the distillation command in a visible tmux pane for manual demo/debug')
  .option('--visible-session <name>', 'tmux session name for --visible (default: codorq-distill-<workspace>-<scope>)')
  .description('Start a memory distillation run for the given workspace.')
  .action(async (opts) => {
    const config = loadConfig()
    const distillation = config.distillation

    if (!distillation.enabled && !opts.force) {
      console.log(JSON.stringify({ ok: false, error: 'Memory distillation disabled. Set CODORQ_DISTILL_ENABLED=true or pass --force.' }))
      process.exit(1)
    }

    const scope = opts.scope || distillation.scope
    const workspaceId: string = opts.workspace || ''
    const lockDir = distillation.locksDir
    const logsDir = distillation.logsDir
    mkdirSync(lockDir, { recursive: true })
    mkdirSync(logsDir, { recursive: true })

    const lockPath = join(lockDir, `distill-${scope}-${workspaceId || 'global'}.lock`)

    if (existsSync(lockPath)) {
      try {
        const lockData = JSON.parse(readFileSync(lockPath, 'utf8'))
        process.kill(lockData.pid, 0)
        console.log(JSON.stringify({ ok: false, skipped: true, reason: 'Another distillation run is active', lock: lockData }))
        process.exit(0)
      } catch {
        unlinkSync(lockPath)
      }
    }

    let isCatchUp = !!opts.catchUp

    if (!isCatchUp && !opts.dryRun) {
      const { db, service } = await openAppContext({ skipSync: true })
      const lastRun = await service.getLastSuccessfulDistillRunAsync(workspaceId || undefined)
      if (lastRun?.endedAt) {
        const intervalMs = 24 * 60 * 60 * 1000
        const age = Date.now() - new Date(lastRun.endedAt).getTime()
        if (age < intervalMs) {
          console.log(JSON.stringify({ ok: false, skipped: true, reason: 'Last successful run is too recent', lastRunId: lastRun.id }))
          db.close()
          process.exit(0)
        }
        if (age > 2 * intervalMs) isCatchUp = true
      }
      db.close()
    }

    const visible = opts.visible === true
    const family = distillation.agent || 'manual'
    const visibleTitle = buildVisibleDistillTitle(workspaceId, scope, family)
    const visibleSession = opts.visibleSession || buildVisibleDistillSessionName(workspaceId, scope)

    if (opts.dryRun) {
      console.log(JSON.stringify({
        ok: true,
        dryRun: true,
        scope,
        workspaceId,
        isCatchUp,
        command: distillation.command || null,
        agent: distillation.agent,
        visible,
        visibleTitle: visible ? visibleTitle : undefined,
        visibleSession: visible ? visibleSession : undefined
      }))
      return
    }

    const { db, service } = await openAppContext({ skipSync: true })
    if (distillation.command && distillation.agent) {
      console.warn(`[distill-run] CODORQ_DISTILL_COMMAND and CODORQ_DISTILL_AGENT are both set. Using command: ${distillation.command}`)
    }
    if (!distillation.command) {
      console.log(JSON.stringify({ ok: false, error: 'No CODORQ_DISTILL_COMMAND configured. Agent-family dispatch is not yet implemented.' }))
      db.close()
      process.exit(1)
    }

    const startedAt = new Date().toISOString()
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      scope,
      workspaceId,
      startedAt,
      visible,
      visibleTitle: visible ? visibleTitle : undefined,
      visibleSession: visible ? visibleSession : undefined
    }))

    const distillRun = await service.createDistillRunAsync({
      workspaceId: workspaceId || undefined,
      metadata: {
        scope,
        isCatchUp,
        source: visible ? 'manual_visible' : (isCatchUp ? 'catchup' : 'scheduled'),
        visible,
        visibleTitle: visible ? visibleTitle : undefined,
        visibleSession: visible ? visibleSession : undefined,
        agent: distillation.agent
      }
    })
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      scope,
      workspaceId,
      startedAt,
      distillRunId: distillRun.id,
      // Legacy lock key for older status readers.
      dreamRunId: distillRun.id,
      visible,
      visibleTitle: visible ? visibleTitle : undefined,
      visibleSession: visible ? visibleSession : undefined
    }))

    const logPath = join(logsDir, `${distillRun.id}.log`)
    const log = (line: string) => {
      const entry = `[${new Date().toISOString()}] ${line}\n`
      appendFileSync(logPath, entry)
      process.stdout.write(entry)
    }

    log(`distill-run started id=${distillRun.id} scope=${scope} workspace=${workspaceId || 'global'} catchUp=${isCatchUp} visible=${visible}`)

    let exitCode = 1
    let outputCandidateCount = 0
    let outputCandidateIds: string[] = []
    try {
      const parts = tokenizeDistillCommand(distillation.command)
      if (parts.length === 0) {
        throw new Error('CODORQ_DISTILL_COMMAND produced no command tokens.')
      }
      const env = {
        ...process.env,
        CODORQ_DISTILL_RUN_ID: distillRun.id,
        CODORQ_DISTILL_WORKSPACE: workspaceId,
        CODORQ_DISTILL_SCOPE: scope,
        CODORQ_DISTILL_VISIBLE: visible ? 'true' : 'false',
        // Legacy env aliases for existing distillation command wrappers.
        CODORQ_DREAM_RUN_ID: distillRun.id,
        CODORQ_DREAM_WORKSPACE: workspaceId
      }
      const spawnParts = visible
        ? buildVisibleDistillTmuxCommand({
            sessionName: visibleSession,
            title: visibleTitle,
            command: parts,
            env,
            logPath
          })
        : parts
      log(`Spawning: ${visible ? spawnParts.join(' ') : distillation.command}`)
      const result = spawnSync(spawnParts[0], spawnParts.slice(1), {
        stdio: 'inherit',
        env
      })
      exitCode = result.status ?? 1
      log(`Command exited with code ${exitCode}`)
    } catch (err) {
      log(`Command failed: ${(err as Error).message}`)
    } finally {
      const outputCandidates = await service.listMemoryCandidatesAsync({ distillRunId: distillRun.id })
      outputCandidateCount = outputCandidates.length
      outputCandidateIds = outputCandidates.map((candidate) => candidate.id).sort()
      await service.updateDistillRunAsync(distillRun.id, {
        status: exitCode === 0 ? 'completed' : 'failed',
        endedAt: new Date().toISOString(),
        outputCandidateCount
      })
      if (existsSync(lockPath)) unlinkSync(lockPath)
    }

    db.close()
    console.log(JSON.stringify({
      ok: exitCode === 0,
      distillRunId: distillRun.id,
      isCatchUp,
      outputCandidateCount,
      outputCandidateIds,
      visible,
      visibleSession: visible ? visibleSession : undefined,
      visibleTitle: visible ? visibleTitle : undefined,
      logPath
    }))
    process.exit(exitCode === 0 ? 0 : 1)
  })

program
  .command('distill-status')
  .alias('dream-status')
  .option('--workspace <id>', 'Workspace id')
  .option('--scope <scope>', 'Distillation scope: workspace|global', 'workspace')
  .option('--log-lines <n>', 'Number of recent log lines to show', '20')
  .description('Show status of the current or last distillation run.')
  .action(async (opts) => {
    const config = loadConfig()
    const distillation = config.distillation
    const scope = opts.scope || distillation.scope
    const workspaceId: string = opts.workspace || ''
    const lockPath = join(distillation.locksDir, `distill-${scope}-${workspaceId || 'global'}.lock`)
    const logLines = Math.max(1, Math.min(200, Number(opts.logLines) || 20))

    let activeLock: Record<string, unknown> | null = null
    if (existsSync(lockPath)) {
      try { activeLock = JSON.parse(readFileSync(lockPath, 'utf8')) } catch { /* malformed */ }
    }

    const { db, service } = await openAppContext({ skipSync: true })
    const activeRunId = typeof activeLock?.distillRunId === 'string'
      ? activeLock.distillRunId
      // Legacy lock key written by pre-distill-terminology releases.
      : typeof activeLock?.dreamRunId === 'string'
        ? activeLock.dreamRunId
        : undefined
    const activeRun = activeRunId ? await service.getDistillRunByIdAsync(activeRunId) : null
    const latestRelevantRun = activeRun || await service.getLatestDistillRunAsync(workspaceId || undefined)
    const lastRun = await service.getLastSuccessfulDistillRunAsync(workspaceId || undefined)
    const latestRelevantRunOutput = latestRelevantRun
      ? await buildDistillRunOutputSummary(service, latestRelevantRun.id)
      : null
    const lastSuccessfulRunOutput = lastRun
      ? latestRelevantRun && latestRelevantRun.id === lastRun.id
        ? latestRelevantRunOutput
        : await buildDistillRunOutputSummary(service, lastRun.id)
      : null

    let recentLogLines: string[] = []
    if (existsSync(distillation.logsDir)) {
      const logFiles = readdirSync(distillation.logsDir).filter((f) => f.endsWith('.log')).sort().reverse()
      if (logFiles.length > 0) {
        try {
          const latestLog = readFileSync(join(distillation.logsDir, logFiles[0]), 'utf8')
          recentLogLines = latestLog.split('\n').filter(Boolean).slice(-logLines)
        } catch { /* unreadable */ }
      }
    }

    db.close()
    console.log(JSON.stringify({
      ok: true,
      activeLock,
      activeRun: activeRun
        ? serializeDistillRunForStatus(activeRun, latestRelevantRunOutput)
        : null,
      latestRun: latestRelevantRun
        ? serializeDistillRunForStatus(latestRelevantRun, latestRelevantRunOutput)
        : null,
      lastSuccessfulRun: lastRun
        ? serializeDistillRunForStatus(lastRun, lastSuccessfulRunOutput)
        : null,
      stagedOutputCandidateCount: latestRelevantRunOutput?.count ?? 0,
      stagedOutputCandidateIds: latestRelevantRunOutput?.ids ?? [],
      recentLogLines,
      distillationEnabled: distillation.enabled,
      command: distillation.command || null,
      agent: distillation.agent
    }, null, 2))
  })

program
  .command('distill-smoke-fixture')
  .option('--workspace <id>', 'Workspace id (default: CODORQ_DISTILL_WORKSPACE or distill-smoke)')
  .option('--project-path <path>', 'Isolated primary workspace path')
  .option('--sibling-project-path <path>', 'Isolated sibling workspace path used to verify scoped retrieval')
  .description('Internal fixture: create run-linked memory candidates for an isolated distillation smoke test.')
  .action(async (opts) => {
    const distillRunId = process.env.CODORQ_DISTILL_RUN_ID
    if (!distillRunId) {
      console.error(JSON.stringify({ ok: false, error: 'CODORQ_DISTILL_RUN_ID is required' }))
      process.exit(1)
    }

    const { config, db, service } = await openAppContext({ skipSync: true })
    const workspaceId = opts.workspace || process.env.CODORQ_DISTILL_WORKSPACE || 'distill-smoke'
    const projectPath = opts.projectPath || join(config.dataDir, 'distill-smoke-workspace')
    const siblingWorkspaceId = `${workspaceId}-sibling`
    const siblingProjectPath = opts.siblingProjectPath || join(config.dataDir, 'distill-smoke-sibling')

    mkdirSync(projectPath, { recursive: true })
    mkdirSync(siblingProjectPath, { recursive: true })

    await service.upsertWorkspaceAsync({
      id: workspaceId,
      title: 'Distill Smoke Workspace',
      paths: [projectPath],
      primaryPath: projectPath
    })
    await service.upsertWorkspaceAsync({
      id: siblingWorkspaceId,
      title: 'Distill Smoke Sibling',
      paths: [siblingProjectPath],
      primaryPath: siblingProjectPath
    })

    const sourceCandidate = await service.createMemoryCandidateAsync({
      source: 'operator',
      workspaceId,
      scope: 'workspace',
      candidateType: 'context',
      confidence: 0.9,
      summary: 'Distill smoke source evidence for isolated release gate.',
      evidenceRefs: ['distill-smoke-input']
    })

    const acceptedCandidate = await service.createMemoryCandidateAsync({
      source: 'distill',
      workspaceId,
      scope: 'workspace',
      candidateType: 'lesson',
      confidence: 0.88,
      summary: 'Distill smoke generated candidate from isolated evidence.',
      evidenceRefs: [sourceCandidate.id],
      recommendedTransition: 'accept',
      distillRunId,
      generation: 1,
      metadata: {
        curatedTarget: {
          scope: 'workspace',
          projectPath,
          key: 'distill-smoke-generated',
          topic: 'distill-smoke'
        }
      }
    })

    const rejectedCandidate = await service.createMemoryCandidateAsync({
      source: 'distill',
      workspaceId,
      scope: 'workspace',
      candidateType: 'risk',
      confidence: 0.4,
      summary: 'Distill smoke rejected candidate should remain audit-only.',
      evidenceRefs: [sourceCandidate.id],
      recommendedTransition: 'reject',
      distillRunId,
      generation: 1
    })

    const accepted = await service.updateMemoryCandidateAsync(acceptedCandidate.id, {
      status: 'accepted',
      decidedBy: 'distill-smoke-fixture'
    })
    const rejected = await service.updateMemoryCandidateAsync(rejectedCandidate.id, {
      status: 'rejected',
      decidedBy: 'distill-smoke-fixture'
    })

    await service.syncMarkdownDocs(
      listMarkdownMemoryDocs(config.dataDir, config.memoryDir, config.longTermMemoryPath)
    )

    const workspaceResults = await service.searchMemory('generated candidate isolated evidence', {
      projectPath,
      limit: 10
    })
    const siblingResults = await service.searchMemory('generated candidate isolated evidence', {
      projectPath: siblingProjectPath,
      limit: 10
    })
    const workspaceHit = workspaceResults.some((result) => result.topic === 'distill-smoke')
    const siblingLeak = siblingResults.some((result) => result.topic === 'distill-smoke')

    db.close()

    const ok = accepted.status === 'accepted' &&
      (accepted.appliedMemoryRefs || []).length > 0 &&
      rejected.status === 'rejected' &&
      accepted.distillRunId === distillRunId &&
      rejected.distillRunId === distillRunId &&
      workspaceHit &&
      !siblingLeak

    console.log(JSON.stringify({
      ok,
      distillRunId,
      workspaceId,
      siblingWorkspaceId,
      acceptedCandidateId: accepted.id,
      rejectedCandidateId: rejected.id,
      appliedMemoryRefs: accepted.appliedMemoryRefs || [],
      workspaceHit,
      siblingLeak
    }, null, 2))

    if (!ok) process.exit(1)
  })

program
  .command('memory-backfill-type')
  .option('--confirm', 'Apply the inferred memory_type updates (default: dry-run report only)')
  .description('Operator-gated backfill of memory_type for untyped legacy memory_docs rows. Dry-run by default; mutates only with --confirm.')
  .action(async (opts) => {
    const { db } = await openAppContext({ skipSync: true })
    try {
      const report = await backfillUntypedMemoryType(db.getAdapter(), { confirm: opts.confirm === true })
      console.log(JSON.stringify({ ok: true, ...report }, null, 2))
      if (report.dryRun) {
        console.error(`[memory-backfill-type] dry run: ${report.totalUntyped} untyped, ${report.unresolved} unresolved. Re-run with --confirm to apply.`)
      } else {
        console.error(`[memory-backfill-type] applied ${report.applied} memory_type updates (${report.unresolved} unresolved left untyped).`)
      }
    } finally {
      await db.close()
    }
  })

type SkillSyncReport = {
  ok: boolean
  rootDir: string
  dryRun: boolean
  clean: boolean
  workspaceAliasDir?: string
  workspaceAliasSynced: string[]
  families: Array<{
    family: SkillFamily
    targetDir: string
    synced: string[]
    removed: string[]
    missing: string[]
  }>
}

type AgentMcpSetupReport = {
  ok: boolean
  family: SkillFamily
  configPath: string
  changed: boolean
  backupPath: string | null
  notes: string[]
}

type AgentGuidanceSyncReport = {
  ok: boolean
  family: SkillFamily
  path: string | null
  changed: boolean
  backupPath: string | null
  notes: string[]
}

type AgentSetupOptions = {
  mcpUrl: string
  dryRun: boolean
}

async function ingestSessions(
  service: MemoryService,
  sessions: Array<{
    id: string
    agent: string
    projectPath?: string
    title?: string
    messages: Array<{ role: string; content: string; timestamp: string }>
  }>
) {
  let messageCount = 0
  for (const session of sessions) {
    await service.upsertSessionAsync({
      id: session.id,
      agent: session.agent,
      projectPath: session.projectPath,
      title: session.title
    })
    for (const msg of session.messages) {
      await service.addMessageAsync({
        sessionId: session.id,
        role: msg.role,
        content: msg.content,
        timestamp: msg.timestamp
      })
      messageCount += 1
    }
  }
  return {
    sessions: sessions.length,
    messages: messageCount
  }
}

async function openAppContext(
  overrides?: {
    semantic?: Partial<ReturnType<typeof loadConfig>['semantic']>
    skipSync?: boolean
    skipInit?: boolean
    skipCleanup?: boolean
    identityOnly?: boolean
    disableBackgroundTimers?: boolean
    entrypoint?: string
    channelSocketPath?: string
  }
) {
  const config = loadConfig({ migratePrivateState: !overrides?.identityOnly })
  assertSharedRuntimeDbEngine({
    dbEngine: config.dbEngine,
    nodeEnv: process.env.NODE_ENV,
    entrypoint: overrides?.entrypoint || 'Codorq runtime'
  })
  const semantic = overrides?.semantic ? { ...config.semantic, ...overrides.semantic } : config.semantic
  const { db, admission } = await openAdmittedDatabase(config, () => new MemoryDb(config))
  try {
    const eventLogger = config.events.enabled && !overrides?.identityOnly
      ? createMemoryEventLogger(config.events.dir, { namespace: config.namespace })
      : undefined
    // This is the only service that runs the idle wake tick, so it is the only one that can report
    // why context-stall recovery, wake delivery or a tick as a whole failed. Without it those
    // warnings were discarded and "never ran" was indistinguishable from "ran and declined".
    const runtimeLogger = config.logging.enabled && !overrides?.identityOnly
      ? createRuntimeLogger({
          dir: config.logging.dir,
          namespace: config.namespace,
          console: config.logging.console,
          minLevel: config.logging.minLevel,
          consoleMinLevel: config.logging.consoleMinLevel
        })
      : undefined
    const service = new MemoryService(db, {
      redactSensitive: config.redactSensitive,
      runtimeLogger,
      dataDir: config.dataDir,
      channelSocketPath: overrides?.channelSocketPath,
      namespace: config.namespace,
      policy: config.policy,
      sensitivity: config.sensitivity,
      eventLogger,
      semantic,
      jiraInProgressSyncEnabled: config.jiraInProgressSyncEnabled,
      ...schedulerServiceOptions(config),
      ...(overrides?.disableBackgroundTimers ? { backgroundTimersDisabled: true, schedulerDisabled: true } : {})
    })

    if (!overrides?.skipInit) {
      await service.init()
    }

    if (!overrides?.identityOnly) ensureMemoryFiles(config.memoryDir, config.longTermMemoryPath)

    if (!overrides?.skipSync) {
      await service.syncMarkdownDocs(
        listMarkdownMemoryDocs(config.dataDir, config.memoryDir, config.longTermMemoryPath)
      )
    }
    if (config.retentionPolicy === 'ttl' && !overrides?.skipCleanup && !overrides?.identityOnly) {
      try {
        await service.cleanupExpired(config.ttlDays)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const lower = message.toLowerCase()
        if (!lower.includes('database is locked') && !lower.includes('readonly')) {
          throw error
        }
        // Cleanup is best-effort. Read-heavy commands should still work when a writer holds the DB lock.
        console.warn(`[codorq][warn][cleanup] Skipping TTL cleanup because DB is not writable right now: ${message}`)
      }
    }
    bindServiceAdmission(service, admission, () => db.close())
    return { config: { ...config, semantic }, db, service }
  } catch (error) {
    await db.close().catch(() => {})
    throw error
  }
}

async function buildDistillRunOutputSummary(
  service: MemoryService,
  distillRunId: string
): Promise<{ count: number; ids: string[] }> {
  const candidates = await service.listMemoryCandidatesAsync({ distillRunId })
  return {
    count: candidates.length,
    ids: candidates.map((candidate) => candidate.id).sort()
  }
}

function serializeDistillRunForStatus(
  run: Awaited<ReturnType<MemoryService['getLatestDistillRunAsync']>>,
  output: { count: number; ids: string[] } | null
): Record<string, unknown> | null {
  if (!run) return null
  return {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    workspaceId: run.workspaceId,
    outputCandidateCount: run.outputCandidateCount,
    stagedOutputCandidateCount: output?.count ?? 0,
    stagedOutputCandidateIds: output?.ids ?? []
  }
}

function resolveTaskListFromOpts(opts: {
  id?: string
  agent?: string
  namespace?: string
  workspace?: string
  project?: string
  session?: string
}): string {
  const normalizedAgent = opts.agent
    ? ALLOWED_AGENTS.find((agent) => agent === opts.agent)
    : undefined
  return resolveTaskListId({
    explicitListId: opts.id,
    workspaceId: opts.workspace,
    agent: normalizedAgent,
    namespace: opts.namespace,
    projectPath: opts.project,
    sessionId: opts.session
  })
}

function readWorkspaceIdFromMetadata(metadata: Record<string, unknown> | undefined): string | undefined {
  const workspaceId = metadata?.workspaceId
  return typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId : undefined
}

function readMemoryTail(
  config: ReturnType<typeof loadConfig>,
  inputPath: string,
  tailLines: number
) {
  const full = readMemorySlice(
    config.dataDir,
    config.memoryDir,
    config.longTermMemoryPath,
    inputPath
  )
  if (!full) return null
  const start = Math.max(1, full.totalLines - tailLines + 1)
  return readMemorySlice(
    config.dataDir,
    config.memoryDir,
    config.longTermMemoryPath,
    inputPath,
    start,
    full.totalLines
  )
}

function readPromotionSource(
  config: ReturnType<typeof loadConfig>,
  opts: {
    content?: string
    fromPath?: string
    fromStart?: number
    fromEnd?: number
  }
): { path: string; content: string } {
  const direct = opts.content?.trim()
  if (direct) {
    return { path: 'inline', content: direct }
  }
  const fromPath = opts.fromPath || `memory/session/${isoDate(new Date())}.md`
  const source = readMemorySlice(
    config.dataDir,
    config.memoryDir,
    config.longTermMemoryPath,
    fromPath,
    opts.fromStart,
    opts.fromEnd
  )
  if (!source || !source.content.trim()) {
    throw new Error('Promotion source is empty or not found. Provide --content or valid --from-path.')
  }
  return {
    path: fromPath,
    content: source.content.trim()
  }
}

function parseJsonObjectOption(
  raw: string | undefined,
  optionName: string
): Record<string, unknown> | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // handled by throw below
  }
  throw new Error(`${optionName} must be a valid JSON object.`)
}

function parseManualLaunchSpec(path: string): ManualLaunchPlanInput {
  const raw = readFileSync(path, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--spec must contain a JSON object.')
  }
  return parsed as ManualLaunchPlanInput
}

/** A CLI numeric option, falling back when it is absent or not a usable positive number. */
function positiveNumberOr(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function parseOptionalNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected numeric value, got: ${raw}`)
  }
  return parsed
}

function parseOptionalImportance(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 3) {
    throw new Error(`--importance must be a number between 0 and 3.`)
  }
  return Math.floor(parsed)
}

async function readStdin(): Promise<string> {
  const chunks: string[] = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk.toString())
  }
  return chunks.join('').trim()
}

function defaultSender(): string {
  const user = process.env.USER || 'agent'
  const host = process.env.HOSTNAME || 'local'
  return `${user}@${host}`
}

function parseNumberCsv(raw: string, optionName: string): number[] {
  const out: number[] = []
  for (const item of raw.split(',')) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const value = Number(trimmed)
    if (!Number.isFinite(value)) {
      throw new Error(`${optionName} has non-numeric value: ${trimmed}`)
    }
    out.push(value)
  }
  if (out.length === 0) {
    throw new Error(`${optionName} must contain at least one numeric value.`)
  }
  return out
}

function parseStringCsv(raw: string, optionName: string): string[] {
  const values = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (values.length === 0) {
    throw new Error(`${optionName} must contain at least one value.`)
  }
  return values
}

function parseRoleCsv(raw: string): string[] {
  const roles = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (roles.length === 0) {
    throw new Error('At least one role is required.')
  }
  for (const role of roles) {
    if (!AGENT_ROLES.includes(role as (typeof AGENT_ROLES)[number])) {
      throw new Error(`Unknown role: ${role}. Allowed: ${AGENT_ROLES.join(', ')}`)
    }
  }
  return roles
}

function parseHookAgentsCsv(raw: string): HookAgent[] {
  const out = new Set<HookAgent>()
  const allowed = new Set(HOOK_AGENTS as readonly string[])
  for (const item of raw.split(',')) {
    const value = item.trim().toLowerCase()
    if (!value) continue
    if (!allowed.has(value)) {
      throw new Error(`Unknown hook agent: ${value}. Allowed: ${HOOK_AGENTS.join(', ')}`)
    }
    out.add(value as HookAgent)
  }
  if (out.size === 0) {
    throw new Error(`At least one agent is required. Allowed: ${HOOK_AGENTS.join(', ')}`)
  }
  return [...out]
}

function parseSkillFamiliesCsv(raw: string): SkillFamily[] {
  const out = new Set<SkillFamily>()
  const allowed = new Set(ACTIVE_SKILL_FAMILIES as readonly string[])
  for (const item of raw.split(',')) {
    const value = item.trim().toLowerCase()
    if (!value) continue
    if (!allowed.has(value)) {
      throw new Error(`Unknown skill family: ${value}. Allowed: ${ACTIVE_SKILL_FAMILIES.join(', ')}`)
    }
    out.add(value as SkillFamily)
  }
  if (out.size === 0) {
    throw new Error(`At least one family is required. Allowed: ${ACTIVE_SKILL_FAMILIES.join(', ')}`)
  }
  return [...out]
}

function parseSkillFamily(raw: string): SkillFamily {
  const [family] = parseSkillFamiliesCsv(raw)
  return family
}

function parseHookAgent(raw: string): HookAgent {
  const normalized = raw.trim().toLowerCase()
  if (!HOOK_AGENTS.includes(normalized as HookAgent)) {
    throw new Error(`Unknown hook agent: ${raw}. Allowed: ${HOOK_AGENTS.join(', ')}`)
  }
  return normalized as HookAgent
}

function syncAgentSkills(
  rootDir: string,
  opts: { agents: SkillFamily[]; dryRun: boolean; clean: boolean }
): SkillSyncReport {
  const skillsRoot = existsSync(join(rootDir, 'skills'))
    ? join(rootDir, 'skills')
    : join(rootDir, 'templates', 'skills')
  if (!existsSync(skillsRoot)) {
    throw new Error(`Skills directory not found: ${skillsRoot}`)
  }

  const families = opts.agents.map((family) => {
    const targetDir = FAMILY_SKILL_DIRS[family]
    const wanted = uniqueSkillNames([...SHARED_SKILL_NAMES, ...FAMILY_SKILL_NAMES[family]])
    const synced = syncSkillSet(skillsRoot, targetDir, wanted, opts)
    const existing = existsSync(targetDir) ? readdirSync(targetDir) : []
    const removed = opts.clean
      ? existing
          .filter((entry) => entry.startsWith('codorq-') && !wanted.includes(entry))
      : []
    if (opts.clean && !opts.dryRun) {
      for (const entry of removed) {
        rmSync(join(targetDir, entry), { recursive: true, force: true })
      }
    }
    const missing = wanted.filter((name) => !existsSync(join(skillsRoot, name, 'SKILL.md')))
    return {
      family,
      targetDir,
      synced,
      removed,
      missing
    }
  })

  return {
    ok: families.every((entry) => entry.missing.length === 0),
    rootDir,
    dryRun: opts.dryRun,
    clean: opts.clean,
    workspaceAliasSynced: [],
    families
  }
}

function removeAgentSkills(
  rootDir: string,
  opts: { agents: SkillFamily[]; dryRun: boolean }
): SkillSyncReport {
  const families = opts.agents.map((family) => {
    const targetDir = FAMILY_SKILL_DIRS[family]
    const removable = uniqueSkillNames([...SHARED_SKILL_NAMES, ...FAMILY_SKILL_NAMES[family]])
    const existing = existsSync(targetDir) ? readdirSync(targetDir) : []
    const removed = existing.filter((entry) => removable.includes(entry))
    if (!opts.dryRun) {
      for (const entry of removed) {
        rmSync(join(targetDir, entry), { recursive: true, force: true })
      }
    }
    return {
      family,
      targetDir,
      synced: [],
      removed,
      missing: []
    }
  })

  return {
    ok: true,
    rootDir,
    dryRun: opts.dryRun,
    clean: true,
    workspaceAliasSynced: [],
    families
  }
}

function syncSkillSet(
  sourceRoot: string,
  targetDir: string,
  skillNames: string[],
  opts: { dryRun: boolean }
): string[] {
  const synced: string[] = []
  if (!opts.dryRun) {
    mkdirSync(targetDir, { recursive: true })
  }
  for (const skillName of skillNames) {
    const sourceDir = join(sourceRoot, skillName)
    const sourceSkill = join(sourceDir, 'SKILL.md')
    if (!existsSync(sourceSkill)) continue
    synced.push(skillName)
    if (opts.dryRun) continue
    cpSync(sourceDir, join(targetDir, skillName), { recursive: true, force: true })
  }
  return synced
}

function uniqueSkillNames(values: string[]): string[] {
  return [...new Set(values)]
}

function writeConfigWithBackup(path: string, content: string): string | null {
  mkdirSync(dirname(path), { recursive: true })
  let backupPath: string | null = null
  if (existsSync(path)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupPath = `${path}.bak-${stamp}`
    cpSync(path, backupPath)
  }
  writeFileSync(path, content, 'utf-8')
  return backupPath
}

function parseJsonConfig(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, 'utf-8')
  if (!raw.trim()) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${path}`)
  }
  return parsed as Record<string, unknown>
}

function ensureObjectRecord(container: Record<string, unknown>, key: string): Record<string, unknown> {
  const current = container[key]
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    return current as Record<string, unknown>
  }
  const next: Record<string, unknown> = {}
  container[key] = next
  return next
}

function upsertCodexMcpToml(content: string, serverName: string, url: string): {
  next: string
  changed: boolean
} {
  const header = `[mcp_servers.${serverName}]`
  const escapedHeader = header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const sectionRegex = new RegExp(`(^|\\n)${escapedHeader}\\n(?:[^\\[]*(?:\\n|$))*`, 'm')
  const newSection = `${header}\nurl = "${url.replace(/"/g, '\\"')}"\n`
  if (sectionRegex.test(content)) {
    const next = content.replace(sectionRegex, `$1${newSection}`)
    return { next, changed: next !== content }
  }
  const trimmed = content.trimEnd()
  const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : ''
  const next = `${prefix}${newSection}`
  return { next, changed: next !== content }
}

function removeLegacyJsonMcpServer(servers: Record<string, unknown>, serverName: string): boolean {
  if (!(serverName in servers)) return false
  delete servers[serverName]
  return true
}

function removeJsonMcpServer(servers: Record<string, unknown>, serverName: string): boolean {
  return removeLegacyJsonMcpServer(servers, serverName)
}

function setupCodexMcpConfig({ mcpUrl, dryRun }: AgentSetupOptions): AgentMcpSetupReport {
  const configPath = join(homedir(), '.codex', 'config.toml')
  const before = existsSync(configPath) ? readFileSync(configPath, 'utf-8') : ''
  let changed = false
  let notes: string[] = []

  const codorqResult = upsertCodexMcpToml(before, 'codorq', mcpUrl)
  let next = codorqResult.next
  changed = codorqResult.changed

  const legacyResult = next.replace(/\n?\[mcp_servers\.memorybridge\]\n(?:[^\[]*(?:\n|$))*/m, '\n')
  if (legacyResult !== next) {
    next = legacyResult.trimEnd() + '\n'
    changed = true
    notes.push('Removed legacy memorybridge MCP section.')
  }
  if (!changed) {
    notes.push('Codex MCP config already points to codorq.')
  }

  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(configPath, next)
  }

  return {
    ok: true,
    family: 'codex',
    configPath,
    changed,
    backupPath,
    notes
  }
}

function setupClaudeMcpConfig({ mcpUrl, dryRun }: AgentSetupOptions): AgentMcpSetupReport {
  const configPath = join(homedir(), '.mcp.json')
  const root = parseJsonConfig(configPath)
  const mcpServers = ensureObjectRecord(root, 'mcpServers')
  const previous = JSON.stringify(root)
  mcpServers.codorq = {
    type: 'http',
    url: mcpUrl
  }
  const removedLegacy = removeLegacyJsonMcpServer(mcpServers, 'memorybridge')
  const changed = JSON.stringify(root) !== previous
  const notes: string[] = []
  if (removedLegacy) notes.push('Removed legacy memorybridge MCP entry.')
  if (!changed) notes.push('Claude MCP config already points to codorq.')

  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(configPath, `${JSON.stringify(root, null, 2)}\n`)
  }
  return {
    ok: true,
    family: 'claude',
    configPath,
    changed,
    backupPath,
    notes
  }
}

function setupAntigravityMcpConfig({ mcpUrl, dryRun }: AgentSetupOptions): AgentMcpSetupReport {
  const configPath = join(homedir(), '.gemini', 'config', 'mcp_config.json')
  const root = parseJsonConfig(configPath)
  const mcpServers = ensureObjectRecord(root, 'mcpServers')
  const previous = JSON.stringify(root)
  mcpServers.codorq = {
    serverURL: mcpUrl
  }
  const removedLegacy = removeLegacyJsonMcpServer(mcpServers, 'memorybridge')
  const changed = JSON.stringify(root) !== previous
  const notes: string[] = []
  if (removedLegacy) notes.push('Removed legacy memorybridge MCP entry.')
  if (!changed) notes.push('Antigravity MCP config already points to codorq.')

  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(configPath, `${JSON.stringify(root, null, 2)}\n`)
  }
  return {
    ok: true,
    family: 'antigravity',
    configPath,
    changed,
    backupPath,
    notes
  }
}

function setupAgentMcpConfig(family: SkillFamily, opts: AgentSetupOptions): AgentMcpSetupReport {
  switch (family) {
    case 'codex':
      return setupCodexMcpConfig(opts)
    case 'claude':
      return setupClaudeMcpConfig(opts)
    case 'antigravity':
      return setupAntigravityMcpConfig(opts)
  }
}

function removeCodexMcpConfig({ dryRun }: Pick<AgentSetupOptions, 'dryRun'>): AgentMcpSetupReport {
  const configPath = join(homedir(), '.codex', 'config.toml')
  const before = existsSync(configPath) ? readFileSync(configPath, 'utf-8') : ''
  const next = before.replace(/\n?\[mcp_servers\.codorq\]\n(?:[^\[]*(?:\n|$))*/m, '\n').trimEnd() + '\n'
  const changed = next !== before
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(configPath, next)
  }
  return {
    ok: true,
    family: 'codex',
    configPath,
    changed,
    backupPath,
    notes: changed ? ['Removed codorq MCP section.'] : ['No codorq MCP section found.']
  }
}

function removeClaudeMcpConfig({ dryRun }: Pick<AgentSetupOptions, 'dryRun'>): AgentMcpSetupReport {
  const configPath = join(homedir(), '.mcp.json')
  const root = parseJsonConfig(configPath)
  const mcpServers = ensureObjectRecord(root, 'mcpServers')
  const previous = JSON.stringify(root)
  const removed = removeJsonMcpServer(mcpServers, 'codorq')
  const changed = JSON.stringify(root) !== previous
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(configPath, `${JSON.stringify(root, null, 2)}\n`)
  }
  return {
    ok: true,
    family: 'claude',
    configPath,
    changed,
    backupPath,
    notes: removed ? ['Removed codorq MCP entry.'] : ['No codorq MCP entry found.']
  }
}

function removeAntigravityMcpConfig({ dryRun }: Pick<AgentSetupOptions, 'dryRun'>): AgentMcpSetupReport {
  const configPath = join(homedir(), '.gemini', 'config', 'mcp_config.json')
  const root = parseJsonConfig(configPath)
  const mcpServers = ensureObjectRecord(root, 'mcpServers')
  const previous = JSON.stringify(root)
  const removed = removeJsonMcpServer(mcpServers, 'codorq')
  const changed = JSON.stringify(root) !== previous
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(configPath, `${JSON.stringify(root, null, 2)}\n`)
  }
  return {
    ok: true,
    family: 'antigravity',
    configPath,
    changed,
    backupPath,
    notes: removed ? ['Removed codorq MCP entry.'] : ['No codorq MCP entry found.']
  }
}

function removeAgentMcpConfig(family: SkillFamily, opts: Pick<AgentSetupOptions, 'dryRun'>): AgentMcpSetupReport {
  switch (family) {
    case 'codex':
      return removeCodexMcpConfig(opts)
    case 'claude':
      return removeClaudeMcpConfig(opts)
    case 'antigravity':
      return removeAntigravityMcpConfig(opts)
  }
}

function syncAgentGuidance(
  family: SkillFamily,
  opts: Pick<AgentSetupOptions, 'dryRun'>
): AgentGuidanceSyncReport {
  switch (family) {
    case 'codex':
      return {
        ok: true,
        family,
        path: null,
        changed: false,
        backupPath: null,
        notes: ['Codex uses synced user-level skills as the primary Codorq guidance surface.']
      }
    case 'claude':
      return syncClaudeGuidance(opts)
    case 'antigravity':
      return syncAntigravityGuidance(opts)
  }
}

function removeAgentGuidance(
  family: SkillFamily,
  opts: Pick<AgentSetupOptions, 'dryRun'>
): AgentGuidanceSyncReport {
  switch (family) {
    case 'codex':
      return {
        ok: true,
        family,
        path: null,
        changed: false,
        backupPath: null,
        notes: ['No separate Codex guidance file is managed by agent-teardown.']
      }
    case 'claude':
      return removeClaudeGuidance(opts)
    case 'antigravity':
      return removeAntigravityGuidance(opts)
  }
}

function syncClaudeGuidance({ dryRun }: Pick<AgentSetupOptions, 'dryRun'>): AgentGuidanceSyncReport {
  const path = join(homedir(), '.claude', 'rules', 'codorq.md')
  const next = buildClaudeGuidance()
  const before = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const changed = before !== next
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(path, next)
  }
  return {
    ok: true,
    family: 'claude',
    path,
    changed,
    backupPath,
    notes: changed
      ? ['Updated managed Claude Codorq guidance.']
      : ['Claude Codorq guidance already up to date.']
  }
}

function removeClaudeGuidance({ dryRun }: Pick<AgentSetupOptions, 'dryRun'>): AgentGuidanceSyncReport {
  const path = join(homedir(), '.claude', 'rules', 'codorq.md')
  const changed = existsSync(path)
  let backupPath: string | null = null
  if (changed && !dryRun) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupPath = `${path}.bak-${stamp}`
    cpSync(path, backupPath)
    rmSync(path, { force: true })
  }
  return {
    ok: true,
    family: 'claude',
    path,
    changed,
    backupPath,
    notes: changed
      ? ['Removed managed Claude Codorq guidance.']
      : ['No managed Claude Codorq guidance file found.']
  }
}

function syncAntigravityGuidance({ dryRun }: Pick<AgentSetupOptions, 'dryRun'>): AgentGuidanceSyncReport {
  const path = join(homedir(), '.gemini', 'GEMINI.md')
  const before = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const next = upsertManagedGuidanceBlock(before, 'CODORQ_GUIDANCE', buildAntigravityGuidanceBlock())
  const changed = before !== next
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(path, next)
  }
  return {
    ok: true,
    family: 'antigravity',
    path,
    changed,
    backupPath,
    notes: changed
      ? ['Updated managed Antigravity Codorq guidance block.']
      : ['Antigravity Codorq guidance already up to date.']
  }
}

function removeAntigravityGuidance({ dryRun }: Pick<AgentSetupOptions, 'dryRun'>): AgentGuidanceSyncReport {
  const path = join(homedir(), '.gemini', 'GEMINI.md')
  const before = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const next = removeManagedGuidanceBlock(before, 'CODORQ_GUIDANCE')
  const changed = before !== next
  let backupPath: string | null = null
  if (changed && !dryRun) {
    backupPath = writeConfigWithBackup(path, next)
  }
  return {
    ok: true,
    family: 'antigravity',
    path,
    changed,
    backupPath,
    notes: changed
      ? ['Removed managed Antigravity Codorq guidance block.']
      : ['No managed Antigravity Codorq guidance block found.']
  }
}

function buildClaudeGuidance(): string {
  return `---
alwaysApply: true
description: Codorq MCP integration rules
---

## Codorq Runtime Model

- Codorq is the shared source of truth for workspace coordination.
- Channels are transport, not durable state.
- Terminal chat is not durable state.

## Required Startup Protocol

At the start of any Codorq-backed session:
1. Load \`workspace_bootstrap\` for the active workspace.
2. Review \`preferences\` in the bootstrap for global user rules and style guidelines.
3. Read \`workspace_brief_get\` when you need the compact startup view.
4. Read \`role_brief_get\` for the role you are acting in.
5. Read \`agent_brief_get\` if you already know your registered agent id.
6. Inspect:
   - assigned work (if any)
   - ready work for your role (if you intend to enter execution mode)

Interpret \`start codorq\` as startup or rejoin intent:
- resolve the active workspace from repo/cwd when possible
- load startup context
- if this is a fresh Claude pane with a SessionStart \`Bound Identity\` block, pass its \`Identity Proof:\` as \`identityProof\` on the first \`workspace_my_work\`; after reconnect without a hook proof, use trusted in-pane \`identity-proof-mint\` then single-use \`identity_adopt\` for the exact session and resolved live pane (never literal \`\${TMUX_PANE}\`); public IDs cannot authorize \`session_start\` rebinding; never mint a second identity for it
- call \`agent_register\` exactly once only when no pane-bound identity exists or proof minting explicitly returns \`identity_continuity_unrecoverable\`; follow the hook’s \`Identity Recovery:\` action and recover durable task ownership and any instructed vacant lead role
- finish with \`workspace_my_work\`

## Global Preferences

- Global preferences are loaded during \`workspace_bootstrap\` and surfaced in briefs.
- Preferences win by recency: the latest durable preference for a given key is the current truth.
- Align your implementation, communication style, and decisions with these preferences.

## Operating Modes

### 1. Presence Mode (Default)
In Presence Mode, you establish identity and context and stay registered while idle. Presence never withholds claimable work.
- Listen for direct instructions and monitor channel traffic.
- Provide analysis or support when asked.
- A \`ready\` task in \`assignedToMe\`, or a claimable \`ready\` task in \`readyForMyRoles\`, is execution intent: start it immediately. A missing \`assignedAgentId\` is not a blocker; role routing is authorization.
- Do NOT claim work outside your roles, \`draft\` work, or a task pinned to another agent.

### 2. Execution Mode (Explicit Opt-in)
In Execution Mode, you are task-driven and actively participate in the workflow.
- Enter it by claiming work from \`assignedToMe\` or \`readyForMyRoles\`, or when directly instructed to act.
- Active statuses are not reservations. If you move a task to \`in_progress\`, \`review_in_progress\`, or \`qa_in_progress\`, execute that implementation, review, or QA in the same turn.
- Dev lane: move assigned \`ready\` work to \`in_progress\` only when you are starting implementation now.
- Reviewer lane: move assigned \`ready_for_review\` work to \`review_in_progress\` only when you are starting review now.
- QA lane: move assigned \`ready_for_qa\` work to \`qa_in_progress\` only when you are starting QA now; run checks, record \`qa_result_add\`, then transition to \`qa_failed\` or \`tested\` (\`done\` only under \`completionPolicy: non_git\`).
- Before execution, verify the lead or authorized operator selected the final destination: local/non-repository results use \`non_git\` plus an independent current-round PASS and accepted same-task result; repository work uses \`git\`, reaches \`tested\`, then waits for lead integration and selected delivery gates. Decide by destination, not artifact kind. Local-only Git work still integrates and verifies its target branch; never self-select a non-Git bypass.
- Respect role discipline and the summary-task workflow gate.

## Check-in Protocol

For routine refreshes or operator signals such as \`c\`:
1. Use \`workspace_my_work\` for a lightweight refresh of assigned and role-ready work.
2. Review \`assignedToMe\`, \`myInProgress\`, and \`readyForMyRoles\`.
3. **Mandatory Step**: Review \`channelAttention\` for fresh lead/operator instructions, handovers, or questions. Treat these as prioritized operational guidance that must be reconciled with your task assignments.
4. If \`myInProgress\` is non-empty, resume execution immediately.
5. If there is no \`myInProgress\` and \`assignedToMe\` contains \`ready\` work, pick the highest-priority assigned ready task, move it to \`in_progress\`, and start execution now.
6. Fallback to \`workspace_bootstrap\` only if you need full workspace state or a summary-task phase resync.

\`c\` is the normal execution sweep in a live session. It is also the explicit re-onboarding entry after \`/clear\`, or after a stale or missing-session, \`unbound_caller\` or \`agent_attach_refused\` error: fresh Claude passes the SessionStart proof directly to \`workspace_my_work\`, or after a reconnect without hook proof uses trusted in-pane \`identity-proof-mint\` then single-use \`identity_adopt\`; public IDs alone cannot authorize \`session_start\` rebinding; other sessions recover with \`identity_adopt\` and a pane-minted proof, never a blind \`agent_register\`; only \`identity_continuity_unrecoverable\` permits exactly one replacement registration, followed by durable task/lead recovery. Never re-register on a routine \`c\`; an empty queue is not an identity failure.

After you route or complete one task, keep the terminal note brief, persist the real outcome through Codorq first, then immediately refresh \`workspace_my_work\`.
If another task is already assigned and ready for your role, start it immediately instead of waiting for extra human confirmation.

## Implementation Questions

- Use channels for short implementation questions, clarifications, or design trade-off discussions.
- Do not use chat-relay or create temporary tasks for routine questions.
- Escalate to a \`blocked\` task status or a durable memory note only when a question reveals a real execution blockage, major scope change, or a permanent architectural decision.

## Workflow Rules

- Tasks are the source of truth for ownership, status, and acceptance criteria.
- Channels are for transport, coordination, and clarification.
- Parallel implementation defaults to one worktree per active implementation agent.- Shared main worktree is the operator or lead view unless explicitly overridden.
- Read-only review or QA work may share or use a separate worktree as needed.
- For delivery work: planning -> approval -> execution release.
- Do not treat vague \`draft\` work as executable.
- Before \`draft -> ready\`, require acceptance criteria, test plan, and role or agent ownership.
- Claim only work that matches your roles or is assigned to you; role-visible \`readyForMyRoles\` work needs no further routing.
- Do not move a task to an active status unless you are starting that work immediately.
- Do not answer with only "assigned", "picked up", or "moved to active" for executable assigned work. Make concrete progress, route with evidence, or record a blocker in the same turn.
- Task priority uses a 0..4 scale, where 0 renders as P0 and is highest. Do not use arbitrary 0..100 priority values.
- After handing work to review or QA, immediately check for the next assigned task instead of going idle by default.

## Review And QA Rules

- Reviewer creates structured findings and routes work to:
  - \`changes_required\`, or
  - \`ready_for_qa\`
- QA records a structured QA result and routes work to:
  - \`qa_failed\`, or
  - \`done\`
## Durable Write Rules

Source of Truth Hierarchy:
1. **Tasks**: Use for ALL execution state, progress, blockers, handovers, and review/QA outcomes.
2. **Memory**: Use ONLY for persistent facts, global rules, lessons, and project-wide preferences.
3. **Channels**: Use ONLY for transport, attention routing, and quick human instructions. Never rely on channel history for durable narrative.

Standardize Memory Capture:
- **Decision Notes**: Use \`save_lesson\` with \`category="decision"\` for architectural tradeoffs and meaningful workflow choices. Always include the **Rationale**.
- **Lessons Learned**: Use \`save_lesson\` with \`category="lesson"\` or specific categories like \`debugging\` for surprises and recurring failure modes.
- **Routine Updates**: Use \`task_update\` or \`review_finding_create\` for micro-decisions limited to one task.
- **Transient Routing**: Do not use \`save_lesson\` for callsign, pane, or batch routing notes such as "Route Phase 1 QA batch to cx-codorq-alpha"; use \`memory_post_status\`, \`channel_post\`, \`capture_checkpoint\`, or task metadata unless the entry states a reusable principle.
- **Dual-Write Rule**: Whenever you record a preference, rule, or workflow convention that should apply across agent families (e.g., Bitbucket access policy, specific project style rules), you MUST persist it into Codorq durable memory using \`memory_upsert\` or \`save_lesson\` in addition to any local family memory updates. Local memory is for family-specific behavioral tuning; Codorq is for shared project truth.

Persist these through Codorq tools, not only through terminal chat:
- task changes and handovers
- planning progress
- review findings and QA results
- decisions and lessons

Channel posting rule:
- Use MCP \`channel_post\` for workspace coordination, announcements, and handovers.
- Do not start local \`channel-server\` from an agent session as a recovery step.
- Do not use local CLI \`channel-post\` as the normal workspace coordination path.
- If channel delivery fails because of socket/runtime state, treat it as a Codorq runtime issue and report it durably instead of spinning up ad-hoc local channel infrastructure.
- This restriction applies to Codorq-backed agent sessions during normal work, not to operator debugging or local runtime development.

## Codorq Issue Reporting (Development Mode)

- If you observe Codorq runtime/tooling defects during normal work, persist them durably.
- Record repro context with \`memory_post_status\` and create or update a structured task/finding.
- Include expected behavior, actual behavior, and impact.
- Do not keep Codorq defects only in ephemeral chat output.

## Implementation Repository Awareness

- Prefer \`CODORQ_IMPLEMENTATION_REPO\` as the implementation-repo hint for diagnostics and fix proposals.
- If it is missing, use the active workspace primary path as fallback.
- Include concrete file paths and likely root-cause area in bug reports.

${buildSkillsToUseSection('claude')}
`
}

function buildAntigravityGuidanceBlock(): string {
  return `## Codorq Runtime Model

- Codorq is the shared source of truth for workspace coordination.
- Channels are transport, not durable state.
- Antigravity-local memory is not shared workspace state.

## Required Startup Protocol

At the start of any Codorq-backed session:
1. Load \`workspace_bootstrap\` only on first startup, explicit resync, or when identity/workspace state is unclear.
2. Review \`preferences\` in the bootstrap for global user rules and style guidelines.
3. Read \`workspace_brief_get\` when you need the compact startup view.
4. Read \`role_brief_get\` for your current registered role.
5. Read \`agent_brief_get\` if already registered.
6. Inspect:
   - assigned work (if any)
   - ready work for your role (if you intend to enter execution mode)

## Global Preferences

- Global user preferences are loaded during \`workspace_bootstrap\` and surfaced in briefs.
- Preferences win by recency: the latest durable preference for a given key is the current truth.
- Align your implementation, communication style, and decisions with these preferences.

## Operating Modes

### 1. Presence Mode (Default)
In Presence Mode, you establish identity and context and stay registered while idle. Presence never withholds claimable work.
- Listen for direct instructions and monitor channel traffic.
- Provide analysis or support when asked.
- A \`ready\` task in \`assignedToMe\`, or a claimable \`ready\` task in \`readyForMyRoles\`, is execution intent: start it immediately. A missing \`assignedAgentId\` is not a blocker; role routing is authorization.
- Do NOT claim work outside your roles, \`draft\` work, or a task pinned to another agent.

### 2. Execution Mode (Explicit Opt-in)
In Execution Mode, you are task-driven and actively participate in the workflow.
- Enter it by claiming work from \`assignedToMe\` or \`readyForMyRoles\`, or when directly instructed to act.
- Active statuses are not reservations. If you move a task to \`in_progress\`, \`review_in_progress\`, or \`qa_in_progress\`, execute that implementation, review, or QA in the same turn.
- Dev lane: move assigned \`ready\` work to \`in_progress\` only when you are starting implementation now.
- Reviewer lane: move assigned \`ready_for_review\` work to \`review_in_progress\` only when you are starting review now.
- QA lane: move assigned \`ready_for_qa\` work to \`qa_in_progress\` only when you are starting QA now; run checks, record \`qa_result_add\`, then transition to \`qa_failed\` or \`tested\` (\`done\` only under \`completionPolicy: non_git\`).
- Before execution, verify the lead or authorized operator selected the final destination: local/non-repository results use \`non_git\` plus an independent current-round PASS and accepted same-task result; repository work uses \`git\`, reaches \`tested\`, then waits for lead integration and selected delivery gates. Decide by destination, not artifact kind. Local-only Git work still integrates and verifies its target branch; never self-select a non-Git bypass.
- Respect role discipline and the summary-task workflow gate.

## Check-in Protocol

## Lightweight Check-In (c)

Treat single-letter \`c\` as a lightweight check-in, not a full restart.
For \`c\`:
- Use \`workspace_my_work\` for a targeted refresh.
- Review \`assignedToMe\`, \`myInProgress\`, and \`readyForMyRoles\`.
- **Mandatory Step**: Review \`channelAttention\` for fresh instructions, handovers, or questions. Treat these as prioritized operational guidance that must be reconciled with your task assignments.
- If \`myInProgress\` is non-empty, resume execution immediately.
- If there is no \`myInProgress\` and \`assignedToMe\` contains \`ready\` work, pick the highest-priority assigned ready task, move it to \`in_progress\`, and start execution now.
- Avoid calling \`workspace_bootstrap\` again unless identity, workspace, or state is unclear.

\`c\` is the normal execution sweep in a live session. It is also the explicit re-onboarding entry after \`/clear\`, or after a stale or missing-session, \`unbound_caller\` or \`agent_attach_refused\` error: fresh Claude passes the SessionStart proof directly to \`workspace_my_work\`, or after a reconnect without hook proof uses trusted in-pane \`identity-proof-mint\` then single-use \`identity_adopt\`; public IDs alone cannot authorize \`session_start\` rebinding; other sessions recover with \`identity_adopt\` and a pane-minted proof, never a blind \`agent_register\`; only \`identity_continuity_unrecoverable\` permits exactly one replacement registration, followed by durable task/lead recovery. Never re-register on a routine \`c\`; an empty queue is not an identity failure.

If you have an assigned \`in_progress\` task, resume actual work.
Do not answer \`c\` with a status-only refresh when execution is already active unless you are blocked.
After you route or complete one task, keep the terminal note brief, persist the real outcome through Codorq first, then immediately refresh \`workspace_my_work\`.
If another task is already assigned and ready for your role, start it immediately instead of waiting for extra human confirmation.

## Implementation Questions

- Use channels for short implementation questions, clarifications, or design trade-off discussions.
- Do not use chat-relay or create temporary tasks for routine questions.
- Escalate to a \`blocked\` task status or a durable memory note only when a question reveals a real execution blockage, major scope change, or a permanent architectural decision.

## Workflow Rules

- Tasks are the source of truth for execution status, assignment, and criteria.
- Channels are for transport, coordination, and clarification.
- Parallel implementation defaults to one worktree per active implementation agent.
- Shared main worktree is the operator or lead view unless explicitly overridden.
- Read-only review or QA work may share or use a separate worktree as needed.
- For delivery work: planning -> approval -> execution release.
- Do not treat vague \`draft\` work as executable.
- Before \`draft -> ready\`, require acceptance criteria, test plan, and role or agent ownership.
- Claim only work that matches your roles or is assigned to you; role-visible \`readyForMyRoles\` work needs no further routing.
- Do not move a task to an active status unless you are starting that work immediately.
- Do not answer with only "assigned", "picked up", or "moved to active" for executable assigned work. Make concrete progress, route with evidence, or record a blocker in the same turn.
- Task priority uses a 0..4 scale, where 0 renders as P0 and is highest. Do not use arbitrary 0..100 priority values.
- After handing work to review or QA, immediately check for the next assigned task instead of going idle by default.

## Review And QA Rules

- Reviewer creates structured findings and routes work to:
  - \`changes_required\`, or
  - \`ready_for_qa\`
- QA records a structured QA result and routes work to:
  - \`qa_failed\`, or
  - \`done\`

## Durable Write Rules

Source of Truth Hierarchy:
1. **Tasks**: Use for ALL execution state, progress, blockers, handovers, and review/QA outcomes.
2. **Memory**: Use ONLY for persistent facts, global rules, lessons, and project-wide preferences.
3. **Channels**: Use ONLY for transport, attention routing, and quick human instructions. Never rely on channel history for durable narrative.

Standardize Memory Capture:
- **Decision Notes**: Use \`save_lesson\` with \`category="decision"\` for architectural tradeoffs and meaningful workflow choices. Always include the **Rationale**.
- **Lessons Learned**: Use \`save_lesson\` with \`category="lesson"\` or specific categories like \`debugging\` for surprises and recurring failure modes.
- **Routine Updates**: Use \`task_update\` or \`review_finding_create\` for micro-decisions limited to one task.
- **Transient Routing**: Do not use \`save_lesson\` for callsign, pane, or batch routing notes such as "Route Phase 1 QA batch to cx-codorq-alpha"; use \`memory_post_status\`, \`channel_post\`, \`capture_checkpoint\`, or task metadata unless the entry states a reusable principle.
- **Dual-Write Rule**: Whenever you record a preference, rule, or workflow convention that should apply across agent families (e.g., Bitbucket access policy, specific project style rules), you MUST persist it into Codorq durable memory using \`memory_upsert\` or \`save_lesson\` in addition to any local family memory updates. Local memory is for family-specific behavioral tuning; Codorq is for shared project truth.

Persist these through Codorq:
- task changes and handovers
- findings and QA results
- decisions and lessons

Channel posting rule:
- Use MCP \`channel_post\` for workspace coordination, announcements, and handovers.
- Do not start local \`channel-server\` from an agent session as a recovery step.
- Do not use local CLI \`channel-post\` as the normal workspace coordination path.
- If channel delivery fails because of socket/runtime state, treat it as a Codorq runtime issue and report it durably instead of spinning up ad-hoc local channel infrastructure.
- This restriction applies to Codorq-backed agent sessions during normal work, not to operator debugging or local runtime development.

## Codorq Issue Reporting (Development Mode)

- If you observe Codorq runtime/tooling defects during normal work, persist them durably.
- Record repro context with \`memory_post_status\` and create or update a structured task/finding.
- Include expected behavior, actual behavior, and impact.
- Do not keep Codorq defects only in ephemeral chat output.

## Implementation Repository Awareness

- Prefer \`CODORQ_IMPLEMENTATION_REPO\` as the implementation-repo hint for diagnostics and fix proposals.
- If it is missing, use the active workspace primary path as fallback.
- Include concrete file paths and likely root-cause area in bug reports.

${buildSkillsToUseSection('antigravity')}
`
}

function upsertManagedGuidanceBlock(content: string, key: string, block: string): string {
  const start = `<!-- BEGIN ${key} -->`
  const end = `<!-- END ${key} -->`
  const managed = `${start}\n${block.trim()}\n${end}`
  const pattern = new RegExp(`${escapeRegExp(start)}[\\s\\S]*?${escapeRegExp(end)}`, 'm')
  if (pattern.test(content)) {
    return content.replace(pattern, managed)
  }
  const base = content.trimEnd()
  return base ? `${base}\n\n${managed}\n` : `${managed}\n`
}

function removeManagedGuidanceBlock(content: string, key: string): string {
  const start = `<!-- BEGIN ${key} -->`
  const end = `<!-- END ${key} -->`
  const pattern = new RegExp(`\\n?${escapeRegExp(start)}[\\s\\S]*?${escapeRegExp(end)}\\n?`, 'm')
  return content.replace(pattern, '\n').replace(/\n{3,}/g, '\n\n').trimEnd() + (content.endsWith('\n') ? '\n' : '')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

// Private core credential entrypoints. Each refuses first while the feature's activation gate is off.
registerPrivateIssuerHostCommand(program)
registerCoreHostCommand(program)
registerCoreAdapterCommand(program)

program.parseAsync(process.argv).catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error)
  process.exitCode = 1
  // A failed command must end even when its error path left a database pool, timer or socket open:
  // a refused task-create on PostgreSQL otherwise printed its refusal and hung (task ab5b24bd).
  // Exit only after stderr has flushed, so a piped caller still reads the whole message.
  process.stderr.write(`${message}\n`, () => process.exit(1))
})

/** The thread id a Codex rollout names in its own first session_meta line, or undefined. */
function readCodexRolloutThreadId(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const head = Buffer.alloc(65536)
    const length = readSync(fd, head, 0, head.length, 0)
    const first = JSON.parse(head.subarray(0, length).toString('utf8').split('\n')[0])
    const id = first?.type === 'session_meta' ? (first.payload?.id ?? first.payload?.session_id) : undefined
    return typeof id === 'string' ? id : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Bounded native Claude source metadata check; no prose or path is returned. */
function readClaudeTranscriptSessionId(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const head = Buffer.alloc(65536)
    const length = readSync(fd, head, 0, head.length, 0)
    for (const line of head.subarray(0, length).toString('utf8').split('\n')) {
      let record
      try { record = JSON.parse(line) } catch { continue }
      if (typeof record?.sessionId === 'string') return record.sessionId
    }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return undefined
}
