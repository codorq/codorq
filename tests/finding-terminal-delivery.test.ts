import test from 'node:test'
import assert from 'node:assert/strict'
import { pruneOpenFindingTerminalAlert, readAlertedFindingIds, routeActionableOpenFindingsForWorkspaceAsync } from '../src/core/finding-routing.js'

test('pending terminal alerts do not masquerade as delivered and are pruned on close', () => {
  const metadata = { openFindingTerminalAlert: { findingId: 'b', findingIds: ['a', 'b'],
    deliveries: { a: { state: 'delivered', attempts: 1, generation: '1' }, b: { state: 'pending', attempts: 2, generation: '1' } } } }
  assert.deepEqual([...readAlertedFindingIds(metadata)], ['a'])
  const result = pruneOpenFindingTerminalAlert(metadata, 'b')!
  const alert = result.openFindingTerminalAlert as any
  assert.deepEqual(alert.findingIds, ['a'])
  assert.equal(alert.deliveries.b, undefined)
  assert.deepEqual([...readAlertedFindingIds(result)], ['a'])
})

test('terminal delivery retries at most three times and leaves exhausted pending evidence', async () => {
  let task = { id: 't', listId: 'work::workspace-w', title: 'T', status: 'done', updatedAt: '2026-10-30T10:00:00.000Z', metadata: { workspaceId: 'w' } } as any
  const finding = { id: 'f', taskId: 't', workspaceId: 'w', title: 'Defect', status: 'open', severity: 'high', category: 'bug', blocking: true } as any
  let inTransaction = false
  let deliveries = 0
  const db = {
    get inTransaction() { return inTransaction },
    transaction: (operation: () => unknown) => ({ immediate: () => { inTransaction = true; try { return operation() } finally { inTransaction = false } } }),
    prepare: (sql: string) => sql.includes('SELECT CAST(finding_generation')
      ? { get: () => ({ generation: '1' }) }
      : { run: (metadata: string, updatedAt: string) => { task = { ...task, metadata: JSON.parse(metadata), updatedAt }; return { changes: 1 } } }
  }
  const deps = {
    schedulerDisabled: false, namespace: 'work', getAdapter: () => ({ engine: 'sqlite', requireSqlite: () => db }),
    getWorkspaceById: () => null, getWorkspaceByIdAsync: async () => null,
    getTaskById: () => task, getTaskByIdAsync: async () => task,
    listReviewFindings: () => [finding], listReviewFindingsAsync: async () => [finding],
    getDispatchableAgentsAsync: async () => ({ dispatchable: [] }),
    insertTaskEventAsync: async () => {}, invalidateCaches: () => {}, publishLiveEvent: () => {},
    upsertSessionAsync: async () => {}, addMessageAsync: async () => { deliveries += 1; throw new Error('delivery failed') },
    maybeWakeLeadForEventAsync: () => {}
  } as any
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(routeActionableOpenFindingsForWorkspaceAsync(deps, 'w', 'work::workspace-w'), /delivery failed/)
  }
  await routeActionableOpenFindingsForWorkspaceAsync(deps, 'w', 'work::workspace-w')
  assert.equal(deliveries, 3)
  assert.equal(task.metadata.openFindingTerminalAlert.deliveries.f.state, 'pending')
  assert.equal(task.metadata.openFindingTerminalAlert.deliveries.f.attempts, 3)
  assert.equal(readAlertedFindingIds(task.metadata).has('f'), false)
})
