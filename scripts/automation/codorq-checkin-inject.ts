#!/usr/bin/env -S npx tsx
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { MemoryDb } from '../../src/db/index.js'
import { MemoryService } from '../../src/core/service.js'
import { loadConfig } from '../../src/config.js'
import { sendKeysToTarget } from '../../src/terminal/tmux-orchestrator.js'
import {
  createInMemoryLastInjectionStore,
  getLatestTaskActivityAtForAgent,
  runCheckinInjection,
  type CheckinInjectionEvent
} from '../../src/terminal/checkin-injection-runner.js'
import type { CheckinInjectionBinding } from '../../src/terminal/checkin-injector.js'

interface CliArgs {
  workspaceId: string | null
  agentIds: string[]
  prompt: string
  mode: 'dry-run' | 'apply' | 'help'
  allowOverride: boolean
  bypassDisabledGuard: boolean
  eventsFile: string | null
}

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  const args: CliArgs = {
    workspaceId: null,
    agentIds: [],
    prompt: 'c',
    mode: 'dry-run',
    allowOverride: false,
    bypassDisabledGuard: false,
    eventsFile: null
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--workspace') { args.workspaceId = argv[++i] ?? null; continue }
    if (a === '--agents') {
      const next = argv[++i] ?? ''
      args.agentIds = next.split(',').map(s => s.trim()).filter(Boolean)
      continue
    }
    if (a === '--prompt') { args.prompt = argv[++i] ?? 'c'; continue }
    if (a === '--dry-run') { args.mode = 'dry-run'; continue }
    if (a === '--apply') { args.mode = 'apply'; continue }
    if (a === '--allow-override') { args.allowOverride = true; continue }
    if (a === '--i-know-this-is-experimental') { args.bypassDisabledGuard = true; continue }
    if (a === '--events-file') { args.eventsFile = argv[++i] ?? null; continue }
    if (a === '-h' || a === '--help') { args.mode = 'help'; continue }
    throw new Error(`unknown argument: ${a}`)
  }
  return args
}

function usage(): string {
  return [
    'Usage: codorq-checkin-inject --workspace <id> --agents <id1,id2,...> [--prompt "c"] [--dry-run | --apply] [--allow-override] [--events-file <path>]',
    '',
    'One-shot operator/lead trigger that sends a bounded check-in prompt to selected',
    'agent panes by resolving their terminal bindings, refusing missing/stale/ambiguous',
    'panes, rate-limiting duplicate ticks, and writing every decision to a durable',
    'sidecar JSON event log.',
    '',
    'Default mode is --dry-run: prints the plan with per-agent decisions but does not',
    'touch any pane. --apply additionally sends keys to ready panes.',
    '',
    'Feature is opt-in. --apply requires either:',
    '  CODORQ_CHECKIN_INJECTION_ENABLED=true in the environment, or',
    '  --i-know-this-is-experimental on the command line.',
    'Without one of those, --apply exits 5 without sending input.',
    '',
    'Event log:',
    '  Every run writes a JSON sidecar to ~/.codorq/checkin-injections/<workspaceId>/<timestamp>.json',
    '  containing the workspaceId, prompt, dryRun flag, plan summary, and one entry per agent',
    '  (decision, ok/skip reason, target, and injection result). Override with --events-file <path>.',
    '',
    'Flags:',
    '  --workspace <id>             Workspace id (required).',
    '  --agents <id1,id2,...>       Comma-separated agent ids (required).',
    '  --prompt <text>              Prompt to send. Defaults to "c".',
    '  --dry-run                    Default. Prints the plan with no side effects beyond the event log.',
    '  --apply                      Send keys to ready panes.',
    '  --allow-override             Bypass rate-limit + recent-activity gates.',
    '  --i-know-this-is-experimental  Bypass the opt-in environment guard for --apply.',
    '  --events-file <path>         Override the default sidecar event log path.',
    '',
    'Exit codes:',
    '  0 success (plan printed; --apply: all ready panes received input)',
    '  1 argument error',
    '  3 service / runtime error',
    '  4 partial failure during --apply (at least one sendKeys threw)',
    '  5 --apply refused because feature is disabled-by-default'
  ].join('\n')
}

function isEnabledByEnv(): boolean {
  const flag = (process.env.CODORQ_CHECKIN_INJECTION_ENABLED || '').trim().toLowerCase()
  return flag === '1' || flag === 'true' || flag === 'yes'
}

function defaultEventsFilePath(workspaceId: string): string {
  const safeWs = workspaceId.replace(/[^A-Za-z0-9_.-]/g, '_')
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  return resolve(homedir(), '.codorq', 'checkin-injections', safeWs, `${ts}.json`)
}

function writeEventsFile(
  path: string,
  result: Awaited<ReturnType<typeof runCheckinInjection>>,
  events: CheckinInjectionEvent[]
): void {
  mkdirSync(dirname(path), { recursive: true })
  const payload = {
    schemaVersion: 1,
    writtenAt: new Date().toISOString(),
    workspaceId: result.workspaceId,
    prompt: result.prompt,
    dryRun: result.dryRun,
    summary: {
      requested: result.plan.summary.totalRequested,
      ready: result.plan.summary.ready,
      skipped: result.plan.summary.skipped,
      injected: result.injectedCount,
      errors: result.errorCount,
      skippedByReason: result.plan.summary.skippedByReason
    },
    events
  }
  writeFileSync(path, JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

async function main(): Promise<void> {
  let args: CliArgs
  try {
    args = parseArgs(process.argv)
  } catch (err) {
    console.error((err as Error).message)
    console.error(usage())
    process.exit(1)
  }

  if (args.mode === 'help') {
    console.log(usage())
    process.exit(0)
  }
  if (!args.workspaceId || args.agentIds.length === 0) {
    console.error('--workspace and --agents are required')
    console.error(usage())
    process.exit(1)
  }
  if (args.mode === 'apply' && !args.bypassDisabledGuard && !isEnabledByEnv()) {
    console.error('check-in injection is disabled by default.')
    console.error('To use --apply, set CODORQ_CHECKIN_INJECTION_ENABLED=true or pass --i-know-this-is-experimental.')
    process.exit(5)
  }

  const config = loadConfig()
  const db = new MemoryDb(config)
  const service = new MemoryService(db, {
    redactSensitive: config.redactSensitive,
    dataDir: config.dataDir,
    namespace: config.namespace,
    policy: config.policy,
    sensitivity: config.sensitivity,
    semantic: config.semantic
  })
  await service.init()

  const lastInjectionStore = createInMemoryLastInjectionStore()
  const events: CheckinInjectionEvent[] = []
  const workspaceTaskListId = `${config.namespace}::workspace-${args.workspaceId}`
  let workspaceTasksPromise: ReturnType<typeof service.getTaskGraphAsync> | null = null
  const loadWorkspaceTaskGraph = () => {
    workspaceTasksPromise ??= service.getTaskGraphAsync(workspaceTaskListId)
    return workspaceTasksPromise
  }

  try {
    const result = await runCheckinInjection(
      {
        workspaceId: args.workspaceId,
        agentIds: args.agentIds,
        prompt: args.prompt,
        dryRun: args.mode === 'dry-run',
        options: { allowOverride: args.allowOverride }
      },
      {
        listBindings: async (workspaceId) => {
          const bindings = await service.listTerminalBindings(workspaceId)
          return bindings.map<CheckinInjectionBinding>((binding) => ({
            agentId: binding.agentId,
            status: binding.status,
            tmuxSessionName: binding.tmuxSessionName,
            tmuxWindowIndex: binding.tmuxWindowIndex,
            tmuxPaneIndex: binding.tmuxPaneIndex,
            lastHeartbeatAt: binding.lastHeartbeatAt
          }))
        },
        getLastTaskActivityAt: async (agentId) => {
          const graph = await loadWorkspaceTaskGraph()
          return getLatestTaskActivityAtForAgent(graph.tasks, agentId)
        },
        sendKeys: async (target, input, enter) => {
          sendKeysToTarget(target, input, { enter })
        },
        recordEvent: async (event) => {
          events.push(event)
        },
        lastInjectionStore,
        now: () => Date.now()
      }
    )

    const eventsPath = args.eventsFile ? resolve(args.eventsFile) : defaultEventsFilePath(args.workspaceId)
    let eventsWritten: string | null = null
    try {
      writeEventsFile(eventsPath, result, events)
      eventsWritten = eventsPath
    } catch (err) {
      console.error(`warning: failed to write event log ${eventsPath}: ${(err as Error).message || String(err)}`)
    }

    printResult(result, events, eventsWritten)

    if (args.mode === 'apply' && result.errorCount > 0) {
      process.exit(4)
    }
  } catch (err) {
    console.error(`checkin-inject failed: ${(err as Error).message || String(err)}`)
    process.exit(3)
  } finally {
    try { await service.close() } catch { /* ignore */ }
  }
}

function printResult(
  result: Awaited<ReturnType<typeof runCheckinInjection>>,
  events: CheckinInjectionEvent[],
  eventsPath: string | null
): void {
  process.stdout.write(`Workspace: ${result.workspaceId}\n`)
  process.stdout.write(`Prompt: ${JSON.stringify(result.prompt)}\n`)
  process.stdout.write(`Mode: ${result.dryRun ? 'dry-run' : 'apply'}\n`)
  process.stdout.write(`Summary: requested=${result.plan.summary.totalRequested} ready=${result.plan.summary.ready} skipped=${result.plan.summary.skipped} injected=${result.injectedCount} errors=${result.errorCount}\n`)
  for (const r of result.results) {
    if (r.decision.ok) {
      const status = r.injected ? 'injected' : (result.dryRun ? 'would-inject' : 'failed')
      const err = r.injectionError ? ` error=${JSON.stringify(r.injectionError)}` : ''
      process.stdout.write(`  ${r.agentId}  ${status}  target=${r.decision.target}${err}\n`)
    } else {
      process.stdout.write(`  ${r.agentId}  skipped  reason=${r.decision.reason}  ${r.decision.detail}\n`)
    }
  }
  if (eventsPath) {
    process.stdout.write(`Event log: ${eventsPath} (${events.length} event${events.length === 1 ? '' : 's'})\n`)
  }
}

await main()
