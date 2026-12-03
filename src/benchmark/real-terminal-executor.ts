import { spawnSync } from 'node:child_process'
import { AllowedAgentSchema } from '../agents.js'
import {
  buildRealTerminalHarnessDryRunPlan,
  createEmptyRealTerminalHarnessMetricsReport,
  REAL_TERMINAL_HARNESS_SCHEMA_VERSION,
  type RealTerminalHarnessDryRunPlan,
  type RealTerminalHarnessMetricsReport
} from './real-terminal-harness.js'
import {
  createBenchmarkIsolation,
  type BenchmarkIsolation,
  type BenchmarkIsolationOptions,
  type BenchmarkResultArtifacts
} from './isolation.js'

export type RealTerminalExecutionMode = 'dry_run' | 'live'

/**
 * The one switch that separates planning from spawning. It is deliberately not a boolean: an
 * approval must name who granted it and which benchmark tmux session it covers, so a live run
 * cannot be started by a stray `true` in a config file or a default-on flag.
 */
export interface RealTerminalLiveExecutionApproval {
  approved: true
  operatorApprovalRef: string
  benchmarkTmuxSessionName: string
}

export type RealTerminalExecutorGateCode =
  | 'live_execution_not_approved'
  | 'missing_operator_approval_ref'
  | 'benchmark_session_name_mismatch'
  | 'benchmark_session_prefix_required'
  | 'benchmark_session_is_operator_session'
  | 'benchmark_session_already_exists'
  | 'undeclared_launch_binary'

export class RealTerminalExecutorGateError extends Error {
  readonly code: RealTerminalExecutorGateCode
  constructor(code: RealTerminalExecutorGateCode, message: string) {
    super(message)
    this.name = 'RealTerminalExecutorGateError'
    this.code = code
  }
}

export interface RealTerminalPaneHandle {
  agentId: string
  paneId: string
  target: string
}

export interface RealTerminalTmuxControl {
  hasSession(sessionName: string): boolean
  createSession(input: { sessionName: string; windowName: string; command: string[] }): Omit<RealTerminalPaneHandle, 'agentId'>
  createPane(input: { sessionName: string; windowName: string; command: string[] }): Omit<RealTerminalPaneHandle, 'agentId'>
  setPaneTitle(target: string, title: string): void
  panePid(target: string): number | null
  killSession(sessionName: string): void
}

export interface RealTerminalProcessControl {
  isAlive(pid: number): boolean
  killGroup(pid: number, signal: NodeJS.Signals): void
}

export interface RealTerminalLaunchedAgent {
  agentId: string
  family: string
  paneId: string
  target: string
  paneTitle: string
  pid: number | null
  launchCommand: string[]
}

export type RealTerminalProgressState = 'pending' | 'complete'

export interface RealTerminalExecutorDeps {
  tmux?: RealTerminalTmuxControl
  process?: RealTerminalProcessControl
  createIsolation?: (options: BenchmarkIsolationOptions) => Promise<BenchmarkIsolation>
  /**
   * Bounded observation probe. Called at most once per poll interval until it reports 'complete'
   * or the scenario's observation.maxDurationMs elapses. Omitted for a launch-only run.
   */
  observeProgress?: (input: { elapsedMs: number; agents: RealTerminalLaunchedAgent[] }) => Promise<RealTerminalProgressState> | RealTerminalProgressState
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface RealTerminalExecutorInput {
  scenario: unknown
  liveExecution?: RealTerminalLiveExecutionApproval
  simulationRunId?: string
  artifactRootDir?: string
  keepRuntimeRoot?: boolean
  signal?: AbortSignal
  deps?: RealTerminalExecutorDeps
  /** tmux session names the executor must never touch, e.g. the operator's own $TMUX session. */
  forbiddenTmuxSessionNames?: string[]
}

export interface RealTerminalExecutionResult {
  mode: RealTerminalExecutionMode
  scenarioId: string
  plan: RealTerminalHarnessDryRunPlan
  metricsReport: RealTerminalHarnessMetricsReport
  launchedAgents: RealTerminalLaunchedAgent[]
  aborted: boolean
  completed: boolean
  timedOut: boolean
  events: RealTerminalExecutorEvent[]
  artifacts?: BenchmarkResultArtifacts
  isolation?: {
    simulationRunId: string
    workspaceId: string
    namespace: string
    artifactDir: string
  }
  cleanup: {
    tmuxSessionKilled: boolean
    processGroupsKilled: number
    survivingPids: number[]
    runtimeRootRemoved: boolean
  }
}

export interface RealTerminalExecutorEvent {
  at: string
  step: string
  detail?: Record<string, unknown>
}

// Only these binaries may be launched, and only for the family that declares them. A scenario is
// operator-authored data; without this an arbitrary launchCommand would be executed verbatim in a
// pane the executor also spawns.
const FAMILY_LAUNCH_BINARIES: Record<string, ReadonlySet<string>> = {
  codex: new Set(['codex']),
  claude: new Set(['claude']),
  antigravity: new Set(['antigravity', 'agy']),
  opencode: new Set(['opencode'])
}

const BENCHMARK_SESSION_PREFIX = 'codorq-sim-'
const CLEANUP_TERM_GRACE_MS = 200

export function assertBenchmarkTmuxSessionName(
  sessionName: string,
  forbiddenSessionNames: ReadonlyArray<string> = []
): void {
  if (!sessionName.startsWith(BENCHMARK_SESSION_PREFIX)) {
    throw new RealTerminalExecutorGateError(
      'benchmark_session_prefix_required',
      `A live real-terminal run must use a dedicated benchmark tmux session named '${BENCHMARK_SESSION_PREFIX}*', got '${sessionName}'.`
    )
  }
  if (forbiddenSessionNames.includes(sessionName)) {
    throw new RealTerminalExecutorGateError(
      'benchmark_session_is_operator_session',
      `Refusing to run inside '${sessionName}': it is an operator session, not a disposable benchmark session.`
    )
  }
}

export function assertDeclaredLaunchCommand(family: string, launchCommand: ReadonlyArray<string>): void {
  const parsedFamily = AllowedAgentSchema.safeParse(family)
  const allowed = parsedFamily.success ? FAMILY_LAUNCH_BINARIES[parsedFamily.data] : undefined
  const binary = launchCommand[0] || ''
  if (!allowed || !allowed.has(binary)) {
    throw new RealTerminalExecutorGateError(
      'undeclared_launch_binary',
      `Refusing to launch '${binary}' for family '${family}': only the declared family CLI may be spawned.`
    )
  }
}

export async function executeRealTerminalScenario(
  input: RealTerminalExecutorInput
): Promise<RealTerminalExecutionResult> {
  const plan = buildRealTerminalHarnessDryRunPlan(input.scenario)
  const events: RealTerminalExecutorEvent[] = []
  const now = input.deps?.now || (() => Date.now())
  const record = (step: string, detail?: Record<string, unknown>) => {
    events.push({ at: new Date(now()).toISOString(), step, ...(detail ? { detail } : {}) })
  }

  if (!input.liveExecution) {
    // The default path: planning only. No isolation is created either, because that would already
    // mean a workspace id, a memory root, and a SQLite store on disk.
    record('dry-run-plan-built', { scenarioId: plan.scenario.id, participants: plan.participants.length })
    return {
      mode: 'dry_run',
      scenarioId: plan.scenario.id,
      plan,
      metricsReport: createEmptyRealTerminalHarnessMetricsReport(plan.scenario.id, plan.metricCatalog),
      launchedAgents: [],
      aborted: false,
      completed: false,
      timedOut: false,
      events,
      cleanup: { tmuxSessionKilled: false, processGroupsKilled: 0, survivingPids: [], runtimeRootRemoved: false }
    }
  }

  const approval = input.liveExecution
  if (approval.approved !== true) {
    throw new RealTerminalExecutorGateError(
      'live_execution_not_approved',
      'Live execution requires an explicit operator approval with approved: true.'
    )
  }
  if (!approval.operatorApprovalRef.trim()) {
    throw new RealTerminalExecutorGateError(
      'missing_operator_approval_ref',
      'Live execution requires operatorApprovalRef naming the durable operator approval.'
    )
  }
  if (approval.benchmarkTmuxSessionName !== plan.tmuxSessionName) {
    throw new RealTerminalExecutorGateError(
      'benchmark_session_name_mismatch',
      `Approved benchmark session '${approval.benchmarkTmuxSessionName}' does not match the scenario session '${plan.tmuxSessionName}'.`
    )
  }
  assertBenchmarkTmuxSessionName(approval.benchmarkTmuxSessionName, input.forbiddenTmuxSessionNames)
  for (const participant of plan.participants) {
    assertDeclaredLaunchCommand(participant.family, participant.launchCommand)
  }

  const tmux = input.deps?.tmux || createDefaultRealTerminalTmuxControl()
  const processControl = input.deps?.process || createDefaultRealTerminalProcessControl()
  if (tmux.hasSession(approval.benchmarkTmuxSessionName)) {
    // Attaching to an existing session would put benchmark panes next to whatever already lives
    // there, and cleanup would then kill someone else's session.
    throw new RealTerminalExecutorGateError(
      'benchmark_session_already_exists',
      `tmux session '${approval.benchmarkTmuxSessionName}' already exists; a live run must create its own disposable session.`
    )
  }

  const createIsolation = input.deps?.createIsolation || createBenchmarkIsolation
  const isolation = await createIsolation({
    simulationRunId: input.simulationRunId,
    namespacePrefix: plan.scenario.isolation.namespacePrefix,
    workspaceIdPrefix: plan.scenario.isolation.workspaceIdPrefix,
    persistenceMode: plan.scenario.isolation.persistenceMode,
    artifactRootDir: input.artifactRootDir,
    keepRuntimeRoot: input.keepRuntimeRoot
  })
  record('benchmark-isolation-created', {
    simulationRunId: isolation.simulationRunId,
    workspaceId: isolation.workspaceId,
    namespace: isolation.namespace
  })

  const metricsReport = createEmptyRealTerminalHarnessMetricsReport(plan.scenario.id, plan.metricCatalog)
  metricsReport.mode = 'real_terminal_dry_run'
  metricsReport.dryRun = false
  metricsReport.noSpawn = false
  const launchedAgents: RealTerminalLaunchedAgent[] = []
  let sessionCreated = false
  let aborted = false
  let completed = false
  let timedOut = false

  try {
    for (const participant of plan.participants) {
      throwIfAborted(input.signal)
      const pane = sessionCreated
        ? tmux.createPane({
            sessionName: approval.benchmarkTmuxSessionName,
            windowName: plan.scenario.tmux.windowName,
            command: participant.launchCommand
          })
        : tmux.createSession({
            sessionName: approval.benchmarkTmuxSessionName,
            windowName: plan.scenario.tmux.windowName,
            command: participant.launchCommand
          })
      sessionCreated = true
      tmux.setPaneTitle(pane.target, participant.plannedPaneTitle)
      const pid = tmux.panePid(pane.target)
      const launched: RealTerminalLaunchedAgent = {
        agentId: participant.agentId,
        family: participant.family,
        paneId: pane.paneId,
        target: pane.target,
        paneTitle: participant.plannedPaneTitle,
        pid,
        launchCommand: participant.launchCommand
      }
      launchedAgents.push(launched)
      metricsReport.runtimeMechanics.paneIds.push({
        agentId: participant.agentId,
        paneId: pane.paneId,
        tmuxTarget: pane.target
      })
      metricsReport.runtimeMechanics.titleChanges.push({
        agentId: participant.agentId,
        paneId: pane.paneId,
        title: participant.plannedPaneTitle,
        observedAt: new Date(now()).toISOString()
      })
      record('agent-launched', { agentId: participant.agentId, paneId: pane.paneId, target: pane.target, pid })
      if (pid === null) {
        metricsReport.failures.push({
          category: 'runtime_mechanics',
          code: 'pane_pid_unresolved',
          message: `Could not resolve a pane pid for agent ${participant.agentId}; its process group cannot be cleaned deterministically.`,
          agentId: participant.agentId,
          paneId: pane.paneId
        })
      }
    }

    const observation = await observeUntilBounded({
      plan,
      launchedAgents,
      signal: input.signal,
      now,
      sleep: input.deps?.sleep || defaultSleep,
      observeProgress: input.deps?.observeProgress,
      record
    })
    completed = observation.completed
    timedOut = observation.timedOut
    if (timedOut) {
      metricsReport.failures.push({
        category: 'runtime_mechanics',
        code: 'observation_timeout',
        message: `Scenario exceeded observation.maxDurationMs (${plan.scenario.observation.maxDurationMs}ms) before reporting completion.`
      })
    }
  } catch (error) {
    if (isAbortError(error)) {
      aborted = true
      record('aborted', { reason: 'operator_abort' })
      metricsReport.failures.push({
        category: 'runtime_mechanics',
        code: 'run_aborted',
        message: 'Run aborted before completion; artifacts were preserved and benchmark runtime state was removed.'
      })
    } else {
      const message = error instanceof Error ? error.message : String(error)
      record('failed', { message })
      metricsReport.failures.push({
        category: 'runtime_mechanics',
        code: 'executor_error',
        message
      })
    }
  }

  // Order matters on every failure path: kill the spawned runtime first so nothing outlives the
  // run, then write the bundle (so it can report what teardown actually achieved), and only then
  // dispose the isolation, which closes the database and deletes the runtime root. The artifact
  // directory is outside that root, so the bundle survives.
  const cleanup = await killSpawnedRealTerminalRuntime({
    tmux,
    processControl,
    sessionName: sessionCreated ? approval.benchmarkTmuxSessionName : null,
    launchedAgents,
    keepRuntimeRoot: input.keepRuntimeRoot === true,
    sleep: input.deps?.sleep || defaultSleep,
    record
  })
  if (cleanup.survivingPids.length > 0) {
    metricsReport.failures.push({
      category: 'runtime_mechanics',
      code: 'process_group_survived_cleanup',
      message: `Benchmark process groups ${cleanup.survivingPids.join(', ')} survived SIGKILL and must be killed by hand.`
    })
  }

  let artifacts: BenchmarkResultArtifacts
  try {
    artifacts = await isolation.writeResultArtifacts({
      scenarioConfig: plan.scenario,
      kpiReport: metricsReport,
      rawEvents: events,
      failureFindings: metricsReport.failures,
      metadata: {
        schemaVersion: REAL_TERMINAL_HARNESS_SCHEMA_VERSION,
        mode: 'live',
        operatorApprovalRef: approval.operatorApprovalRef,
        benchmarkTmuxSessionName: approval.benchmarkTmuxSessionName,
        aborted,
        completed,
        timedOut,
        cleanup
      }
    })
    record('artifacts-written', { artifactDir: isolation.artifactDir })
  } finally {
    await isolation.cleanup()
  }

  return {
    mode: 'live',
    scenarioId: plan.scenario.id,
    plan,
    metricsReport,
    launchedAgents,
    aborted,
    completed,
    timedOut,
    events,
    artifacts,
    isolation: {
      simulationRunId: isolation.simulationRunId,
      workspaceId: isolation.workspaceId,
      namespace: isolation.namespace,
      artifactDir: isolation.artifactDir
    },
    cleanup
  }
}

async function observeUntilBounded(input: {
  plan: RealTerminalHarnessDryRunPlan
  launchedAgents: RealTerminalLaunchedAgent[]
  signal?: AbortSignal
  now: () => number
  sleep: (ms: number) => Promise<void>
  observeProgress?: RealTerminalExecutorDeps['observeProgress']
  record: (step: string, detail?: Record<string, unknown>) => void
}): Promise<{ completed: boolean; timedOut: boolean }> {
  if (!input.observeProgress) {
    input.record('observation-skipped', { reason: 'launch_only_run' })
    return { completed: false, timedOut: false }
  }
  const startedAt = input.now()
  const { pollIntervalMs, maxDurationMs } = input.plan.scenario.observation
  for (;;) {
    throwIfAborted(input.signal)
    const elapsedMs = input.now() - startedAt
    const state = await input.observeProgress({ elapsedMs, agents: input.launchedAgents })
    if (state === 'complete') {
      input.record('observation-complete', { elapsedMs })
      return { completed: true, timedOut: false }
    }
    if (elapsedMs >= maxDurationMs) {
      input.record('observation-timed-out', { elapsedMs, maxDurationMs })
      return { completed: false, timedOut: true }
    }
    await input.sleep(pollIntervalMs)
  }
}

async function killSpawnedRealTerminalRuntime(input: {
  tmux: RealTerminalTmuxControl
  processControl: RealTerminalProcessControl
  sessionName: string | null
  launchedAgents: RealTerminalLaunchedAgent[]
  keepRuntimeRoot: boolean
  sleep: (ms: number) => Promise<void>
  record: (step: string, detail?: Record<string, unknown>) => void
}): Promise<RealTerminalExecutionResult['cleanup']> {
  let processGroupsKilled = 0
  const pids = input.launchedAgents
    .map((agent) => agent.pid)
    .filter((pid): pid is number => typeof pid === 'number' && pid > 0)

  for (const pid of pids) {
    try {
      input.processControl.killGroup(pid, 'SIGTERM')
      processGroupsKilled += 1
    } catch {
      // Already gone, or never ours to kill; the surviving-pid sweep below is the real check.
    }
  }
  if (pids.length > 0) await input.sleep(CLEANUP_TERM_GRACE_MS)
  const survivingPids: number[] = []
  for (const pid of pids) {
    if (!input.processControl.isAlive(pid)) continue
    try {
      input.processControl.killGroup(pid, 'SIGKILL')
    } catch {
      // fall through to the liveness re-check
    }
    if (input.processControl.isAlive(pid)) survivingPids.push(pid)
  }

  let tmuxSessionKilled = false
  if (input.sessionName) {
    try {
      input.tmux.killSession(input.sessionName)
      tmuxSessionKilled = true
    } catch {
      tmuxSessionKilled = false
    }
  }

  input.record('cleanup-complete', {
    processGroupsKilled,
    survivingPids,
    tmuxSessionKilled,
    runtimeRootRemoved: !input.keepRuntimeRoot
  })
  return {
    tmuxSessionKilled,
    processGroupsKilled,
    survivingPids,
    runtimeRootRemoved: !input.keepRuntimeRoot
  }
}

export function createDefaultRealTerminalTmuxControl(
  runTmux: (args: string[]) => { status: number | null; stdout: string } = defaultTmuxRunner
): RealTerminalTmuxControl {
  const run = (args: string[]): string => {
    const result = runTmux(args)
    if (result.status !== 0) throw new Error(`tmux ${args.join(' ')} failed with status ${result.status}`)
    return (result.stdout || '').replace(/\n$/, '')
  }
  const paneFromOutput = (raw: string): Omit<RealTerminalPaneHandle, 'agentId'> => {
    const fields = /^(%\d+)\|(\d+)\|(\d+)\|([^\x00-\x1f\x7f]+)$/.exec(raw)
    if (!fields || !Number.isSafeInteger(Number(fields[2])) || !Number.isSafeInteger(Number(fields[3]))) {
      throw new Error('tmux created a pane but its coordinates are unverifiable')
    }
    const [, paneId, windowIndex, paneIndex, sessionName] = fields
    return { paneId, target: `${sessionName}:${windowIndex}.${paneIndex}` }
  }
  return {
    hasSession(sessionName) {
      return runTmux(['has-session', '-t', sessionName]).status === 0
    },
    createSession({ sessionName, windowName, command }) {
      return paneFromOutput(run([
        'new-session', '-d', '-s', sessionName, '-n', windowName,
        '-P', '-F', '#{pane_id}|#{window_index}|#{pane_index}|#{session_name}',
        ...command
      ]))
    },
    createPane({ sessionName, windowName, command }) {
      return paneFromOutput(run([
        'split-window', '-t', `${sessionName}:${windowName}`,
        '-P', '-F', '#{pane_id}|#{window_index}|#{pane_index}|#{session_name}',
        ...command
      ]))
    },
    setPaneTitle(target, title) {
      run(['select-pane', '-t', target, '-T', title])
    },
    panePid(target) {
      const result = runTmux(['display-message', '-p', '-t', target, '#{pane_pid}'])
      if (result.status !== 0) return null
      const pid = Number((result.stdout || '').trim())
      return Number.isInteger(pid) && pid > 0 ? pid : null
    },
    killSession(sessionName) {
      run(['kill-session', '-t', sessionName])
    }
  }
}

export function createDefaultRealTerminalProcessControl(): RealTerminalProcessControl {
  return {
    isAlive(pid) {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    },
    killGroup(pid, signal) {
      // Negative pid targets the whole process group, so an agent CLI's own children go with it.
      process.kill(-pid, signal)
    }
  }
}

function defaultTmuxRunner(args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync('tmux', args, { encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout || '' }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error('Real-terminal run aborted.')
    error.name = 'AbortError'
    throw error
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export { BENCHMARK_SESSION_PREFIX }
