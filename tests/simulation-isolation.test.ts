import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createBenchmarkIsolation,
  withBenchmarkIsolation
} from '../src/benchmark/isolation.js'
import { runSimulationScenario, type SimulationScenario } from '../src/benchmark/simulation.js'
import { partialRecord } from './support/partial-shape.js'

test('benchmark isolation creates unique runtime identity without mutating process env', async () => {
  const priorDir = process.env.CODORQ_DIR
  const rootDir = mkdtempSync(join(tmpdir(), 'codorq-sim-identity-'))
  const first = await createBenchmarkIsolation({ rootDir })
  const second = await createBenchmarkIsolation({ rootDir })

  try {
    assert.notEqual(first.simulationRunId, second.simulationRunId)
    assert.notEqual(first.workspaceId, second.workspaceId)
    assert.notEqual(first.namespace, second.namespace)
    assert.match(first.workspaceId, /^simulation-run-/)
    assert.equal(first.env.CODORQ_DIR, first.dataDir)
    assert.equal(first.env.CODORQ_NAMESPACE, first.namespace)
    assert.equal(process.env.CODORQ_DIR, priorDir)
    assert.notEqual(first.dataDir, second.dataDir)
    assert.notEqual(first.memoryDir, second.memoryDir)
  } finally {
    await first.cleanup()
    await second.cleanup()
  }
})

test('benchmark cleanup removes disposable runtime state while preserving result artifacts', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'codorq-sim-cleanup-'))
  const isolation = await createBenchmarkIsolation({
    rootDir,
    simulationRunId: 'cleanup-case'
  })

  try {
    const { service, workspaceId } = isolation
    service.upsertWorkspace({
      id: workspaceId,
      title: 'Simulation Cleanup',
      namespace: isolation.namespace,
      paths: [isolation.runtimeRoot]
    })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      // qa lets this agent record the benchmark QA result under the QA stage role guard.
      roles: ['dev', 'qa']
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'sim-session'
    })
    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      sessionId: 'sim-session',
      tmuxSessionName: 'tns-codorq-simulation',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })
    const task = service.createTask({
      listId: `${isolation.namespace}::workspace-${workspaceId}`,
      title: 'Benchmark-created task',
      status: 'ready',
      metadata: {
        workspaceId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['benchmark task can be claimed'],
        testPlan: ['cleanup regression covers persisted rows']
      }
    })
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: agent.id,
      severity: 'medium',
      category: 'risk',
      title: 'Benchmark finding',
      detail: 'Temporary finding created by a benchmark run.'
    })
    service.addQaResult({
      workspaceId,
      taskId: task.id,
      agentId: agent.id,
      outcome: 'pass',
      executedChecks: ['benchmark cleanup proof']
    })
    service.upsertCuratedMemory({
      scope: 'global',
      key: 'benchmark-cleanup',
      value: 'Temporary benchmark-generated memory.'
    })

    const rawDb = isolation.db.raw()
    rawDb.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, metadata_json) VALUES (?, ?, ?, ?, ?)'
    ).run('sim-session', 'system', 'temporary benchmark channel/message state', new Date().toISOString(), '{}')
    assert.equal(countRows(rawDb, 'agent_instances'), 1)
    assert.equal(countRows(rawDb, 'sessions'), 1)
    assert.equal(countRows(rawDb, 'messages'), 1)
    assert.equal(countRows(rawDb, 'terminal_bindings'), 1)
    assert.equal(countRows(rawDb, 'tasks'), 1)
    assert.equal(countRows(rawDb, 'review_findings'), 1)
    assert.equal(countRows(rawDb, 'qa_results'), 1)
    assert.equal(existsSync(join(isolation.memoryDir, 'curated', 'global.md')), true)

    const artifacts = await isolation.writeResultArtifacts({
      scenarioConfig: { id: 'cleanup-case' },
      kpiReport: { tasksCompleted: 1 },
      rawEvents: [{ type: 'task_done', taskId: task.id }],
      failureFindings: [{ title: 'none' }],
      metadata: { scenarioId: 'cleanup-case' }
    })
    await isolation.cleanup()

    assert.equal(existsSync(isolation.runtimeRoot), false)
    assert.equal(existsSync(isolation.dataDir), false)
    assert.equal(existsSync(isolation.dbPath), false)
    assert.equal(existsSync(artifacts.metadataPath), true)
    assert.equal(existsSync(artifacts.scenarioConfigPath), true)
    assert.equal(existsSync(artifacts.kpiReportPath), true)
    assert.equal(existsSync(artifacts.rawEventLogPath), true)
    assert.equal(existsSync(artifacts.failureFindingsPath), true)

    const metadata = JSON.parse(readFileSync(artifacts.metadataPath, 'utf-8')) as any
    assert.equal(metadata.simulationRunId, 'cleanup-case')
    assert.equal(metadata.workspaceId, workspaceId)
    assert.equal(metadata.namespace, isolation.namespace)
    assert.equal(metadata.scenarioId, 'cleanup-case')
  } finally {
    await isolation.cleanup()
  }
})

test('sqlite-memory dry-run isolation keeps scenario runs separated by simulationRunId', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'codorq-sim-dry-run-'))
  const scenario = singleTaskScenario()

  await withBenchmarkIsolation({
    rootDir,
    simulationRunId: 'dry-run-alpha',
    persistenceMode: 'sqlite-memory'
  }, async (alpha) => {
    await withBenchmarkIsolation({
      rootDir,
      simulationRunId: 'dry-run-beta',
      persistenceMode: 'sqlite-memory'
    }, async (beta) => {
      assert.equal(alpha.dbPath, ':memory:')
      assert.equal(beta.dbPath, ':memory:')
      assert.notEqual(alpha.workspaceId, beta.workspaceId)
      assert.notEqual(alpha.namespace, beta.namespace)

      const alphaResult = runSimulationScenario(scenario)
      const betaResult = runSimulationScenario(scenario)
      assert.deepEqual(alphaResult.kpis, betaResult.kpis)

      const alphaArtifacts = await alpha.writeResultArtifacts({
        scenarioConfig: scenario,
        kpiReport: alphaResult.kpis,
        rawEvents: alphaResult.events,
        failureFindings: []
      })
      const betaArtifacts = await beta.writeResultArtifacts({
        scenarioConfig: scenario,
        kpiReport: betaResult.kpis,
        rawEvents: betaResult.events,
        failureFindings: []
      })
      assert.notEqual(alphaArtifacts.metadataPath, betaArtifacts.metadataPath)
      assert.equal(existsSync(alphaArtifacts.metadataPath), true)
      assert.equal(existsSync(betaArtifacts.metadataPath), true)
    })
  })
})

function countRows(db: any, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) as count FROM ${table}`).get() as { count: number }
  return row.count
}

function singleTaskScenario(): SimulationScenario {
  return partialRecord<SimulationScenario>({
    id: 'dry-run-scenario',
    seed: 9,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 3, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 3, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'sprint-1',
        tasks: [
          {
            id: 'task-1',
            title: 'One deterministic task',
            status: 'ready',
            priority: 1,
            complexity: 1,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 1, review: 1, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: { allowSodRelaxation: false, maxIterations: 100 }
  })
}
