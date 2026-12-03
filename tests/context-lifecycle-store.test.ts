process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import * as lifecycle from '../src/core/context-lifecycle.js'

// Task ecf52da7: the cycle store holds the acknowledgement gate and the one-winner transitions.
// The same assertions run on SQLite and on the isolated PostgreSQL test schema, because each engine
// has its own SQL for every statement here.

const WS = 'ws-lifecycle-store'

const engines = [
  { name: 'sqlite', overrides: {} },
  {
    name: 'postgres',
    overrides: { dbEngine: 'postgres' as const, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } }
  }
]

for (const engine of engines) {
  async function newStore() {
    const db = await createTestMemoryDb(engine.overrides)
    const now = new Date().toISOString()
    if (db.getAdapter().engine === 'postgres') {
      await db.getAdapter().requirePostgres().query(
        `INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES ($1, $1, 'work', 'active', $2, $2) ON CONFLICT (id) DO NOTHING`,
        [WS, now]
      )
    } else {
      db.getAdapter().requireSqlite().prepare(
        `INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, 'work', 'active', ?, ?)`
      ).run(WS, WS, now, now)
    }
    return { db, deps: { adapter: db.getAdapter() } }
  }

  const issued = { workspaceId: WS, agentId: 'agent-a', sessionId: 'sess-a', bindingId: 'binding-a', tmuxPaneId: '%7', family: 'claude', action: 'compact' as const, mode: 'automatic' as const, threshold: 90, pct: 93.5 }

  test(`${engine.name}: acknowledgement requires every issued identity field and is one-time`, async () => {
    const { db, deps } = await newStore()
    try {
      const cycle = await lifecycle.createCycle(deps, issued)
      assert.equal(cycle.status, 'pending')
      assert.equal(cycle.pct, 93.5)
      assert.equal(cycle.tmuxPaneId, '%7')
      const later = new Date(Date.parse(cycle.issuedAt) + 1_000).toISOString()
      const exact = { id: cycle.id, workspaceId: WS, agentId: 'agent-a', sessionId: 'sess-a', bindingId: 'binding-a', action: 'compact' as const, checkpointAt: later }

      for (const [field, value, reason] of [
        ['workspaceId', 'ws-other', 'workspace_mismatch'],
        ['agentId', 'agent-b', 'agent_mismatch'],
        ['sessionId', 'sess-b', 'session_mismatch'],
        ['bindingId', 'binding-b', 'binding_mismatch'],
        ['action', 'clear', 'action_mismatch']
      ] as const) {
        const refused = await lifecycle.acknowledgeCycle(deps, { ...exact, [field]: value })
        assert.equal(refused.ok, false)
        if (!refused.ok) assert.equal(refused.reason, reason, field)
      }
      const stale = await lifecycle.acknowledgeCycle(deps, { ...exact, checkpointAt: new Date(Date.parse(cycle.issuedAt) - 1_000).toISOString() })
      assert.equal(stale.ok, false)
      if (!stale.ok) assert.equal(stale.reason, 'checkpoint_predates_cycle')
      assert.equal((await lifecycle.getCycle(deps, cycle.id))?.status, 'pending', 'no refusal moved the cycle')

      const ok = await lifecycle.acknowledgeCycle(deps, exact)
      assert.equal(ok.ok, true)
      if (ok.ok) {
        assert.equal(ok.cycle.status, 'ready')
        assert.equal(ok.cycle.checkpointAt, later)
      }
      const replay = await lifecycle.acknowledgeCycle(deps, exact)
      assert.equal(replay.ok, false)
      if (!replay.ok) assert.equal(replay.reason, 'not_pending')

      const missing = await lifecycle.acknowledgeCycle(deps, { ...exact, id: '00000000-0000-4000-8000-000000000000' })
      assert.equal(missing.ok, false)
      if (!missing.ok) assert.equal(missing.reason, 'not_found')
    } finally {
      await db.close()
    }
  })

  test(`${engine.name}: explicit READY compact refresh preserves issuance and refuses other identities or command ownership`, async () => {
    const { db, deps } = await newStore()
    try {
      const cycle = await lifecycle.createCycle(deps, { ...issued, family: 'codex' })
      const exact = { id: cycle.id, workspaceId: WS, agentId: cycle.agentId, sessionId: cycle.sessionId,
        bindingId: cycle.bindingId, action: 'compact' as const, checkpointAt: new Date().toISOString() }
      assert.equal((await lifecycle.acknowledgeCycle(deps, exact)).ok, true)
      const before = (await lifecycle.getCycle(deps, cycle.id))!
      for (const wrong of [{ agentId: 'foreign' }, { sessionId: 'foreign' }, { bindingId: 'foreign' },
        { workspaceId: 'foreign' }, { action: 'clear' as const }, { checkpointAt: 'invalid' },
        { checkpointAt: new Date(Date.now() + 60_000).toISOString() },
        { checkpointAt: new Date(Date.parse(cycle.issuedAt) - 1).toISOString() }]) {
        assert.equal((await lifecycle.acknowledgeCycle(deps, { ...exact, refreshReady: true, ...wrong })).ok, false)
      }
      const refreshed = await lifecycle.acknowledgeCycle(deps, { ...exact, refreshReady: true, checkpointAt: new Date().toISOString() })
      assert.equal(refreshed.ok, true)
      for (const field of ['issuedAt', 'acknowledgedAt', 'mode', 'threshold', 'bindingId', 'sessionId'] as const) {
        assert.equal(refreshed.cycle[field], before[field], field)
      }
      const claim = await lifecycle.claimCycleCommand(deps, refreshed.cycle)
      assert.ok(claim)
      assert.equal((await lifecycle.acknowledgeCycle(deps, { ...exact, refreshReady: true })).ok, false, 'claim cannot be overwritten')
      assert.equal((await lifecycle.getCycle(deps, cycle.id))?.lastOutcome, claim)
      await lifecycle.settleCycleCommand(deps, { id: cycle.id, claim: claim!, attempted: true, outcome: 'command_submission_uncertain:test' })
      assert.equal((await lifecycle.acknowledgeCycle(deps, { ...exact, refreshReady: true })).ok, false)
      assert.equal((await lifecycle.getCycle(deps, cycle.id))?.status, 'command_delivered')
      for (const status of ['completed', 'expired', 'superseded', 'awaiting_operator'] as const) {
        const terminal = await lifecycle.createCycle(deps, { ...issued, family: 'codex', agentId: `agent-${status}` })
        await lifecycle.transitionCycle(deps, terminal.id, ['pending'], status, 'fixture')
        assert.equal((await lifecycle.acknowledgeCycle(deps, { ...exact, id: terminal.id, agentId: terminal.agentId, refreshReady: true })).ok, false, status)
      }
      for (const mode of ['advisory', 'disabled'] as const) {
        const manual = await lifecycle.createCycle(deps, { ...issued, family: 'codex', mode, agentId: `agent-${mode}` })
        const ack = { ...exact, id: manual.id, agentId: manual.agentId, checkpointAt: new Date().toISOString() }
        assert.equal((await lifecycle.acknowledgeCycle(deps, ack)).ok, true)
        assert.equal((await lifecycle.acknowledgeCycle(deps, { ...ack, refreshReady: true })).ok, false, 'issued mode cannot be upgraded')
      }
    } finally { await db.close() }
  })

  test(`${engine.name}: transitions have exactly one winner and delivery is stamped once`, async () => {
    const { db, deps } = await newStore()
    try {
      const cycle = await lifecycle.createCycle(deps, issued)
      assert.equal(await lifecycle.markCycleDelivered(deps, cycle.id), true)
      assert.equal(await lifecycle.markCycleDelivered(deps, cycle.id), false, 'a delivered cycle is not re-stamped')
      const [first, second] = await Promise.all([
        lifecycle.transitionCycle(deps, cycle.id, ['pending'], 'superseded', 'superseded:a'),
        lifecycle.transitionCycle(deps, cycle.id, ['pending'], 'ready', 'acknowledged')
      ])
      assert.equal(Number(first) + Number(second), 1, 'only one racer moves a cycle')
      // The PostgreSQL fixture keeps one schema per config, so earlier tests' cycles are still here.
      assert.equal((await lifecycle.listOpenCycles(deps, WS)).filter((open) => open.id === cycle.id).length, first ? 0 : 1)
    } finally {
      await db.close()
    }
  })

  test(`${engine.name}: Claude instruction claims arbitrate a cycle and release only for a no-write refusal`, async () => {
    const { db, deps } = await newStore()
    try {
      const cycle = await lifecycle.createCycle(deps, issued)
      assert.equal(cycle.instructionReserved, undefined)
      for (const changed of [
        { workspaceId: 'foreign' }, { sessionId: 'foreign' }, { agentId: 'foreign' },
        { bindingId: 'foreign' }, { tmuxPaneId: '%8' }, { mode: 'advisory' as const },
        { lastOutcome: 'stale snapshot' }
      ]) {
        assert.equal(await lifecycle.claimCycleInstruction(deps, { ...cycle, ...changed }), null)
      }
      const contenders = await Promise.all([
        lifecycle.claimCycleInstruction(deps, cycle),
        lifecycle.claimCycleInstruction(deps, { ...cycle })
      ])
      assert.equal(contenders.filter(Boolean).length, 1)
      const won = contenders[0] ?? contenders[1]!
      const reserved = (await lifecycle.getCycle(deps, cycle.id))!
      assert.equal(reserved.instructionReserved, true)
      assert.equal(reserved.deliveredAt, undefined)
      assert.equal(await lifecycle.claimCycleInstruction(deps, reserved), null, 'fresh read has no replay authority')
      await lifecycle.recordCycleOutcome(deps, cycle.id, 'losing_scheduler', true)
      assert.deepEqual(await lifecycle.getCycle(deps, cycle.id), reserved)
      assert.equal(await lifecycle.settleCycleInstruction(deps, {
        id: cycle.id, claim: 'wrong token', attempted: false, verified: false, reason: 'target_busy'
      }), false)
      assert.equal(await lifecycle.settleCycleInstruction(deps, {
        id: cycle.id, claim: won, attempted: false, verified: false, reason: 'delivery_write_failed'
      }), true)
      const retryable = (await lifecycle.getCycle(deps, cycle.id))!
      assert.equal(retryable.instructionReserved, undefined)
      assert.equal(retryable.lastOutcome, 'deferred:before_write:delivery_write_failed')
      const nextClaim = await lifecycle.claimCycleInstruction(deps, retryable)
      assert.ok(nextClaim)
      assert.notEqual(nextClaim, won)
      assert.equal(await lifecycle.settleCycleInstruction(deps, {
        id: cycle.id, claim: nextClaim, attempted: true, verified: false, reason: 'target_busy_before_submit'
      }), true)
      const pending = (await lifecycle.getCycle(deps, cycle.id))!
      assert.equal(pending.lastOutcome, 'deferred:target_busy_before_submit')
      assert.equal(pending.instructionReserved, true)
      assert.equal(pending.deliveredAt, undefined)
      assert.equal(await lifecycle.claimCycleInstruction(deps, pending), null)
    } finally { await db.close() }
  })

  test(`${engine.name}: late verified Claude compact delivery preserves the acknowledged transition`, async () => {
    const { db, deps } = await newStore()
    try {
      const cycle = await lifecycle.createCycle(deps, { ...issued, family: 'claude', action: 'compact' })
      const claim = await lifecycle.claimCycleInstruction(deps, cycle)
      assert.ok(claim)
      const proofAt = new Date().toISOString()
      assert.equal(await lifecycle.transitionCycle(deps, cycle.id, ['pending'], 'ready', 'acknowledged', {
        acknowledgedAt: proofAt, checkpointAt: proofAt
      }), true)
      assert.equal(await lifecycle.transitionCycle(deps, cycle.id, ['ready'], 'awaiting_operator', 'awaiting_operator:advisory_mode'), true)
      const before = (await lifecycle.getCycle(deps, cycle.id))!
      assert.equal(before.deliveredAt, undefined)
      await lifecycle.recordCycleOutcome(deps, cycle.id, 'deferred:prompt_insertion_unverified', true)
      assert.deepEqual(await lifecycle.getCycle(deps, cycle.id), before)
      assert.equal(await lifecycle.markCycleDelivered(deps, cycle.id), false)
      const receipt = { id: cycle.id, claim, attempted: true, verified: true, reason: 'unused after verification' }
      assert.equal(await lifecycle.settleCycleInstruction(deps, receipt), true)
      const after = (await lifecycle.getCycle(deps, cycle.id))!
      assert.ok(after.deliveredAt)
      assert.equal(after.instructionReserved, undefined)
      assert.deepEqual({ ...after, deliveredAt: undefined }, { ...before, instructionReserved: undefined })
      assert.equal(await lifecycle.settleCycleInstruction(deps, receipt), false)
    } finally { await db.close() }
  })

  test(`${engine.name}: only awaiting-operator cycles past the TTL expire`, async () => {
    const { db, deps } = await newStore()
    try {
      const waiting = await lifecycle.createCycle(deps, issued)
      const fresh = await lifecycle.createCycle(deps, { ...issued, agentId: 'agent-b', bindingId: 'binding-b' })
      const pending = await lifecycle.createCycle(deps, { ...issued, agentId: 'agent-c', bindingId: 'binding-c' })
      const acknowledgedAt = new Date(Date.now() - lifecycle.AWAITING_OPERATOR_TTL_MS - 60_000).toISOString()
      await lifecycle.transitionCycle(deps, waiting.id, ['pending'], 'awaiting_operator', 'awaiting_operator:advisory_mode', { acknowledgedAt })
      await lifecycle.transitionCycle(deps, fresh.id, ['pending'], 'awaiting_operator', 'awaiting_operator:advisory_mode', { acknowledgedAt: new Date().toISOString() })
      // Noting an outcome must not reset the clock.
      await lifecycle.recordCycleOutcome(deps, waiting.id, 'noted')

      assert.ok(await lifecycle.expireAwaitingOperatorCycles(deps, WS, Date.now()) >= 1)
      assert.equal((await lifecycle.getCycle(deps, waiting.id))?.status, 'expired')
      assert.equal((await lifecycle.getCycle(deps, fresh.id))?.status, 'awaiting_operator')
      assert.equal((await lifecycle.getCycle(deps, pending.id))?.status, 'pending', 'a pending cycle is not an operator item')
    } finally {
      await db.close()
    }
  })
}
