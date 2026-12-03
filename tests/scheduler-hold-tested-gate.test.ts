import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { isActionableWakeTaskForAgent, selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task 609874bf. Two scheduler_idle_wake incidents on 2026-10-06: 7857323c (tested, unassigned after
// wake-delivery recovery) was handed to a bystander as a fresh claim, and dd49e61f (ready_for_qa with
// an explicit hold) was dispatched because only ready and rework stages honoured a hold.

const graph = (tasks: any[]) => ({ list: null, tasks, dependencies: [] }) as any

const task = (status: string, overrides: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) => ({
  id: `task-${status}`,
  title: `Task in ${status}`,
  status,
  priority: 0,
  complexity: 3,
  metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'], ...metadata },
  dependsOn: [],
  blockedBy: [],
  isReady: true,
  ...overrides
}) as any

const agent = (id: string, roles: string[]) => ({
  id,
  family: 'claude',
  roles,
  status: 'idle',
  displayName: id,
  registeredAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
  metadata: {}
}) as any

const binding = (agentId: string, pane: number) => ({
  id: `binding-${agentId}`,
  workspaceId: 'ws-1',
  agentId,
  sessionId: `sess-${agentId}`,
  status: 'live',
  tmuxSessionName: 'tns-codorq',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: pane,
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z'
}) as any

function select(candidate: any, agents: any[]) {
  const refusals = new Map<string, string>()
  const selected = selectRoleReadyWakeCandidate({
    task: candidate,
    graph: graph([candidate]),
    workspace: null,
    bindings: agents.map((entry, index) => binding(entry.id, index + 1)),
    agents,
    agentRoutingScores: new Map(agents.map((entry) => [entry.id, 5])),
    occupiedAgentIds: new Set(),
    refusals
  })
  return { selected, refusals }
}

test('an unassigned tested task is never a role-ready claim, even with its implementer pinned (7857323c)', () => {
  // Shape after wake-delivery recovery: assignedAgentId removed, the implementer lane pin kept.
  const tested = task('tested', {}, { routing: { implementationAssignedAgentId: 'agent-delta' } })
  const bystanders = [agent('agent-gamma', ['dev', 'reviewer', 'qa']), agent('agent-epsilon', ['dev'])]
  const recovery = select(tested, bystanders)
  assert.equal(recovery.selected, null, 'the recovery fallback must not hand tested work to a bystander')
  assert.equal(recovery.refusals.get('*'), 'tested_integration_owner_only')
  assert.equal(select(tested, [agent('agent-delta', ['dev']), ...bystanders]).selected, null,
    'the role-ready fan-out does not claim tested work for anyone; the owner is woken through its assignment')
})

test('an explicit hold refuses a new claim in every waiting stage (dd49e61f)', () => {
  const qa = agent('agent-qa', ['qa'])
  const reviewer = agent('agent-reviewer', ['reviewer'])
  const dev = agent('agent-dev', ['dev'])
  for (const [status, roles, candidate] of [
    ['ready_for_qa', ['qa'], qa],
    ['ready_for_review', ['reviewer'], reviewer],
    ['changes_required', ['dev'], dev],
    ['qa_failed', ['dev'], dev],
    ['ready', ['dev'], dev]
  ] as const) {
    const held = task(status, { releaseExecution: 'hold' }, { requiredRoles: [...roles] })
    const result = select(held, [candidate])
    assert.equal(result.selected, null, `${status} with hold must not be dispatched`)
    assert.equal(result.refusals.get('*'), 'release_task_held', status)
  }
})

test('without a hold, review and QA stages still ignore the release execution mode (509ae8be)', () => {
  const qa = agent('agent-qa', ['qa'])
  for (const releaseExecution of [null, 'inherit', 'allow_early'] as const) {
    for (const releaseExecutionMode of ['planning_only', 'selective', 'open'] as const) {
      const waiting = task('ready_for_qa', { releaseExecution, releaseExecutionMode }, { requiredRoles: ['qa'] })
      assert.equal(select(waiting, [qa]).selected?.agent.id, 'agent-qa', `${releaseExecution}/${releaseExecutionMode}`)
    }
  }
})

test('workspace_my_work hides held waiting work and unowned tested work, and keeps the tested owner', async () => {
  const memoryDb = await createTestMemoryDb()
  try {
    const service = new MemoryService(memoryDb, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: { enabled: false } as any
    })
    const wsId = 'ws-hold-tested-gate'
    await service.upsertWorkspace({ id: wsId, title: wsId, paths: ['/tmp'] })
    const owner = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const bystander = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev', 'qa'] })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: owner.id, sessionId: 'sess-owner' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: bystander.id, sessionId: 'sess-bystander' })

    const make = (title: string, status: string, metadata: Record<string, unknown>, releaseExecution: string | null = null) => {
      const created = service.createTask({
        listId: `work::workspace-${wsId}`,
        title,
        status: 'ready',
        actorAgent: 'claude',
        metadata: { workspaceId: wsId, acceptanceCriteria: ['ok'], testPlan: ['ok'], ...metadata }
      })
      memoryDb.raw().prepare('UPDATE tasks SET status = ?, release_execution = ? WHERE id = ?').run(status, releaseExecution, created.id)
      return created.id
    }
    const heldQa = make('Held duplicate QA', 'ready_for_qa', { requiredRoles: ['qa'] }, 'hold')
    const openQa = make('Open QA', 'ready_for_qa', { requiredRoles: ['qa'] })
    const unownedTested = make('Unowned tested', 'tested', { requiredRoles: ['dev'] })
    const ownedTested = make('Owned tested', 'tested', { requiredRoles: ['dev'], assignedAgentId: owner.id })
    ;(service as any).invalidateCaches(wsId)

    const bystanderWork = await service.workspaceMyWork(wsId, bystander.id, 20, { includeRecentResults: false })
    assert.equal(bystanderWork.ok, true)
    const offered = Object.values(bystanderWork.ok ? bystanderWork.readyForMyRoles : {}).flat().map((entry: any) => entry.id)
    assert.ok(offered.includes(openQa), 'an unheld QA gate stays role-ready')
    assert.equal(offered.includes(heldQa), false, 'a held QA gate is not offered')
    assert.equal(offered.includes(unownedTested), false, 'unowned tested work is not offered as a claim')
    assert.equal(offered.includes(ownedTested), false, "another agent's tested work is not offered")

    const ownerWork = await service.workspaceMyWork(wsId, owner.id, 20, { includeRecentResults: false })
    assert.equal(ownerWork.ok, true)
    const ownerAssigned = (ownerWork.ok ? ownerWork.assignedToMe : []).map((entry: any) => entry.id)
    assert.ok(ownerAssigned.includes(ownedTested), 'the tested owner keeps its integration work')
  } finally {
    await memoryDb.close()
  }
})

// Task f7ed80c4. On serving 5a33 the coordination QA task 7fa1c0fe (ready_for_qa, executionReady
// false, a legacy Git candidate with no review-approved snapshot) was assigned to an idle QA agent,
// and the lead's hold-only write was then refused because that snapshot was missing.
const legacyCandidate = { completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'fix/legacy' } }
const approvedCandidate = { ...legacyCandidate, reviewedCandidate: { commit: 'a'.repeat(40), branch: 'fix/legacy', approvedBy: 'agent-reviewer' } }

test('the role-ready fan-out refuses QA work that cannot be claimed (7fa1c0fe)', () => {
  const qa = agent('agent-qa', ['qa'])
  for (const [label, metadata] of [
    ['executionReady false', { requiredRoles: ['qa'], executionReady: false, ...approvedCandidate }],
    ['Git candidate without a review-approved snapshot', { requiredRoles: ['qa'], ...legacyCandidate }],
    ['the recorded 7fa1c0fe shape', { requiredRoles: ['qa'], executionReady: false, reviewStatus: 'changes_required', ...legacyCandidate }],
    // Finding 919fc1a3: a well-formed snapshot of another candidate is not approval of this one.
    ['a review snapshot of a different commit', { requiredRoles: ['qa'], ...legacyCandidate, reviewedCandidate: { ...approvedCandidate.reviewedCandidate, commit: 'b'.repeat(40) } }],
    ['a review snapshot of a different branch', { requiredRoles: ['qa'], ...legacyCandidate, reviewedCandidate: { ...approvedCandidate.reviewedCandidate, branch: 'fix/other' } }]
  ] as const) {
    const result = select(task('ready_for_qa', {}, metadata), [qa])
    assert.equal(result.selected, null, label)
    assert.equal(result.refusals.get('*'), 'not_executable_for_assignment', label)
  }
  assert.equal(select(task('ready_for_qa', {}, { requiredRoles: ['qa'], ...approvedCandidate }), [qa]).selected?.agent.id, 'agent-qa',
    'review-approved Git QA work is still dispatched')
  assert.equal(select(task('ready_for_qa', {}, { requiredRoles: ['qa'] }), [qa]).selected?.agent.id, 'agent-qa',
    'QA work without a Git candidate keeps its compatibility path')
})

test('the final send preflight predicate agrees: only the exact review-approved candidate is QA work (919fc1a3)', () => {
  const qa = agent('agent-qa', ['qa'])
  const assigned = (metadata: Record<string, unknown>) => task('ready_for_qa', {}, { requiredRoles: ['qa'], assignedAgentId: 'agent-qa', ...metadata })
  assert.equal(isActionableWakeTaskForAgent(assigned(approvedCandidate), qa), true)
  assert.equal(isActionableWakeTaskForAgent(assigned({ ...legacyCandidate, reviewedCandidate: { ...approvedCandidate.reviewedCandidate, commit: 'b'.repeat(40) } }), qa), false)
  assert.equal(isActionableWakeTaskForAgent(assigned({ ...legacyCandidate, reviewedCandidate: { ...approvedCandidate.reviewedCandidate, branch: 'fix/other' } }), qa), false)
  assert.equal(isActionableWakeTaskForAgent(assigned({}), qa), true, 'non-Git QA keeps its compatibility path')
})

test('the lead holds a legacy QA row without changing its stage or candidate, and other writes stay strict (7fa1c0fe)', async () => {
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
    const wsId = 'ws-hold-legacy-qa'
    await service.upsertWorkspace({ id: wsId, title: wsId, paths: ['/tmp'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'] })
    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: qa.id, sessionId: 'sess-qa' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    const created = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Legacy coordination QA',
      status: 'ready',
      actorAgent: 'claude',
      metadata: { workspaceId: wsId, acceptanceCriteria: ['ok'], testPlan: ['ok'], requiredRoles: ['qa'], executionReady: false, ...legacyCandidate }
    })
    memoryDb.raw().prepare("UPDATE tasks SET status = 'ready_for_qa' WHERE id = ?").run(created.id)
    ;(service as any).invalidateCaches(wsId)
    const before = await service.getTaskByIdAsync(created.id)

    await assert.rejects(service.updateTaskAsync({ id: created.id, releaseExecution: 'hold', actorAgentId: qa.id }),
      /review-approved candidate is incomplete/, 'a non-lead write is not an administrative hold')
    await assert.rejects(service.updateTaskAsync({ id: created.id, releaseExecution: 'hold', actorAgentId: lead.id, metadata: { handoff: 'hold' } }),
      /review-approved candidate is incomplete/, 'a lead write that also carries metadata stays strict')
    await assert.rejects(service.updateTaskAsync({ id: created.id, status: 'qa_in_progress', actorAgentId: qa.id }),
      /review-approved candidate is incomplete/, 'the QA claim stays refused')

    await service.updateTaskAsync({ id: created.id, releaseExecution: 'hold', actorAgentId: lead.id })
    const held = await service.getTaskByIdAsync(created.id)
    assert.equal(held?.status, 'ready_for_qa')
    assert.equal(held?.releaseExecution, 'hold')
    assert.deepEqual(held?.metadata?.evidence, before?.metadata?.evidence)
    assert.equal(held?.metadata?.reviewedCandidate, undefined, 'no approval is backfilled')
  } finally {
    await memoryDb.close()
  }
})
