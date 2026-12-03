import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTaskQueueProjection } from '../src/core/task-queue-projection.js'
import type { TaskRecord } from '../src/core/task-record-types.js'

// Deliberately independent of TASK_STATUSES and the implementation's normalizers.
const statuses = [
  'draft', 'ready', 'in_progress', 'blocked', 'ready_for_review', 'review_in_progress',
  'changes_required', 'ready_for_qa', 'qa_in_progress', 'qa_failed', 'tested', 'done', 'cancelled'
] as const
const task = (id: string, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id, listId: 'list', title: `Title ${id}`, status: 'ready', priority: 2, complexity: 3,
  createdAt: 'created', updatedAt: 'updated', metadata: { workspaceId: 'w' }, ...overrides
})
const item = (id: string, status: TaskRecord['status'] = 'ready') => ({
  id, title: `Title ${id}`, status, priority: 2, complexity: 3, updatedAt: 'updated',
  assignedAgentId: undefined, requiredRoles: []
})

test('empty input retains every status bucket in declared order', () => {
  const queues = buildTaskQueueProjection('w', [])
  assert.deepEqual(Object.keys(queues), [...statuses])
  assert.deepEqual(Object.values(queues), statuses.map(() => []))
  assert.notEqual(queues.ready, queues.draft)
})

test('each status maps to its own independent expected bucket', () => {
  const queues = buildTaskQueueProjection('w', statuses.map(status => task(status, { status })))
  const expected = {
    draft: [item('draft', 'draft')], ready: [item('ready')],
    in_progress: [item('in_progress', 'in_progress')], blocked: [item('blocked', 'blocked')],
    ready_for_review: [item('ready_for_review', 'ready_for_review')],
    review_in_progress: [item('review_in_progress', 'review_in_progress')],
    changes_required: [item('changes_required', 'changes_required')],
    ready_for_qa: [item('ready_for_qa', 'ready_for_qa')],
    qa_in_progress: [item('qa_in_progress', 'qa_in_progress')],
    qa_failed: [item('qa_failed', 'qa_failed')], tested: [item('tested', 'tested')],
    done: [item('done', 'done')], cancelled: [item('cancelled', 'cancelled')]
  }
  assert.deepEqual(queues, expected)
})

test('workspace filter excludes absent, blank, nonstring and other workspace metadata', () => {
  const tasks = [task('absent', { metadata: undefined }), task('empty', { metadata: {} }),
    ...[null, 1, '', ' ', 'other', ' w '].map((workspaceId, i) => task(`excluded-${i}`, { metadata: { workspaceId } })),
    task('included')]
  assert.deepEqual(buildTaskQueueProjection('w', tasks).ready, [item('included')])
  assert.deepEqual(buildTaskQueueProjection(' w ', tasks).ready, [item('excluded-5')])
})

test('interleaved statuses preserve input order and duplicate IDs without sorting', () => {
  const queues = buildTaskQueueProjection('w', [task('z'), task('b', { status: 'done' }), task('a'), task('z')])
  assert.deepEqual(queues.ready, [item('z'), item('a'), item('z')])
  assert.deepEqual(queues.done, [item('b', 'done')])
})

test('only selected fields survive, preserving raw numeric and timestamp values', () => {
  const queues = buildTaskQueueProjection('w', [task('x', {
    title: 'raw title', priority: -7, complexity: 0, updatedAt: 'not parsed', description: 'private',
    tags: ['ignored'], ownerAgent: 'ignored', metadata: {
      workspaceId: 'w', assignedAgentId: ' actor ', requiredRoles: [' qa ', '', ' ', 4, null, 'dev', 'dev'], secret: true
    }
  })])
  assert.deepEqual(queues.ready, [{ id: 'x', title: 'raw title', status: 'ready', priority: -7,
    complexity: 0, updatedAt: 'not parsed', assignedAgentId: ' actor ', requiredRoles: [' qa ', 'dev', 'dev'] }])
})

for (const [label, value] of [['missing', undefined], ['blank', ' '], ['number', 7], ['null', null]] as const) {
  test(`assignment and roles normalization: ${label}`, () => {
    const queues = buildTaskQueueProjection('w', [task('x', {
      metadata: { workspaceId: 'w', assignedAgentId: value, requiredRoles: value }
    })])
    assert.deepEqual(queues.ready, [item('x')])
  })
}

test('unexpected non-inherited status receives a fallback bucket', () => {
  const status = 'future_status' as TaskRecord['status']
  const queues = buildTaskQueueProjection('w', [task('x', { status }), task('y', { status })])
  assert.deepEqual(Object.keys(queues), [...statuses, 'future_status'])
  assert.deepEqual(queues.future_status, [item('x', status), item('y', status)])
})

test('frozen input remains unchanged and output arrays are fresh on each call', () => {
  const roles = Object.freeze(['qa', 'dev'])
  const metadata = Object.freeze({ workspaceId: 'w', assignedAgentId: 'actor', requiredRoles: roles })
  const input = Object.freeze([Object.freeze(task('x', { metadata }))])
  const before = JSON.stringify(input)
  const first = buildTaskQueueProjection('w', input as unknown as TaskRecord[])
  const second = buildTaskQueueProjection('w', input as unknown as TaskRecord[])
  assert.equal(JSON.stringify(input), before)
  assert.notEqual(first.ready, second.ready)
  assert.notEqual(first.ready[0], second.ready[0])
  assert.notEqual(first.ready[0].requiredRoles, roles)
  first.ready[0].requiredRoles?.push('changed')
  assert.deepEqual(second.ready[0].requiredRoles, ['qa', 'dev'])
  assert.equal(JSON.stringify(input), before)
})

test('metadata getter errors propagate as the original object', () => {
  const failure = new Error('metadata getter')
  const record = task('x')
  Object.defineProperty(record, 'metadata', { get: () => { throw failure } })
  assert.throws(() => buildTaskQueueProjection('w', [record]), error => error === failure)
})

test('selected field errors propagate and excluded records are not mapped', () => {
  const failure = new Error('title getter')
  const record = task('x')
  Object.defineProperty(record, 'title', { get: () => { throw failure } })
  assert.throws(() => buildTaskQueueProjection('w', [record]), error => error === failure)
  record.metadata = { workspaceId: 'other' }
  assert.deepEqual(buildTaskQueueProjection('w', [record]).ready, [])
})

test('inherited-name malformed status retains the existing TypeError behavior', () => {
  assert.throws(() => buildTaskQueueProjection('w', [task('x', {
    status: '__proto__' as TaskRecord['status']
  })]), TypeError)
})
