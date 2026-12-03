import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'example')
const macOtherHome = fixtureHome('mac', 'other')

async function createTestService() {
  const db = await createTestMemoryDb()
  const eventsDir = testFixturePath('events-workspace-invariant')
  const logger = createMemoryEventLogger(eventsDir)
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('workspace-invariant'),
    eventLogger: logger
  } as any)
  return { db, service }
}

test('createTask rejects task with workspaceId metadata on a non-workspace list', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    assert.throws(
      () =>
        service.createTask({
          listId: 'work::repo-codorq',
          title: 'Mismatched task',
          status: 'draft',
          metadata: { workspaceId: 'ws1' }
        }),
      /Task list mismatch/
    )
  } finally {
    await db.close()
  }
})

test('updateTask auto-repairs list_id when workspaceId is added via metadata', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const created = service.createTask({
      listId: 'work::repo-codorq',
      title: 'Legacy task',
      status: 'draft'
    })
    assert.equal(created.listId, 'work::repo-codorq')

    const updated = service.updateTask({
      id: created.id,
      metadata: { workspaceId: 'ws1' }
    })
    assert.equal(updated.listId, 'work::workspace-ws1')

    const graph = service.getTaskGraph('work::workspace-ws1')
    assert.ok(graph.tasks.find((entry) => entry.id === created.id))

    const repoGraph = service.getTaskGraph('work::repo-codorq')
    assert.equal(repoGraph.tasks.find((entry) => entry.id === created.id), undefined)
  } finally {
    await db.close()
  }
})

test('updateTask repair makes workspace_my_work surface the assigned task', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })
    await service.startRuntimeSessionAsync({
      agentId: agent.id,
      workspaceId: 'ws1',
      sessionId: 'claude-live'
    })

    const created = service.createTask({
      listId: 'work::repo-codorq',
      title: 'Routable task',
      status: 'draft'
    })

    service.updateTask({
      id: created.id,
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['done'],
        testPlan: ['covered']
      }
    })

    const work = await service.workspaceMyWork('ws1', agent.id)
    assert.equal(work.ok, true)
    if (work.ok) {
      const ids = work.assignedToMe.map((entry) => entry.id)
      assert.ok(ids.includes(created.id))
    }
  } finally {
    await db.close()
  }
})

test('captureCheckpoint and surfacing in workspaceBrief', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // 1. Capture checkpoint
    const digest = await service.captureCheckpoint({
      workspaceId: 'ws1',
      trigger: 'session_end',
      recentChanges: ['Updated auth flow', 'Fixed CSS bug'],
      nextSteps: ['Add integration tests'],
      handoffs: ['QA needed for task X'],
      staleRecoveryNote: 'Unexpected exit during build.'
    })

    assert.equal(digest.recentChanges.length, 2)
    assert.equal(digest.staleRecoveryNote, 'Unexpected exit during build.')

    // 2. Verify retrieval
    const retrieved = await service.getLastActivityDigest('ws1')
    assert.ok(retrieved)
    assert.deepEqual(retrieved.recentChanges, ['Updated auth flow', 'Fixed CSS bug'])
    assert.equal(retrieved.staleRecoveryNote, 'Unexpected exit during build.')

    // 3. Verify surfacing in brief
    const brief = await service.workspaceBrief('ws1')
    assert.ok(brief)
    assert.ok(brief.lastActivityDigest)
    assert.deepEqual(brief.lastActivityDigest.recentChanges, digest.recentChanges)
    assert.match(brief.text, /Updated auth flow/)
    assert.match(brief.text, /Unexpected exit during build/)

  } finally {
    await db.close()
  }
})

test('workspaceResolveByPath resolves by project path', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: [`${macHome}/work`] })
    service.upsertWorkspace({ id: 'ws2', title: 'WS2', paths: [`${macHome}/work/codorq`] })

    // 1. Resolve exact match
    const r1 = service.workspaceResolveByPath(`${macHome}/work`)
    assert.equal(r1?.id, 'ws1')

    // 2. Resolve subpath (longest match wins)
    const r2 = service.workspaceResolveByPath(`${macHome}/work/codorq/src`)
    assert.equal(r2?.id, 'ws2')

    // 3. Resolve parent path
    const r3 = service.workspaceResolveByPath(`${macHome}/work/other`)
    assert.equal(r3?.id, 'ws1')

    // 4. No match
    const r4 = service.workspaceResolveByPath(`${macOtherHome}`)
    assert.equal(r4, null)

  } finally {
    await db.close()
  }
})

test('workspaceBootstrap lite mode returns minimal payload', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // 1. Full bootstrap
    const full = await service.workspaceBootstrap('ws1')
    assert.ok(full)
    assert.ok(full.agents, 'Full should have agents')
    assert.ok(full.preferences, 'Full should have preferences')
    assert.ok(full.consistencyChecks, 'Full should have consistencyChecks')
    assert.equal(full.lite, false)

    // 2. Lite bootstrap
    const lite = await service.workspaceBootstrap('ws1', undefined, { lite: true })
    assert.ok(lite)
    assert.equal(lite.lite, true)
    assert.equal(lite.agents, undefined, 'Lite should skip agents')
    assert.equal(lite.preferences, undefined, 'Lite should skip preferences')
    assert.equal(lite.consistencyChecks, undefined, 'Lite should skip consistencyChecks')
    assert.ok(lite.workspace)
    assert.ok(lite.brief)
    assert.ok(lite.tasks)

  } finally {
    await db.close()
  }
})

test('workspaceBootstrap with sections returns only requested data', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // 1. Only workspace and brief
    const partial = await service.workspaceBootstrap('ws1', undefined, { sections: ['workspace', 'brief'] })
    assert.ok(partial)
    assert.ok(partial?.workspace)
    assert.ok(partial?.brief)
    assert.equal(partial?.me, undefined)
    assert.equal(partial?.tasks, undefined)
    assert.equal(partial?.agents, undefined)

    // 2. Only tasks
    const tasksOnly = await service.workspaceBootstrap('ws1', undefined, { sections: ['tasks'] })
    assert.ok(tasksOnly)
    assert.ok(tasksOnly?.tasks)
    assert.equal(tasksOnly?.workspace, undefined)
    assert.equal(tasksOnly?.brief, undefined)
  } finally {
    await db.close()
  }
})

test('workspaceBootstrap reads fresh task status after task update', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'session-1'
    })
    const task = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Start work',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['task can start'],
        testPlan: ['check status']
      }
    })

    const liteBefore = await service.workspaceBootstrap('ws1', agent.id, { lite: true })
    assert.equal(liteBefore?.tasks?.assignedToMe[0]?.status, 'ready')
    const sectionsBefore = await service.workspaceBootstrap('ws1', agent.id, { sections: ['tasks'] })
    assert.equal(sectionsBefore?.tasks?.assignedToMe[0]?.status, 'ready')

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agent.id })

    const liteAfter = await service.workspaceBootstrap('ws1', agent.id, { lite: true })
    assert.equal(liteAfter?.tasks?.assignedToMe[0]?.status, 'in_progress')
    const sectionsAfter = await service.workspaceBootstrap('ws1', agent.id, { sections: ['tasks'] })
    assert.equal(sectionsAfter?.tasks?.assignedToMe[0]?.status, 'in_progress')
  } finally {
    await db.close()
  }
})

test('listWorkspaces filters archived by default', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    service.upsertWorkspace({ id: 'ws2', title: 'WS2', paths: ['/tmp/ws2'] })
    
    // Archive ws2
    db.raw().prepare("UPDATE workspaces SET status = 'archived' WHERE id = 'ws2'").run()

    // 1. Default (active only)
    const active = service.listWorkspaces()
    assert.equal(active.length, 1)
    assert.equal(active[0].id, 'ws1')

    // 2. Include archived
    const all = service.listWorkspaces({ includeArchived: true })
    assert.equal(all.length, 2)
    const ids = all.map(w => w.id)
    assert.ok(ids.includes('ws1'))
    assert.ok(ids.includes('ws2'))
  } finally {
    await db.close()
  }
})

test('updateTask rejects invalid status transitions', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-transitions', title: 'WS Transitions', paths: ['/tmp/ws-transitions'] })
    
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws-transitions',
      family: 'antigravity',
      roles: ['dev']
    })
    const reviewer = await service.registerAgentInstance({
      workspaceId: 'ws-transitions',
      family: 'claude',
      roles: ['reviewer']
    })
    const qa = await service.registerAgentInstance({
      workspaceId: 'ws-transitions',
      family: 'codex',
      roles: ['qa']
    })
    const lead = await service.registerAgentInstance({
      workspaceId: 'ws-transitions',
      family: 'claude',
      roles: ['lead']
    })

    // Setup an initial task
    const task = service.createTask({
      listId: 'work::workspace-ws-transitions',
      title: 'Transition Test Task',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: 'ws-transitions',
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Task is complete'],
        testPlan: ['Verify task'],
        namespace: 'work'
      }
    })
    service.updateTask({ id: task.id, actorAgentId: lead.id, metadata: { completionPolicy: 'non_git' } })

    // Move to in_progress (Valid)
    service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: dev.id
    })

    // Attempt in_progress -> done (Invalid, skips review and QA)
    assert.throws(
      () => service.updateTask({ id: task.id, status: 'done', actorAgentId: qa.id }),
      /Invalid task status transition: in_progress -> done/
    )

    // Move through valid lifecycle to done
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    const qaPass = service.addQaResult({ workspaceId: 'ws-transitions', taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['Verify task'] })
    service.updateTask({ id: task.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    // Attempt done -> in_progress (Invalid, terminal status)
    assert.throws(
      () => service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id }),
      /Invalid task status transition: done -> in_progress/
    )

  } finally {
    await db.close()
  }
})

test('updateTask gives actionable guidance for invalid QA-fail recovery transitions', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws-qa-fail-recovery', title: 'WS QA Fail Recovery', paths: ['/tmp/ws-qa-fail-recovery'] })

    const dev = await service.registerAgentInstance({
      workspaceId: 'ws-qa-fail-recovery',
      family: 'codex',
      roles: ['dev']
    })
    const reviewer = await service.registerAgentInstance({
      workspaceId: 'ws-qa-fail-recovery',
      family: 'claude',
      roles: ['reviewer']
    })
    const qa = await service.registerAgentInstance({
      workspaceId: 'ws-qa-fail-recovery',
      family: 'antigravity',
      roles: ['qa']
    })
    const task = service.createTask({
      listId: 'work::workspace-ws-qa-fail-recovery',
      title: 'QA Fail Recovery Guidance',
      status: 'ready',
      actorAgentId: dev.id,
      metadata: {
        workspaceId: 'ws-qa-fail-recovery',
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Task is complete'],
        testPlan: ['Verify task'],
        namespace: 'work'
      }
    })

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })

    assert.throws(
      () => service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id }),
      /qa_failed -> ready_for_qa.*qa_failed -> in_progress.*ready_for_review.*independent review/s
    )

    const reopened = service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    assert.equal(reopened.status, 'in_progress')
  } finally {
    await db.close()
  }
})
