import test from 'node:test'
import assert from 'node:assert/strict'
import type { StorageAdapter } from '../src/db/adapter.js'
import { CURRENT_LEAD_WAKE_SLOT_SQL, readCurrentLeadWakeSlot, type CurrentLeadWakeSlotRow } from '../src/core/lead-wake-cadence.js'
import { projectLeadWakeCadenceDiagnostic } from '../src/core/lead-wake-diagnostics.js'

const scope = { namespace: 'work', workspaceId: 'ws-current', leadAgentId: 'lead-current' }
const nowMs = 1_800_000_000_000

function unknownReason(value: ReturnType<typeof projectLeadWakeCadenceDiagnostic>): string | undefined {
  return value.status === 'unknown' ? value.reason : undefined
}

function row(overrides: Partial<CurrentLeadWakeSlotRow> = {}): CurrentLeadWakeSlotRow {
  return {
    workspace_namespace: scope.namespace,
    workspace_id: scope.workspaceId,
    workspace_lead_agent_id: scope.leadAgentId,
    agent_id: scope.leadAgentId,
    agent_status: 'active',
    agent_session_id: 'session-current',
    session_id: 'session-current',
    session_agent_id: scope.leadAgentId,
    session_workspace_id: scope.workspaceId,
    session_status: 'active',
    slot_token: 'private-token-123',
    slot_state: 'pending',
    attempted_at: nowMs - 120_000,
    delivery_started_at: nowMs - 60_000,
    latest_reason: 'routine_lead_cooldown_active',
    ...overrides
  }
}

function adapterFor(engine: 'sqlite' | 'postgres', result: CurrentLeadWakeSlotRow[]) {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const adapter = {
    engine,
    requireSqlite: () => ({ prepare: (sql: string) => ({ all: (...values: unknown[]) => { calls.push({ sql, values }); return result } }) }),
    requirePostgres: () => ({ query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return { rows: result } } })
  } as unknown as StorageAdapter
  return { adapter, calls }
}

test('projection exposes only fixed state, reason class, bounded ages and domain separated hashes', () => {
  const projected = projectLeadWakeCadenceDiagnostic({ ...scope, row: row(), nowMs })
  assert.deepEqual(projected.status === 'present' ? {
    status: projected.status, state: projected.state, reasonClass: projected.reasonClass,
    attemptedAgeSeconds: projected.attemptedAgeSeconds, deliveryAgeSeconds: projected.deliveryAgeSeconds,
    clockStatus: projected.clockStatus
  } : projected, {
    status: 'present', state: 'pending', reasonClass: 'cooldown_active',
    attemptedAgeSeconds: 120, deliveryAgeSeconds: 60, clockStatus: 'valid'
  })
  if (projected.status === 'present') {
    assert.match(projected.scopeCorrelation, /^[a-f0-9]{64}$/)
    assert.match(projected.slotCorrelation, /^[a-f0-9]{64}$/)
  }
  assert.equal(JSON.stringify(projected).includes('private-token-123'), false)
  assert.equal(JSON.stringify(projected).includes('routine_lead_cooldown_active'), false)
})

test('superseded wake is reported separately from recipient acknowledgement', () => {
  const projected = projectLeadWakeCadenceDiagnostic({ ...scope, row: row({ slot_state: 'superseded' }), nowMs })
  assert.equal(projected.status, 'present')
  if (projected.status === 'present') assert.equal(projected.state, 'superseded')
  assert.equal(JSON.stringify(projected).includes('private-token-123'), false)
})

test('inherited reason-map keys stay in the fixed enum after JSON serialization', () => {
  for (const latest_reason of ['constructor', '__proto__', 'toString', 'unrecognized_reason']) {
    const projected = projectLeadWakeCadenceDiagnostic({ ...scope, row: row({ latest_reason }), nowMs })
    assert.equal(projected.status, 'present')
    if (projected.status !== 'present') continue
    assert.equal(projected.reasonClass, 'other')
    const serialized = JSON.stringify(projected)
    assert.equal(JSON.parse(serialized).reasonClass, 'other')
    assert.match(serialized, /"reasonClass":"other"/)
    assert.equal(serialized.includes(latest_reason), false)
  }
})

test('only a successful exact active scope with an empty slot projects absent', () => {
  assert.equal(projectLeadWakeCadenceDiagnostic({ ...scope, row: row({ slot_token: null, slot_state: null }), nowMs }).status, 'absent')
  assert.equal(unknownReason(projectLeadWakeCadenceDiagnostic({ ...scope, row: row({ workspace_namespace: 'other' }), nowMs })), 'scope_drift')
  assert.equal(unknownReason(projectLeadWakeCadenceDiagnostic({ ...scope, row: row({ session_status: 'expired', slot_token: null, slot_state: null }), nowMs })), 'session_unverified')
  assert.equal(unknownReason(projectLeadWakeCadenceDiagnostic({ ...scope, row: row({ slot_state: 'future-state' }), nowMs })), 'state_unrecognized')
  assert.equal(unknownReason(projectLeadWakeCadenceDiagnostic({ ...scope, readFailed: true, nowMs })), 'read_failed')
  assert.equal(unknownReason(projectLeadWakeCadenceDiagnostic({ ...scope, nowMs })), 'scope_unverified')
  assert.deepEqual(projectLeadWakeCadenceDiagnostic({ ...scope, leadAgentId: null, nowMs }), { status: 'not_applicable', reason: 'no_lead' })
})

test('invalid and future clock values produce null ages and a bounded invalid marker', () => {
  const projected = projectLeadWakeCadenceDiagnostic({ ...scope, row: row({ attempted_at: 'not-a-clock', delivery_started_at: nowMs + 90_000 }), nowMs })
  assert.equal(projected.status, 'present')
  if (projected.status === 'present') {
    assert.equal(projected.attemptedAgeSeconds, null)
    assert.equal(projected.deliveryAgeSeconds, null)
    assert.equal(projected.clockStatus, 'invalid')
  }
})

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine} adapter executes exactly one scoped SELECT with parameterized values`, async () => {
    const fixture = row()
    const { adapter, calls } = adapterFor(engine, [fixture])
    assert.equal(await readCurrentLeadWakeSlot(adapter, scope), fixture)
    assert.equal(calls.length, 1)
    assert.match(calls[0].sql, /^SELECT\b/i)
    assert.doesNotMatch(calls[0].sql, /\b(INSERT|UPDATE|DELETE|CREATE|DROP)\b/i)
    assert.match(calls[0].sql, /LEFT JOIN agent_instances/)
    assert.match(calls[0].sql, /LEFT JOIN sessions/)
    assert.match(calls[0].sql, /LEFT JOIN lead_wake_cadence/)
    assert.match(calls[0].sql, engine === 'postgres' ? /\$1[\s\S]*\$2[\s\S]*\$3/ : /\?/)
    assert.deepEqual(calls[0].values, [scope.namespace, scope.workspaceId, scope.leadAgentId])
  })
}

test('query failures stay failures for the idle-report boundary to contain as unknown', async () => {
  const adapter = {
    engine: 'postgres',
    requireSqlite: () => { throw new Error('wrong adapter path') },
    requirePostgres: () => ({ query: async () => { throw new Error('read unavailable') } })
  } as unknown as StorageAdapter
  await assert.rejects(readCurrentLeadWakeSlot(adapter, scope), /read unavailable/)
  assert.equal(unknownReason(projectLeadWakeCadenceDiagnostic({ ...scope, readFailed: true, nowMs })), 'read_failed')
})

test('joined SQL is exact to namespace, workspace, current lead and matching cadence session', () => {
  assert.match(CURRENT_LEAD_WAKE_SLOT_SQL, /WHERE w\.namespace = \? AND w\.id = \? AND w\.lead_agent_id = \?/)
  assert.match(CURRENT_LEAD_WAKE_SLOT_SQL, /c\.session_id = s\.id/)
})
