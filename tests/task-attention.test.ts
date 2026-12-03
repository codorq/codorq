import test from 'node:test'
import assert from 'node:assert/strict'
import { bucketCounts, taskBuckets } from '../web/src/tasks/taskAttention.ts'

function makeTask(id: string, status: string, assignedAgentId?: string) {
  return {
    id,
    listId: 'work::workspace-codorq-runtime',
    title: id,
    status,
    updatedAt: '2026-05-24T00:00:00.000Z',
    priority: 2,
    ownerAgent: assignedAgentId,
    metadata: assignedAgentId ? { assignedAgentId } : {}
  } as any
}

test('taskBuckets puts active execution statuses into the Active bucket', () => {
  const inProgress = taskBuckets(makeTask('a', 'in_progress'))
  const review = taskBuckets(makeTask('b', 'review_in_progress'))
  const qa = taskBuckets(makeTask('c', 'qa_in_progress'))

  assert.equal(inProgress.has('active'), true)
  assert.equal(review.has('active'), true)
  assert.equal(qa.has('active'), true)
})

test('bucketCounts counts all active execution states and keeps review/qa buckets distinct', () => {
  const tasks = [
    makeTask('a', 'in_progress', 'codex-codorq-runtime-99'),
    makeTask('b', 'review_in_progress'),
    makeTask('c', 'qa_in_progress'),
    makeTask('d', 'ready_for_review'),
    makeTask('e', 'ready_for_qa')
  ]

  const counts = bucketCounts(tasks, 'codex-codorq-runtime-99')

  assert.equal(counts.active, 3)
  assert.equal(counts.review, 2)
  assert.equal(counts.qa, 2)
  assert.equal(counts.needs_me, 1)
})
