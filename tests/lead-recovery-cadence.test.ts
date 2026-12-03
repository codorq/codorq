process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import {
  LEAD_RECOVERY_INTERVAL_MIN_DEFAULT,
  normalizeLeadRecoveryIntervalMin,
  resolveLeadRecoverySettings
} from '../src/core/workspaces.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// Task 7e58dfc4: the lead recovery check runs on the existing scheduler tick, throttled by a
// workspace-scoped Admin cadence with an explicit off switch, and a milestone that cannot be
// delivered raises one operator alert that is resolved once it lands.
//
// The clock is never waited on: the recorded last-check timestamp is moved back to represent
// elapsed time, which is what the cadence actually reads.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// `livePane` makes tmux report the lead pane as a live agent CLI, which is what lets an injection
// actually resolve; the same recipe as tests/lead-wake-milestone-backoff.test.ts.
async function newService(options: { livePane?: boolean } = {}) {
  const db = await createTestMemoryDb()
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => provider.familyOf(target) === 'claude' })
  const provider = providerProcessFixture()
  const runner = (args: readonly string[]) => {
    if (options.livePane && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      const target = args[args.indexOf('-t') + 1] || ''
      return { status: 0, stdout: target.includes('lrc-dev') ? 'codex\n' : 'claude\n', stderr: '' }
    }
    if (options.livePane && args[0] === 'list-panes') {
      return {
        status: 0,
        stdout:
          '%940001\ttns-codorq-lrc\t0\t1\tlead pane\t/tmp/ws-lrc\tclaude\n' +
          '%940002\ttns-codorq-lrc-dev\t0\t2\tdev pane\t/tmp/ws-lrc\tcodex\n',
        stderr: ''
      }
    }
    return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeLeadDebounceMs: 0,
    wakeAckTimeoutMs: 1,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, runner(args))
  })
  providers.set(service, provider)
  return { db, service }
}

// An idle non-lead agent is what makes an empty executable backlog an actionable stall; without one
// the flush stops at "no actionable work" before it can reach the cooldown branch being tested.
async function registerIdleDev(service: MemoryService, wsId: string) {
  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev', 'reviewer', 'qa'], sessionId: 'sess-idle-dev' })
  providers.get(service)?.declare({ id: '%940002', session: 'tns-codorq-lrc-dev', window: 0, index: 2, family: 'codex' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-idle-dev', tmuxSessionName: 'tns-codorq-lrc-dev', primaryWindowIndex: 0, primaryPaneId: '%940002' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-idle-dev', tmuxSessionName: 'tns-codorq-lrc-dev', tmuxWindowIndex: 0, tmuxPaneIndex: 2 })
  return dev
}

async function registerLead(service: MemoryService, wsId: string) {
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
  providers.get(service)?.declare({ id: '%940001', session: 'tns-codorq-lrc', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-lrc', primaryWindowIndex: 0, primaryPaneId: '%940001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-lrc', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  return lead
}

const operatorRows = (service: MemoryService, wsId: string, needle: string) =>
  service.listChannelHistory(`workspace/${wsId}/instructions`, 100).filter((row) =>
    typeof row.message === 'string' && row.message.includes(needle)
  )

function createDoneTask(service: MemoryService, db: any, wsId: string, title: string) {
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title,
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', task.id)
  return (service as any).getTaskById(task.id)
}

test('the default cadence is five minutes and absent settings mean enabled', () => {
  assert.equal(LEAD_RECOVERY_INTERVAL_MIN_DEFAULT, 5)
  assert.deepEqual(resolveLeadRecoverySettings(undefined), { enabled: true, intervalMs: 300_000, intervalMin: 5 })
  assert.deepEqual(resolveLeadRecoverySettings({}), { enabled: true, intervalMs: 300_000, intervalMin: 5 })
})

test('a custom cadence is honored and an off switch disables only this check', () => {
  assert.deepEqual(resolveLeadRecoverySettings({ leadRecoveryIntervalMin: 12 }), { enabled: true, intervalMs: 720_000, intervalMin: 12 })
  assert.equal(resolveLeadRecoverySettings({ leadRecoveryEnabled: false }).enabled, false)
  // Off keeps the cadence value it was configured with, so turning it back on restores the choice.
  assert.equal(resolveLeadRecoverySettings({ leadRecoveryEnabled: false, leadRecoveryIntervalMin: 12 }).intervalMin, 12)
})

test('invalid cadence values are rejected rather than clamped', () => {
  for (const bad of [0, -1, 61, 2.5, '5', null, undefined, Number.NaN]) {
    assert.throws(() => normalizeLeadRecoveryIntervalMin(bad), /leadRecoveryIntervalMin/, `${String(bad)} must be rejected`)
  }
  assert.equal(normalizeLeadRecoveryIntervalMin(1), 1)
  assert.equal(normalizeLeadRecoveryIntervalMin(60), 60)
  // A stored value outside the bounds falls back to the documented default instead of being obeyed.
  assert.equal(resolveLeadRecoverySettings({ leadRecoveryIntervalMin: 999 }).intervalMin, 5)
})

test('the cadence persists on the workspace and survives a reload', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lrc-persist'
    service.upsertWorkspace({ id: wsId, title: 'Persist', paths: ['/tmp/ws-lrc-persist'] })
    await service.updateWorkspaceSettingsAsync(wsId, { leadRecoveryIntervalMin: 9, leadRecoveryEnabled: false })

    const reloaded = await (service as any).getWorkspaceByIdAsync(wsId)
    assert.equal(reloaded.metadata.leadRecoveryIntervalMin, 9)
    assert.equal(reloaded.metadata.leadRecoveryEnabled, false)
    assert.deepEqual(resolveLeadRecoverySettings(reloaded.metadata), { enabled: false, intervalMs: 540_000, intervalMin: 9 })

    // An update that does not mention the recovery keys must not reset them.
    await service.updateWorkspaceSettingsAsync(wsId, { leadWakeIntervalSec: 180 })
    const after = await (service as any).getWorkspaceByIdAsync(wsId)
    assert.equal(after.metadata.leadRecoveryIntervalMin, 9)
    assert.equal(after.metadata.leadRecoveryEnabled, false)
    assert.equal(after.metadata.leadWakeIntervalSec, 180)
  } finally {
    await db.close()
  }
})

test('the recovery check is throttled to the cadence and adds no second timer', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lrc-throttle'
    service.upsertWorkspace({ id: wsId, title: 'Throttle', paths: ['/tmp/ws-lrc-throttle'] })
    await service.updateWorkspaceSettingsAsync(wsId, { leadRecoveryIntervalMin: 5 })
    const workspace = await (service as any).getWorkspaceByIdAsync(wsId)

    const due = () => (service as any).leadRecoveryCheckDue(wsId, workspace)
    assert.equal(due(), true, 'the first check of a workspace runs immediately')
    assert.equal(due(), false, 'a second check inside the interval is throttled')

    // Five minutes later.
    ;(service as any).lastLeadRecoveryCheckAt.set(wsId, Date.now() - 300_000)
    assert.equal(due(), true, 'the check runs again once the cadence has elapsed')

    // Only the existing scheduler timer exists; the cadence is a throttle, not a timer.
    assert.equal((service as any).leadRecoveryTimer, undefined)
  } finally {
    await db.close()
  }
})

test('the off switch stops the recovery check without touching the rest of the scheduler', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-lrc-off'
    service.upsertWorkspace({ id: wsId, title: 'Off', paths: ['/tmp/ws-lrc-off'] })
    await service.updateWorkspaceSettingsAsync(wsId, { leadRecoveryEnabled: false })
    const workspace = await (service as any).getWorkspaceByIdAsync(wsId)

    assert.equal((service as any).leadRecoveryCheckDue(wsId, workspace), false)
    // Turning the check off must not silence ordinary lead wakes: an actionable stall still flushes.
    const lead = await registerLead(service, wsId)
    await registerIdleDev(service, wsId)
    createDoneTask(service, db, wsId, 'Completed slice')
    ;(service as any).invalidateCaches(wsId)
    await (service as any).flushLeadWakeAsync(wsId, ['executable backlog depleted: 1 idle non-lead agent(s)'])
    await tick()
    assert.ok(
      service.listChannelHistory(`workspace/${wsId}/scheduler`, 50).some((row) =>
        typeof row.message === 'string' && row.message.includes('Scheduler wake')
      ),
      'ordinary lead wake behavior and its durable records are unaffected'
    )
    assert.ok(lead.id)
  } finally {
    await db.close()
  }
})

test('an undeliverable milestone raises one operator alert and resolves it once delivered', async () => {
  const { db, service } = await newService({ livePane: true })
  try {
    const wsId = 'ws-lrc-alert'
    service.upsertWorkspace({ id: wsId, title: 'Alert', paths: ['/tmp/ws-lrc-alert'] })
    const lead = await registerLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createDoneTask(service, db, wsId, 'Completed QA slice')
    ;(service as any).invalidateCaches(wsId)

    const key = `${wsId}::${lead.id}`
    const milestoneKey = `${done.id}:done`

    // The real trigger first, so the milestone is registered as pending exactly as production does
    // it; then repeated cycles that cannot deliver. One alert, naming the milestone and the reason.
    ;(service as any).lastLeadWakeTimes.set(key, Date.now())
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await (service as any).flushLeadWakeAsync(wsId, ['Delivery advanced'])
      await tick()
    }
    assert.equal((service as any).leadPendingMilestones.get(wsId)?.key, milestoneKey, 'the milestone is pending')
    const alerts = operatorRows(service, wsId, 'Lead wake alert')
    assert.equal(alerts.length, 1, 'exactly one operator alert across repeated cycles')
    assert.ok(String(alerts[0].message).includes(milestoneKey), 'the alert identifies the milestone')
    assert.ok(String(alerts[0].message).includes('cooldown active'), 'and the suppression reason')
    assert.equal(operatorRows(service, wsId, 'Resolved: the delivery milestone').length, 0)

    // Delivery succeeds: the alert is resolved, once.
    // Idle, but not stale: three minutes back is past the activity window so the wake injects, and
    // the binding is kept live so the send is not refused as a stale binding over a live pane.
    const idleAt = new Date(Date.now() - 180_000).toISOString()
    for (const table of ['terminal_bindings', 'sessions']) {
      db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(idleAt, idleAt, lead.id)
    }
    db.raw().prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(lead.id)
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - 600_000)
    ;(service as any).invalidateCaches(wsId)
    await (service as any).flushLeadWakeAsync(wsId, ['executable backlog depleted: 1 idle non-lead agent(s)'])
    await tick()

    const resolved = operatorRows(service, wsId, 'Resolved: the delivery milestone')
    assert.equal(resolved.length, 1, 'the operator is told the alert is over')
    assert.ok(String(resolved[0].message).includes(milestoneKey))
    assert.equal((service as any).escalatedMilestones.size, 0, 'and the alert state is cleared')

    // A further delivery does not re-post the resolution.
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - 600_000)
    await (service as any).flushLeadWakeAsync(wsId, ['executable backlog depleted: 1 idle non-lead agent(s)'])
    await tick()
    assert.equal(operatorRows(service, wsId, 'Resolved: the delivery milestone').length, 1, 'resolution is not repeated')
  } finally {
    await db.close()
  }
})
