process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Task f871ffd0. Context percentage policy does not block ordinary lead delivery. Transient busy
// and operator-input refusals remain pending for safe redelivery through the normal scheduler path.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const NAG = 'executable backlog depleted: 1 idle non-lead agent(s)'
const HOLD = { action: 'compact', pct: 84, threshold: 75, reason: 'soft_threshold', hard: false }

async function newService(options: { livePane?: boolean } = {}) {
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => provider.familyOf(target) === 'claude' })
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%920001', session: 'tns-codorq-rfd-lead', family: 'claude', index: 1 }, { id: '%920002', session: 'tns-codorq-rfd-dev', family: 'codex', index: 2 }])
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled,
    wakeLeadDebounceMs: 0, wakeAckTimeoutMs: 1,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      if (options.livePane || provider.starting) {
        const evidence = provider.evidence(args)
        if (evidence) return evidence
      }
      if (options.livePane && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        const target = args[args.indexOf('-t') + 1] || ''
        return { status: 0, stdout: target.includes('rfd-dev') ? 'codex\n' : 'claude\n', stderr: '' }
      }
      if (options.livePane && args[0] === 'list-panes') {
        return {
          status: 0,
          stdout: '%920001\ttns-codorq-rfd-lead\t0\t1\tlead pane\t/tmp/ws-rfd\tclaude\n%920002\ttns-codorq-rfd-dev\t0\t2\tdev pane\t/tmp/ws-rfd\tcodex\n',
          stderr: ''
        }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  provider.bindStartup(service)
  return { db, service }
}

async function setup(wsId: string, options: { livePane?: boolean } = {}) {
  const { db, service } = await newService(options)
  service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-rfd-lead', primaryWindowIndex: 0, primaryPaneId: '%920001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-rfd-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev', 'reviewer', 'qa'], sessionId: 'sess-dev' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev', tmuxSessionName: 'tns-codorq-rfd-dev', primaryWindowIndex: 0, primaryPaneId: '%920002' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev', tmuxSessionName: 'tns-codorq-rfd-dev', tmuxWindowIndex: 0, tmuxPaneIndex: 2 })
  // Idle but live, so an accepted wake injects instead of only recording attention.
  const old = new Date(Date.now() - 180_000).toISOString()
  for (const table of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(old, old, lead.id)
  }
  db.raw().prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(lead.id)
  const key = `${wsId}::${lead.id}`
  const s = service as any
  const flush = async () => { await s.flushLeadWakeAsync(wsId, [NAG]); await tick() }
  const outcome = () => s.leadWakeLastDecision.get(key)?.outcome as string | undefined
  const rows = (needle: string) => service.listChannelHistory(`workspace/${wsId}/scheduler`, 200)
    .filter((row) => typeof row.message === 'string' && row.message.includes(needle)).length
  const hold = () => s.contextProtectionHolds.set(lead.id, { ...HOLD, refreshedAtMs: Date.now() })
  return { db, service, s, lead, key, flush, outcome, rows, hold }
}

test('a lead wake is delivered at the advisory soft context threshold', async () => {
  const t = await setup('ws-rfd-hold', { livePane: true })
  try {
    t.hold()
    await t.flush()
    assert.equal(t.outcome(), 'injected', 'the context percentage does not block lead attention')
    assert.ok(t.s.lastLeadWakeTimes.get(t.key), 'a delivered wake starts the normal cooldown')
    assert.equal(t.s.leadWakeRefusals.get(t.key), undefined)

    await t.flush()
    assert.notEqual(t.outcome(), 'injected', 'after a real delivery normal cooldown/fingerprint suppression applies')
  } finally {
    await t.db.close()
  }
})

test('a capacity runway warning reaches the lead during an advisory soft context hold', async () => {
  const t = await setup('ws-rfd-runway-context', { livePane: true })
  try {
    t.hold()
    const first = await t.service.evaluateCapacityRunwayAsync('ws-rfd-runway-context', { trigger: 'manual' })
    assert.equal(first?.attention, true)
    await tick(25)
    assert.equal(t.outcome(), 'injected', 'the advisory soft hold does not block lead delivery')
    assert.equal(t.service.listChannelHistory('workspace/ws-rfd-runway-context/lead', 50)
      .filter((row: any) => row.metadata?.kind === 'capacity_runway').length, 1,
    'the proactive runway warning is durable and delivered while the lead is above the advisory threshold')
    await t.service.evaluateCapacityRunwayAsync('ws-rfd-runway-context', { trigger: 'idle_tick' })
    await tick(25)
    assert.equal(t.rows('context_protection_active'), 0, 'context percentages never refuse lead delivery')

    // The unchanged report remains deduplicated after its first lead delivery.
    const sentBefore = t.rows('Scheduler wake sent')
    const again = await t.service.evaluateCapacityRunwayAsync('ws-rfd-runway-context', { trigger: 'idle_tick' })
    assert.equal(again?.fingerprint, first?.fingerprint)
    await tick(25)
    assert.equal(t.rows('Scheduler wake sent'), sentBefore, 'the unchanged actionable cause is not delivered repeatedly')

    await t.service.evaluateCapacityRunwayAsync('ws-rfd-runway-context', { trigger: 'idle_tick' })
    await tick(25)
    assert.equal(t.service.listChannelHistory('workspace/ws-rfd-runway-context/lead', 50)
      .filter((row: any) => row.metadata?.kind === 'capacity_runway').length, 1,
    'an unchanged runway picture does not spam the lead channel')
  } finally {
    await t.db.close()
  }
})

test('busy lead attention remains pending and retries after activity and the ordinary cooldown', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
  const t = await setup('ws-rfd-busy-lead', { livePane: true })
  try {
    const now = new Date().toISOString()
    for (const table of ['terminal_bindings', 'sessions']) {
      t.db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(now, now, t.lead.id)
    }
    t.db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) WHERE id = ?").run(now, t.lead.id)
    t.s.invalidateCaches(t.lead.workspaceId)
    await t.flush()
    assert.equal(t.outcome(), 'attention_only', 'a recently active lead is not interrupted')
    const pending = t.s.leadWakeRefusals.get(t.key)
    assert.equal(pending?.reason, 'lead_attention_pending')

    await t.flush()
    assert.equal(t.outcome(), 'attention_only', 'the unchanged busy cause remains pending without repeated delivery')
    assert.equal(t.rows('Scheduler wake attention'), 1, 'busy attention is not flooded')
    assert.equal(t.s.leadWakeRefusals.get(t.key)?.reason, 'lead_attention_pending')

    ctx.mock.timers.tick(180_000)
    const old = new Date(Date.now() - 180_000).toISOString()
    for (const table of ['terminal_bindings', 'sessions']) {
      t.db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(old, old, t.lead.id)
    }
    t.db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(metadata_json, '$.lastWorkActivityAt', ?) WHERE id = ?").run(old, t.lead.id)
    t.s.invalidateCaches(t.lead.workspaceId)
    t.s.lastLeadWakeTimes.set(t.key, Date.now() - 180_000)
    const refusal = t.s.leadWakeRefusals.get(t.key)
    assert.ok(refusal)
    refusal.at = Date.now() - 180_000
    await t.flush()
    assert.equal(t.outcome(), 'injected', 'the retained notice reaches the lead once the pane is eligible')
    assert.equal(t.s.leadWakeRefusals.get(t.key), undefined)
  } finally {
    await t.db.close()
  }
})

test('a completion milestone is delivered during a context percentage hold', async () => {
  const t = await setup('ws-rfd-milestone', { livePane: true })
  try {
    const task = t.service.createTask({
      listId: 'work::workspace-ws-rfd-milestone', title: 'Completed slice', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: 'ws-rfd-milestone', requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    t.db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', task.id)
    t.s.invalidateCaches('ws-rfd-milestone')
    const done = t.s.getTaskById(task.id)

    t.hold()
    await t.s.maybeWakeLeadOnEmptyExecutableBacklogAsync('ws-rfd-milestone', done)
    await tick()
    assert.equal(t.outcome(), 'injected', 'percentage policy does not block a completion milestone')
    assert.equal(t.s.leadPendingMilestones.has('ws-rfd-milestone'), false)
  } finally {
    await t.db.close()
  }
})

test('any other refusal is retried after the base cooldown, not on every flush', async () => {
  // No live pane: the transport cannot resolve the lead pane and refuses the send.
  const t = await setup('ws-rfd-transport')
  try {
    await t.flush()
    assert.equal(t.outcome(), 'delivery_failed')
    const refusal = t.s.leadWakeRefusals.get(t.key)
    assert.ok(refusal && refusal.reason !== 'context_protection_active', `a transient refusal is recorded: ${JSON.stringify(refusal)}`)
    const attempts = () => t.service.listChannelHistory('workspace/ws-rfd-transport/scheduler', 200).length

    const before = attempts()
    await t.flush()
    assert.equal(t.outcome(), 'delivery_failed')
    assert.equal(attempts(), before, 'inside the base cooldown the refused cause is not re-attempted or re-recorded')
    assert.equal(t.s.lastLeadWakeTimes.get(t.key), undefined)

    t.s.leadWakeRefusals.set(t.key, { ...refusal, at: Date.now() - 60_000 })
    await t.flush()
    assert.ok(attempts() > before, 'past the base cooldown the same cause is attempted again')
  } finally {
    await t.db.close()
  }
})


test('a fresh transport heartbeat alone does not suppress idle lead delivery', async () => {
  const t = await setup('ws-rfd-heartbeat-only', { livePane: true })
  try {
    await t.service.heartbeatRuntimeSessionAsync({ agentId: t.lead.id, sessionId: 'sess-lead' })
    await t.flush()
    assert.equal(t.outcome(), 'injected')
    assert.equal(t.rows('Scheduler wake sent'), 1)
    assert.equal(t.s.leadWakeRefusals.get(t.key), undefined)
  } finally {
    await t.db.close()
  }
})
