import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { upsertAgentCheckpoint } from '../src/core/agent-checkpoint.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { createTestMemoryDb } from './support/memory-db.js'

// State/store and scripted service only. No HTTP server, socket, provider or native pane.
async function fixture() {
  const db = await createTestMemoryDb()
  const deps = { adapter: db.getAdapter() }
  const ws = 'ready-checkpoint-refresh'
  const now = new Date().toISOString()
  db.getAdapter().requireSqlite().prepare(`INSERT INTO workspaces (id,title,namespace,created_at,updated_at) VALUES (?,?,?,?,?)`).run(ws, ws, 'work', now, now)
  const agent = { id: 'codex-ready', workspaceId: ws, sessionId: 'session-ready', family: 'codex', status: 'active', roles: ['dev'] }
  const binding = { id: 'binding-ready', workspaceId: ws, agentId: agent.id, sessionId: agent.sessionId,
    tmuxPaneId: '%900398', status: 'live', contextUsage: { source: 'codex-rollout', calibrated: true, pct: 90, usedTokens: 90_000, windowTokens: 100_000, measuredAt: now, sourceEventAt: now } }
  const session = { sessionId: agent.sessionId, workspaceId: ws, agentId: agent.id, status: 'active', primaryPaneId: binding.tmuxPaneId }
  const workspace = { id: ws, leadAgentId: agent.id, metadata: { contextPolicy: { mode: 'automatic' } } }
  const service = Object.create(MemoryService.prototype) as MemoryService
  Object.assign(service, {
    // The lead's checkpoint ACK checks all three maps for pending wake recovery.
    leadContextBlockerState: new Map(),
    leadWakeRefusals: new Map(),
    leadPendingMilestones: new Map(),
    options: { namespace: 'work' }, getAdapter: () => deps.adapter,
    getAgentInstanceByIdAsync: async () => agent, getWorkspaceByIdAsync: async () => workspace,
    getRuntimeSessionByIdAsync: async () => session, getTerminalBinding: async () => binding,
    getTerminalBindingById: async () => binding, listTerminalBindings: async () => [binding],
    getTaskGraphAsync: async () => ({ tasks: [] })
  })
  const cycle = await lifecycle.createCycle(deps, { workspaceId: ws, agentId: agent.id, sessionId: agent.sessionId,
    bindingId: binding.id, tmuxPaneId: binding.tmuxPaneId, family: 'codex', action: 'compact', mode: 'automatic', threshold: 75, pct: 90 })
  const write = () => upsertAgentCheckpoint(deps, { workspaceId: ws, agentId: agent.id, sessionId: agent.sessionId,
    status: 'source only', nextSteps: ['preserve the current exact candidate'] })
  const ack = (checkpointRecordId?: string) => service.acknowledgeContextLifecycleCycleAsync({
    workspaceId: ws, agentId: agent.id, runtimeSessionId: agent.sessionId, cycleId: cycle.id, action: 'compact', checkpointRecordId
  })
  const refreshUsage = async () => {
    await new Promise(resolve => setTimeout(resolve, 2))
    binding.contextUsage.sourceEventAt = new Date().toISOString()
    binding.contextUsage.measuredAt = binding.contextUsage.sourceEventAt
  }
  const continuation = () => service.getAgentContinuationAsync({ workspaceId: ws, agentId: agent.id, runtimeSessionId: agent.sessionId })
  return { db, deps, ws, service, agent, binding, session, workspace, cycle, write, ack, continuation, refreshUsage }
}

test('same READY cycle refresh binds the new exact record; unrelated continuity requests recheckpoint and never drives compact', async () => {
  const f = await fixture()
  try {
    const first = await f.write()
    assert.equal((await f.ack(first.recordId)).ok, true)
    const original = (await lifecycle.getCycle(f.deps, f.cycle.id))!
    assert.equal('checkpointRefreshRequired' in await f.continuation(), false)
    const unrelated = await f.write()
    assert.notEqual(unrelated.recordId, first.recordId)
    assert.equal(unrelated.lifecycleCycleId, undefined)
    const c = await f.continuation()
    assert.ok('checkpointRefreshRequired' in c)
    if ('checkpointRefreshRequired' in c) assert.equal(c.checkpointRefreshRequired.cycleId, f.cycle.id)
    assert.equal((await f.ack()).ok, false, 'legacy ACK without this-call record proof cannot refresh READY')
    assert.deepEqual(await f.ack(first.recordId), { ok: false, reason: 'checkpoint_changed' })
    const claim = await lifecycle.claimCycleCommand(f.deps, (await lifecycle.getCycle(f.deps, f.cycle.id))!)
    assert.ok(claim)
    assert.equal(await (f.service as any).codexCompactCycleIsCurrentAsync(f.cycle, claim), false, 'unrelated latest record never authorizes a command')
    await lifecycle.settleCycleCommand(f.deps, { id: f.cycle.id, claim: claim!, attempted: false, outcome: 'deferred:fixture' })
    const fresh = await f.write()
    assert.equal((await f.ack(fresh.recordId)).ok, true)
    const again = await f.write()
    assert.equal((await f.ack(again.recordId)).ok, true, 'repeated explicit READY refresh stays recoverable')
    const latest = await f.service.getLatestAgentCheckpoint({ workspaceId: f.ws, agentId: f.agent.id })
    const refreshed = (await lifecycle.getCycle(f.deps, f.cycle.id))!
    assert.equal(latest?.recordId, again.recordId)
    assert.equal(latest?.lifecycleCycleId, f.cycle.id)
    assert.equal(refreshed.checkpointAt, latest?.updatedAt)
    assert.equal(refreshed.acknowledgedAt, original.acknowledgedAt)
    assert.equal(refreshed.issuedAt, original.issuedAt)
    assert.equal('checkpointRefreshRequired' in await f.continuation(), false)
    const refreshedClaim = await lifecycle.claimCycleCommand(f.deps, refreshed)
    assert.ok(refreshedClaim)
    await f.refreshUsage()
    assert.equal(await (f.service as any).codexCompactCycleIsCurrentAsync(refreshed, refreshedClaim), true)
    f.binding.contextUsage.sourceEventAt = '2000-01-01T00:00:00.000Z'
    assert.equal(await (f.service as any).codexCompactCycleIsCurrentAsync(refreshed, refreshedClaim), false, 'refresh does not bypass source-event freshness')
    assert.equal((await f.ack(again.recordId)).ok, false, 'in-flight claim stays owned')
  } finally { await f.db.close() }
})

for (const change of ['binding', 'session', 'mode', 'pane'] as const) {
  test(`READY refresh refuses changed ${change} and cannot silently upgrade authority`, async () => {
    const f = await fixture()
    try {
      const first = await f.write()
      assert.equal((await f.ack(first.recordId)).ok, true)
      const before = (await lifecycle.getCycle(f.deps, f.cycle.id))!
      const fresh = await f.write()
      if (change === 'binding') f.binding.id = 'replacement-binding'
      if (change === 'session') f.session.status = 'ended'
      if (change === 'mode') f.workspace.metadata.contextPolicy.mode = 'advisory'
      if (change === 'pane') f.binding.tmuxPaneId = '%900399'
      assert.equal((await f.ack(fresh.recordId)).ok, false)
      assert.equal((await f.service.getLatestAgentCheckpoint({ workspaceId: f.ws, agentId: f.agent.id }))?.lifecycleCycleId, undefined)
      assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.checkpointAt, before.checkpointAt)
    } finally { await f.db.close() }
  })
}


test('a concurrent newer record after ACK is not attached or reported ready', async () => {
  const f = await fixture()
  try {
    const first = await f.write()
    const read = f.service.getLatestAgentCheckpoint.bind(f.service)
    let reads = 0
    f.service.getLatestAgentCheckpoint = async (input) => {
      if (++reads === 2) await f.write()
      return read(input)
    }
    assert.deepEqual(await f.ack(first.recordId), { ok: false, reason: 'checkpoint_changed' })
    const latest = await read({ workspaceId: f.ws, agentId: f.agent.id })
    assert.notEqual(latest?.recordId, first.recordId)
    assert.equal(latest?.lifecycleCycleId, undefined)
    assert.equal('checkpointRefreshRequired' in await f.continuation(), true)
    const ready = (await lifecycle.getCycle(f.deps, f.cycle.id))!
    assert.equal(ready.status, 'ready', 'checkpoint_changed refuses this call proof, not the already-acknowledged cycle state')
    const claim = await lifecycle.claimCycleCommand(f.deps, ready)
    assert.ok(claim)
    await f.refreshUsage()
    assert.equal(await (f.service as any).codexCompactCycleIsCurrentAsync(ready, claim), false, 'READY state alone never authorizes a command')
    await lifecycle.settleCycleCommand(f.deps, { id: ready.id, claim: claim!, attempted: false, outcome: 'deferred:fixture' })
    const fresh = await f.write()
    assert.equal((await f.ack(fresh.recordId)).ok, true, 'an explicit fresh checkpoint safely recovers attachment supersession')
  } finally { await f.db.close() }
})


test('a stale refresh cannot rewind a concurrent winner even with identical updated_at and outcome', async (t) => {
  const f = await fixture()
  try {
    const first = await f.write()
    assert.equal((await f.ack(first.recordId)).ok, true)
    const database = f.deps.adapter.requireSqlite()
    const prepare = database.prepare.bind(database)
    const clock = Date.now()
    const at = (offset: number) => new Date(clock + offset).toISOString()
    const issuedAt = at(-1000)
    const initialAt = at(-800)
    const checkpointA = at(-500)
    const checkpointB = at(-300)
    const sameVersion = at(-100)
    // Pin a valid source schedule without relying on timers or the wall clock landing in one tick.
    prepare(`UPDATE context_lifecycle_cycles SET issued_at = ?, checkpoint_at = ?, acknowledged_at = ?,
      updated_at = ?, last_outcome = 'checkpoint_refreshed' WHERE id = ?`).run(issuedAt, initialAt, at(-700), sameVersion, f.cycle.id)
    const a = await f.write()
    prepare('UPDATE agent_checkpoint SET updated_at = ? WHERE record_id = ?').run(checkpointA, a.recordId)
    const winnerRecord = randomUUID()
    let interleaved = 0
    t.mock.method(database, 'prepare', (sql: string) => {
      const statement = prepare(sql)
      if (sql.includes('SET checkpoint_at = ?')) {
        const run = statement.run.bind(statement)
        t.mock.method(statement, 'run', (...params: any[]) => {
          if (interleaved++ === 0) {
            // B completes after A read but immediately before A's UPDATE. Retain exactly the
            // observed version AND outcome so only an atomic proof comparison prevents rewind.
            prepare(`UPDATE context_lifecycle_cycles SET checkpoint_at = ?, updated_at = ?,
              last_outcome = 'checkpoint_refreshed' WHERE id = ?`).run(checkpointB, sameVersion, f.cycle.id)
            prepare(`UPDATE agent_checkpoint SET record_id = ?, updated_at = ?, lifecycle_cycle_id = ?
              WHERE workspace_id = ? AND agent_id = ?`).run(winnerRecord, checkpointB, f.cycle.id, f.ws, f.agent.id)
          }
          return run(...params)
        })
      }
      return statement
    })
    assert.deepEqual(await f.ack(a.recordId), { ok: false, reason: 'checkpoint_refresh_not_current' })
    assert.equal(interleaved, 1, 'competing proof was installed between read and CAS')
    const winner = (await lifecycle.getCycle(f.deps, f.cycle.id))!
    const latest = await f.service.getLatestAgentCheckpoint({ workspaceId: f.ws, agentId: f.agent.id })
    assert.equal(winner.updatedAt, sameVersion)
    assert.equal(winner.checkpointAt, checkpointB)
    assert.equal(latest?.recordId, winnerRecord)
    assert.equal(latest?.updatedAt, winner.checkpointAt)
    assert.equal(latest?.lifecycleCycleId, winner.id)
    assert.equal('checkpointRefreshRequired' in await f.continuation(), false)
    const claim = await lifecycle.claimCycleCommand(f.deps, winner)
    assert.ok(claim)
    await f.refreshUsage()
    assert.equal(await (f.service as any).codexCompactCycleIsCurrentAsync(winner, claim), true, 'B record/proof remains usable by the unchanged predicate')
  } finally { await f.db.close() }
})


for (const replay of ['claude', 'clear', 'advisory', 'without-record', 'command'] as const) {
  test(`non-refreshable READY ${replay} replay preserves the store refusal without refresh recipient checks`, async () => {
    const f = await fixture()
    try {
      const first = await f.write()
      assert.equal((await f.ack(first.recordId)).ok, true)
      const database = f.deps.adapter.requireSqlite()
      if (replay === 'claude') database.prepare("UPDATE context_lifecycle_cycles SET family = 'claude', tmux_pane_id = NULL WHERE id = ?").run(f.cycle.id)
      if (replay === 'clear') database.prepare("UPDATE context_lifecycle_cycles SET action = 'clear' WHERE id = ?").run(f.cycle.id)
      if (replay === 'advisory') database.prepare("UPDATE context_lifecycle_cycles SET mode = 'advisory' WHERE id = ?").run(f.cycle.id)
      if (replay === 'command') database.prepare("UPDATE context_lifecycle_cycles SET last_outcome = 'command_claim:owned' WHERE id = ?").run(f.cycle.id)
      const before = (await lifecycle.getCycle(f.deps, f.cycle.id))!
      const fresh = await f.write()
      f.service.getRuntimeSessionByIdAsync = async () => assert.fail('non-refreshable replay must not run READY recipient validation')
      assert.deepEqual(await f.ack(replay === 'without-record' ? undefined : fresh.recordId), {
        ok: false, reason: 'not_pending'
      })
      const after = (await lifecycle.getCycle(f.deps, f.cycle.id))!
      assert.equal(after.status, before.status)
      assert.equal(after.checkpointAt, before.checkpointAt)
      assert.equal(after.lastOutcome, before.lastOutcome)
      assert.equal((await f.service.getLatestAgentCheckpoint({ workspaceId: f.ws, agentId: f.agent.id }))?.lifecycleCycleId, undefined)
    } finally { await f.db.close() }
  })
}


test('pending ACK retains optional checkpoint session semantics; explicit READY refresh still requires the exact session', async () => {
  const f = await fixture()
  try {
    const database = f.deps.adapter.requireSqlite()
    const first = await f.write()
    database.prepare('UPDATE agent_checkpoint SET session_id = NULL WHERE record_id = ?').run(first.recordId)
    assert.equal((await f.ack(first.recordId)).ok, true, 'pending ACK keeps the original transport/binding authorization contract')
    const before = (await lifecycle.getCycle(f.deps, f.cycle.id))!
    const fresh = await f.write()
    database.prepare('UPDATE agent_checkpoint SET session_id = NULL WHERE record_id = ?').run(fresh.recordId)
    assert.deepEqual(await f.ack(fresh.recordId), { ok: false, reason: 'checkpoint_session_mismatch' })
    assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.checkpointAt, before.checkpointAt)
    assert.equal((await f.service.getLatestAgentCheckpoint({ workspaceId: f.ws, agentId: f.agent.id }))?.lifecycleCycleId, undefined)
    database.prepare('UPDATE agent_checkpoint SET session_id = ? WHERE record_id = ?').run('foreign-session', fresh.recordId)
    assert.deepEqual(await f.ack(fresh.recordId), { ok: false, reason: 'checkpoint_session_mismatch' }, 'a named foreign session is also refused for READY refresh')
    const own = await f.write()
    assert.equal((await f.ack(own.recordId)).ok, true, 'fresh own-session READY refresh remains available')
  } finally { await f.db.close() }
})


for (const persistedSession of ['missing', 'own'] as const) {
  test(`a pending-observed ACK cannot upgrade to READY refresh after another ACK wins (${persistedSession} persisted session)`, async (t) => {
    const f = await fixture()
    try {
      const first = await f.write()
      const database = f.deps.adapter.requireSqlite()
      const prepare = database.prepare.bind(database)
      if (persistedSession === 'missing') prepare('UPDATE agent_checkpoint SET session_id = NULL WHERE record_id = ?').run(first.recordId)
      let cycleReads = 0
      let winnerWrites = 0
      t.mock.method(database, 'prepare', (sql: string) => {
        const statement = prepare(sql)
        if (sql === 'SELECT * FROM context_lifecycle_cycles WHERE id = ?') {
          const all = statement.all.bind(statement)
          t.mock.method(statement, 'all', (...params: any[]) => {
            if (++cycleReads === 2) {
              // A already observed pending in the service. Script B's completed initial ACK
              // and exact-record attachment immediately before A's store reads the cycle.
              const at = new Date().toISOString()
              winnerWrites += prepare(`UPDATE context_lifecycle_cycles SET status = 'ready', checkpoint_at = ?,
                acknowledged_at = ?, updated_at = ?, last_outcome = 'acknowledged'
                WHERE id = ? AND status = 'pending'`).run(first.updatedAt, at, at, f.cycle.id).changes
              prepare('UPDATE agent_checkpoint SET lifecycle_cycle_id = ? WHERE record_id = ?').run(f.cycle.id, first.recordId)
            }
            return all(...params)
          })
        }
        return statement
      })
      assert.deepEqual(await f.ack(first.recordId), { ok: false, reason: 'not_pending' })
      assert.equal(winnerWrites, 1, 'B changed pending to READY between the service and store reads')
      const winner = (await lifecycle.getCycle(f.deps, f.cycle.id))!
      assert.equal(winner.status, 'ready')
      assert.equal(winner.lastOutcome, 'acknowledged', 'A must not turn the initial ACK into checkpoint_refreshed')
      assert.equal(winner.checkpointAt, first.updatedAt)
      const latest = await f.service.getLatestAgentCheckpoint({ workspaceId: f.ws, agentId: f.agent.id })
      assert.equal(latest?.recordId, first.recordId)
      assert.equal(latest?.lifecycleCycleId, f.cycle.id, 'the concurrent winner attachment is untouched')
      if (persistedSession === 'missing') {
        assert.deepEqual(await f.ack(first.recordId), { ok: false, reason: 'checkpoint_session_mismatch' }, 'an explicit observed-READY replay still requires exact session proof')
      }
      const own = await f.write()
      assert.equal((await f.ack(own.recordId)).ok, true, 'a later explicit observed-READY own-session refresh is validated normally')
    } finally { await f.db.close() }
  })
}


test('legacy pending ACK without an optional record ID does not certify or require record attachment', async () => {
  const f = await fixture()
  try {
    const first = await f.write()
    f.deps.adapter.requireSqlite().prepare('UPDATE agent_checkpoint SET record_id = NULL, session_id = NULL WHERE record_id = ?').run(first.recordId)
    assert.equal((await f.ack()).ok, true, 'legacy pending ACK retains the optional-record contract')
    assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.status, 'ready')
    const latest = await f.service.getLatestAgentCheckpoint({ workspaceId: f.ws, agentId: f.agent.id })
    assert.equal(latest?.recordId, undefined)
    assert.equal(latest?.lifecycleCycleId, undefined, 'no record attachment was performed or certified')
    assert.deepEqual(await f.ack(), { ok: false, reason: 'not_pending' })
  } finally { await f.db.close() }
})
