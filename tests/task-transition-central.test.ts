import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { transitionTask } from '../src/mcp/task-transition.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// Actual central SQLite lifecycle, with injected already-verified nonterminal actors. This
// exercises role/SoD state guards, not terminal dispatchability or native proof. Prepared, not run.
async function fixture() {
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  try {
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    const now = new Date().toISOString()
    db.raw().prepare('INSERT INTO workspaces (id, title, namespace, lead_agent_id, lead_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ws-transition', 'Fixture', 'work', 'lead', 'locked', now, now)
    for (const [id, roles] of [['dev', ['dev', 'reviewer']], ['reviewer', ['reviewer', 'qa']], ['qa', ['qa']], ['lead', ['lead']]] as const) {
      db.raw().prepare('INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, 'ws-transition', 'antigravity', id, JSON.stringify(roles), 'active', now, now, JSON.stringify({
          displayName: id,
          logicalDisplayName: id,
          operatorLabel: `fixture-${id}`,
          operatorCallsign: `fixture-${id}`,
          nonTerminal: true
        }))
    }
    const task = service.createTask({
      listId: 'work::workspace-ws-transition', title: 'Central adapter fixture', status: 'ready', actorAgentId: 'dev',
      metadata: { workspaceId: 'ws-transition', assignedAgentId: 'dev', requiredRoles: ['dev'], acceptanceCriteria: ['Bounded result'], testPlan: ['Check result'] }
    })
    service.updateTask({ id: task.id, actorAgentId: 'lead', metadata: { completionPolicy: 'non_git' } })
    async function act(actor: string, action: string) {
      const current = await service.getTaskDetailAsync(task.id)
      assert.ok(current)
      return transitionTask({
        namespace: 'work', actor: { id: actor, workspaceId: 'ws-transition' },
        getTask: id => service.getTaskDetailAsync(id),
        updateTask: input => service.withVerifiedActor(actor).updateTaskAsync(input)
      }, { taskId: task.id, expectedVersion: current.updatedAt, action })
    }
    return {
      db,
      service,
      task,
      act,
      async cleanup() {
        await db.close()
      }
    }
  } catch (error) {
    await db.close()
    throw error
  }
}

test('central guards retain the distinct actor chain and require a real non-Git QA result', async () => {
  const { service, task, act, cleanup } = await fixture()
  try {
    assert.equal((await act('dev', 'claim_implementation')).status, 'in_progress')
    assert.equal((await act('dev', 'handoff_review')).status, 'ready_for_review')
    await assert.rejects(act('qa', 'claim_review'), /does not satisfy requiredRoles: reviewer/)
    await assert.rejects(act('dev', 'claim_review'), /cannot review their own implementation.*Distinct reviewer/)
    assert.equal((await act('reviewer', 'claim_review')).status, 'review_in_progress')
    assert.equal((await act('reviewer', 'approve_review')).status, 'ready_for_qa')
    await assert.rejects(act('reviewer', 'claim_qa'), /cannot self-QA a review.*Distinct QA/)
    assert.equal((await act('qa', 'claim_qa')).status, 'qa_in_progress')
    await assert.rejects(act('qa', 'pass_qa'), /no QA result recorded in the current QA round/)
    const result = service.addQaResult({ workspaceId: 'ws-transition', taskId: task.id, agentId: 'qa', outcome: 'pass', executedChecks: ['Check result'] })
    await service.withVerifiedActor('qa').updateTaskAsync({ id: task.id, actorAgentId: 'qa', metadata: { nonGitResultRef: { kind: 'qa_result', id: result.id } } })
    assert.equal((await act('qa', 'pass_qa')).status, 'done')
  } finally { await cleanup() }
})

test('dependency-owned blocked projection refuses a typed own-claim without changing the task', async () => {
  const { db, service, task, act, cleanup } = await fixture()
  try {
    const dependency = service.createTask({ listId: task.listId, title: 'Unfinished dependency', status: 'draft', actorAgentId: 'dev', metadata: { workspaceId: 'ws-transition' } })
    service.addTaskDependency({ taskId: task.id, dependsOnTaskId: dependency.id })
    const blocked = service.getTaskDetail(task.id)
    assert.equal(blocked?.status, 'blocked', 'dependency insertion owns the blocked projection')
    await assert.rejects(act('dev', 'claim_implementation'), { code: 'unsupported_transition' })
    assert.deepEqual(service.getTaskDetail(task.id), blocked)
    // Model a stale ready projection while retaining the real authoritative open edge. This is
    // fixture setup only; the actual adapter must reach the central transactional edge guard.
    db.raw().prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(task.id)
    const staleReady = service.getTaskDetail(task.id)
    assert.equal(staleReady?.status, 'ready')
    await assert.rejects(act('dev', 'claim_implementation'), /cannot be claimed while its dependencies are unsatisfied/)
    assert.deepEqual(service.getTaskDetail(task.id), staleReady)
  } finally { await cleanup() }
})

test('central release hold remains authoritative for typed own-claims', async () => {
  const { db, service, task, act, cleanup } = await fixture()
  try {
    const now = new Date().toISOString()
    db.raw().prepare('INSERT INTO releases (id, workspace_id, name, rank, state, execution_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('held-release', 'ws-transition', 'Fixture release', 1, 'active', 'open', now, now)
    db.raw().prepare("UPDATE tasks SET release_id = ?, release_execution = 'hold' WHERE id = ?").run('held-release', task.id)
    const held = service.getTaskDetail(task.id)
    assert.equal(held?.status, 'ready')
    await assert.rejects(act('dev', 'claim_implementation'), { code: 'RELEASE_NOT_ACTIVE' })
    assert.deepEqual(service.getTaskDetail(task.id), held)
  } finally { await cleanup() }
})
