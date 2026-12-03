// Refusal-only subset of original author186 candidate ececfc89.
// Prior independent reviewer claude-codorq-runtime-726 proved the PG refusal failure on base88.
// This suite does not reproduce or resolve the three historical lead-assigned hangs.
process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDbWithConfig } from './support/memory-db.js'
import { createDeliveryRepo, deliveryReceiptMetadata } from './support/delivery-receipt-fixture.js'

const execFileAsync = promisify(execFile)
const root = process.cwd()
const postgresConfig = { host: '127.0.0.1', port: 5432, database: 'codorq-test', ssl: false }

async function checkPostgresReachable(t: TestContext): Promise<boolean> {
  const probe = new pg.Pool({ ...postgresConfig, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
    return true
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry: any) => ['ECONNREFUSED', 'ENOTFOUND', '3D000', 'EPERM'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return false
    }
    throw error
  } finally {
    await probe.end().catch(() => {})
  }
}

async function setupFixture(t: TestContext, engine: 'sqlite' | 'postgres') {
  let db: any
  let config: any
  let pgSchema: string | undefined

  if (engine === 'postgres') {
    const reachable = await checkPostgresReachable(t)
    if (!reachable) return null
    const res = await createTestMemoryDbWithConfig({ dbEngine: 'postgres', postgres: postgresConfig })
    db = res.db
    config = res.config
    pgSchema = config.postgres.schema
  } else {
    const testConfig = buildTestMemoryConfig({ dbEngine: 'sqlite' })
    config = {
      ...testConfig,
      dbPath: join(testConfig.dataDir, 'memory.db')
    }
    const { MemoryDb } = await import('../src/db/index.js')
    db = new MemoryDb(config)
    await db.init()
  }

  const delivery = createDeliveryRepo()
  const service = new MemoryService(db, {
    ...config,
    schedulerDisabled: false,
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })
  await service.init()

  const ws = `ws-cli-done-${randomUUID().slice(0, 8)}`
  const listId = `work::workspace-${ws}`
  await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: [delivery.repo] })

  const register = async (roles: string[], claimLeadIfMissing = false) => {
    const sessionId = `sess-${roles[0]}-${randomUUID().slice(0, 8)}`
    const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles, sessionId, claimLeadIfMissing })
    await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId })
    return agent
  }

  const lead = await register(['lead'], true)
  const dev = await register(['dev'])
  const reviewer = await register(['reviewer'])
  const qa = await register(['qa'])

  const task = await service.createTaskAsync({
    listId,
    workspaceId: ws,
    title: 'Lead-assigned tested task for CLI completion test',
    status: 'ready',
    actorAgentId: dev.id,
    ownerAgent: 'claude',
    metadata: {
      requiredRoles: ['dev'],
      acceptanceCriteria: ['Pass test'],
      testPlan: ['Run test']
    }
  })

  // Advance to tested
  await service.updateTaskAsync({
    id: task.id,
    status: 'in_progress',
    actorAgentId: dev.id,
    metadata: { evidence: { branch: 'feat/test', commit: delivery.commit, repo: delivery.repo } }
  })
  await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
  await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
  await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
  await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })

  const qaResult = await service.addQaResultAsync({
    workspaceId: ws,
    taskId: task.id,
    agentId: qa.id,
    outcome: 'pass',
    executedChecks: ['regression'],
    candidateCommit: delivery.commit
  })

  await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })

  // Claim integration lane for the lead and record lead assignment and summary workflow
  await service.updateTaskAsync({
    id: task.id,
    actorAgentId: lead.id,
    metadata: {
      assignedAgentId: lead.id,
      assignedDisplayName: lead.displayName || lead.id,
      deliveryReceipt: { integration: { state: 'in_progress', targetRef: 'refs/heads/main' } },
      workflow: { summaryTaskId: task.id, workflow: 'delivery', phase: 'planning' }
    }
  })

  // Write valid delivery receipt metadata
  const receipt = deliveryReceiptMetadata(delivery, qaResult.id, lead.id)
  await service.updateTaskAsync({
    id: task.id,
    actorAgentId: lead.id,
    metadata: {
      ...receipt,
      assignedAgentId: lead.id,
      assignedDisplayName: lead.displayName || lead.id,
      workflow: { summaryTaskId: task.id, workflow: 'delivery', phase: 'planning' }
    }
  })

  const cliEnv: Record<string, string> = {
    ...process.env as Record<string, string>,
    NODE_ENV: 'test',
    CODORQ_DIR: config.dataDir,
    CODORQ_NAMESPACE: 'work'
  }
  if (engine === 'postgres' && pgSchema) {
    cliEnv.CODORQ_DB_ENGINE = 'postgres'
    cliEnv.CODORQ_PG_HOST = '127.0.0.1'
    cliEnv.CODORQ_PG_PORT = '5432'
    cliEnv.CODORQ_PG_DATABASE = 'codorq-test'
    cliEnv.CODORQ_PG_SCHEMA = pgSchema
    cliEnv.CODORQ_PG_SSL = 'false'
  } else {
    cliEnv.CODORQ_DB_ENGINE = 'sqlite'
  }

  const cleanup = async () => {
    await service.close()
    await db.close()
    delivery.cleanup()
    if (engine === 'postgres' && pgSchema) {
      const admin = new pg.Pool({ ...postgresConfig })
      await admin.query(`DROP SCHEMA IF EXISTS ${pgSchema} CASCADE`).catch(() => {})
      await admin.end().catch(() => {})
    }
  }

  return { service, task, lead, dev, delivery, qaResult, cliEnv, cleanup }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: CLI task-update to done with evidence.repo outside workspace paths fails fast with structured refusal`, async (t) => {
    const fixture = await setupFixture(t, engine)
    if (!fixture) return
    const { service, task, lead, delivery, cliEnv, cleanup } = fixture

    try {
      // Put evidence.repo outside workspace paths
      await service.updateTaskAsync({
        id: task.id,
        actorAgentId: lead.id,
        metadata: {
          evidence: {
            repo: '/private/tmp/outside-workspace-repo',
            commit: delivery.commit,
            branch: 'feat/test'
          }
        }
      })

      const before = await service.getTaskByIdAsync(task.id)
      assert.equal(before?.status, 'tested')
      assert.equal((before?.metadata?.evidence as Record<string, unknown>)?.repo, '/private/tmp/outside-workspace-repo')
      const start = Date.now()
      let commandError: any
      let commandOutput: { stdout: string; stderr: string } | undefined
      try {
        commandOutput = await execFileAsync(
          process.execPath,
          ['--import', 'tsx', 'src/index.ts', 'task-update', '--id', task.id, '--actor-agent-id', lead.id, '--agent', 'claude', '--status', 'done'],
          { cwd: root, env: cliEnv, timeout: 10_000 }
        )
      } catch (err: any) {
        commandError = err
      }

      const elapsed = Date.now() - start
      assert.ok(commandError, `CLI task-update should have failed with non-zero exit code; output: ${JSON.stringify(commandOutput)}`)
      assert.ok(elapsed < 10_000, `CLI task-update took ${elapsed}ms, expected fast failure (< 10000ms)`)
      const stderr = commandError.stderr || ''
      assert.match(stderr, /the task has no workspace repository/i, `Expected structured refusal in stderr, got: ${stderr}`)

      // Task in DB must remain tested
      const current = await service.getTaskByIdAsync(task.id)
      assert.equal(current?.status, 'tested')
    } finally {
      await cleanup()
    }
  })
}
