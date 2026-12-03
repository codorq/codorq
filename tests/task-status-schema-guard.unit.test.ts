import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TASK_STATUSES, TASK_STATUS_TRANSITIONS } from '../src/tasks/status.js'

// Regression guard for task d195404b: the task_update MCP tool schema exposes its
// status enum as `enum: [...TASK_STATUSES]` (src/mcp/server.ts), so any status the
// server's transition validator accepts MUST also live in TASK_STATUSES - otherwise
// an agent (e.g. QA) is told to perform a transition the exposed schema rejects.

test('TASK_STATUSES exposes the active QA and review work statuses', () => {
  assert.ok(TASK_STATUSES.includes('qa_in_progress'), 'qa_in_progress must be a valid task_update status')
  assert.ok(TASK_STATUSES.includes('review_in_progress'), 'review_in_progress must be a valid task_update status')
})

test('every transition target is present in TASK_STATUSES (schema/validator agreement)', () => {
  const known = new Set<string>(TASK_STATUSES)
  for (const [from, targets] of Object.entries(TASK_STATUS_TRANSITIONS)) {
    assert.ok(known.has(from), `source status ${from} missing from TASK_STATUSES`)
    for (const to of targets) {
      assert.ok(known.has(to), `transition target ${from} -> ${to} is not in TASK_STATUSES (task_update schema would reject it)`)
    }
  }
})

test('ready_for_qa -> qa_in_progress -> done is the permitted active QA path', () => {
  assert.ok(TASK_STATUS_TRANSITIONS.ready_for_qa.includes('qa_in_progress'), 'ready_for_qa must allow qa_in_progress')
  assert.ok(TASK_STATUS_TRANSITIONS.qa_in_progress.includes('done'), 'qa_in_progress must allow done')
})
