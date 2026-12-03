import assert from 'node:assert/strict'
import test from 'node:test'
import type { TaskNode } from '../web/src/types.js'
import { buildTaskRelations } from '../web/src/tasks/taskRelations.js'

function task(id: string, overrides: Partial<TaskNode> = {}): TaskNode {
  return {
    id,
    listId: 'work::workspace-codorq-runtime',
    title: `Task ${id}`,
    status: 'ready',
    priority: 2,
    complexity: 1,
    createdAt: '2026-07-31T10:00:00.000Z',
    updatedAt: '2026-07-31T10:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: true,
    ...overrides
  }
}

test('task relations resolve dependencies, current blockers, and reverse dependents', () => {
  const blocker = task('blocker', { title: 'Blocking task', status: 'in_progress' })
  const completedDependency = task('completed', { status: 'done' })
  const selected = task('selected', {
    dependsOn: ['blocker', 'completed'],
    blockedBy: ['blocker']
  })
  const dependent = task('dependent', {
    title: 'Blocked downstream task',
    status: 'blocked',
    dependsOn: ['selected'],
    blockedBy: ['selected']
  })

  const relations = buildTaskRelations(selected, [selected, blocker, completedDependency, dependent])

  assert.deepEqual(relations.dependsOn.map((item) => item.id), ['blocker', 'completed'])
  assert.deepEqual(relations.blockedBy.map((item) => item.id), ['blocker'])
  assert.deepEqual(relations.blocks.map((item) => item.id), ['dependent'])
  assert.equal(relations.blockedBy[0].task?.title, 'Blocking task')
  assert.equal(relations.blocks[0].task?.status, 'blocked')
})

test('task relations preserve missing dependency IDs without throwing', () => {
  const selected = task('selected', {
    dependsOn: ['missing', 'missing'],
    blockedBy: ['missing']
  })

  const relations = buildTaskRelations(selected, [selected])

  assert.deepEqual(relations.dependsOn, [{ id: 'missing', task: undefined }])
  assert.deepEqual(relations.blockedBy, [{ id: 'missing', task: undefined }])
  assert.deepEqual(relations.blocks, [])
})
