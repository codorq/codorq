process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildTaskUpdateReceiptForMcp,
  compactWorkspaceMyWorkForMcp,
  describeWorkspaceMyWorkReceipt,
  diffTaskUpdateFields,
  TASK_UPDATE_RECEIPT_CHANGED_FIELD_CAP
} from '../src/mcp/payload-compaction.js'

test('lead delivery invariant and exact next acceptance survive compact and quiet receipt paths', () => {
  const candidate = 'a'.repeat(40)
  const work = { ok: true, leadView: { deliveryInvariant: 'Read inbound; verify pickup; integrate one accepted SHA.',
    integrationQueue: { total: 2, activeTotal: 1, nextWaitingTaskId: 'next', rows: [{ taskId: 'next', acceptedCommit: candidate }] },
    releaseRunway: { activeReleases: [{ name: '0.5' }], scopes: [{ releaseId: null, open: 3 }] } } }
  const compact = compactWorkspaceMyWorkForMcp(work)
  const receipt = describeWorkspaceMyWorkReceipt(work)
  assert.deepEqual(compact.leadDelivery, receipt.outstanding.leadDelivery)
  assert.equal((compact.leadDelivery as Record<string, unknown>).nextAcceptedCommit, candidate)
  assert.equal((compact.leadDelivery as Record<string, unknown>).backlogOpen, 3)
})

test('mutation scope retains explicit Backlog and inherited root through compact null stripping', () => {
  const scope = { releaseId: null, membership: 'Backlog', rootTaskId: 'backlog-parent',
    releaseExecution: 'hold', releaseGate: { eligible: false, reasonCode: 'release_task_held' } }
  const receipt = buildTaskUpdateReceiptForMcp(null, narrativeTask(), undefined, scope)
  assert.deepEqual(receipt.scope, { membership: 'Backlog', rootTaskId: 'backlog-parent',
    releaseExecution: 'hold', releaseGate: { eligible: false, reasonCode: 'release_task_held' } })
})

// ec729cd0: task_update used to echo the whole task record, so a task whose metadata
// had accumulated narrative history cost ~10k input tokens per transition.
function narrativeTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 't-ec729cd0',
    listId: 'work::workspace-ws',
    title: 'MCP write payload diet',
    description: 'A long description agents already have from task_get. '.repeat(40),
    status: 'in_progress',
    priority: 0,
    complexity: 3,
    ownerAgent: 'claude',
    tags: ['token-efficiency', 'mcp'],
    createdAt: 'c',
    updatedAt: 'u2',
    metadata: {
      workspaceId: 'ws',
      requiredRoles: ['dev'],
      assignedAgentId: 'claude-codorq-runtime-538',
      assignedDisplayName: 'cl-codorq-eta',
      acceptanceCriteria: Array.from({ length: 12 }, (_, i) => `Acceptance criterion ${i} spelled out at length. `.repeat(6)),
      testPlan: Array.from({ length: 10 }, (_, i) => `Test plan step ${i} spelled out at length. `.repeat(6)),
      handoffNarrative: Array.from({ length: 30 }, (_, i) => `Handover note ${i}: ${'accumulated narrative history '.repeat(20)}`),
      dispatchDecision: { at: 'x', outcome: 'assigned', notes: 'noise'.repeat(200) },
      routing: { assignedAgentId: 'claude-codorq-runtime-538', assignedReason: 'ready queue fill' },
      ...overrides
    }
  }
}

test('receipt reports changed fields and resulting status/assignment without echoing the record', () => {
  const prior = narrativeTask()
  prior.status = 'ready'
  prior.updatedAt = 'u1'
  const next = narrativeTask()

  const receipt = buildTaskUpdateReceiptForMcp(prior, next) as any

  // AC2: id, changed fields, resulting status/assignment, timestamp, full-fetch path
  assert.equal(receipt.taskId, 't-ec729cd0')
  assert.equal(receipt.status, 'in_progress')
  assert.equal(receipt.previousStatus, 'ready')
  assert.equal(receipt.assignedAgentId, 'claude-codorq-runtime-538')
  assert.equal(receipt.assignedDisplayName, 'cl-codorq-eta')
  assert.equal(receipt.updatedAt, 'u2')
  assert.deepEqual(receipt.changed, ['status'])
  assert.equal(receipt.refs.task, 'task_get')
  assert.equal(receipt.refs.full, 'task_update detail:"full"')

  // AC1: no unchanged description / acceptance criteria / test plan / narrative history
  const serialized = JSON.stringify(receipt)
  assert.equal(receipt.description, undefined)
  assert.equal(receipt.metadata, undefined)
  assert.ok(!serialized.includes('Acceptance criterion'), 'receipt must not echo acceptanceCriteria')
  assert.ok(!serialized.includes('Test plan step'), 'receipt must not echo testPlan')
  assert.ok(!serialized.includes('accumulated narrative history'), 'receipt must not echo narrative metadata')
  assert.ok(!serialized.includes('noise'), 'receipt must not echo scheduler bookkeeping')

  // the whole point: the receipt is a small fraction of the record it replaced
  assert.ok(serialized.length * 20 < JSON.stringify({ ok: true, task: next }).length,
    `receipt (${serialized.length}B) must be far smaller than the full task echo`)
})

test('receipt keeps an empty changed list visible for a no-op update', () => {
  const task = narrativeTask()
  const receipt = buildTaskUpdateReceiptForMcp(task, task) as any
  assert.deepEqual(receipt.changed, [], 'a no-op update must be distinguishable from an omitted field')
  assert.equal(receipt.previousStatus, undefined)
})

test('receipt surfaces warnings when the workflow guard resolved a different status', () => {
  const prior = narrativeTask()
  prior.status = 'changes_required'
  const next = narrativeTask()
  next.status = 'ready'

  const warning = 'Requested status "ready_for_review" was resolved to "ready" by the workflow stage guard.'
  const receipt = buildTaskUpdateReceiptForMcp(prior, next, [warning]) as any
  assert.deepEqual(receipt.warnings, [warning])
})

test('diff names changed metadata keys without inlining their values', () => {
  const prior = narrativeTask()
  const next = narrativeTask({ blockedReason: 'waiting on repro' })
  next.status = 'blocked'

  const diff = diffTaskUpdateFields(prior, next)
  assert.deepEqual(diff.changed, ['status', 'metadata.blockedReason'])
  assert.equal(diff.changedTruncated, undefined)

  // blockedReason is short and load-bearing for the next actor, so it stays on the receipt
  const receipt = buildTaskUpdateReceiptForMcp(prior, next) as any
  assert.equal(receipt.blockedReason, 'waiting on repro')
})

test('changed field list stays bounded when a transition rewrites many metadata keys', () => {
  const prior = narrativeTask()
  const churn: Record<string, unknown> = {}
  for (let i = 0; i < TASK_UPDATE_RECEIPT_CHANGED_FIELD_CAP + 25; i++) {
    churn[`bookkeeping${i}`] = { at: 'x', payload: 'y'.repeat(500) }
  }
  const next = narrativeTask(churn)

  const receipt = buildTaskUpdateReceiptForMcp(prior, next) as any
  assert.equal(receipt.changed.length, TASK_UPDATE_RECEIPT_CHANGED_FIELD_CAP)
  assert.equal(receipt.changedTotal, TASK_UPDATE_RECEIPT_CHANGED_FIELD_CAP + 25)
  assert.equal(receipt.changedTruncated, true)
  assert.ok(!JSON.stringify(receipt).includes('y'.repeat(50)), 'changed keys are names only, never values')
})
