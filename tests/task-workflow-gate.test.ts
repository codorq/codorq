import test from 'node:test'
import assert from 'node:assert/strict'
import { workflowGate, isWorkflowSummary } from '../web/src/tasks/workflowGate.js'
import type { TaskNode } from '../web/src/types.js'

const task = (id: string, status: TaskNode['status'] = 'ready', metadata: Record<string, unknown> = {}): TaskNode => ({ id, listId: 'work::workspace-owned', title: id, status, metadata, priority: 1, complexity: 1, isReady: true, dependsOn: [], blockedBy: [], createdAt: '', updatedAt: '' })

test('root leaf is not a workflow container; planning approval excludes its operator gate', () => {
  const root = task('root')
  assert.equal(isWorkflowSummary(root, [root]), false)
  assert.equal(workflowGate(root, [root]).approve, false)
  const plan = task('plan', 'done', { parentTaskId: 'root', kind: 'spec_prep' })
  const approval = task('approval', 'ready', { parentTaskId: 'root', kind: 'approval' })
  const model = workflowGate(root, [root, plan, approval])
  assert.equal(model.planning, 1)
  assert.equal(model.planningOpen, 0)
  assert.equal(model.execution, 0)
  assert.equal(model.approve, true)
  assert.match(model.next, /Operator: approve/)
  assert.equal(workflowGate(root, [root, { ...plan, status: 'in_progress' }, approval]).approve, false)
})

test('next action follows actual packet, child and completion-policy states', () => {
  const root = task('root', 'ready', { isSummaryTask: true, planStatus: 'approved' })
  assert.equal(workflowGate(root, [root]).release, true)
  for (const status of ['done', 'tested', 'cancelled'] as const) {
    const terminal = { ...root, status }
    const model = workflowGate(terminal, [terminal])
    assert.equal(model.release, false)
    assert.doesNotMatch(model.next, /start implementation|release execution/i)
  }
  const child = task('child', 'done', { parentTaskId: 'root', kind: 'development' })
  assert.match(workflowGate(root, [root, child]).next, /packet completion/)
  assert.equal(workflowGate(root, [root, child]).release, false)
  assert.match(workflowGate(root, [root, { ...child, status: 'qa_in_progress' }]).next, /Lead is handling/)
  assert.equal(workflowGate(root, [root, { ...child, status: 'qa_in_progress' }]).release, false)
  const nested = task('nested', 'in_progress', { parentTaskId: 'child' })
  const nestedModel = workflowGate(root, [root, child, nested])
  assert.equal(nestedModel.execution, 1)
  assert.equal(nestedModel.active, 1)
  assert.match(nestedModel.next, /Lead is handling/)
  assert.doesNotMatch(workflowGate({ ...root, metadata: { isSummaryTask: true, workflow: 'analysis' } }, []).next, /operator approval/i)
  assert.match(workflowGate(root, [root, { ...child, status: 'tested' }]).next, /pending delivery/)
  assert.match(workflowGate(task('non-git', 'tested', { completionPolicy: 'non_git' }), []).next, /workflow closure/)
})
