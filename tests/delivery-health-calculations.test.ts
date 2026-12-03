import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeCriticalPath,
  computeDeliveryHealthSnapshot
} from '../src/core/delivery-health.js'
import type { TaskGraph, TaskGraphNode, TaskRecord } from '../src/core/task-record-types.js'

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: overrides.id ?? 'parent',
    listId: overrides.listId ?? 'work::test',
    title: overrides.title ?? 'Delivery',
    status: overrides.status ?? 'in_progress',
    priority: overrides.priority ?? 2,
    complexity: overrides.complexity ?? 1,
    createdAt: overrides.createdAt ?? '2026-10-22T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-10-22T04:00:00.000Z',
    metadata: overrides.metadata ?? {}
  }
}

function makeNode(overrides: Partial<TaskGraphNode> = {}): TaskGraphNode {
  return {
    id: overrides.id ?? 'child',
    listId: overrides.listId ?? 'work::test',
    title: overrides.title ?? 'Child',
    status: overrides.status ?? 'ready',
    priority: overrides.priority ?? 2,
    complexity: overrides.complexity ?? 1,
    createdAt: overrides.createdAt ?? '2026-10-22T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-10-22T04:00:00.000Z',
    metadata: overrides.metadata ?? {},
    dependsOn: overrides.dependsOn ?? [],
    blockedBy: overrides.blockedBy ?? [],
    isReady: overrides.isReady ?? true
  }
}

function makeGraph(tasks: TaskGraphNode[]): TaskGraph {
  return { list: null, tasks, dependencies: [] }
}

function delivery(ids: string[]): Record<string, unknown> {
  return { phases: [{ childTaskIds: ids }] }
}

test('returns undefined when delivery metadata has no graph children', () => {
  assert.equal(computeDeliveryHealthSnapshot(makeTask(), makeGraph([])), undefined)
  assert.equal(
    computeDeliveryHealthSnapshot(makeTask({ metadata: { delivery: delivery(['missing']) } }), makeGraph([])),
    undefined
  )
})

test('counts child states and keeps only unblocked ready tasks parallelizable', () => {
  const tasks = [
    makeNode({ id: 'done', status: 'done', updatedAt: '2026-10-22T06:00:00.000Z' }),
    makeNode({ id: 'review', status: 'changes_required', updatedAt: '2026-10-22T07:00:00.000Z' }),
    makeNode({ id: 'ready', status: 'ready', updatedAt: '2026-10-22T07:30:00.000Z' }),
    makeNode({ id: 'blocked-ready', status: 'ready', blockedBy: ['review'], updatedAt: '2026-10-22T07:15:00.000Z' })
  ]
  const snapshot = computeDeliveryHealthSnapshot(
    makeTask({ metadata: { delivery: delivery(tasks.map(task => task.id)) } }),
    makeGraph(tasks),
    { now: '2026-10-22T08:00:00.000Z' }
  )

  assert.deepEqual(snapshot, {
    childrenTotal: 4,
    childrenDone: 1,
    childrenBlocked: 0,
    childrenChangesRequired: 1,
    lastActivityAt: '2026-10-22T07:30:00.000Z',
    momentum: 'moving',
    criticalPath: ['review', 'blocked-ready'],
    parallelizableNow: ['ready']
  })
})

test('stalls only when the newest activity is strictly older than four hours', () => {
  const child = makeNode({ id: 'active', status: 'in_progress', updatedAt: '2026-10-22T04:00:00.000Z' })
  const task = makeTask({ metadata: { delivery: delivery(['active']) } })
  const graph = makeGraph([child])

  const atBoundary = computeDeliveryHealthSnapshot(task, graph, { now: '2026-10-22T08:00:00.000Z' })
  const pastBoundary = computeDeliveryHealthSnapshot(task, graph, { now: '2026-10-22T08:00:00.001Z' })

  assert.equal(atBoundary?.momentum, 'moving')
  assert.equal(pastBoundary?.momentum, 'stalled')
})

test('blocked status takes precedence over stale activity and completed children do not stall', () => {
  const staleBlocked = makeNode({ id: 'blocked', status: 'blocked', updatedAt: '2026-10-22T00:00:00.000Z' })
  const parent = makeTask({ updatedAt: '2026-10-22T00:00:00.000Z', metadata: { delivery: delivery(['blocked']) } })
  const blocked = computeDeliveryHealthSnapshot(parent, makeGraph([staleBlocked]), { now: '2026-10-22T12:00:00.000Z' })
  assert.equal(blocked?.momentum, 'blocked')

  const done = makeNode({ id: 'done', status: 'done', updatedAt: '2026-10-22T00:00:00.000Z' })
  const completed = computeDeliveryHealthSnapshot(
    makeTask({ updatedAt: '2026-10-22T00:00:00.000Z', metadata: { delivery: delivery(['done']) } }),
    makeGraph([done]),
    { now: '2026-10-23T00:00:00.000Z' }
  )
  assert.equal(completed?.momentum, 'moving')
  assert.deepEqual(completed?.criticalPath, [])
})

test('critical path uses the longest internal blocker chain and preserves first-on-tie order', () => {
  const tasks = [
    makeNode({ id: 'a' }),
    makeNode({ id: 'b', blockedBy: ['a'] }),
    makeNode({ id: 'c', blockedBy: ['b'] }),
    makeNode({ id: 'x' }),
    makeNode({ id: 'y', blockedBy: ['x'] })
  ]
  assert.deepEqual(computeCriticalPath(tasks, makeGraph(tasks)), ['a', 'b', 'c'])

  const tied = [
    makeNode({ id: 'first-root' }),
    makeNode({ id: 'first-leaf', blockedBy: ['first-root'] }),
    makeNode({ id: 'second-root' }),
    makeNode({ id: 'second-leaf', blockedBy: ['second-root'] })
  ]
  assert.deepEqual(computeCriticalPath(tied, makeGraph(tied)), ['first-root', 'first-leaf'])
})

test('ignores external blockers and completed tasks when selecting a path', () => {
  const external = makeNode({ id: 'external' })
  const root = makeNode({ id: 'root', blockedBy: ['external'] })
  const leaf = makeNode({ id: 'leaf', blockedBy: ['root'] })
  const done = makeNode({ id: 'done', status: 'done', blockedBy: ['leaf'] })
  const children = [root, leaf, done]

  assert.deepEqual(computeCriticalPath(children, makeGraph([external, ...children])), ['root', 'leaf'])
})
