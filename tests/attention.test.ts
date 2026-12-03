import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import {
  computeAttention,
  nextStageRequiredRole,
  sodExcludedAgentIds,
  hasLiveEligibleActor
} from '../src/core/attention.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { startWebServer } from '../src/web/server.js'

// Every task in a workspace list carries its workspace scope, so each stage transition needs an
// execution actor the guard accepts: a dev implements, a distinct reviewer reviews. The agents
// that carry a task through its handoffs leave afterwards, so the live roster a scenario asserts
// on is exactly the one it registers.
async function handOff(
  service: MemoryService,
  workspaceId: string,
  taskId: string,
  statuses: Array<'in_progress' | 'ready_for_review' | 'review_in_progress' | 'ready_for_qa'>
): Promise<void> {
  const dev = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: `handoff-dev-${taskId}`, metadata: { nonTerminal: true } })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'], sessionId: `handoff-reviewer-${taskId}`, metadata: { nonTerminal: true } })
  for (const status of statuses) {
    const actorAgentId = status === 'in_progress' || status === 'ready_for_review' ? dev.id : reviewer.id
    await service.updateTaskAsync({ id: taskId, status, actorAgentId })
  }
  await service.unregisterAgentInstanceAsync(dev.id, 'exit')
  await service.unregisterAgentInstanceAsync(reviewer.id, 'exit')
}

function ageHandoff(db: any, taskId: string, ageMs: number) {
  const sqlite = db.getAdapter().requireSqlite()
  const row = sqlite.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(taskId)
  const metadata = JSON.parse(row.metadata_json)
  const at = new Date(Date.now() - ageMs).toISOString()
  metadata.execution.lastTransition.at = at
  sqlite.prepare('UPDATE tasks SET updated_at = ?, metadata_json = ? WHERE id = ?').run(at, JSON.stringify(metadata), taskId)
}

test('computeAttention returns expected signals for various categories', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  const ws = await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })
  const listId = 'work::workspace-ws1'

  // Register an agent for QA results
  const agent1 = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'codex',
    roles: ['dev', 'qa'],
    sessionId: 'agent1-session',
    metadata: { displayName: 'agent1' }
  })
  // Seed session row so computeAgentIsLive sees a live heartbeat for agent1
  const nowStr = new Date().toISOString()

  // 4. transport_dead agent
  const agent2 = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'agent2-session',
    metadata: { displayName: 'agent2' }
  })

  const recoveryTask = await service.createTaskAsync({
    listId, title: 'Recover lost agent work', status: 'ready',
    metadata: { acceptanceCriteria: ['recover'], testPlan: ['resume'], assignedAgentId: agent2.id }
  })
  db.getAdapter().requireSqlite().prepare("UPDATE tasks SET status = 'review_in_progress' WHERE id = ?").run(recoveryTask.id)

  db.getAdapter().requireSqlite()
    .prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?")
    .run(agent2.id)

  // 5. stale_agent (active but heartbeat TTL exceeded — both agent and session rows backdated)
  const agent3 = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'claude',
    roles: ['dev'],
    sessionId: 'agent3-session',
    metadata: { displayName: 'agent3' }
  })


  // agent_waiting_for_human is derived from a real pending approval row, not
  // from the agent-row activityState mirror (see e1158983): that flag is
  // race-prone, so the test must exercise the approvals table directly.
  const agent4 = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'codex',
    roles: ['dev'],
    sessionId: 'agent4-session',
    metadata: { displayName: 'agent4' }
  })
  const agent4Approval = await service.createApprovalRequestAsync({
    workspaceId: 'ws1',
    sessionId: 'agent4-session',
    agentId: agent4.id,
    requestType: 'protected_command',
    description: 'needs operator approval'
  })

  await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'agent5-session',
    metadata: {
      displayName: 'agent5',
      activityState: 'blocked',
      blockedReason: 'missing credentials'
    }
  })

  // 1. human_requested (blocked task)
  const t1 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Blocked Awaiting Operator',
    status: 'ready',
    metadata: {
      blockedReason: 'awaiting_operator',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await service.updateTaskAsync({
    id: t1.id,
    status: 'blocked'
  })

  // 2. failed_qa
  const t2 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Failed QA Task',
    status: 'ready',
    metadata: {
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await service.addQaResultAsync({
    workspaceId: 'ws1',
    taskId: t2.id,
    agentId: agent1.id,
    outcome: 'fail',
    executedChecks: ['Check 1']
  })
  // A failed QA is attention only while the task is still in qa_failed (bb6d33e9 AC2).
  db.getAdapter().requireSqlite().prepare("UPDATE tasks SET status = 'qa_failed' WHERE id = ?").run(t2.id)

  // Plain blocked tasks should surface as capped blocked_task attention.
  const t3 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Plain Blocked Task',
    status: 'ready',
    metadata: {
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await service.updateTaskAsync({
    id: t3.id,
    status: 'blocked'
  })

  // 6. review_requested (> 10 min)
  const t6 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Stale Review',
    status: 'ready',
    metadata: {
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await handOff(service, 'ws1', t6.id, ['in_progress', 'ready_for_review'])
  ageHandoff(db, t6.id, 15 * 60 * 1000)

  // 7. ready_for_qa (> 10 min)
  const t7 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Stale QA',
    status: 'ready',
    metadata: {
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await handOff(service, 'ws1', t7.id, ['in_progress', 'ready_for_review', 'review_in_progress', 'ready_for_qa'])
  ageHandoff(db, t7.id, 15 * 60 * 1000)

  // 8. ready_for_dev (assigned but no live agent). The assignment guard requires a registered,
  //    active assignee, so pin the task to agent3, whose heartbeat is aged out below.
  const t8 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Assigned but no live agent',
    status: 'ready',
    metadata: {
      assignedAgentId: agent3.id,
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1']
    }
  })

  // 9. unread_mention — seed via raw SQL because listChannelHistory reads directly from the DB;
  //    there is no in-process channel_post API that writes to the same SQLite instance in tests.
  const staleTs = new Date(Date.now() - 35 * 60 * 1000).toISOString();
  db.getAdapter().requireSqlite().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(staleTs, agent3.id);
  db.getAdapter().requireSqlite().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(staleTs, 'agent3-session');

  const chanSessionId = 'test-chan-unread-ws1'
  db.getAdapter().requireSqlite()
    .prepare("INSERT INTO sessions (id, agent, title, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?)")
    .run(chanSessionId, 'operator', 'workspace/ws1/instructions', new Date().toISOString(), new Date().toISOString(), 'active')
  db.getAdapter().requireSqlite()
    .prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)")
    .run(chanSessionId, 'operator', 'Please check blocked tasks urgently', new Date(Date.now() - 5 * 60 * 1000).toISOString())

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })

  // Assert counts
  assert.equal(result.counts.byCategory.human_requested, 1, 'human_requested count')
  assert.equal(result.counts.byCategory.failed_qa, 1, 'failed_qa count')
  assert.equal(result.counts.byCategory.blocked_task, 1, 'plain blocked task count')
  assert.equal(result.counts.byCategory.agent_waiting_for_human, 1, 'agent_waiting_for_human count')
  assert.equal(result.counts.byCategory.agent_blocked, 1, 'agent_blocked count')
  assert.equal(result.counts.byCategory.transport_dead, 1, 'transport_dead count')
  assert.equal(result.counts.byCategory.stale_agent, 1, 'stale_agent count')
  assert.equal(result.counts.byCategory.review_requested, 1, 'review_requested count')
  assert.equal(result.counts.byCategory.unread_mention, 1, 'unread_mention count')
  assert.equal(result.counts.byCategory.ready_for_qa, 1, 'ready_for_qa count')
  assert.equal(result.counts.byCategory.ready_for_dev, 1, 'ready_for_dev count')
  // Task 50646319: the pending approval is the only stated decision here. The 'awaiting_operator'
  // sentinel is human-owned prose, so it is a clarification, and the dead transport is lead-owned
  // (operator decision 2026-10-06, question 3), so it joins the lead queue instead.
  assert.equal(result.counts.operatorActionRequired, 1, 'only stated operator decisions count as operator action')
  assert.equal(result.counts.operatorClarification, 1, 'prose-only human requests are clarifications')
  // Task b5986bb1 changed this deliberately, per the lead ruling on finding b27ffa61: the lead queue
  // keys on actor ELIGIBILITY, not task state, so it is no longer just the two blocker categories.
  // The number is anchored to reasons below rather than left as a total, because a bare count would
  // not show whether it grew for the right cause.
  //
  // This fixture registers roles ['dev','qa'], ['dev'] and ['dev'] — no reviewer anywhere — so:
  //  - review_requested has NO role-capable actor at all      -> lead-actionable
  //  - ready_for_dev is pinned to an agent that is not live     -> lead-actionable
  //  - ready_for_qa has a live qa agent                         -> ordinary progress, NOT lead work
  //  - failed_qa needs a dev and live devs exist                -> ordinary progress, NOT lead work
  // So the fixture happens to exercise both directions of AC1, which is why the individual flags are
  // asserted and not just the sum.
  const byId = new Map(result.signals.map((s) => [s.category, s]))
  assert.equal(byId.get('review_requested')?.leadActionable, true, 'no reviewer exists, so review needs the lead')
  assert.equal(byId.get('ready_for_dev')?.leadActionable, true, 'the assignee is not live, so it needs the lead')
  assert.equal(byId.get('ready_for_qa')?.leadActionable, false, 'a live qa agent exists, so this is progress')
  assert.equal(byId.get('failed_qa')?.leadActionable, false, 'live devs exist to take the fix, so this is progress')
  assert.equal(byId.get('blocked_task')?.leadActionable, false, 'blocked work reaches the queue by category, not eligibility')
  assert.equal(byId.get('transport_dead')?.leadActionable, true, 'a dead transport is lead-owned recovery, not an operator action')
  assert.equal(
    result.counts.leadRuntimeQueue,
    5,
    'the two blocker categories, the two items with no eligible live actor, and the lead-owned dead transport'
  )
  // AC4: the count must equal the set a consumer would render, computed the same way.
  const leadQueueSignals = result.signals.filter(
    (s) => !s.requiresOperator && (s.category === 'blocked_task' || s.category === 'agent_blocked' || s.leadActionable)
  )
  assert.equal(result.counts.leadRuntimeQueue, leadQueueSignals.length, 'count and list must agree')

  // Assert severity ordering
  assert.ok(
    ['human_requested', 'agent_waiting_for_human'].includes(result.signals[0].category),
    'First signal should be critical'
  )
  assert.ok(
    result.signals.some((signal) =>
      signal.category === 'agent_waiting_for_human' &&
      signal.reason === 'Pending approval: needs operator approval' &&
      signal.approval?.id === agent4Approval.id
    ),
    'waiting_for_human agent reason should be preserved and carry the approval id'
  )
  assert.ok(
    result.signals.some((signal) => signal.category === 'blocked_task' && signal.subject.id === t3.id),
    'plain blocked task should create capped cockpit attention'
  )
  const failedQaSignal = result.signals.find((signal) => signal.category === 'failed_qa')
  assert.equal(failedQaSignal?.taskId, t2.id, 'QA subject must carry its related task separately')
  assert.equal(failedQaSignal?.subject.label, 'QA failed', 'QA title must not use a raw task UUID as identity')

  await db.close()
})

test('agent_waiting_for_human signal survives the metadata read-modify-write race that clobbers activityState (e1158983 regression)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })

  const agent = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'claude',
    roles: ['dev'],
    sessionId: 'racer-session',
    metadata: { displayName: 'racer' }
  })

  // Simulate a concurrent writer (e.g. a heartbeat) that reads the agent's
  // metadata BEFORE approval_create's own read-modify-write lands.
  const staleSnapshot = agent.metadata || {}

  const approval = await service.createApprovalRequestAsync({
    workspaceId: 'ws1',
    sessionId: 'racer-session',
    agentId: agent.id,
    requestType: 'protected_command',
    description: 'run rm -rf on scratch dir'
  })

  // The concurrent writer's write now lands, built from its stale
  // pre-approval snapshot — exactly the shape that clobbered activityState
  // in the original bug, since it merges its own change on top of metadata
  // that never had activityState set.
  await service.updateAgentInstanceAsync({
    agentId: agent.id,
    metadata: { ...staleSnapshot, lastHeartbeatNote: 'unrelated heartbeat write' }
  })

  const afterHeartbeat = await computeAttention({ service }, { workspaceId: 'ws1' })
  assert.ok(
    afterHeartbeat.signals.some((s) => s.category === 'agent_waiting_for_human' && s.approval?.id === approval.id),
    'signal must survive an unrelated metadata write racing the activityState flag'
  )

  // A second unrelated read-modify-write (e.g. an unrelated task_update side
  // effect) built from the now-current row must not disturb it either.
  const currentAgent = await service.getAgentInstanceByIdAsync(agent.id)
  await service.updateAgentInstanceAsync({
    agentId: agent.id,
    metadata: { ...(currentAgent?.metadata || {}), anotherUnrelatedField: true }
  })

  const afterSecondWrite = await computeAttention({ service }, { workspaceId: 'ws1' })
  assert.ok(
    afterSecondWrite.signals.some((s) => s.category === 'agent_waiting_for_human' && s.approval?.id === approval.id),
    'signal must still survive after a second unrelated write'
  )

  // Resolving the approval clears the signal, mirroring approvals.ts:204-220.
  await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' })
  const afterResolve = await computeAttention({ service }, { workspaceId: 'ws1' })
  assert.ok(
    !afterResolve.signals.some((s) => s.category === 'agent_waiting_for_human' && s.approval?.id === approval.id),
    'resolved approval must no longer produce an attention signal'
  )

  await db.close()
})

test('agent_waiting_for_human and agent_blocked do not mask each other for the same agent (AC5)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })

  const agent = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'claude',
    roles: ['dev'],
    sessionId: 'dual-session',
    metadata: { displayName: 'dual', activityState: 'blocked', blockedReason: 'missing credentials' }
  })

  const approval = await service.createApprovalRequestAsync({
    workspaceId: 'ws1',
    sessionId: 'dual-session',
    agentId: agent.id,
    requestType: 'protected_command',
    description: 'needs operator approval while also blocked'
  })

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })

  assert.ok(
    result.signals.some((s) => s.category === 'agent_blocked' && s.subject.id === agent.id),
    'the genuine blocker signal must still be present'
  )
  assert.ok(
    result.signals.some((s) => s.category === 'agent_waiting_for_human' && s.approval?.id === approval.id),
    'the pending approval signal must still be present alongside the blocker'
  )

  await db.close()
})

test('computeAttention surfaces human blockers separately from capped generic blocked tasks', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })
  const listId = 'work::workspace-ws1'

  const plain = await service.createTaskAsync({
    listId,
    title: 'Plain blocked implementation task',
    status: 'ready',
    metadata: {
      blockedReason: 'Waiting for implementation dependency',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await service.updateTaskAsync({ id: plain.id, status: 'blocked' })

  const sentinel = await service.createTaskAsync({
    listId,
    title: 'Awaiting operator sentinel task',
    status: 'ready',
    metadata: {
      blockedReason: 'awaiting_operator',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await service.updateTaskAsync({ id: sentinel.id, status: 'blocked' })

  const explicitReason = await service.createTaskAsync({
    listId,
    title: 'Needs human decision',
    status: 'ready',
    metadata: {
      waitingForHumanReason: 'Choose release branch',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await service.updateTaskAsync({ id: explicitReason.id, status: 'blocked' })

  const requiredActor = await service.createTaskAsync({
    listId,
    title: 'Explicit operator actor',
    status: 'ready',
    ownerAgent: 'codex',
    metadata: {
      ownerAgent: 'codex',
      requiredActor: 'operator',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1']
    }
  })
  await service.updateTaskAsync({ id: requiredActor.id, status: 'blocked' })

  const humanOwned = await service.createTaskAsync({
    listId,
    title: 'Human-owned task',
    status: 'ready',
    ownerAgent: 'human',
    metadata: {
      ownerAgent: 'human',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1']
    }
  })
  await service.updateTaskAsync({ id: humanOwned.id, status: 'blocked' })

  const approvalAgent = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'codex',
    roles: ['dev'],
    sessionId: 'task-approval-session',
    metadata: { displayName: 'task-approval-agent' }
  })
  const pendingApproval = await service.createApprovalRequestAsync({
    workspaceId: 'ws1',
    sessionId: 'task-approval-session',
    agentId: approvalAgent.id,
    requestType: 'operator_decision',
    description: 'approve the linked blocked task'
  })
  const approvalLinked = await service.createTaskAsync({
    listId,
    title: 'Task linked to pending approval',
    status: 'ready',
    ownerAgent: 'codex',
    metadata: {
      ownerAgent: 'codex',
      waitingForHumanApprovalId: pendingApproval.id,
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1']
    }
  })
  await service.updateTaskAsync({ id: approvalLinked.id, status: 'blocked' })

  // Task 0b7ff5cc AC2/AC3: a decision-only task carries no structured deliverable and must
  // report an honest empty artifactRefs, never a guess parsed out of prose.
  const withArtifact = await service.createTaskAsync({
    listId,
    title: 'Proposal awaiting operator sign-off',
    status: 'ready',
    ownerAgent: 'codex',
    metadata: {
      ownerAgent: 'codex',
      waitingForHumanReason: 'Approve or reject the drafted migration plan',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      evidence: { branch: 'proposal/migration-plan', commit: 'abc1234' }
    }
  })
  await service.updateTaskAsync({ id: withArtifact.id, status: 'blocked' })

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })

  assert.equal(result.counts.byCategory.blocked_task, 1)
  assert.equal(result.counts.byCategory.human_requested, 6)
  // Task 50646319: only stated decisions count as operator action. Three of the six human
  // requests carry a structured decision (two waitingForHumanReason, one pending approval link)
  // and the approval itself is the fourth; the sentinel, requiredActor and human-owned prose
  // tasks are clarifications, still human-owned but never a guessed urgent decision.
  assert.equal(result.counts.operatorActionRequired, 4)
  assert.equal(result.counts.operatorClarification, 3)
  assert.equal(result.counts.leadRuntimeQueue, 1)
  assert.ok(result.signals.some((signal) => signal.subject.id === plain.id && signal.category === 'blocked_task'))
  assert.ok(result.signals.some((signal) => signal.subject.id === sentinel.id && signal.reason === 'Awaiting operator input'))
  assert.ok(result.signals.some((signal) => signal.subject.id === explicitReason.id && signal.reason === 'Choose release branch'))
  assert.ok(result.signals.some((signal) => signal.subject.id === requiredActor.id && signal.reason === 'Awaiting operator decision'))
  assert.ok(result.signals.some((signal) => signal.subject.id === humanOwned.id && signal.reason === 'Task is owned by the operator'))
  assert.ok(result.signals.some((signal) => signal.subject.id === approvalLinked.id && signal.reason === 'Pending operator approval'))

  // Finding f7c4b621: sentinel/requiredActor/humanOwned reasons are synthesized status labels
  // describing WHO must act, not the specific decision -- requestedAction must fall back to the
  // honest 'Details required' state for all three, not echo the synthesized label as if it were
  // the exact decision. The approval-linked case is a genuine structured decision and keeps its
  // reason as requestedAction.
  const sentinelSignal = result.signals.find((signal) => signal.subject.id === sentinel.id)
  assert.equal(sentinelSignal?.requestedAction, 'Details required')
  const requiredActorSignal = result.signals.find((signal) => signal.subject.id === requiredActor.id)
  assert.equal(requiredActorSignal?.requestedAction, 'Details required')
  const humanOwnedSignal = result.signals.find((signal) => signal.subject.id === humanOwned.id)
  assert.equal(humanOwnedSignal?.requestedAction, 'Details required')
  const approvalLinkedSignal = result.signals.find((signal) => signal.subject.id === approvalLinked.id)
  assert.equal(approvalLinkedSignal?.requestedAction, 'Pending operator approval')

  // requestedAction names the decision, distinct from subject.label (the task's own title) --
  // the card must not use the title as the action.
  const explicitReasonSignal = result.signals.find((signal) => signal.subject.id === explicitReason.id)
  assert.equal(explicitReasonSignal?.requestedAction, 'Choose release branch')
  assert.notEqual(explicitReasonSignal?.subject.label, explicitReasonSignal?.requestedAction)
  assert.equal(explicitReasonSignal?.subject.label, 'Needs human decision')
  assert.deepEqual(explicitReasonSignal?.artifactRefs, [], 'no structured deliverable metadata means an honest empty list, not a guess')

  const artifactSignal = result.signals.find((signal) => signal.subject.id === withArtifact.id)
  assert.equal(artifactSignal?.requestedAction, 'Approve or reject the drafted migration plan')
  assert.equal(artifactSignal?.artifactRefs?.length, 1)
  assert.equal(artifactSignal?.artifactRefs?.[0]?.path, 'proposal/migration-plan @ abc1234')

  await db.close()
})

// Finding b1455f38: ownerAgent:'human' + a prose blockedReason (no waitingForHumanReason) must
// not promote that prose into a fake structured decision. This was task 3821b8bd's shape before
// its waitingForHumanReason was populated (see the next test for its current, resolved shape).
test('computeAttention falls back to Details required for human-owned tasks with only prose blockedReason', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })
  const listId = 'work::workspace-ws1'

  const humanOwnedProse = await service.createTaskAsync({
    listId,
    title: 'Human-owned task with prose blocker',
    status: 'ready',
    ownerAgent: 'human',
    metadata: {
      ownerAgent: 'human',
      blockedReason: 'Needs the operator to confirm the rollout window before agents can proceed',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1']
    }
  })
  await service.updateTaskAsync({ id: humanOwnedProse.id, status: 'blocked' })

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })

  const signal = result.signals.find((s) => s.subject.id === humanOwnedProse.id)
  assert.equal(signal?.requestedAction, 'Details required', 'unstructured prose must not be promoted into a fake decision')
  assert.equal(
    signal?.reason,
    'Awaiting operator: Needs the operator to confirm the rollout window before agents can proceed',
    'the prose context is preserved in reason even though it is not a structured decision'
  )

  await db.close()
})

// Finding b1455f38 (final round): the live 3821b8bd task now has waitingForHumanReason populated
// with the actual independence decision, on top of its pre-existing ownerAgent='human' +
// blockedReason prose. This is the resulting durable shape the reviewer asked to be covered:
// the card headline must be the real decision, blockedReason stays as background context (not
// promoted), and artifactRefs stays empty since no deliverable was produced.
test('computeAttention renders the real decision once waitingForHumanReason is populated alongside ownerAgent=human prose', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })
  const listId = 'work::workspace-ws1'

  const independenceTask = await service.createTaskAsync({
    listId,
    title: 'Fresh Claude Opus 5 proposal: independent narrative and demo concept for the OTS talk',
    status: 'ready',
    ownerAgent: 'human',
    metadata: {
      ownerAgent: 'human',
      blockedReason: 'Independence precondition (AC1) already void on arrival: the mandatory channelAttention step of my check-in surfaced a breach report on the lead channel.',
      waitingForHumanReason: 'Waive independence, retry isolated, or cancel this proposal lane',
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1']
    }
  })
  await service.updateTaskAsync({ id: independenceTask.id, status: 'blocked' })

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })

  const signal = result.signals.find((s) => s.subject.id === independenceTask.id)
  assert.equal(signal?.requestedAction, 'Waive independence, retry isolated, or cancel this proposal lane',
    'the real decision must be the headline once it exists, not the generic fallback')
  assert.equal(signal?.reason, 'Waive independence, retry isolated, or cancel this proposal lane',
    'waitingForHumanReason wins over blockedReason prose once both are present')
  assert.deepEqual(signal?.artifactRefs, [], 'no deliverable was produced, so the honest empty list, not a guess')

  await db.close()
})

test('computeAttention caps generic blocked_task rail signals', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })
  const listId = 'work::workspace-ws1'
  for (let index = 0; index < 8; index++) {
    const task = await service.createTaskAsync({
      listId,
      title: `Blocked ${index}`,
      status: 'ready',
      metadata: {
        blockedReason: `Dependency ${index}`,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1'],
        ownerAgent: 'codex'
      }
    })
    await service.updateTaskAsync({ id: task.id, status: 'blocked' })
  }

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })

  assert.equal(result.counts.byCategory.blocked_task, 5)
  assert.equal(result.signals.filter((signal) => signal.category === 'blocked_task').length, 5)

  await db.close()
})

test('computeAttention respects minSeverity filter', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()

  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })

  // Register an agent for QA results
  const agent1 = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'codex',
    roles: ['dev', 'qa'],
    sessionId: 'agent1-session',
    metadata: { displayName: 'agent1' }
  })
  const nowStr2 = new Date().toISOString()


  // High severity signal
  const t1 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Failed QA',
    status: 'ready',
    metadata: {
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await service.addQaResultAsync({
    workspaceId: 'ws1',
    taskId: t1.id,
    agentId: agent1.id,
    outcome: 'fail',
    executedChecks: ['Check 1']
  })
  db.getAdapter().requireSqlite().prepare("UPDATE tasks SET status = 'qa_failed' WHERE id = ?").run(t1.id)

  // Low severity signal
  const t2 = await service.createTaskAsync({
    listId: 'work::workspace-ws1',
    title: 'Stale QA',
    status: 'ready',
    metadata: {
      acceptanceCriteria: ['AC1'],
      testPlan: ['TP1'],
      ownerAgent: 'codex'
    }
  })
  await handOff(service, 'ws1', t2.id, ['in_progress', 'ready_for_review', 'review_in_progress', 'ready_for_qa'])
  ageHandoff(db, t2.id, 15 * 60 * 1000)

  const highOnly = await computeAttention({ service }, { workspaceId: 'ws1', minSeverity: 'high' })
  assert.equal(highOnly.signals.length, 1)
  assert.equal(highOnly.signals[0].category, 'failed_qa')

  const all = await computeAttention({ service }, { workspaceId: 'ws1', minSeverity: 'low' })
  assert.equal(all.signals.length, 2)

  await db.close()
})

test('GET /api/attention returns valid JSON integration', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-attention-integration-'))
  const dbPath = join(dataDir, 'memory.db')
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const eventsDir = join(dataDir, 'events')
  const logsDir = join(dataDir, 'logs')
  const snapshotsDir = join(dataDir, 'snapshots')


  const envBackup = backupEnv([
    'CODORQ_DIR',
    'CODORQ_DB_ENGINE',
    'NODE_ENV',
    'CODORQ_NAMESPACE',
    'CODORQ_EVENTS_ENABLED',
    'CODORQ_LOGGING_ENABLED',
    'CODORQ_WATCH_ENABLED',
    'CODORQ_SEMANTIC_ENABLED'
  ])

  try {
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    process.env.NODE_ENV = 'test'
    process.env.CODORQ_NAMESPACE = 'work'
    process.env.CODORQ_EVENTS_ENABLED = 'false'
    process.env.CODORQ_LOGGING_ENABLED = 'false'
    process.env.CODORQ_WATCH_ENABLED = 'false'
    process.env.CODORQ_SEMANTIC_ENABLED = 'false'

    const db = await createTestMemoryDb({
      dataDir,
      dbPath,
      memoryDir,
      longTermMemoryPath,
      events: { enabled: false, dir: eventsDir },
      logging: { enabled: false, dir: logsDir, console: false, minLevel: 'info' },
      snapshots: { dir: snapshotsDir }
    })
    const service = new MemoryService(db, {
      namespace: 'work',
      dataDir,
      eventLogger: undefined,
      policy: 'default',
      sensitivity: 'private',
      redactSensitive: false,
      semantic: { enabled: false } as any
    })
    await service.init()

    await service.upsertWorkspaceAsync({ id: 'ws-api', title: 'API Workspace', paths: [dataDir] })

    // Seed a signal
    await service.createTaskAsync({
      listId: 'work::workspace-ws-api',
      title: 'Blocked Task',
      status: 'ready',
      metadata: {
        blockedReason: 'awaiting_operator',
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1'],
        ownerAgent: 'codex'
      }
    })
    const tasks = await service.listTasksByStatusAsync('work::workspace-ws-api', 'ready')
    await service.updateTaskAsync({ id: tasks.items[0].id, status: 'blocked' })

    const runtime = await startWebServer({ host: '127.0.0.1', port: 0 })

    try {
      const response = await fetch(`http://${runtime.host}:${runtime.port}/api/attention?workspaceId=ws-api`)
      assert.equal(response.status, 200)
      const body = await response.json() as any
      assert.ok(body.ok)
      assert.ok(body.signals.length >= 1)
      assert.equal(body.signals[0].category, 'human_requested')
    } finally {
      await runtime.close()
      await db.close()
    }
  } finally {
    restoreEnv(envBackup)
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('computeAttention performance: 50 tasks + 20 agents + 200 channel posts completes in < 200ms', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()
  await service.upsertWorkspaceAsync({ id: 'perf', title: 'Perf Workspace', paths: ['/tmp/perf'] })

  const sqlite = db.getAdapter().requireSqlite()
  const now = new Date().toISOString()
  const listId = 'work::workspace-perf'

  sqlite.prepare(
    `INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`
  ).run(listId, 'Perf List', now, now)

  const insertTask = sqlite.prepare(
    `INSERT INTO tasks (id, list_id, title, status, priority, complexity, owner_agent, metadata_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (let i = 0; i < 50; i++) {
    insertTask.run(`perf-t-${i}`, listId, `Task ${i}`, 'done', 3, 1, 'claude', '{}', now, now)
  }

  const insertAgent = sqlite.prepare(
    `INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, is_lead, registered_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  for (let i = 0; i < 20; i++) {
    insertAgent.run(`perf-a-${i}`, 'perf', 'claude', `Agent ${i}`, '["dev"]', 'active', 0, now, now)
  }

  const perfChanId = 'perf-chan-session'
  sqlite.prepare(
    `INSERT INTO sessions (id, agent, title, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(perfChanId, 'human', 'workspace/perf/instructions', now, now, 'active')
  const insertMsg = sqlite.prepare(`INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)`)
  for (let i = 0; i < 200; i++) {
    insertMsg.run(perfChanId, 'operator', `Instruction ${i}`, new Date(Date.now() - i * 10000).toISOString())
  }

  const start = Date.now()
  await computeAttention({ service }, { workspaceId: 'perf' })
  const elapsed = Date.now() - start

  assert.ok(elapsed < 200, `computeAttention took ${elapsed}ms, expected < 200ms`)

  await db.close()
})

function backupEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]))
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

// Task b5986bb1, implementing the lead ruling on finding b27ffa61. The queue must key on actor
// ELIGIBILITY, not task state: work that is finished and correct but parked because nobody eligible
// is alive is the highest-value thing a lead can be shown, and no state-only rule can see it.
test('b5986bb1: the next stage is expressed as the role that has to pick it up', () => {
  assert.equal(nextStageRequiredRole('review_requested'), 'reviewer')
  assert.equal(nextStageRequiredRole('ready_for_qa'), 'qa')
  // A failed QA goes back to implementation.
  assert.equal(nextStageRequiredRole('failed_qa'), 'dev')
  // Categories with no next stage must not be given one; they are routed by other rules.
  assert.equal(nextStageRequiredRole('blocked_task'), null)
  assert.equal(nextStageRequiredRole('human_requested'), null)
  assert.equal(nextStageRequiredRole('stale_agent'), null)
})

// The asymmetry here is the part that is easy to get backwards, and getting it backwards would
// report a perfectly fixable task as unroutable.
test('b5986bb1: separation-of-duties exclusions depend on the stage, and the dev stage excludes nobody', () => {
  const metadata = { lastImplementerAgentId: 'impl-1', lastReviewerAgentId: 'rev-1' }

  // A reviewer must not review what they implemented; a prior reviewer re-reviewing is normal.
  assert.deepEqual(sodExcludedAgentIds('reviewer', metadata), ['impl-1'])
  // QA must not verify what it implemented OR reviewed.
  assert.deepEqual(sodExcludedAgentIds('qa', metadata).sort(), ['impl-1', 'rev-1'])
  // After a QA failure the implementer is exactly who SHOULD fix it, so nobody is barred.
  assert.deepEqual(sodExcludedAgentIds('dev', metadata), [])

  // Missing metadata must not invent exclusions.
  assert.deepEqual(sodExcludedAgentIds('qa', undefined), [])
  assert.deepEqual(sodExcludedAgentIds('reviewer', { lastImplementerAgentId: '   ' }), [])
})

test('b5986bb1: an eligible actor must be live, role-capable and not excluded', () => {
  const agents = [
    { id: 'a-live-qa', roles: ['qa'], isLive: true },
    { id: 'a-dead-qa', roles: ['qa'], isLive: false },
    { id: 'a-live-dev', roles: ['dev'], isLive: true }
  ]

  assert.equal(hasLiveEligibleActor({ requiredRole: 'qa', agents }), true, 'a live qa agent is eligible')
  assert.equal(
    hasLiveEligibleActor({ requiredRole: 'qa', agents, excludedAgentIds: ['a-live-qa'] }),
    false,
    'excluding the only live qa agent leaves nobody eligible'
  )
  assert.equal(
    hasLiveEligibleActor({ requiredRole: 'reviewer', agents }),
    false,
    'no agent holds the reviewer role'
  )
  assert.equal(
    hasLiveEligibleActor({ requiredRole: 'qa', agents: [agents[1]] }),
    false,
    'a role-capable agent that is not live is not an actor'
  )
  assert.equal(hasLiveEligibleActor({ requiredRole: 'qa', agents: [] }), false, 'an empty roster is not eligible')
})

// The exact shape from the lead ruling's evidence: acd7f7d8 sat at ready_for_qa with a completed
// ACCEPT review and no eligible live QA agent, because the implementer and the reviewer were both
// SoD-blocked and every other qa-capable pane had lost its identity. Under a state-only rule it
// would have been filed as progress and the lead would never have looked at it.
test('b5986bb1: the acd7f7d8 shape is lead-actionable, and stops being so as soon as a third actor is live', () => {
  const metadata = { lastImplementerAgentId: 'beta', lastReviewerAgentId: 'epsilon' }
  const excluded = sodExcludedAgentIds('qa', metadata)

  const onlyTheTwoBlockedAgents = [
    { id: 'beta', roles: ['dev', 'qa'], isLive: true },
    { id: 'epsilon', roles: ['qa', 'reviewer'], isLive: true }
  ]
  assert.equal(
    hasLiveEligibleActor({ requiredRole: 'qa', agents: onlyTheTwoBlockedAgents, excludedAgentIds: excluded }),
    false,
    'both live qa-capable agents are SoD-blocked on this task, so it needs the lead'
  )

  const withAThirdQaAgent = [...onlyTheTwoBlockedAgents, { id: 'zeta', roles: ['qa'], isLive: true }]
  assert.equal(
    hasLiveEligibleActor({ requiredRole: 'qa', agents: withAThirdQaAgent, excludedAgentIds: excluded }),
    true,
    'a live, unblocked qa agent makes it ordinary progress rather than a lead decision'
  )

  // And the same roster with that third agent reaped is lead-actionable again — the case that
  // produced the evidence (AC5), and the reason liveness is read rather than assumed.
  const thirdAgentReaped = [...onlyTheTwoBlockedAgents, { id: 'zeta', roles: ['qa'], isLive: false }]
  assert.equal(
    hasLiveEligibleActor({ requiredRole: 'qa', agents: thirdAgentReaped, excludedAgentIds: excluded }),
    false,
    'an agent whose identity was reaped is not an eligible actor even though it exists'
  )
})

async function newAttentionService(): Promise<{ service: MemoryService; db: Awaited<ReturnType<typeof createTestMemoryDb>> }> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  await service.init()
  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })
  return { service, db }
}

test('bb6d33e9 AC2: a failed QA result stops being attention once the task is reworked, done or cancelled', async () => {
  const { service, db } = await newAttentionService()
  const listId = 'work::workspace-ws1'
  const qaAgent = await service.registerAgentInstance({
    workspaceId: 'ws1', family: 'codex', roles: ['qa'], sessionId: 'qa-session', metadata: { displayName: 'qa' }
  })
  const sqlite = db.getAdapter().requireSqlite()

  const seed = async (title: string, finalStatus: string) => {
    const task = await service.createTaskAsync({
      listId, title, status: 'ready',
      metadata: { acceptanceCriteria: ['AC1'], testPlan: ['TP1'], ownerAgent: 'codex' }
    })
    await service.addQaResultAsync({ workspaceId: 'ws1', taskId: task.id, agentId: qaAgent.id, outcome: 'fail', executedChecks: ['c'] })
    sqlite.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(finalStatus, task.id)
    return task.id
  }
  const stillFailed = await seed('Still failed', 'qa_failed')
  await seed('Reworked', 'in_progress')
  await seed('Completed', 'done')
  await seed('Dropped', 'cancelled')

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const failedQa = result.signals.filter((s) => s.category === 'failed_qa')
  assert.deepEqual(failedQa.map((s) => s.taskId), [stillFailed])
  assert.equal(result.counts.byCategory.failed_qa, 1)
})

test('bb6d33e9 AC4: meta/OTS/demo-tagged and parked work stays out of the active queues and is counted as hidden', async () => {
  const { service } = await newAttentionService()
  const listId = 'work::workspace-ws1'
  const block = async (title: string, extra: { tags?: string[]; metadata?: Record<string, unknown> }) => {
    const task = await service.createTaskAsync({
      listId, title, status: 'ready', tags: extra.tags,
      metadata: { acceptanceCriteria: ['AC1'], testPlan: ['TP1'], ownerAgent: 'codex', blockedReason: 'waiting', ...(extra.metadata ?? {}) }
    })
    await service.updateTaskAsync({ id: task.id, status: 'blocked' })
    return task.id
  }
  const real = await block('Real blocker', {})
  await block('OTS demo video', { tags: ['ots-2026', 'demo'] })
  await block('Meta housekeeping', { tags: ['meta'] })
  await block('Parked by tag', { tags: ['parked'] })
  const parkedOperatorGate = await service.createTaskAsync({
    listId, title: 'Parked but operator-owned', status: 'ready', tags: ['backlog'], ownerAgent: 'human',
    metadata: { acceptanceCriteria: ['AC1'], testPlan: ['TP1'], ownerAgent: 'human' }
  })
  await service.updateTaskAsync({ id: parkedOperatorGate.id, status: 'blocked' })

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const taskIds = result.signals.map((s) => s.taskId)
  assert.deepEqual(taskIds, [real], 'only the real blocker is a signal')
  assert.equal(result.counts.operatorActionRequired, 0)
  assert.equal(result.counts.leadRuntimeQueue, 1)
  assert.deepEqual(result.counts.hidden, { metaTagged: 2, parked: 2, blockedOverflow: 0 })
})

test('bb6d33e9 AC5: blocked rows beyond the rail cap are counted, so counts and rows use one classification', async () => {
  const { service } = await newAttentionService()
  const listId = 'work::workspace-ws1'
  for (let i = 0; i < 7; i++) {
    const task = await service.createTaskAsync({
      listId, title: `Blocked ${i}`, status: 'ready',
      metadata: { acceptanceCriteria: ['AC1'], testPlan: ['TP1'], ownerAgent: 'codex' }
    })
    await service.updateTaskAsync({ id: task.id, status: 'blocked' })
  }
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  assert.equal(result.counts.byCategory.blocked_task, 5)
  assert.equal(result.signals.filter((s) => s.category === 'blocked_task').length, 5)
  assert.equal(result.counts.hidden.blockedOverflow, 2)
})

test('bb6d33e9 AC4: a dormant workspace with nobody live does not turn every queued handoff into a lead routing item', async () => {
  const { service, db } = await newAttentionService()
  const listId = 'work::workspace-ws1'
  const task = await service.createTaskAsync({
    listId, title: 'Waiting for QA in an empty workspace', status: 'ready',
    metadata: { acceptanceCriteria: ['AC1'], testPlan: ['TP1'], ownerAgent: 'codex' }
  })
  await handOff(service, 'ws1', task.id, ['in_progress', 'ready_for_review', 'review_in_progress', 'ready_for_qa'])
  ageHandoff(db, task.id, 60 * 60 * 1000)

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const readyForQa = result.signals.find((s) => s.category === 'ready_for_qa')
  assert.ok(readyForQa)
  assert.equal(readyForQa.leadActionable, false)
  assert.equal(result.counts.leadRuntimeQueue, 0)
})

test('an automatic assignment post is not an unread mention; an operator instruction still is', async () => {
  const { service, db } = await newAttentionService()
  const dev = await service.registerAgentInstance({
    workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'assignee-session', metadata: { nonTerminal: true }
  })
  await service.createTaskAsync({
    listId: 'work::workspace-ws1', title: 'Assigned on create', status: 'ready',
    metadata: { assignedAgentId: dev.id, acceptanceCriteria: ['AC1'], testPlan: ['TP1'] }
  })
  const instructions = service.listChannelHistory('workspace/ws1/instructions', 20)
  assert.ok(instructions.some((row) => row.metadata?.kind === 'assignment'), 'precondition: the assignment was posted to the instructions topic')

  const sqlite = db.getAdapter().requireSqlite()
  sqlite.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)')
    .run('workspace/ws1/instructions', 'operator', 'Please look at the release blocker', new Date().toISOString())

  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const mentions = result.signals.filter((s) => s.category === 'unread_mention')
  assert.deepEqual(mentions.map((s) => s.subject.label), ['Instruction from operator'])
})

test('queued review and QA age follows stage entry through scheduler bookkeeping; fresh handoffs stay quiet', async () => {
  const { service, db } = await newAttentionService()
  try {
    for (const status of ['ready_for_review', 'ready_for_qa'] as const) {
      const ids: string[] = []
      for (const ageMinutes of [15, 9]) {
        const task = await service.createTaskAsync({
          listId: 'work::workspace-ws1', title: `${status} ${ageMinutes} minutes`, status: 'ready',
          metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
        })
        await handOff(service, 'ws1', task.id, status === 'ready_for_review'
          ? ['in_progress', 'ready_for_review']
          : ['in_progress', 'ready_for_review', 'review_in_progress', 'ready_for_qa'])
        ageHandoff(db, task.id, ageMinutes * 60 * 1000)
        const observed = await service.getTaskByIdAsync(task.id)
        assert.ok(observed)
        const written = await (service as any).writeSchedulerTaskStateAsync('ws1', observed, {
          metadata: { ...observed.metadata, dispatchDecision: { outcome: 'no_eligible_agent', reasonCode: 'fixture-no-live-actor' } },
          eventReason: 'fixture_scheduler_bookkeeping'
        })
        assert.equal(written, true)
        const stored = await service.getTaskByIdAsync(task.id)
        assert.ok(stored && stored.updatedAt > observed.updatedAt, 'CAS version advances independently of stage age')
        ids.push(task.id)
      }
      const result = await computeAttention({ service }, { workspaceId: 'ws1' })
      const category = status === 'ready_for_review' ? 'review_requested' : 'ready_for_qa'
      const signals = result.signals.filter(signal => signal.category === category)
      assert.ok(signals.some(signal => signal.taskId === ids[0]), 'old handoff remains visible')
      assert.equal(signals.some(signal => signal.taskId === ids[1]), false, 'handoff below ten minutes stays quiet')
    }
  } finally {
    await service.close()
    await db.close()
  }
})
