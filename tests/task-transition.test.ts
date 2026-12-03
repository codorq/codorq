import test from 'node:test'
import assert from 'node:assert/strict'
import { transitionTask, taskTransitionInputSchema, type TaskTransitionDeps } from '../src/mcp/task-transition.js'
import type { TaskRecord } from '../src/core/service.js'

function fixture(status: TaskRecord['status'] = 'ready') {
  const task = {
    id: 'task', listId: 'work::workspace-ws', title: 'Candidate', status,
    priority: 2, complexity: 2, createdAt: 'created', updatedAt: 'observed',
    metadata: { workspaceId: 'ws' }
  } as TaskRecord
  const writes: unknown[] = []
  const deps: TaskTransitionDeps = {
    namespace: 'work', actor: { id: 'verified-actor', workspaceId: 'ws' },
    getTask: async () => task,
    updateTask: async input => {
      writes.push(input)
      return { ...task, status: input.status, updatedAt: 'next' }
    }
  }
  return { task, deps, writes }
}

test('claim and handoff translate independently and bind the verified actor/version', async () => {
  for (const [status, action, next, phase, claim] of [
    ['ready', 'claim_implementation', 'in_progress', 'in_progress', true],
    ['in_progress', 'handoff_review', 'ready_for_review', 'review', false],
    ['ready_for_review', 'claim_review', 'review_in_progress', 'review', true],
    ['review_in_progress', 'approve_review', 'ready_for_qa', 'testing', false],
    ['ready_for_qa', 'claim_qa', 'qa_in_progress', 'testing', true]
  ] as const) {
    const { deps, writes } = fixture(status)
    const result = await transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action })
    assert.deepEqual(writes, [{ id: 'task', actorAgentId: 'verified-actor', expectedVersion: 'observed', status: next }])
    assert.equal(result.phase, phase)
    assert.equal(result.claimAction, claim)
    assert.equal(result.expectedVersion, 'next')
  }
})

test('closed request refuses actor/role/workspace/pane spoofing and administrative actions', async () => {
  for (const extra of [{ actorAgentId: 'lead' }, { workspaceId: 'other' }, { role: 'lead' }, { pane: '%1' }, { metadata: {} }]) {
    const { deps, writes } = fixture()
    await assert.rejects(transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action: 'claim_implementation', ...extra }), { code: 'invalid_transition_input' })
    assert.deepEqual(writes, [])
  }
  assert.equal(taskTransitionInputSchema.safeParse({ taskId: 'task', expectedVersion: 'observed', action: 'park' }).success, false)
})

test('unbound, foreign workspace/namespace and stale requests never delegate a write', async () => {
  for (const condition of ['unbound', 'workspace', 'namespace', 'version'] as const) {
    const { deps, writes } = fixture()
    if (condition === 'unbound') deps.actor = undefined
    if (condition === 'workspace') deps.actor = { id: 'verified-actor', workspaceId: 'other' }
    if (condition === 'namespace') deps.namespace = 'other'
    await assert.rejects(transitionTask(deps, {
      taskId: 'task', action: 'claim_implementation', expectedVersion: condition === 'version' ? 'old' : 'observed'
    }), { code: condition === 'unbound' ? 'unbound_caller' : condition === 'version' ? 'TASK_UPDATE_CONFLICT' : 'task_scope_mismatch' })
    assert.deepEqual(writes, [])
  }
})

test('role, SoD, holds, dependency and exact-candidate refusals are propagated without fallback', async () => {
  for (const code of ['role_refused', 'sod_refused', 'release_hold', 'dependency_open', 'candidate_changed', 'qa_result_missing']) {
    const { deps } = fixture('review_in_progress')
    let attempts = 0
    const guardError = new Error(code)
    deps.updateTask = async () => { attempts++; throw guardError }
    await assert.rejects(transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action: 'approve_review' }), error => error === guardError)
    assert.equal(attempts, 1)
  }
})

test('Git QA completion refuses the missing central linked-delivery mapping', async () => {
  const { deps, writes } = fixture('qa_in_progress')
  await assert.rejects(transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action: 'pass_qa' }), { code: 'delivery_link_mapping_unavailable' })
  assert.deepEqual(writes, [])
})

test('non-Git completion delegates evidence checks rather than fabricating a QA result', async () => {
  const { task, deps, writes } = fixture('qa_in_progress')
  task.metadata = { ...task.metadata, completionPolicy: 'non_git' }
  const result = await transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action: 'pass_qa' })
  assert.equal(result.phase, 'done')
  assert.deepEqual(writes, [{ id: 'task', status: 'done', expectedVersion: 'observed', actorAgentId: 'verified-actor' }])
})

test('queued review cannot be approved without claiming and a guard rewrite is explicit', async () => {
  const { deps, writes } = fixture('ready_for_review')
  await assert.rejects(transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action: 'approve_review' }), { code: 'unsupported_transition' })
  assert.deepEqual(writes, [])
  deps.updateTask = async () => ({ ...fixture('ready_for_review').task, status: 'changes_required' })
  await assert.rejects(transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action: 'claim_review' }), { code: 'transition_resolved_by_guard' })
})

test('failure actions refuse to synthesize unbound outcome references', async () => {
  for (const [status, action] of [['review_in_progress', 'request_changes'], ['qa_in_progress', 'fail_qa']] as const) {
    const { deps, writes } = fixture(status)
    await assert.rejects(transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action }), { code: 'outcome_mapping_unavailable' })
    assert.deepEqual(writes, [])
  }
})

test('ordinary workflow projections are not summary authority, but explicit summary flags refuse', async () => {
  const { task, deps, writes } = fixture()
  task.metadata = { ...task.metadata, workflow: { summaryTaskId: 'parent', phase: 'execution' } }
  task.workflow = {} as NonNullable<TaskRecord['workflow']>
  assert.equal((await transitionTask(deps, { taskId: 'task', expectedVersion: 'observed', action: 'claim_implementation' })).status, 'in_progress')
  assert.equal(writes.length, 1)
  for (const flag of ['isSummaryTask', 'summaryTask']) {
    const summary = fixture()
    summary.task.metadata = { ...summary.task.metadata, [flag]: true }
    await assert.rejects(transitionTask(summary.deps, { taskId: 'task', expectedVersion: 'observed', action: 'claim_implementation' }), { code: 'summary_transition_unsupported' })
    assert.deepEqual(summary.writes, [])
  }
})
