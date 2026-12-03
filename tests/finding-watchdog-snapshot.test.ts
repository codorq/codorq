import test from 'node:test'
import assert from 'node:assert/strict'
import { alertStaleInProgressAsync, recordTaskActivityHeartbeat } from '../src/core/task-activity-watchdog.js'

test('heartbeat does not report success when the observed task snapshot loses a race', () => {
  const task = { id: 't', status: 'in_progress', updatedAt: '2026-10-30T10:00:00.000Z',
    metadata: { workspaceId: 'w', assignedAgentId: 'worker' } }
  let invalidated = false
  const deps = {
    namespace: 'work',
    getTaskById: () => task,
    getSqliteDb: () => ({ prepare: () => ({ run: () => ({ changes: 0 }) }) }),
    invalidateCaches: () => { invalidated = true }
  } as any
  assert.throws(() => recordTaskActivityHeartbeat(deps, { workspaceId: 'w', taskId: 't', actorAgentId: 'worker' }), /conflict|changed|version/i)
  assert.equal(invalidated, false)
})

test('a stale watchdog snapshot emits no alert when the guarded write loses', async () => {
  const task = { id: 't', title: 'T', status: 'in_progress', updatedAt: '2026-10-30T10:00:00.000Z',
    metadata: { workspaceId: 'w', assignedAgentId: 'worker' } }
  let messages = 0
  const deps = {
    namespace: 'work',
    getAdapter: () => ({ engine: 'sqlite' }),
    getSqliteDb: () => ({ prepare: () => ({ run: () => ({ changes: 0 }) }) }),
    getWorkspaceByIdAsync: async () => null,
    upsertSessionAsync: async () => { messages += 1 },
    addMessageAsync: async () => { messages += 1 },
    invalidateCaches: () => {}
  } as any
  const stale = { ageSeconds: 100, evidenceWindowSeconds: 60 } as any
  await assert.rejects(alertStaleInProgressAsync(deps, { workspaceId: 'w', task: task as any, windowMs: 60000, stale }), /conflict/i)
  assert.equal(messages, 0)
})

test('delivery failure leaves an explicit pending alert receipt', async () => {
  const task = { id: 't', title: 'T', status: 'in_progress', updatedAt: '2026-10-30T10:00:00.000Z',
    metadata: { workspaceId: 'w', assignedAgentId: 'worker' } }
  let writtenMetadata: any
  const deps = {
    namespace: 'work', getAdapter: () => ({ engine: 'sqlite' }),
    getSqliteDb: () => ({ prepare: () => ({ run: (metadata: string) => { writtenMetadata = JSON.parse(metadata); return { changes: 1 } } }) }),
    getWorkspaceByIdAsync: async () => null, invalidateCaches: () => {},
    upsertSessionAsync: async () => { throw new Error('delivery failed') }
  } as any
  const stale = { ageSeconds: 100, evidenceWindowSeconds: 60 } as any
  await assert.rejects(alertStaleInProgressAsync(deps, { workspaceId: 'w', task: task as any, windowMs: 60000, stale }), /delivery failed/)
  assert.equal(writtenMetadata.execution.staleInProgressAlertDelivery.state, 'pending')
})

test('heartbeat retries after a snapshot conflict and rechecks the owner', () => {
  let reads = 0
  const deps = {
    namespace: 'work',
    getTaskById: () => ({ id: 't', status: 'in_progress', updatedAt: '2026-10-30T10:00:00.000Z',
      metadata: { workspaceId: 'w', assignedAgentId: ++reads === 1 ? 'worker' : 'other' } }),
    getAgentInstanceById: () => ({ status: 'active', sessionId: 'live' }),
    getSessionById: () => ({ updatedAt: new Date().toISOString() }),
    getSqliteDb: () => ({ prepare: () => ({ run: () => ({ changes: 0 }) }) }),
    invalidateCaches: () => { throw new Error('must not invalidate') }
  } as any
  const result = recordTaskActivityHeartbeat(deps, { workspaceId: 'w', taskId: 't', actorAgentId: 'worker' })
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.reason, 'actor_mismatch')
  assert.equal(reads, 2)
})
