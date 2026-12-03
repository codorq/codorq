import test from 'node:test'
import assert from 'node:assert/strict'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { describeSchedulerAssignmentRoleMismatch } from '../src/core/scheduler-assignment.js'
import {
  agentFamilyAllowedForTask,
  taskAllowedAgentFamilies,
  listActionableTasksByStatusFromGraph
} from '../src/core/task-visibility.js'

// Task cf8c0779: the post-deploy Antigravity smoke was auto-claimed by a live Codex QA agent.
// metadata.eligibility.families already gated what an agent could SEE, but the scheduler's
// idle-wake selection and the assignment mismatch check never consulted it, so dispatch handed
// the task to whichever role-eligible agent scored best. A task whose acceptance depends on
// observing one CLI family cannot be validated by another.

const graph = (tasks: any[]) => ({ list: null, tasks, dependencies: [] }) as any

const qaTask = (overrides: Record<string, unknown> = {}) => ({
  id: 'smoke-1',
  title: 'Live Antigravity wake smoke',
  status: 'ready_for_qa',
  priority: 0,
  complexity: 2,
  metadata: {
    workspaceId: 'ws-1',
    requiredRoles: ['qa'],
    eligibility: { families: ['antigravity'] }
  },
  dependsOn: [],
  blockedBy: [],
  isReady: true,
  ...overrides
}) as any

const agent = (id: string, family: string, overrides: Record<string, unknown> = {}) => ({
  id,
  family,
  roles: ['qa'],
  status: 'idle',
  displayName: id,
  registeredAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  metadata: {},
  ...overrides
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
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z'
}) as any

test('the allowlist is read from the durable task contract', () => {
  assert.deepEqual(taskAllowedAgentFamilies(qaTask().metadata), ['antigravity'])
  assert.deepEqual(taskAllowedAgentFamilies({}), [], 'an absent allowlist means unconstrained')
  assert.deepEqual(taskAllowedAgentFamilies({ eligibility: 'nonsense' }), [], 'a malformed value must not constrain anything')
  assert.equal(agentFamilyAllowedForTask({}, 'codex'), true)
  assert.equal(agentFamilyAllowedForTask(qaTask().metadata, 'codex'), false)
  assert.equal(agentFamilyAllowedForTask(qaTask().metadata, 'antigravity'), true)
  assert.equal(agentFamilyAllowedForTask(qaTask().metadata, undefined), false, 'an unknown family cannot satisfy an allowlist')
})

test('idle-wake dispatch selects nobody when only incompatible families are idle', () => {
  const task = qaTask()
  const selected = selectRoleReadyWakeCandidate({
    task,
    graph: graph([task]),
    workspace: null,
    bindings: [binding('codex-qa', 1), binding('claude-qa', 2)],
    agents: [agent('codex-qa', 'codex'), agent('claude-qa', 'claude')],
    // Both score well and both hold the qa role: only the family may exclude them.
    agentRoutingScores: new Map([['codex-qa', 9], ['claude-qa', 8]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(selected, null, 'a Codex or Claude QA agent must never be woken for an Antigravity-only smoke')
})

test('idle-wake dispatch selects the matching family once it is available', () => {
  const task = qaTask()
  const selected = selectRoleReadyWakeCandidate({
    task,
    graph: graph([task]),
    workspace: null,
    bindings: [binding('codex-qa', 1), binding('agy-qa', 2)],
    agents: [agent('codex-qa', 'codex'), agent('agy-qa', 'antigravity')],
    // The ineligible agent is the cheaper capable one routing would pick; the constraint is not a preference.
    agentRoutingScores: new Map([['codex-qa', 2], ['agy-qa', 9]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(selected?.agent.id, 'agy-qa')
})

test('an unconstrained task keeps ordinary cross-family routing', () => {
  // Deliberately the same fleet that the allowlist rejects above, so the only difference between
  // this case and the rejection is the presence of the constraint. Asserting WHICH agent wins
  // would pin the fit-score ordering, which this change does not touch.
  const unconstrained = qaTask({ metadata: { workspaceId: 'ws-1', requiredRoles: ['qa'] } })
  const selectedWithout = selectRoleReadyWakeCandidate({
    task: unconstrained,
    graph: graph([unconstrained]),
    workspace: null,
    bindings: [binding('codex-qa', 1), binding('claude-qa', 2)],
    agents: [agent('codex-qa', 'codex'), agent('claude-qa', 'claude')],
    agentRoutingScores: new Map([['codex-qa', 3], ['claude-qa', 3]]),
    occupiedAgentIds: new Set()
  })
  assert.ok(selectedWithout, 'an unconstrained task must still reach an idle role-eligible agent')
  assert.ok(
    ['codex-qa', 'claude-qa'].includes(selectedWithout!.agent.id),
    'and it may be any family, which is exactly what the constrained case forbids'
  )
})

test('an assignment that slipped past dispatch is reported as a family mismatch', () => {
  const task = qaTask()
  assert.match(
    describeSchedulerAssignmentRoleMismatch(task, agent('codex-qa', 'codex')) ?? '',
    /family codex is not in the task's allowed families antigravity/
  )
  assert.equal(
    describeSchedulerAssignmentRoleMismatch(task, agent('agy-qa', 'antigravity')),
    null,
    'the matching family with the right role is not a mismatch'
  )
})

test('the pull queue and the scheduler agree on who may take the task', () => {
  const task = qaTask()
  const visibleToCodex = listActionableTasksByStatusFromGraph(
    graph([task]), ['qa'], 'ready_for_qa', 'codex-qa', 10, undefined, 'codex'
  )
  const visibleToAgy = listActionableTasksByStatusFromGraph(
    graph([task]), ['qa'], 'ready_for_qa', 'agy-qa', 10, undefined, 'antigravity'
  )
  assert.equal(visibleToCodex.length, 0, 'an ineligible family must not see the task in its pull queue either')
  assert.equal(visibleToAgy.length, 1)
})
