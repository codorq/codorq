import test from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { findAssignedSchedulerWakeTask, isActionableWakeTaskForAgent, selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { isLeadLaneCoordinationContainer, isNonLeadExecutableTaskForAssignment, isUnapprovedSummaryChildPlan } from '../src/core/task-visibility.js'
import { releasePlannedSummaryChildrenAsync } from '../src/core/summary-child-release.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task e342a021. 9069d757 was created ready as a child of summary acfc6ec1 and was assigned and
// woken 0.5 s later, before its dependencies were attached and before the lead approved it.
// ff83b43b, a sibling created with its author preassigned, got an assigned-not-claimed wake retry
// in the same unapproved state.

const SUMMARY = 'summary-acfc6ec1'

const task = (overrides: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) => ({
  id: 'task-child',
  title: 'Version upgrade preview',
  status: 'ready',
  priority: 1,
  complexity: 4,
  metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'], ...metadata },
  dependsOn: [],
  blockedBy: [],
  isReady: true,
  ...overrides
}) as any

const agent = (id: string, roles: string[]) => ({
  id, family: 'codex', roles, status: 'idle', displayName: id,
  registeredAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z', metadata: {}
}) as any

const binding = (agentId: string) => ({
  id: `binding-${agentId}`, workspaceId: 'ws-1', agentId, sessionId: `sess-${agentId}`, status: 'live',
  tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 7,
  createdAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z'
}) as any

function select(candidate: any, dev = agent('agent-theta', ['dev'])) {
  const refusals = new Map<string, string>()
  const selected = selectRoleReadyWakeCandidate({
    task: candidate,
    graph: { list: null, tasks: [candidate], dependencies: [] } as any,
    workspace: null,
    bindings: [binding(dev.id)],
    agents: [dev],
    agentRoutingScores: new Map([[dev.id, 5]]),
    occupiedAgentIds: new Set(),
    refusals
  })
  return { selected, refusals }
}

const unapprovedChild = { parentSummaryTaskId: SUMMARY }
const approvedChild = { parentSummaryTaskId: SUMMARY, executionReady: true, planStatus: 'approved', phase: 'execution' }

test('the recorded 9069d757 shape is not dispatched, and is lead coordination work instead', () => {
  const child = task({}, unapprovedChild)
  assert.equal(isUnapprovedSummaryChildPlan(child), true)
  assert.equal(isLeadLaneCoordinationContainer(child), true, 'the lead keeps it as coordination work')
  const result = select(child)
  assert.equal(result.selected, null, 'no ordinary assignment')
  assert.equal(result.refusals.get('*'), 'not_executable_for_assignment')
})

test('the recorded ff83b43b shape gets no assigned-not-claimed wake while unapproved', () => {
  const preassigned = task({}, { ...unapprovedChild, assignedAgentId: 'agent-beta' })
  const beta = agent('agent-beta', ['dev'])
  const graph = { list: null, tasks: [preassigned], dependencies: [] } as any
  assert.equal(findAssignedSchedulerWakeTask(graph, beta), null)
  assert.equal(isActionableWakeTaskForAgent(preassigned, beta), false, 'the final send refuses it as well')

  const approved = task({}, { ...approvedChild, assignedAgentId: 'agent-beta' })
  assert.equal(findAssignedSchedulerWakeTask({ list: null, tasks: [approved], dependencies: [] } as any, beta)?.id, 'task-child')
  assert.equal(isActionableWakeTaskForAgent(approved, beta), true)
})

test('approval, standalone tasks and children already in execution keep dispatching', () => {
  assert.equal(select(task({}, approvedChild)).selected?.agent.id, 'agent-theta', 'an approved child is dispatched')
  assert.equal(select(task({}, { parentSummaryTaskId: SUMMARY, executionReady: true })).selected?.agent.id, 'agent-theta',
    'executionReady alone is approval')
  assert.equal(select(task({}, { parentSummaryTaskId: SUMMARY, planStatus: 'approved' })).selected?.agent.id, 'agent-theta',
    'an approved plan alone is approval')
  assert.equal(select(task({}, {})).selected?.agent.id, 'agent-theta',
    'a standalone ready task keeps absent-means-executable')

  // A child sent back to ready after it was worked on is ordinary work, not a plan.
  const reworked = task({}, { ...unapprovedChild, lastImplementerAgentId: 'agent-theta' })
  assert.equal(isUnapprovedSummaryChildPlan(reworked), false)
  assert.equal(select(reworked).selected?.agent.id, 'agent-theta')

  // In-flight stages are not affected: the gate only holds a never-started ready plan.
  // in_progress is not a scheduler wake stage at all, so it is not listed.
  for (const status of ['ready_for_review', 'changes_required', 'qa_failed', 'tested']) {
    const inFlight = task({ status }, { ...unapprovedChild, assignedAgentId: 'agent-theta' })
    assert.equal(isUnapprovedSummaryChildPlan(inFlight), false, status)
    assert.equal(isLeadLaneCoordinationContainer(inFlight), false, status)
    assert.equal(isNonLeadExecutableTaskForAssignment(inFlight), true, status)
  }
})

test('explicit executionReady false still wins over an approved plan', () => {
  const held = task({}, { parentSummaryTaskId: SUMMARY, planStatus: 'approved', executionReady: false })
  assert.equal(select(held).selected, null)
})

test('workspace_my_work does not offer an unapproved child plan, and offers it once approved', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: { enabled: false } as any,
      schedulerDisabled: true
    })
    const wsId = 'ws-planning-child-gate'
    await service.upsertWorkspace({ id: wsId, title: wsId, paths: ['/tmp'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })
    const base = { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ok'], testPlan: ['ok'] }
    const create = (title: string, metadata: Record<string, unknown>) => service.createTask({
      listId: `work::workspace-${wsId}`, title, status: 'ready', actorAgent: 'claude', metadata: { ...base, ...metadata }
    }).id
    const summary = create('Help and upgrade summary', { isSummaryTask: true })
    const plan = create('Unapproved child plan', { parentSummaryTaskId: summary })
    const standalone = create('Standalone ready work', {})
    ;(service as any).invalidateCaches(wsId)

    const offered = async () => {
      const work = await service.workspaceMyWork(wsId, dev.id, 20, { includeRecentResults: false })
      assert.equal(work.ok, true)
      return Object.values(work.ok ? work.readyForMyRoles : {}).flat().map((entry: any) => entry.id)
    }
    const before = await offered()
    assert.ok(before.includes(standalone), 'standalone ready work is still offered')
    assert.equal(before.includes(plan), false, 'an unapproved child plan is not offered')

    service.updateTask({ id: plan, actorAgent: 'claude', metadata: { executionReady: true, planStatus: 'approved', phase: 'execution' } })
    ;(service as any).invalidateCaches(wsId)
    assert.ok((await offered()).includes(plan), 'the approved child is offered')
  } finally {
    await memoryDb.close()
  }
})

test('releasing a summary releases its current child plans, but not held or later children (finding 3fb6b856)', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: { enabled: false } as any,
      schedulerDisabled: true
    })
    const wsId = 'ws-summary-release-children'
    const listId = `work::workspace-${wsId}`
    await service.upsertWorkspace({ id: wsId, title: wsId, paths: ['/tmp'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })
    const base = { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['ok'], testPlan: ['ok'] }
    const create = (title: string, metadata: Record<string, unknown>) => service.createTask({
      listId, title, status: 'ready', actorAgent: 'claude', metadata: { ...base, ...metadata }
    }).id
    const summary = create('Delivery summary', { isSummaryTask: true })
    const planned = create('Child planned before release', { parentSummaryTaskId: summary })
    const held = create('Child the lead holds', { parentSummaryTaskId: summary, executionReady: false })
    const otherSummary = create('Another delivery summary', { isSummaryTask: true })
    const otherSummaryChild = create('Child of another summary', { parentSummaryTaskId: otherSummary })

    const released = await releasePlannedSummaryChildrenAsync(service, { summaryTaskId: summary, listId })
    assert.deepEqual(released, { released: [planned], refused: [] })
    const later = create('Child created after release', { parentSummaryTaskId: summary })
    ;(service as any).invalidateCaches(wsId)

    const work = await service.workspaceMyWork(wsId, dev.id, 20, { includeRecentResults: false })
    assert.equal(work.ok, true)
    const offered = Object.values(work.ok ? work.readyForMyRoles : {}).flat().map((entry: any) => entry.id)
    assert.ok(offered.includes(planned), 'a child planned before the release is dispatchable')
    assert.equal(offered.includes(held), false, 'an explicit executionReady false hold is kept')
    assert.equal(offered.includes(later), false, 'a child created after the release still needs its own approval')
    assert.equal(offered.includes(otherSummaryChild), false, 'children of other summaries are untouched')
    assert.equal((await service.getTaskByIdAsync(held))?.metadata?.executionReady, false)
  } finally {
    await memoryDb.close()
  }
})

test('both release entry points release children after the summary itself; approval alone does not (finding 8c0fe053)', () => {
  const server = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8')
  const release = server.slice(server.indexOf('async function releaseSummaryWorkflowFromMcp('), server.indexOf('export function taskAttentionTopics('))
  const approve = server.slice(server.indexOf('async function approveSummaryWorkflowFromMcp('), server.indexOf('async function releaseSummaryWorkflowFromMcp('))
  assert.match(release, /releasePlannedSummaryChildrenAsync\(service,/)
  assert.ok(release.indexOf('upsertSummaryWorkflowStateAsync') < release.indexOf('releasePlannedSummaryChildrenAsync'), 'the summary is released first')
  assert.doesNotMatch(approve, /releasePlannedSummaryChildrenAsync/)

  const web = readFileSync(new URL('../src/web/server.ts', import.meta.url), 'utf8')
  const webRelease = web.slice(web.indexOf('async function releaseWorkflowExecution('), web.indexOf('function normalizeRoster('))
  assert.match(webRelease, /releasePlannedSummaryChildrenAsync\(input\.service,/)
  assert.ok(webRelease.indexOf('upsertSummaryWorkflowStateAsync') < webRelease.indexOf('releasePlannedSummaryChildrenAsync'))
  assert.match(web, /const summaryTask = await releaseWorkflowExecution\(/, 'the release route awaits the write')
})
