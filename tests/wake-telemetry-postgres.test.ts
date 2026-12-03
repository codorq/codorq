// Regression for the LIVE failure of task 86113e38 on 2026-08-22, observed on deployed 31e47f8:
// a real workspace_agent_prompt returned target_busy_agent_work_visible, and the immediately
// following workspace_idle_report still reported attempted=0, reasonCodes={}.
//
// Root cause is engine-specific, which is exactly why tests/wake-telemetry-prompt.test.ts was
// fully green while production was blind. recordSchedulerWakeAsync writes wake telemetry into the
// `messages` TABLE, but readWorkspaceWakeDeliverySummary used to read it through the synchronous
// listChannelHistory helper -- and on Postgres that helper cannot query the database at all, so it
// falls back to the `channel-events/*.jsonl` mirror written by the channel socket. The writer and
// the reader therefore never met on Postgres, while the sqlite branch read the table directly and
// passed. On the live install `grep -l scheduler_wake_ channel-events/*.jsonl` matched only a
// 2026-07-25 file, from when the deployment was still sqlite.
//
// This suite is the sqlite suite's twin, driven against an ISOLATED Postgres database (never the
// shared runtime store), so the same assertions are proven on the engine the runtime actually uses.
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

const postgresConfig = () =>
  buildTestMemoryConfig({
    dbEngine: 'postgres',
    postgres: { host: 'localhost', port: 5432, database: 'codorq-test' }
  })

async function newPostgresService(opts: { tmuxStdout?: string } = {}) {
  const config = postgresConfig()
  const db = await createTestMemoryDb(config)
  const provider = providerProcessFixture()
  const runner = (args: readonly string[]) => {
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: opts.tmuxStdout ?? '$ working on something important', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: config.semantic,
    wakeInputRecheckDelayMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, runner(args))
  })
  providers.set(service, provider)
  return { db, service }
}

// Each run gets its own workspace/pane/session so repeated runs against the shared codorq-test
// database cannot see one another's rows and read as a false pass.
function uniqueSuffix(label: string): string {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`
}

async function setup(service: MemoryService, suffix: string) {
  const workspaceId = `ws-wake-pg-${suffix}`
  const tmuxSessionName = `tns-wake-pg-${suffix}`.slice(0, 40)
  const paneIndex = 5
  await service.upsertWorkspaceAsync({
    id: workspaceId,
    title: 'Wake telemetry postgres test',
    paths: [`/tmp/${workspaceId}`],
    primaryPath: `/tmp/${workspaceId}`
  })
  providers.get(service)?.declare({ id: namespacedPaneId(paneIndex), session: tmuxSessionName, window: 0, index: paneIndex, family: 'claude' })
  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: `sess-${suffix}`,
    primaryPaneId: namespacedPaneId(paneIndex),
    tmuxSessionName
  })
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agent.id,
    sessionId: `sess-${suffix}`,
    hostId: 'h',
    title: 't',
    tmuxSessionName,
    primaryWindowIndex: 0,
    primaryPaneId: namespacedPaneId(paneIndex)
  })
  await service.createTerminalBinding({
    workspaceId,
    agentId: agent.id,
    sessionId: `sess-${suffix}`,
    tmuxSessionName,
    tmuxWindowIndex: 0,
    tmuxPaneIndex: paneIndex
  })
  return { agent, workspaceId }
}

test('ON POSTGRES a busy-pane refusal is recorded in workspace_idle_report with its reason code', async () => {
  const { db, service } = await newPostgresService({ tmuxStdout: '• Working (2m · esc to interrupt)' })
  try {
    const { agent, workspaceId } = await setup(service, uniqueSuffix('busy'))

    const result = await service.sendCheckInPromptAsync({
      workspaceId,
      agentIds: [agent.id],
      prompt: 'c'
    })
    assert.equal(result.refused.length, 1, 'the busy pane must refuse, not deliver')
    assert.equal(result.refused[0]!.reason, 'target_busy_agent_work_visible')

    const report = await service.workspaceIdleReport(workspaceId)
    assert.ok(report.wakeDelivery, 'wakeDelivery must be present')
    assert.ok(
      report.wakeDelivery!.attempted >= 1,
      `a real refused attempt must be recorded on postgres, got attempted=${report.wakeDelivery!.attempted}`
    )
    assert.ok(
      report.wakeDelivery!.skipped >= 1,
      `the refusal must count as skipped, got skipped=${report.wakeDelivery!.skipped}`
    )
    assert.ok(
      (report.wakeDelivery!.reasonCodes['target_busy_agent_work_visible'] ?? 0) >= 1,
      `reasonCodes must carry the refusal reason on postgres, got ${JSON.stringify(report.wakeDelivery!.reasonCodes)}`
    )
  } finally {
    await db.close()
  }
})

test('ON POSTGRES a user_input_present refusal is recorded in workspace_idle_report with its reason code', async () => {
  const { db, service } = await newPostgresService({ tmuxStdout: '$ fix the login bug' })
  try {
    const { agent, workspaceId } = await setup(service, uniqueSuffix('input'))

    const result = await service.sendCheckInPromptAsync({
      workspaceId,
      agentIds: [agent.id],
      prompt: 'c'
    })
    assert.equal(result.refused.length, 1, 'half-typed operator input must refuse, not deliver')
    assert.equal(result.refused[0]!.reason, 'user_input_present')

    const report = await service.workspaceIdleReport(workspaceId)
    assert.ok(report.wakeDelivery, 'wakeDelivery must be present')
    assert.ok(
      report.wakeDelivery!.attempted >= 1,
      `a real refused attempt must be recorded on postgres, got attempted=${report.wakeDelivery!.attempted}`
    )
    assert.ok(
      (report.wakeDelivery!.reasonCodes['user_input_present'] ?? 0) >= 1,
      `reasonCodes must carry the refusal reason on postgres, got ${JSON.stringify(report.wakeDelivery!.reasonCodes)}`
    )
  } finally {
    await db.close()
  }
})

// The dryRun contract was already correct and QA-verified; this pins that it stays correct on
// postgres too, and that a rehearsal still writes no telemetry on this engine.
test('ON POSTGRES a dryRun is distinguishable from a delivery and records no telemetry', async () => {
  const { db, service } = await newPostgresService()
  try {
    const { agent, workspaceId } = await setup(service, uniqueSuffix('dry'))

    const dry = await service.sendCheckInPromptAsync({
      workspaceId,
      agentIds: [agent.id],
      prompt: 'c',
      dryRun: true
    })
    assert.equal(dry.dryRun, true, 'response must echo dryRun: true')
    assert.deepEqual(dry.sent, [], 'sent must be empty on a dryRun')
    assert.ok(dry.simulated, 'simulated must be present')

    const report = await service.workspaceIdleReport(workspaceId)
    assert.equal(
      report.wakeDelivery?.attempted ?? 0,
      0,
      'a dryRun must not record a delivery attempt on postgres either'
    )
  } finally {
    await db.close()
  }
})
