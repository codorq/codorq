import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertBenchmarkTmuxSessionName,
  assertDeclaredLaunchCommand,
  executeRealTerminalScenario,
  RealTerminalExecutorGateError,
  type RealTerminalProcessControl,
  type RealTerminalTmuxControl
} from '../src/benchmark/real-terminal-executor.js'
import { createDevReviewQaRealTerminalHarnessScenario } from '../src/benchmark/real-terminal-harness.js'
import { createBenchmarkIsolation, type BenchmarkIsolationOptions } from '../src/benchmark/isolation.js'

const APPROVAL = {
  approved: true as const,
  operatorApprovalRef: 'approval-3ee5bd3f-operator',
  benchmarkTmuxSessionName: 'codorq-sim-real-terminal'
}

interface TmuxSpy {
  control: RealTerminalTmuxControl
  calls: string[]
  createdSessions: string[]
  killedSessions: string[]
  titles: Map<string, string>
}

function tmuxSpy(opts: { hasSession?: boolean; panePid?: (target: string) => number | null } = {}): TmuxSpy {
  const calls: string[] = []
  const createdSessions: string[] = []
  const killedSessions: string[] = []
  const titles = new Map<string, string>()
  let paneCounter = 0
  const nextPane = (sessionName: string, windowName: string) => {
    const index = paneCounter++
    return { paneId: `%sim${index}`, target: `${sessionName}:${windowName}.${index}` }
  }
  return {
    calls,
    createdSessions,
    killedSessions,
    titles,
    control: {
      hasSession(sessionName) {
        calls.push(`has-session:${sessionName}`)
        return opts.hasSession === true
      },
      createSession({ sessionName, windowName, command }) {
        calls.push(`new-session:${sessionName}:${command.join(' ')}`)
        createdSessions.push(sessionName)
        return nextPane(sessionName, windowName)
      },
      createPane({ sessionName, windowName, command }) {
        calls.push(`split-window:${sessionName}:${command.join(' ')}`)
        return nextPane(sessionName, windowName)
      },
      setPaneTitle(target, title) {
        calls.push(`select-pane:${target}`)
        titles.set(target, title)
      },
      panePid(target) {
        calls.push(`pane-pid:${target}`)
        return opts.panePid ? opts.panePid(target) : 4000 + titles.size
      },
      killSession(sessionName) {
        calls.push(`kill-session:${sessionName}`)
        killedSessions.push(sessionName)
      }
    }
  }
}

function processSpy(opts: { survivesSigterm?: boolean; survivesEverything?: boolean } = {}): {
  control: RealTerminalProcessControl
  killed: Array<{ pid: number; signal: string }>
} {
  const killed: Array<{ pid: number; signal: string }> = []
  const dead = new Set<number>()
  return {
    killed,
    control: {
      isAlive(pid) {
        if (opts.survivesEverything) return true
        if (opts.survivesSigterm) return !dead.has(pid)
        return false
      },
      killGroup(pid, signal) {
        killed.push({ pid, signal })
        if (signal === 'SIGKILL') dead.add(pid)
      }
    }
  }
}

async function withArtifactRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'codorq-rt-exec-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function isolationFactory(root: string, seen: { created: number }) {
  return (options: BenchmarkIsolationOptions) => {
    seen.created += 1
    return createBenchmarkIsolation({ ...options, rootDir: join(root, 'runs'), artifactRootDir: join(root, 'artifacts') })
  }
}

test('the executor defaults to dry-run: no isolation, no tmux, no process is created', async () => {
  const tmux = tmuxSpy()
  const proc = processSpy()
  const seen = { created: 0 }

  const result = await executeRealTerminalScenario({
    scenario: createDevReviewQaRealTerminalHarnessScenario(),
    deps: {
      tmux: tmux.control,
      process: proc.control,
      createIsolation: async (options) => {
        seen.created += 1
        return createBenchmarkIsolation(options)
      }
    }
  })

  assert.equal(result.mode, 'dry_run')
  assert.equal(result.launchedAgents.length, 0)
  assert.equal(result.metricsReport.dryRun, true)
  assert.equal(result.metricsReport.noSpawn, true)
  assert.deepEqual(tmux.calls, [], 'dry-run must not touch tmux at all')
  assert.deepEqual(proc.killed, [])
  assert.equal(seen.created, 0, 'dry-run must not create a workspace, memory root, or database')
  assert.equal(result.artifacts, undefined)
  assert.ok(result.plan.participants.every((participant) => participant.willSpawn === false))
})

test('live execution is refused without a complete operator approval', async () => {
  const scenario = createDevReviewQaRealTerminalHarnessScenario()
  const tmux = tmuxSpy()

  await assert.rejects(
    () => executeRealTerminalScenario({
      scenario,
      liveExecution: { ...APPROVAL, operatorApprovalRef: '   ' },
      deps: { tmux: tmux.control }
    }),
    (err: unknown) => err instanceof RealTerminalExecutorGateError && err.code === 'missing_operator_approval_ref'
  )

  await assert.rejects(
    () => executeRealTerminalScenario({
      scenario,
      liveExecution: { ...APPROVAL, benchmarkTmuxSessionName: 'codorq-sim-somewhere-else' },
      deps: { tmux: tmux.control }
    }),
    (err: unknown) => err instanceof RealTerminalExecutorGateError && err.code === 'benchmark_session_name_mismatch'
  )

  assert.deepEqual(tmux.calls, [], 'a refused run must not reach tmux')
})

test('live execution refuses an operator session and any non-benchmark session name', () => {
  assert.throws(
    () => assertBenchmarkTmuxSessionName('codorq'),
    (err: unknown) => err instanceof RealTerminalExecutorGateError && err.code === 'benchmark_session_prefix_required'
  )
  assert.throws(
    () => assertBenchmarkTmuxSessionName('codorq-sim-real-terminal', ['codorq-sim-real-terminal']),
    (err: unknown) => err instanceof RealTerminalExecutorGateError && err.code === 'benchmark_session_is_operator_session'
  )
  assert.doesNotThrow(() => assertBenchmarkTmuxSessionName('codorq-sim-real-terminal', ['codorq']))
})

test('only the declared family CLI may be launched', () => {
  assert.doesNotThrow(() => assertDeclaredLaunchCommand('codex', ['codex']))
  assert.throws(
    () => assertDeclaredLaunchCommand('codex', ['bash', '-c', 'rm -rf ~']),
    (err: unknown) => err instanceof RealTerminalExecutorGateError && err.code === 'undeclared_launch_binary'
  )
  assert.throws(
    () => assertDeclaredLaunchCommand('claude', ['codex']),
    (err: unknown) => err instanceof RealTerminalExecutorGateError && err.code === 'undeclared_launch_binary'
  )
})

test('live execution refuses to reuse an existing tmux session', async () => {
  const tmux = tmuxSpy({ hasSession: true })
  const seen = { created: 0 }

  await assert.rejects(
    () => executeRealTerminalScenario({
      scenario: createDevReviewQaRealTerminalHarnessScenario(),
      liveExecution: APPROVAL,
      deps: {
        tmux: tmux.control,
        createIsolation: async (options) => {
          seen.created += 1
          return createBenchmarkIsolation(options)
        }
      }
    }),
    (err: unknown) => err instanceof RealTerminalExecutorGateError && err.code === 'benchmark_session_already_exists'
  )
  assert.equal(seen.created, 0, 'the session gate runs before any isolation is created')
  assert.deepEqual(tmux.createdSessions, [])
})

test('an approved live run launches one pane per participant, records identity, and cleans everything up', async () => {
  await withArtifactRoot(async (root) => {
    const tmux = tmuxSpy()
    const proc = processSpy()
    const seen = { created: 0 }

    const result = await executeRealTerminalScenario({
      scenario: createDevReviewQaRealTerminalHarnessScenario(),
      liveExecution: APPROVAL,
      simulationRunId: 'run-executor-happy',
      deps: { tmux: tmux.control, process: proc.control, createIsolation: isolationFactory(root, seen), sleep: async () => {} }
    })

    assert.equal(result.mode, 'live')
    assert.equal(seen.created, 1)
    assert.equal(result.launchedAgents.length, 3)
    assert.equal(tmux.createdSessions.length, 1, 'exactly one benchmark session')
    assert.equal(tmux.calls.filter((call) => call.startsWith('split-window')).length, 2)
    assert.equal(result.metricsReport.dryRun, false)
    assert.equal(result.metricsReport.noSpawn, false)
    assert.equal(result.metricsReport.runtimeMechanics.paneIds.length, 3)
    for (const pane of result.metricsReport.runtimeMechanics.paneIds) {
      assert.match(pane.paneId, /^%sim\d+$/)
      assert.match(pane.tmuxTarget, /^codorq-sim-real-terminal:dev-review-qa\.\d+$/)
    }
    assert.equal(result.metricsReport.runtimeMechanics.titleChanges.length, 3)
    assert.equal(result.metricsReport.failures.length, 0)

    // Every spawned process group was signalled, and the benchmark session was killed.
    assert.equal(result.cleanup.processGroupsKilled, 3)
    assert.deepEqual(result.cleanup.survivingPids, [])
    assert.equal(result.cleanup.tmuxSessionKilled, true)
    assert.deepEqual(tmux.killedSessions, ['codorq-sim-real-terminal'])
    assert.ok(proc.killed.every((entry) => entry.signal === 'SIGTERM'))
  })
})

test('a process group that ignores SIGTERM is escalated to SIGKILL and reported if it survives', async () => {
  await withArtifactRoot(async (root) => {
    const tmux = tmuxSpy()
    const stubborn = processSpy({ survivesSigterm: true })
    const undead = processSpy({ survivesEverything: true })
    const seen = { created: 0 }

    const escalated = await executeRealTerminalScenario({
      scenario: createDevReviewQaRealTerminalHarnessScenario(),
      liveExecution: APPROVAL,
      deps: { tmux: tmux.control, process: stubborn.control, createIsolation: isolationFactory(root, seen), sleep: async () => {} }
    })
    assert.deepEqual(escalated.cleanup.survivingPids, [], 'SIGKILL settles a process that ignored SIGTERM')
    assert.ok(stubborn.killed.some((entry) => entry.signal === 'SIGKILL'))

    const leaked = await executeRealTerminalScenario({
      scenario: createDevReviewQaRealTerminalHarnessScenario(),
      liveExecution: APPROVAL,
      deps: { tmux: tmuxSpy().control, process: undead.control, createIsolation: isolationFactory(root, seen), sleep: async () => {} }
    })
    assert.equal(leaked.cleanup.survivingPids.length, 3, 'a process that survives SIGKILL is reported, not silently dropped')
    assert.equal(
      leaked.metricsReport.failures.filter((failure) => failure.code === 'process_group_survived_cleanup').length,
      1,
      'a leaked process group is a runtime-mechanics failure in the bundle, not just a return value'
    )
  })
})

test('an unresolvable pane pid is recorded as a runtime-mechanics failure instead of a silent leak', async () => {
  await withArtifactRoot(async (root) => {
    const tmux = tmuxSpy({ panePid: () => null })
    const proc = processSpy()
    const seen = { created: 0 }

    const result = await executeRealTerminalScenario({
      scenario: createDevReviewQaRealTerminalHarnessScenario(),
      liveExecution: APPROVAL,
      deps: { tmux: tmux.control, process: proc.control, createIsolation: isolationFactory(root, seen), sleep: async () => {} }
    })

    assert.equal(result.metricsReport.failures.filter((failure) => failure.code === 'pane_pid_unresolved').length, 3)
    assert.equal(result.cleanup.processGroupsKilled, 0)
    assert.equal(result.cleanup.tmuxSessionKilled, true, 'the session is still torn down')
  })
})

test('observation is bounded by maxDurationMs and records a timeout failure', async () => {
  await withArtifactRoot(async (root) => {
    const seen = { created: 0 }
    let clock = 0
    const scenario = createDevReviewQaRealTerminalHarnessScenario()
    scenario.observation.pollIntervalMs = 1000
    scenario.observation.maxDurationMs = 5000

    const result = await executeRealTerminalScenario({
      scenario,
      liveExecution: APPROVAL,
      deps: {
        tmux: tmuxSpy().control,
        process: processSpy().control,
        createIsolation: isolationFactory(root, seen),
        now: () => clock,
        sleep: async (ms) => { clock += ms },
        observeProgress: () => 'pending'
      }
    })

    assert.equal(result.timedOut, true)
    assert.equal(result.completed, false)
    assert.equal(result.metricsReport.failures.filter((failure) => failure.code === 'observation_timeout').length, 1)
    assert.equal(result.cleanup.tmuxSessionKilled, true)
  })
})

test('an aborted run preserves the result bundle and still removes benchmark runtime state', async () => {
  await withArtifactRoot(async (root) => {
    const seen = { created: 0 }
    const controller = new AbortController()
    const tmux = tmuxSpy()

    const result = await executeRealTerminalScenario({
      scenario: createDevReviewQaRealTerminalHarnessScenario(),
      liveExecution: APPROVAL,
      signal: controller.signal,
      deps: {
        tmux: tmux.control,
        process: processSpy().control,
        createIsolation: isolationFactory(root, seen),
        sleep: async () => {},
        observeProgress: () => {
          controller.abort()
          return 'pending'
        }
      }
    })

    assert.equal(result.aborted, true)
    assert.equal(result.completed, false)
    assert.equal(result.metricsReport.failures.some((failure) => failure.code === 'run_aborted'), true)
    assert.ok(result.artifacts, 'artifacts must survive an abort')
    for (const path of Object.values(result.artifacts!)) {
      assert.ok(existsSync(path), `${path} must exist after an aborted run`)
    }
    const metadata = JSON.parse(readFileSync(result.artifacts!.metadataPath, 'utf-8'))
    assert.equal(metadata.aborted, true)
    assert.equal(metadata.operatorApprovalRef, APPROVAL.operatorApprovalRef)
    assert.equal(result.cleanup.tmuxSessionKilled, true)
    assert.equal(result.cleanup.runtimeRootRemoved, true)
    assert.equal(existsSync(join(root, 'runs')), true)
  })
})

test('the result bundle carries the scenario config, KPI report, event log, and failure findings', async () => {
  await withArtifactRoot(async (root) => {
    const seen = { created: 0 }
    const result = await executeRealTerminalScenario({
      scenario: createDevReviewQaRealTerminalHarnessScenario(),
      liveExecution: APPROVAL,
      deps: {
        tmux: tmuxSpy().control,
        process: processSpy().control,
        createIsolation: isolationFactory(root, seen),
        sleep: async () => {},
        observeProgress: () => 'complete'
      }
    })

    assert.equal(result.completed, true)
    const artifacts = result.artifacts!
    const scenarioConfig = JSON.parse(readFileSync(artifacts.scenarioConfigPath, 'utf-8'))
    assert.equal(scenarioConfig.id, 'real-terminal-dev-review-qa-dry-run')
    const kpiReport = JSON.parse(readFileSync(artifacts.kpiReportPath, 'utf-8'))
    assert.equal(kpiReport.runtimeMechanics.paneIds.length, 3)
    assert.ok(Array.isArray(kpiReport.comparability.comparableToFakeSimulation))
    const events = readFileSync(artifacts.rawEventLogPath, 'utf-8').trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(events.some((event) => event.step === 'benchmark-isolation-created'))
    assert.ok(events.some((event) => event.step === 'agent-launched'))
    assert.ok(events.some((event) => event.step === 'cleanup-complete'))
    assert.deepEqual(JSON.parse(readFileSync(artifacts.failureFindingsPath, 'utf-8')), [])
  })
})
