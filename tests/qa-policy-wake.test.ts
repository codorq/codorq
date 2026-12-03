import test from 'node:test'
import assert from 'node:assert/strict'
import { isQaPassAwaitingCompletionPolicy } from '../src/core/qa-policy-wake.js'
import type { TaskRecord } from '../src/core/task-record-types.js'

const task: TaskRecord = {
  id: 'task', listId: 'work::workspace-a', title: 'QA', status: 'qa_in_progress',
  priority: 0, complexity: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  metadata: { assignedAgentId: 'qa', lastImplementerAgentId: 'dev', lastReviewerAgentId: 'reviewer' }
}
const pass = { id: 'current-result', agentId: 'qa', outcome: 'pass' }

test('only an independent owned current PASS without a destination needs a policy decision', () => {
  assert.equal(isQaPassAwaitingCompletionPolicy(task, pass), true)
  assert.equal(isQaPassAwaitingCompletionPolicy(task, null), false)
  assert.equal(isQaPassAwaitingCompletionPolicy(task, { ...pass, outcome: 'fail' }), false)
  assert.equal(isQaPassAwaitingCompletionPolicy(task, { ...pass, agentId: 'peer' }), false)
  assert.equal(isQaPassAwaitingCompletionPolicy({ ...task, status: 'ready_for_qa' }, pass), false)
  assert.equal(isQaPassAwaitingCompletionPolicy({ ...task, metadata: { ...task.metadata, completionPolicy: 'non_git' } }, pass), false)
  assert.equal(isQaPassAwaitingCompletionPolicy({ ...task, metadata: { ...task.metadata, evidence: { commit: 'candidate' } } }, pass), false)
  assert.equal(isQaPassAwaitingCompletionPolicy({ ...task, metadata: { ...task.metadata, lastImplementerAgentId: 'qa' } }, pass), false)
  assert.equal(isQaPassAwaitingCompletionPolicy({ ...task, metadata: { ...task.metadata, lastReviewerAgentId: 'qa' } }, pass), false)
})
