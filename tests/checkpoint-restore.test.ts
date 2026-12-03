import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describeAgentContinuation, attachCheckpointCycle } from '../src/core/agent-checkpoint.js'
import { MIGRATIONS } from '../src/db/migrations.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { formatAgentContinuationBlock } from '../scripts/lib/format-checkpoint.mjs'
import { withHarness, mint, openTransport, callTool, PANE, OTHER_PANE, runSql } from './support/identity-adopt-harness.js'

const checkpointFields = {
  activeTaskId: 'frozen-candidate', status: 'ready_for_review',
  nextSteps: Array.from({ length: 8 }, (_, i) => `step ${i}: preserve exact candidate; ${'important detail '.repeat(25)}`.trim()),
  touchedFiles: ['INTEGRATION.md', 'src/core/service.ts'], openQuestions: ['Independent review and QA remain required.']
}

async function bind(h: Parameters<Parameters<typeof withHarness>[0]>[0], agentId: string, sessionId: string, pane = PANE) {
  const proof = await mint(h, agentId, pane, sessionId)
  const transport = await openTransport(h.base)
  assert.ok(proof.ok)
  if (!proof.ok) throw new Error('mint refused')
  const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: proof.proof })
  assert.equal(adopted.ok, true)
  return transport
}

function full(delivery: any) {
  return delivery.kind === 'inline' ? delivery.data : JSON.parse(readFileSync(delivery.cachedPath, 'utf8'))
}

test('fresh verified check-in restores complete own checkpoint despite shifted memory lines, before queue instructions', async () => {
  await withHarness(async (h) => {
    const sessionId = 'checkpoint-clear-own'
    const agentId = await h.hookRegister(sessionId, PANE)
    const transport = await bind(h, agentId, sessionId)
    const binding = (await h.service.listTerminalBindings(h.workspaceId)).find(b => b.agentId === agentId)!
    const cycle = await lifecycle.createCycle({ adapter: h.service.getAdapter() }, {
      workspaceId: h.workspaceId, agentId, sessionId, bindingId: binding.id, tmuxPaneId: PANE,
      family: 'claude', action: 'clear', mode: 'advisory', threshold: 45, pct: 50
    })
    const receipt = await callTool(h.base, transport, 'capture_checkpoint', {
      workspaceId: h.workspaceId, trigger: 'manual_clear', ...checkpointFields,
      contextLifecycleCycleId: cycle.id, contextLifecycleAction: 'clear'
    })
    assert.equal(receipt.perAgentCheckpoint, 'written')
    assert.equal(receipt.contextLifecycle.status, 'ready')
    assert.ok(receipt.checkpointRef.checkpointId)
    assert.equal(receipt.checkpointRef.sessionId, sessionId)
    // Model context is gone; a new earned transport reads current durable state. Markdown
    // has moved and even contains a wrong agent's continuation: neither is a retrieval key.
    appendFileSync(join(dirname(h.logDir), 'MEMORY.md'), '\n'.repeat(1200) + 'Wrong agent checkpoint at the former line.\n')
    const fresh = await bind(h, agentId, sessionId)
    const work = await callTool(h.base, fresh, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, cursor: 'full' })
    assert.ok(work.continuation, 'first post-clear check-in must deliver the complete own-agent checkpoint')
    assert.equal(Object.keys(work)[0], 'continuation', 'continuation must precede work instructions')
    const restored = full(work.continuation)
    assert.equal(restored.agentId, agentId)
    assert.equal(restored.workspaceId, h.workspaceId)
    assert.deepEqual(restored.checkpoint.nextSteps, checkpointFields.nextSteps, 'no item/character clipping')
    assert.deepEqual(restored.checkpoint.touchedFiles, checkpointFields.touchedFiles)
    assert.deepEqual(restored.checkpoint.openQuestions, checkpointFields.openQuestions)
    assert.equal(restored.lifecycle.cycleId, cycle.id)
    assert.equal(restored.lifecycle.sessionId, sessionId)
    assert.equal(restored.lifecycle.checkpointAt, restored.checkpoint.updatedAt)
    assert.equal(restored.checkpointId, restored.checkpoint.recordId)
    assert.equal(restored.checkpointId, receipt.checkpointRef.checkpointId)
    assert.ok(formatAgentContinuationBlock(work.continuation).join('\n').includes(checkpointFields.nextSteps[7]))
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, sessionId)
  })
})

test('receipt, inline and queue file-ref modes all keep continuation outside queue compaction', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('cp-modes', PANE, ['lead', 'dev'])
    const transport = await bind(h, agentId, 'cp-modes')
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'pre_compact', ...checkpointFields })
    for (let i = 0; i < 24; i++) await h.service.createTaskAsync({
      listId: `work::workspace-${h.workspaceId}`, title: `assigned ${i} ${'title '.repeat(40)}`, status: 'ready',
      metadata: { workspaceId: h.workspaceId, assignedAgentId: agentId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    for (const responseMode of ['receipt', 'inline', 'file-ref']) {
      const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, cursor: 'full', detail: 'full', responseMode })
      assert.deepEqual(full(work.continuation).checkpoint.nextSteps, checkpointFields.nextSteps)
      if (responseMode === 'file-ref') assert.equal(work.kind, 'file-ref')
      // The quiet mode may retain a cheaper queue file-ref; continuation still travels in full.
    }
  })
})

test('large checkpoint has a complete dedicated file and stable own-transport fallback reports supersession', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('cp-large', PANE)
    const transport = await bind(h, agentId, 'cp-large')
    const longSteps = Array.from({ length: 30 }, (_, i) => `${i} ${'exact detail '.repeat(100)}`.trim())
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'pre_compact', nextSteps: longSteps })
    const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId })
    assert.equal(work.continuation.kind, 'file-ref')
    assert.deepEqual(full(work.continuation).checkpoint.nextSteps, longSteps)
    assert.match(formatAgentContinuationBlock(work.continuation).join('\n'), /read cachedPath completely now/)
    const ref = work.continuation.summary.ref
    const retrieved = await callTool(h.base, transport, ref.tool, ref.args)
    assert.equal(full(retrieved).requestedCheckpointSuperseded, false)
    assert.deepEqual(full(retrieved).checkpoint.nextSteps, longSteps)
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'pre_compact', nextSteps: ['new latest checkpoint'] })
    const latest = full(await callTool(h.base, transport, ref.tool, ref.args))
    assert.equal(latest.requestedCheckpointSuperseded, true)
    assert.deepEqual(latest.checkpoint.nextSteps, ['new latest checkpoint'])
    assert.notEqual(latest.checkpointId, work.continuation.summary.checkpointId)
  })
})

test('absent, foreign and unbound checkpoints are explicit and cannot adopt identity', async () => {
  await withHarness(async (h) => {
    const own = await h.hookRegister('cp-absent-own', PANE)
    const peer = await h.hookRegister('cp-foreign', OTHER_PANE)
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: peer, trigger: 'pre_compact', nextSteps: ['foreign private continuation'] })
    const unbound = await openTransport(h.base)
    assert.equal((await callTool(h.base, unbound, 'agent_checkpoint_get', { workspaceId: h.workspaceId })).error, 'unbound_caller')
    assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(unbound), null)
    const transport = await bind(h, own, 'cp-absent-own')
    const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId: own })
    assert.equal(full(work.continuation).state, 'absent')
    assert.equal(work.data.ok, true, 'missing checkpoint does not block the queue')
    assert.doesNotMatch(JSON.stringify(work), /foreign private continuation/)
    const mismatch = await callTool(h.base, transport, 'agent_checkpoint_get', { workspaceId: 'foreign-workspace' })
    assert.equal(mismatch.error, 'checkpoint_workspace_identity_mismatch')
  })
})

test('stale and superseded lifecycle records remain context and retain exact provenance', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('cp-old-session', PANE)
    const binding = (await h.service.listTerminalBindings(h.workspaceId)).find(b => b.agentId === agentId)!
    const cycle = await lifecycle.createCycle({ adapter: h.service.getAdapter() }, {
      workspaceId: h.workspaceId, agentId, sessionId: 'cp-old-session', bindingId: binding.id, tmuxPaneId: PANE,
      family: 'claude', action: 'clear', mode: 'advisory', threshold: 45, pct: 50
    })
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'pre_compact', nextSteps: ['historical context'] })
    const checkpoint = (await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId }))!
    await h.service.acknowledgeContextLifecycleCycleAsync({ cycleId: cycle.id, workspaceId: h.workspaceId, agentId, runtimeSessionId: 'cp-old-session', action: 'clear' })
    await lifecycle.transitionCycle({ adapter: h.service.getAdapter() }, cycle.id, ['ready'], 'superseded', 'fixture superseded')
    const continuation = await h.service.getAgentContinuationAsync({ workspaceId: h.workspaceId, agentId, runtimeSessionId: 'different-current-session' })
    assert.notEqual(continuation.state, 'absent')
    if (continuation.state === 'absent') throw new Error('missing checkpoint')
    assert.equal(continuation.state, 'stale')
    assert.deepEqual(continuation.warnings, ['lifecycle_superseded', 'checkpoint_from_prior_runtime_session'])
    assert.equal(continuation.lifecycle?.cycleId, cycle.id)
    const aged = describeAgentContinuation({ workspaceId: h.workspaceId, agentId, checkpoint, nowMs: Date.parse(checkpoint.updatedAt) + 25 * 60 * 60 * 1000 })
    assert.equal(aged.state, 'stale')
    assert.deepEqual(aged.warnings, ['checkpoint_age_requires_reconciliation'])
    // Later own checkpoints overwrite old provenance rather than inheriting an earlier cycle.
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'pre_compact', nextSteps: ['latest without cycle'] })
    const latest = await h.service.getAgentContinuationAsync({ workspaceId: h.workspaceId, agentId })
    assert.notEqual(latest.state, 'absent')
    if (latest.state === 'absent') throw new Error('missing checkpoint')
    assert.equal(latest.lifecycle, undefined)
    assert.equal(latest.sessionCorrelation, 'checkpoint_record')
  })
})

test('a failed per-agent write cannot claim written or acknowledge a reset from an older checkpoint', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('cp-write-failed', PANE)
    const transport = await bind(h, agentId, 'cp-write-failed')
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'pre_compact', nextSteps: ['old checkpoint'] })
    await runSql(h, 'UPDATE agent_checkpoint SET updated_at = ? WHERE agent_id = ?', ['2000-01-01T00:00:00.000Z', agentId])
    // Service instances share the adapter; simulate the best-effort upsert failing while the
    // workspace digest still succeeds. The receipt must verify the row, not infer success.
    const adapter = h.service.getAdapter()
    const db = adapter.requireSqlite()
    db.prepare(`CREATE TRIGGER checkpoint_write_failure BEFORE INSERT ON agent_checkpoint BEGIN SELECT RAISE(FAIL, 'fixture write failure'); END`).run()
    const receipt = await callTool(h.base, transport, 'capture_checkpoint', {
      workspaceId: h.workspaceId, trigger: 'pre_compact', nextSteps: ['new checkpoint'],
      contextLifecycleCycleId: '11111111-2222-4333-8444-555555555555', contextLifecycleAction: 'compact'
    })
    assert.equal(receipt.perAgentCheckpoint, 'failed_write')
    assert.equal(receipt.contextLifecycle.reason, 'checkpoint_failed_write')
  })
})

test('legacy records have stable content identity without guessed session or cycle provenance', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('cp-legacy', PANE)
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'manual_clear', nextSteps: ['legacy continuation'] })
    await runSql(h, 'UPDATE agent_checkpoint SET record_id = NULL, session_id = NULL WHERE agent_id = ?', [agentId])
    const first = await h.service.getAgentContinuationAsync({ workspaceId: h.workspaceId, agentId })
    const second = await h.service.getAgentContinuationAsync({ workspaceId: h.workspaceId, agentId })
    assert.notEqual(first.state, 'absent')
    if (first.state === 'absent') throw new Error('missing checkpoint')
    assert.equal(first.sessionCorrelation, 'unrecorded')
    assert.equal(first.lifecycle, undefined)
    assert.match(first.checkpointId!, /^[a-f0-9]{64}$/)
    assert.equal(first.checkpointId, second.checkpointId)
    assert.deepEqual(first.checkpoint?.nextSteps, ['legacy continuation'])
  })
})

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: checkpoint migration preserves legacy continuation and is idempotent`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister(`cp-migrate-${engine}`, PANE)
      await runSql(h, 'DROP TABLE agent_checkpoint', [])
      await runSql(h, `CREATE TABLE agent_checkpoint (
        workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, active_task_id TEXT, status TEXT,
        touched_files_json TEXT NOT NULL DEFAULT '[]', next_steps_json TEXT NOT NULL DEFAULT '[]',
        open_questions_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, agent_id))`, [])
      await runSql(h, `INSERT INTO agent_checkpoint (workspace_id, agent_id, next_steps_json, updated_at)
        VALUES (?, ?, ?, ?)`, [h.workspaceId, agentId, JSON.stringify(['legacy task continuation']), '2026-10-08T22:00:00.000Z'])
      const migration = MIGRATIONS.find(entry => entry.id === '20261009_agent_checkpoint_identity')!
      const adapter = h.service.getAdapter()
      const connection = engine === 'sqlite' ? adapter.requireSqlite() : adapter.requirePostgres()
      await migration.up(connection, engine)
      await migration.up(connection, engine)
      const saved = await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId })
      assert.deepEqual(saved?.nextSteps, ['legacy task continuation'])
      assert.equal(saved?.recordId, undefined)
      await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'manual_clear', nextSteps: ['new exact continuation'] })
      const current = await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId })
      assert.ok(current?.recordId)
      assert.equal(current?.sessionId, `cp-migrate-${engine}`)
    }, { dbEngine: engine })
  })

  test(`${engine}: concurrent checkpoint supersession cannot inherit an older acknowledgement`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister(`cp-race-${engine}`, PANE)
      const input = { workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'manual_clear', nextSteps: ['same text, different records'] }
      await h.service.captureCheckpoint(input)
      const first = (await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId }))!
      await h.service.captureCheckpoint(input)
      const second = (await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId }))!
      assert.notEqual(first.recordId, second.recordId)
      await runSql(h, 'UPDATE agent_checkpoint SET updated_at = ? WHERE agent_id = ?', [first.updatedAt, agentId])
      await attachCheckpointCycle({ adapter: h.service.getAdapter() }, { workspaceId: h.workspaceId, agentId, recordId: first.recordId!, cycleId: 'older-cycle' })
      const latest = (await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId }))!
      assert.equal(latest.updatedAt, first.updatedAt, 'identical timestamps must not alias the records')
      assert.equal(latest.recordId, second.recordId)
      assert.equal(latest.lifecycleCycleId, undefined)
    }, { dbEngine: engine })
  })
}
