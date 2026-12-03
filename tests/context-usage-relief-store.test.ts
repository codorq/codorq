process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { MIGRATIONS } from '../src/db/migrations.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import {
  buildUsageBaseline,
  serializeUsageReliefState,
  RELEASED_USAGE_RELIEF_PREFIX,
  USAGE_RELIEF_OUTCOME,
  type ContextUsageReliefState
} from '../src/core/context-usage-relief.js'
import { evaluateAndInjectContextPolicyAsync, type ContextPolicyDeps } from '../src/core/context-policy.js'
import type { TerminalBindingRecord } from '../src/core/service.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import { createTestMemoryDb } from './support/memory-db.js'

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()
const MODEL = 'claude-opus-5-5'
const issuing = { usedTokens: 176_000, windowTokens: 200_000, pct: 88, source: 'claude-transcript' as const, measuredAt: iso(), sourceEventAt: iso(-60_000) }
const released = (watermarkAt: string): ContextUsageReliefState => ({
  v: 1, state: 'released', firstSourceEventAt: iso(-10 * 60_000), firstPct: 20, secondSourceEventAt: watermarkAt, secondPct: 18, watermarkAt
})

async function fixture() {
  const db = await createTestMemoryDb()
  const workspaceId = 'ws-usage-relief'
  const deps = { adapter: db.getAdapter() }
  const sqlite = deps.adapter.requireSqlite()
  sqlite.prepare('INSERT INTO workspaces (id, title, namespace, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(workspaceId, 'relief', 'work', iso(), iso())
  const create = async (input: { agentId?: string; bindingId?: string; issuedAt?: string; baseline?: boolean } = {}) => {
    const cycle = await lifecycle.createCycle(deps, {
      workspaceId, agentId: input.agentId ?? 'a1', sessionId: 's1', bindingId: input.bindingId ?? 'b1', tmuxPaneId: '%7',
      family: 'claude', action: 'clear', mode: 'advisory', threshold: 45, pct: 88,
      baselineUsage: input.baseline === false ? null : buildUsageBaseline(issuing, MODEL)
    })
    if (input.issuedAt) sqlite.prepare('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?').run(input.issuedAt, cycle.id)
    return cycle
  }
  const awaiting = async (input: Parameters<typeof create>[0] = {}) => {
    const cycle = await create(input)
    await lifecycle.transitionCycle(deps, cycle.id, ['pending'], 'awaiting_operator', 'awaiting_operator:advisory_mode', { acknowledgedAt: iso(-30 * 60_000), checkpointAt: iso(-30 * 60_000) })
    return cycle
  }
  const raw = (id: string) => sqlite.prepare('SELECT baseline_usage_json, usage_relief_json, completed_at, status, last_outcome FROM context_lifecycle_cycles WHERE id = ?').get(id) as Record<string, string | null>
  return { db, deps, sqlite, workspaceId, create, awaiting, raw }
}

test('migration: adds both nullable columns to an existing table once, and is idempotent', async () => {
  const migration = MIGRATIONS.find((m) => m.id === '20261020_context_usage_relief')
  assert.ok(migration, 'registered')
  const ids = MIGRATIONS.map(entry => entry.id)
  const reliefIndex = ids.indexOf(migration.id)
  assert.equal(ids.filter(id => id === migration.id).length, 1, 'registered exactly once')
  assert.equal(ids[reliefIndex - 1], '20261016_lead_wake_supervision_schedule',
    'relief preserves its historical predecessor')
  for (const laterId of ['20261102_context_directive_protocol', '20261103_checkin_inbox_watermark']) {
    assert.ok(ids.indexOf(laterId) > reliefIndex, `${laterId} remains after relief`)
  }
  const sqlite = new Database(':memory:')
  try {
    sqlite.exec('CREATE TABLE context_lifecycle_cycles (id TEXT PRIMARY KEY, status TEXT NOT NULL)')
    sqlite.prepare("INSERT INTO context_lifecycle_cycles (id, status) VALUES ('legacy', 'awaiting_operator')").run()
    await migration.up(sqlite, 'sqlite')
    await migration.up(sqlite, 'sqlite')
    const columns = (sqlite.pragma('table_info(context_lifecycle_cycles)') as Array<{ name: string; notnull: number }>)
    assert.deepEqual(columns.filter((c) => c.name.endsWith('_json')).map((c) => [c.name, c.notnull]), [['baseline_usage_json', 0], ['usage_relief_json', 0]])
    assert.deepEqual(sqlite.prepare("SELECT baseline_usage_json, usage_relief_json FROM context_lifecycle_cycles WHERE id = 'legacy'").get(),
      { baseline_usage_json: null, usage_relief_json: null }, 'legacy rows stay unknown')
  } finally { sqlite.close() }
})

test('store: the issuing baseline is stored once and read back exactly; no baseline stays unknown', async () => {
  const h = await fixture()
  try {
    const withBaseline = await h.create()
    assert.deepEqual(withBaseline.baselineUsage, buildUsageBaseline(issuing, MODEL))
    assert.equal(withBaseline.usageRelief, undefined)
    const without = await h.create({ baseline: false })
    assert.equal(without.baselineUsage, undefined)
    assert.equal(h.raw(without.id).baseline_usage_json, null)
  } finally { await h.db.close() }
})

test('store: delivery, acknowledgement, reminder, transition and outcome-note writes leave both columns untouched', async () => {
  const h = await fixture()
  try {
    const cycle = await h.create()
    await lifecycle.markCycleDelivered(h.deps, cycle.id)
    await lifecycle.transitionCycle(h.deps, cycle.id, ['pending'], 'awaiting_operator', 'awaiting_operator:advisory_mode', { acknowledgedAt: iso(), checkpointAt: iso() })
    const first: ContextUsageReliefState = { v: 1, state: 'first', firstSourceEventAt: iso(-1000), firstPct: 20 }
    assert.equal(await lifecycle.writeUsageReliefProgress(h.deps, cycle.id, first), true)
    const before = h.raw(cycle.id)
    await lifecycle.recordCycleOutcome(h.deps, cycle.id, 'deferred:target_busy_agent_work_visible')
    await lifecycle.claimOperatorReminder(h.deps, { cycle: (await lifecycle.getCycle(h.deps, cycle.id))!, nowMs: Date.now(), intervalMs: 60_000, hard: true })
    await lifecycle.transitionCycle(h.deps, cycle.id, ['awaiting_operator'], 'awaiting_operator', 'awaiting_operator:advisory_mode')
    const after = h.raw(cycle.id)
    assert.equal(after.baseline_usage_json, before.baseline_usage_json)
    assert.equal(after.usage_relief_json, before.usage_relief_json)
    assert.deepEqual((await lifecycle.getCycle(h.deps, cycle.id))?.usageRelief, first)
    const clearedState: ContextUsageReliefState = { v: 1, state: 'cleared', clearedSourceEventAt: iso(-500) }
    assert.equal(await lifecycle.writeUsageReliefProgress(h.deps, cycle.id, clearedState), true, 'the evaluator replaces its own state')
    assert.deepEqual((await lifecycle.getCycle(h.deps, cycle.id))?.usageRelief, clearedState)
    assert.equal(await lifecycle.writeUsageReliefProgress(h.deps, cycle.id, released(iso(-100))), false, 'progress writes never release')
  } finally { await h.db.close() }
})

test('store: release supersedes without a completion time and never becomes a reset fence or open cycle', async () => {
  const h = await fixture()
  try {
    const cycle = await h.awaiting()
    assert.equal(await lifecycle.releaseCycleForUsageRelief(h.deps, cycle.id, released(iso(-1000))), true)
    assert.equal(await lifecycle.releaseCycleForUsageRelief(h.deps, cycle.id, released(iso(-500))), false, 'only from awaiting_operator')
    const row = h.raw(cycle.id)
    assert.equal(row.status, 'superseded')
    assert.equal(row.last_outcome, USAGE_RELIEF_OUTCOME)
    assert.equal(row.completed_at, null)
    assert.ok(row.usage_relief_json?.startsWith(RELEASED_USAGE_RELIEF_PREFIX))
    assert.deepEqual(await lifecycle.listObservedResetFences(h.deps, h.workspaceId), [])
    assert.deepEqual(await lifecycle.listOpenCycles(h.deps, h.workspaceId), [])
    assert.equal(await lifecycle.writeUsageReliefProgress(h.deps, cycle.id, { v: 1, state: 'cleared', clearedSourceEventAt: iso() }), false, 'a released state cannot be cleared')
    assert.equal(await lifecycle.releaseCycleForUsageRelief(h.deps, (await h.awaiting()).id, { v: 1, state: 'first', firstSourceEventAt: iso(), firstPct: 1 }), false)
  } finally { await h.db.close() }
})

test('loader: a later last_outcome write cannot erase the released watermark', async () => {
  const h = await fixture()
  try {
    const cycle = await h.awaiting()
    const watermarkAt = iso(-1000)
    await lifecycle.releaseCycleForUsageRelief(h.deps, cycle.id, released(watermarkAt))
    await lifecycle.recordCycleOutcome(h.deps, cycle.id, 'deferred:delivery_failed')
    const [row] = await lifecycle.listUsageReliefWatermarks(h.deps, { workspaceId: h.workspaceId, bindings: [{ id: 'b1', agentId: 'a1' }], nowMs: Date.now() })
    assert.equal(row?.id, cycle.id)
    assert.equal(row?.lastOutcome, 'deferred:delivery_failed')
    assert.equal(row?.usageRelief?.state === 'released' && row.usageRelief.watermarkAt, watermarkAt)
  } finally { await h.db.close() }
})

test('loader: latest valid watermark per exact binding and agent, bounded, failing closed on malformed or future values', async () => {
  const h = await fixture()
  try {
    const put = async (bindingId: string, agentId: string, issuedAt: string, text: string) => {
      const cycle = await h.create({ bindingId, agentId, issuedAt })
      h.sqlite.prepare("UPDATE context_lifecycle_cycles SET status = 'superseded', last_outcome = ?, usage_relief_json = ? WHERE id = ?").run(USAGE_RELIEF_OUTCOME, text, cycle.id)
      return cycle.id
    }
    await put('b1', 'a1', iso(-5 * 3600_000), serializeUsageReliefState(released(iso(-4 * 3600_000))))
    const newest = await put('b1', 'a1', iso(-3 * 3600_000), serializeUsageReliefState(released(iso(-2 * 3600_000))))
    await put('b1', 'a2', iso(-3600_000), serializeUsageReliefState(released(iso(-1000))))
    await put('b2', 'a1', iso(-3600_000), serializeUsageReliefState(released(iso(-1000))))
    await put('b3', 'a1', iso(-3600_000), serializeUsageReliefState(released(iso(-1000))))

    const load = (bindings: Array<{ id: string; agentId: string }>) =>
      lifecycle.listUsageReliefWatermarks(h.deps, { workspaceId: h.workspaceId, bindings, nowMs: Date.now() })
    assert.deepEqual((await load([{ id: 'b1', agentId: 'a1' }])).map((c) => c.id), [newest], 'one row: the latest for the exact pair')
    assert.deepEqual(await load([]), [], 'no bindings, no query')
    assert.deepEqual((await load([{ id: 'b1', agentId: 'a1' }, { id: 'b2', agentId: 'a1' }])).length, 2, 'b3 is not loaded; a2 on b1 is not this pair')

    // Newer malformed or future rows fill the scan window; the older valid row beyond it is not consulted.
    const bad = [
      JSON.stringify({ ...released(iso(-1000)), watermarkAt: iso(-2000) }),
      `${RELEASED_USAGE_RELIEF_PREFIX}"broken`,
      serializeUsageReliefState(released(iso(3600_000))),
      JSON.stringify({ ...released(iso(-1000)), firstPct: 'x' })
    ]
    for (const [index, text] of bad.entries()) await put('b1', 'a1', iso(-3600_000 + index * 1000), text)
    assert.equal(lifecycle.USAGE_RELIEF_WATERMARK_SCAN_LIMIT, bad.length)
    assert.deepEqual(await load([{ id: 'b1', agentId: 'a1' }]), [], 'fails closed to native-only fences')
    const ranked = h.sqlite.prepare("SELECT COUNT(*) AS n FROM context_lifecycle_cycles WHERE binding_id = 'b1' AND agent_id = 'a1' AND usage_relief_json LIKE ?")
      .get(`${RELEASED_USAGE_RELIEF_PREFIX}%`) as { n: number }
    assert.equal(ranked.n, 6, 'the history is larger than the bounded scan')
  } finally { await h.db.close() }
})

test('restart: a reloaded watermark still fences an older high sample from reissuing the advisory', async () => {
  const h = await fixture()
  try {
    const cycle = await h.awaiting()
    const watermarkAt = iso(-2000)
    await lifecycle.releaseCycleForUsageRelief(h.deps, cycle.id, released(watermarkAt))
    const freshDeps = { adapter: h.db.getAdapter() }
    const openCycles = [
      ...await lifecycle.listOpenCycles(freshDeps, h.workspaceId),
      ...await lifecycle.listObservedResetFences(freshDeps, h.workspaceId),
      ...await lifecycle.listUsageReliefWatermarks(freshDeps, { workspaceId: h.workspaceId, bindings: [{ id: 'b1', agentId: 'a1' }], nowMs: Date.now() })
    ]
    assert.equal(openCycles.length, 1)
    const directives: string[] = []
    const deps: ContextPolicyDeps = {
      now: () => Date.now(),
      getLastDirective: () => undefined,
      setLastDirective: () => {},
      lifecycle: {
        openCycles,
        createCycleAsync: async () => null,
        markDeliveredAsync: async () => {},
        supersedeAsync: async () => {},
        recordOutcomeAsync: async () => {}
      },
      injectCompactDirectiveAsync: async ({ action }) => { directives.push(action); return { ok: true } },
      recordCompactDirectiveEventAsync: async () => {}
    }
    const binding = (sourceEventAt: string) => ({
      id: 'b1', workspaceId: h.workspaceId, agentId: 'a1', sessionId: 's1', tmuxPaneId: '%7', status: 'live',
      contextUsage: { usedTokens: 190_000, windowTokens: 200_000, pct: 95, source: 'claude-transcript', measuredAt: iso(), sourceEventAt },
      createdAt: iso(), updatedAt: iso()
    }) as unknown as TerminalBindingRecord
    const agent = { id: 'a1', family: 'claude', status: 'active', sessionId: 's1', model: MODEL, roles: ['dev'] } as unknown as AgentInstanceRecord
    const workspace = { metadata: undefined, leadAgentId: undefined } as any
    await evaluateAndInjectContextPolicyAsync(deps, { workspace, bindings: [binding(iso(-5000))], agents: [agent] })
    assert.deepEqual(directives, [], 'older high sample stays fenced after restart')
    await evaluateAndInjectContextPolicyAsync(deps, { workspace, bindings: [binding(iso(-500))], agents: [agent] })
    assert.deepEqual(directives, ['hard'], 'genuinely newer pressure is still covered')
  } finally { await h.db.close() }
})
