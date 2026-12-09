process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildLeadReleaseProgress } from '../src/core/lead-release-progress.js'
import type { TaskGraph, TaskGraphNode } from '../src/core/service.js'
import { MemoryService } from '../src/core/service.js'
import {
  compactWorkspaceMyWorkForMcp,
  describeWorkspaceMyWorkReceipt,
  myWorkResponseChars,
  MY_WORK_COMPACT_RESPONSE_CEILING
} from '../src/mcp/payload-compaction.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { readFileSync } from 'node:fs'

// A bound lead woken with the generic lead wake saw an empty personal queue while its release sat
// at 505 of 519 leaves done, nothing running and three tested leaves awaiting delivery (task
// 8d01c19f). The lead check-in now leads with the active release: its stage counts, the idle fleet
// and one concrete next action with its owner.

const RELEASE = 'release-1'

function mkTask(id: string, status: TaskGraphNode['status'], extra: Partial<TaskGraphNode> = {}, metadata: Record<string, unknown> = {}): TaskGraphNode {
  return {
    id, title: `Task ${id}`, status, priority: 2, complexity: 2, listId: 'work::workspace-ws', releaseId: RELEASE,
    releaseExecutionMode: 'selective', releaseExecution: 'allow_early',
    metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['ac'], testPlan: ['tp'], ...metadata },
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    dependsOn: [], blockedBy: [], tags: [], ...extra
  } as unknown as TaskGraphNode
}

function stalledShape(): TaskGraph {
  const tasks: TaskGraphNode[] = []
  for (let index = 0; index < 505; index += 1) tasks.push(mkTask(`done-${index}`, 'done'))
  tasks.push(mkTask('tested-a', 'tested', {}, { completionPolicy: 'git' }))
  tasks.push(mkTask('tested-b', 'tested', { priority: 1 }))
  tasks.push(mkTask('tested-c', 'tested', {}, { completionPolicy: 'non_git' }))
  tasks.push(mkTask('review-1', 'ready_for_review', { priority: 0 }, {
    requiredRoles: ['reviewer'],
    assignedAgentId: 'rev-1',
    lastWakeDeliveryFailure: { failedReason: 'pending_context_directive_takes_precedence', candidateRefusals: { 'qa-1': 'separation_of_duties', 'dev-1': 'role_mismatch' } }
  }))
  tasks.push(mkTask('rework-1', 'changes_required'))
  tasks.push(mkTask('blocked-1', 'blocked', {}, { blockedReason: 'needs schema decision' }))
  tasks.push(mkTask('dep-wait', 'ready', { blockedBy: ['blocked-1'], dependsOn: ['blocked-1'] }))
  tasks.push(mkTask('draft-1', 'draft'))
  tasks.push(mkTask('draft-2', 'draft', { releaseExecution: 'inherit' }))
  tasks.push(mkTask('operator-1', 'ready', {}, { waitingForHumanReason: 'operator must approve the push' }))
  tasks.push(mkTask('summary', 'in_progress', {}, { isSummaryTask: true }))
  tasks.push(mkTask('cancelled', 'cancelled'))
  tasks.push(mkTask('backlog', 'ready', { releaseId: null }))
  return {
    list: null, tasks, dependencies: [],
    releases: [
      { id: RELEASE, name: '1.0', state: 'active', executionMode: 'selective', rank: 1 },
      { id: 'release-2', name: '1.1', state: 'planned', executionMode: 'planning_only', rank: 2 }
    ] as unknown as TaskGraph['releases']
  }
}

const fleet = [
  { id: 'lead', roles: ['lead'], assignmentCount: 0 },
  { id: 'rev-1', displayName: 'Reviewer One', roles: ['reviewer'], assignmentCount: 1 },
  { id: 'dev-1', displayName: 'Dev One', roles: ['dev'], assignmentCount: 0 },
  { id: 'qa-1', displayName: 'QA One', roles: ['qa', 'dev'], assignmentCount: 0 }
]

test('the live 505/519 shape reports a stalled release with stage counts, idle fleet and a delivery next action', () => {
  const progress = buildLeadReleaseProgress(stalledShape(), {
    liveAgents: fleet,
    leadAgentId: 'lead',
    integrationRows: [{ taskId: 'tested-b', ownerAgentId: 'dev-1', blocker: 'integration_owner_occupied', nextGate: 'integrate' } as never]
  })
  assert.ok(progress)
  assert.equal(progress.releases.length, 1, 'only active releases are reconciled')
  const [release] = progress.releases
  assert.equal(release.name, '1.0')
  assert.equal(release.leafTotal, 505 + 3 + 1 + 1 + 1 + 1 + 2 + 1, 'summaries and cancelled tasks are not leaves')
  assert.equal(release.leafDone, 505)
  assert.equal(release.stalled, true, 'nothing is running')
  assert.deepEqual(release.counts, { tested: 3, rework: 1, review: 1, blocked: 2, operatorHeld: 1, draft: 2 })
  assert.deepEqual(release.taskIds.tested, ['tested-b', 'tested-a', 'tested-c'], 'priority first, then age')
  assert.deepEqual(release.next, {
    kind: 'deliver_tested', taskId: 'tested-b', title: 'Task tested-b', owner: 'dev-1', reason: 'integration_owner_occupied'
  })
  assert.equal(progress.idleAgentTotal, 2, 'the lead and assigned agents are not idle')
  assert.deepEqual(progress.idleByRole, { dev: 2, qa: 1 })
})

test('next action follows delivery order and names the owner or the exact gate', () => {
  const graph = stalledShape()
  const drop = (...ids: string[]) => { graph.tasks = graph.tasks.filter((task) => !ids.includes(task.id)) }
  const next = () => buildLeadReleaseProgress(graph, { liveAgents: fleet, leadAgentId: 'lead' })!.releases[0].next

  drop('tested-a', 'tested-b')
  assert.deepEqual([next().kind, next().owner], ['close_non_git', 'lead'])
  drop('tested-c')
  assert.equal(next().kind, 'route_rework')
  assert.equal(next().owner, 'lead', 'an unassigned rework is routed by the lead')
  drop('rework-1')
  assert.deepEqual([next().kind, next().owner, next().reason], ['route_review', 'rev-1', 'assigned; verify the claim or reassign'],
    'a live assignee owns the stage even when an older wake-failure record is on the row')
  drop('review-1')
  assert.deepEqual([next().kind, next().taskId, next().reason], ['resolve_blocker', 'blocked-1', 'needs schema decision'])
  drop('blocked-1', 'dep-wait')
  assert.deepEqual([next().kind, next().taskId], ['promote_draft', 'draft-1'])
  assert.match(next().reason, /allow_early draft.*idle: dev, qa/)
  drop('draft-1', 'draft-2')
  assert.deepEqual([next().kind, next().owner, next().reason], ['operator_gate', 'operator', 'operator must approve the push'])
  drop('operator-1')
  assert.deepEqual([next().kind, next().owner], ['close_release', 'operator'])
})

test('a wake-failure refusal record counts only while the task is unassigned and the record is current for its stage', () => {
  const refusals = { 'qa-1': 'separation_of_duties', 'dev-1': 'role_mismatch', lead: 'lead_pane_excluded' }
  const qaLeaf = (metadata: Record<string, unknown>) => {
    const graph = stalledShape()
    graph.tasks = graph.tasks.filter((task) => task.status === 'done')
    graph.tasks.push(mkTask('qa-leaf', 'ready_for_qa', {}, { requiredRoles: ['qa'], ...metadata }))
    return buildLeadReleaseProgress(graph, { liveAgents: fleet, leadAgentId: 'lead' })!.releases[0].next
  }
  const current = qaLeaf({
    execution: { lastTransition: { at: '2026-12-01T10:00:00.000Z', to: 'ready_for_qa' } },
    lastWakeDeliveryFailure: { at: '2026-12-01T10:05:00.000Z', candidateRefusals: refusals }
  })
  assert.equal(current.owner, 'lead')
  assert.match(current.reason, /no eligible actor .*grant routing\.sodException/)

  const stale = qaLeaf({
    execution: { lastTransition: { at: '2026-12-01T10:00:00.000Z', to: 'ready_for_qa' } },
    lastWakeDeliveryFailure: { at: '2026-11-30T15:59:00.000Z', candidateRefusals: refusals }
  })
  assert.deepEqual([stale.owner, stale.reason], ['lead', 'unassigned; route by role and verify pickup'],
    'a record from an earlier stage never advises weakening SoD')

  const assigned = qaLeaf({
    assignedAgentId: 'qa-1',
    execution: { lastTransition: { at: '2026-12-01T10:00:00.000Z', to: 'ready_for_qa' } },
    lastWakeDeliveryFailure: { at: '2026-12-01T10:05:00.000Z', candidateRefusals: refusals }
  })
  assert.deepEqual([assigned.owner, assigned.reason], ['qa-1', 'assigned; verify the claim or reassign'])

  const notLive = qaLeaf({ assignedAgentId: 'gone-1' })
  assert.deepEqual([notLive.owner, notLive.reason], ['lead', 'assignee gone-1 is not live; recover the assignment'])
})

test('running work, held work and claimable ready work are distinguished', () => {
  const graph = stalledShape()
  graph.tasks.push(mkTask('running', 'in_progress', {}, { assignedAgentId: 'dev-1' }))
  graph.tasks.push(mkTask('held', 'ready', { releaseExecution: 'hold' }))
  graph.tasks.push(mkTask('claimable', 'ready', { priority: 0 }, { assignedAgentId: 'qa-1' }))
  const release = buildLeadReleaseProgress(graph, { liveAgents: fleet, leadAgentId: 'lead' })!.releases[0]
  assert.equal(release.stalled, false, 'an active claim is progress')
  assert.equal(release.counts.active, 1)
  assert.equal(release.counts.notOpted, 1, 'a held ready task is outside the execution policy, not claimable')
  assert.equal(release.counts.readyClaimable, 1)
  assert.equal(release.counts.operatorHeld, 1, 'operator-parked work is never claimable backlog')
})

test('no active release yields no release-first block', () => {
  const graph = stalledShape()
  graph.releases = graph.releases!.map((release) => ({ ...release, state: 'planned' }))
  assert.equal(buildLeadReleaseProgress(graph, { liveAgents: fleet, leadAgentId: 'lead' }), undefined)
})

test('the lead check-in leads with the release while a worker check-in is unchanged', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  try {
    const ws = 'lead-release-first'
    const list = `work::workspace-${ws}`
    await service.upsertWorkspaceAsync({ id: ws, title: 'Lead release first', paths: ['/tmp/lead-release-first'] })
    const lead = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['lead'], claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ agentId: lead.id, workspaceId: ws, sessionId: 'lead-live' })
    const dev = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ agentId: dev.id, workspaceId: ws, sessionId: 'dev-live' })

    const release = await service.createReleaseAsync({ workspaceId: ws, name: 'Codorq 1.0', executionMode: 'selective' })
    await service.updateReleaseAsync({ releaseId: release.id, expectedRevision: release.revision, state: 'active', executionMode: 'selective' })
    const statuses = ['done', 'done', 'done', 'tested', 'ready_for_review'] as const
    const ids: string[] = []
    for (const [index, status] of statuses.entries()) {
      const task = await service.createTaskAsync({
        listId: list, title: `Leaf ${index}`, status: 'ready',
        metadata: { workspaceId: ws, acceptanceCriteria: ['ok'], testPlan: ['ok'], requiredRoles: [status === 'ready_for_review' ? 'reviewer' : 'dev'] }
      })
      await service.moveTasksToReleaseAsync({ workspaceId: ws, targetReleaseId: release.id, items: [{ taskId: task.id, expectedUpdatedAt: task.updatedAt }] })
      db.getAdapter().requireSqlite().prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id)
      ids.push(task.id)
    }

    const work = await service.workspaceMyWork(ws, lead.id)
    assert.equal(work.ok, true)
    assert.deepEqual(work.assignedToMe, [], 'the lead has no personal task')
    const progress = work.leadView?.releaseProgress
    assert.ok(progress, 'the lead view carries release-first reconciliation')
    assert.equal(progress.releases[0].stalled, true)
    assert.equal(progress.releases[0].next.kind, 'deliver_tested')
    assert.equal(progress.releases[0].next.taskId, ids[3])

    const compact = compactWorkspaceMyWorkForMcp(work) as any
    // The full event page is kept on purpose and overflows to file-ref delivery; the ceiling bounds the rest.
    const { changesSinceLastCheck: _events, ...withoutEvents } = compact
    assert.ok(myWorkResponseChars(withoutEvents) <= MY_WORK_COMPACT_RESPONSE_CEILING)
    assert.ok(JSON.stringify(compact.leadDelivery).length <= 1000, 'the lead block stays small')
    const first = compact.leadDelivery.releaseFirst[0]
    assert.equal(first.release, 'Codorq 1.0')
    assert.equal(first.done, '3/5')
    assert.equal(first.stalled, true)
    assert.deepEqual(first.counts, { tested: 1, review: 1 })
    assert.equal(first.next.kind, 'deliver_tested')
    assert.equal(first.next.taskId, ids[3])
    assert.equal(compact.leadDelivery.idleAgents, 1)
    assert.ok(Object.keys(compact).indexOf('leadDelivery') < Object.keys(compact).indexOf('assignedToMeCount'),
      'release progress precedes the personal queue')

    const receipt = describeWorkspaceMyWorkReceipt(work)
    assert.match(receipt.headline, new RegExp(`release Codorq 1\\.0 stalled at 3/5: next deliver_tested ${ids[3]} \\(owner lead\\)`))

    const again = compactWorkspaceMyWorkForMcp(await service.workspaceMyWork(ws, lead.id)) as any
    assert.deepEqual(again.leadDelivery.releaseFirst, compact.leadDelivery.releaseFirst, 'an unchanged release projects identically')

    const devWork = await service.workspaceMyWork(ws, dev.id)
    assert.equal(devWork.ok, true)
    assert.equal(devWork.leadView, undefined)
    const devCompact = compactWorkspaceMyWorkForMcp(devWork) as any
    assert.equal(devCompact.leadDelivery, undefined, 'a worker check-in carries no lead block')
    assert.doesNotMatch(describeWorkspaceMyWorkReceipt(devWork).headline, /release/)
  } finally {
    await db.close()
  }
})

test('the shipped lead skill and Role Guides carry the same lead-first contract', () => {
  for (const path of ['templates/skills/codorq-lead/SKILL.md', 'docs/agents/ROLE_GUIDES.md']) {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\s+/g, ' ')
    assert.match(text, /`codorq-wake: lead`[^.]*\) ?,? call `workspace_my_work` first/, `${path}: workspace_my_work is the first call on a lead wake`)
    assert.match(text, /`channel_read` alone/, `${path}: channel_read alone never acknowledges a lead wake`)
    assert.match(text, /`leadDelivery\.releaseFirst`.{0,80}?before (`assignedToMe`|your own queue)/, `${path}: the release precedes the personal queue`)
  }
})
