import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildReassignmentCandidates, getTaskReassignmentRequiredRoles, selectReassignmentCandidates } from '../web/src/cockpit/reassignment-candidates.js'
import type { NamespaceAgentEntry, TaskEvent } from '../web/src/types.js'

function agent(input: Partial<NamespaceAgentEntry> & { id: string; roles: string[] }): NamespaceAgentEntry {
  return {
    id: input.id,
    workspaceId: input.workspaceId ?? 'ws1',
    workspaceTitle: input.workspaceTitle ?? 'Workspace',
    family: input.family ?? 'codex',
    displayName: input.displayName ?? input.id,
    roles: input.roles,
    isLead: input.isLead ?? false,
    status: input.status ?? 'active',
    registeredAt: input.registeredAt ?? '2026-06-05T00:00:00.000Z',
    updatedAt: input.updatedAt ?? '2026-06-05T00:00:00.000Z',
    isLive: input.isLive ?? true,
    queueDepth: input.queueDepth ?? 0,
    metadata: input.metadata,
    model: input.model,
    terminalBinding: input.terminalBinding ?? null
  }
}

function event(input: Partial<TaskEvent> & { taskId: string; actorAgentId: string; to: string; createdAt: string }): TaskEvent {
  return {
    id: input.id ?? 1,
    listId: input.listId ?? 'work::workspace-ws1',
    taskId: input.taskId,
    eventType: input.eventType ?? 'task_updated',
    actorAgent: input.actorAgent ?? null,
    actorAgentId: input.actorAgentId,
    createdAt: input.createdAt,
    payload: input.payload ?? { status: { from: 'in_progress', to: input.to } }
  }
}

test('ready_for_review reassignment requires reviewer candidates and blocks the implementer', () => {
  const task = {
    id: 'task-review',
    status: 'ready_for_review',
    complexity: 3,
    metadata: {
      assignedAgentId: undefined,
      requiredRoles: ['dev'],
      routing: { implementationAssignedAgentId: 'dev-1', implementationRequiredRoles: ['dev'] }
    }
  }

  assert.deepEqual(getTaskReassignmentRequiredRoles(task), ['reviewer'])

  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'dev-1', roles: ['dev', 'reviewer'] }),
    agent({ id: 'dev-2', roles: ['dev'] }),
    agent({ id: 'reviewer-1', roles: ['reviewer'] }),
    agent({ id: 'stale-reviewer', roles: ['reviewer'], isLive: false })
  ], [])

  assert.equal(candidates.find((candidate) => candidate.agent.id === 'dev-1')?.disabledReason, 'Implementer cannot review their own work.')
  assert.match(candidates.find((candidate) => candidate.agent.id === 'dev-2')?.disabledReason ?? '', /Needs role: reviewer/)
  assert.equal(candidates.find((candidate) => candidate.agent.id === 'reviewer-1')?.disabledReason, undefined)
  assert.equal(candidates.find((candidate) => candidate.agent.id === 'stale-reviewer')?.disabledReason, 'Agent is not live.')
})

test('ready_for_qa reassignment blocks reviewer, implementer, stale agents, and weak capability tiers', () => {
  const task = {
    id: 'task-qa',
    status: 'ready_for_qa',
    complexity: 4,
    metadata: {
      assignedAgentId: undefined,
      requiredRoles: ['qa'],
      routing: { implementationAssignedAgentId: 'dev-1', implementationRequiredRoles: ['dev'] },
      lastReviewerAgentId: 'reviewer-1'
    }
  }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'dev-1', roles: ['qa'], metadata: { capabilityTier: 5 } }),
    agent({ id: 'reviewer-1', roles: ['qa'], metadata: { capabilityTier: 5 } }),
    agent({ id: 'weak-qa', roles: ['qa'], metadata: { capabilityTier: 2 } }),
    agent({ id: 'dead-qa', roles: ['qa'], terminalBinding: { id: 'b1', status: 'transport_dead' } }),
    agent({ id: 'qa-1', roles: ['qa'], metadata: { capabilityTier: 4 } })
  ], [
    event({ id: 1, taskId: 'task-qa', actorAgentId: 'dev-1', to: 'ready_for_review', createdAt: '2026-06-05T01:00:00.000Z' }),
    event({ id: 2, taskId: 'task-qa', actorAgentId: 'reviewer-1', to: 'ready_for_qa', createdAt: '2026-06-05T02:00:00.000Z' })
  ])

  assert.equal(candidates.find((candidate) => candidate.agent.id === 'dev-1')?.disabledReason, 'Implementer cannot QA their own work.')
  assert.equal(candidates.find((candidate) => candidate.agent.id === 'reviewer-1')?.disabledReason, 'Reviewer cannot QA their own review.')
  assert.equal(candidates.find((candidate) => candidate.agent.id === 'weak-qa')?.disabledReason, 'Capability tier 2 is below task complexity 4.')
  assert.equal(candidates.find((candidate) => candidate.agent.id === 'dead-qa')?.disabledReason, 'Terminal binding is transport-dead.')
  assert.equal(candidates.find((candidate) => candidate.agent.id === 'qa-1')?.disabledReason, undefined)
})

test('active tasks expose candidates with a concrete disabled reason', () => {
  const task = {
    id: 'task-active',
    status: 'in_progress',
    metadata: {
      assignedAgentId: 'dev-1',
      requiredRoles: ['dev']
    }
  }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'dev-1', roles: ['dev'] }),
    agent({ id: 'dev-2', roles: ['dev'] })
  ], [])

  assert.equal(candidates.find((candidate) => candidate.agent.id === 'dev-1')?.disabledReason, 'Already assigned.')
  assert.equal(candidates.find((candidate) => candidate.agent.id === 'dev-2')?.disabledReason, 'Task is active; move it to a queue stage before reassignment.')
})

test('the default reassign list offers only live role-eligible agents', () => {
  const task = {
    id: 'task-ready-qa',
    status: 'ready_for_qa',
    complexity: 3,
    metadata: { requiredRoles: ['dev'], lastReviewerAgentId: 'reviewer-1' }
  }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'qa-live', roles: ['qa'], metadata: { capabilityTier: 3 } }),
    agent({ id: 'qa-expired', roles: ['qa'], isLive: false }),
    // 'paused' is not a real NamespaceAgentEntry status (pause is tracked in metadata.paused, which
    // classifyCandidate does not check); 'idle' is the closest real status that still exercises the
    // `agent.status !== 'active'` exclusion this fixture is here to pin.
    agent({ id: 'qa-paused', roles: ['qa'], status: 'idle' }),
    agent({ id: 'qa-dead-terminal', roles: ['qa'], terminalBinding: { id: 'b1', status: 'transport_dead' } }),
    agent({ id: 'dev-only', roles: ['dev'] }),
    agent({ id: 'reviewer-1', roles: ['qa'] }),
    agent({ id: 'qa-weak', roles: ['qa'], metadata: { capabilityTier: 1 } })
  ], [])

  const visible = selectReassignmentCandidates(candidates)
  assert.deepEqual(visible.map((option) => option.agent.id), ['qa-live'],
    'an operator picking blind must not be offered an expired, wrong-role, self-review or under-tier identity')
  assert.equal(visible[0].disabled, false)
})

test('expired identities are reachable only through the explicit show-expired escape hatch', () => {
  const task = { id: 'task-ready', status: 'ready', complexity: 2, metadata: { requiredRoles: ['dev'] } }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'dev-live', roles: ['dev'] }),
    agent({ id: 'dev-expired', roles: ['dev'], isLive: false }),
    agent({ id: 'reviewer-only', roles: ['reviewer'] })
  ], [])

  assert.deepEqual(selectReassignmentCandidates(candidates).map((option) => option.agent.id), ['dev-live'])

  const expanded = selectReassignmentCandidates(candidates, { showExpired: true })
  assert.deepEqual(expanded.map((option) => option.agent.id), ['dev-live', 'dev-expired', 'reviewer-only'],
    'the escape hatch shows the hidden identities in eligible, expired, blocked order')

  const expired = expanded.find((option) => option.agent.id === 'dev-expired')
  assert.equal(expired?.availability, 'expired')
  assert.equal(expired?.disabled, false, 're-pinning a task to an expired identity is a deliberate operator action, not a hard block')
  assert.match(expired?.label ?? '', /not live/i, 'the option still states why it was hidden')

  const blocked = expanded.find((option) => option.agent.id === 'reviewer-only')
  assert.equal(blocked?.availability, 'blocked')
  assert.equal(blocked?.disabled, true, 'a role-ineligible agent stays unselectable even behind the escape hatch')
})

test('an unreachable agent that also breaks separation of duties stays blocked behind the escape hatch', () => {
  const task = {
    id: 'task-sod-offline',
    status: 'ready_for_qa',
    metadata: { requiredRoles: ['dev'], lastReviewerAgentId: 'reviewer-1' }
  }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'qa-live', roles: ['qa'] }),
    agent({ id: 'reviewer-1', roles: ['qa'], isLive: false })
  ], [])

  const offlineReviewer = candidates.find((candidate) => candidate.agent.id === 'reviewer-1')
  assert.equal(offlineReviewer?.availability, 'blocked',
    'being offline must not downgrade a separation-of-duties violation to a merely hidden identity')
  assert.equal(offlineReviewer?.disabledReason, 'Reviewer cannot QA their own review.',
    'the label must state the reason that matters, not the reachability reason')

  const expanded = selectReassignmentCandidates(candidates, { showExpired: true })
  const option = expanded.find((entry) => entry.agent.id === 'reviewer-1')
  assert.equal(option?.disabled, true, 'the escape hatch must not offer the reviewer the QA of their own review')
})

test('an unreachable agent that also fails the role or tier rule stays blocked behind the escape hatch', () => {
  const task = { id: 'task-role-offline', status: 'ready', complexity: 5, metadata: { requiredRoles: ['dev'] } }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'dev-live', roles: ['dev'], metadata: { capabilityTier: 5 } }),
    agent({ id: 'qa-offline', roles: ['qa'], isLive: false, metadata: { capabilityTier: 1 } }),
    agent({ id: 'dev-offline-weak', roles: ['dev'], isLive: false, metadata: { capabilityTier: 1 } })
  ], [])

  const wrongRole = candidates.find((candidate) => candidate.agent.id === 'qa-offline')
  assert.equal(wrongRole?.availability, 'blocked')
  assert.equal(wrongRole?.disabledReason, 'Needs role: dev.')

  const weakTier = candidates.find((candidate) => candidate.agent.id === 'dev-offline-weak')
  assert.equal(weakTier?.availability, 'blocked')
  assert.equal(weakTier?.disabledReason, 'Capability tier 1 is below task complexity 5.')

  const expanded = selectReassignmentCandidates(candidates, { showExpired: true })
  for (const id of ['qa-offline', 'dev-offline-weak']) {
    assert.equal(expanded.find((entry) => entry.agent.id === id)?.disabled, true,
      `${id} violates a non-waivable rule and must stay unselectable`)
  }
})

test('duplicate display names carry stable identity context so a pick cannot land on the wrong twin', () => {
  const task = { id: 'task-dupes', status: 'ready', complexity: 2, metadata: { requiredRoles: ['dev'] } }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'claude-codorq-runtime-521', displayName: 'cl-codorq-620', roles: ['dev'] }),
    agent({ id: 'claude-codorq-runtime-599', displayName: 'cl-codorq-620', roles: ['dev'] }),
    agent({ id: 'claude-codorq-runtime-532', displayName: 'cl-codorq-652', roles: ['dev'] })
  ], [])

  const visible = selectReassignmentCandidates(candidates)
  const labels = visible.map((option) => option.label)
  assert.equal(new Set(labels).size, labels.length, 'no two selectable options may read identically')

  const twins = visible.filter((option) => option.agent.displayName === 'cl-codorq-620')
  assert.equal(twins.length, 2)
  for (const twin of twins) {
    assert.ok(twin.label.includes(twin.agent.id), 'a colliding label must name the backend identity it will actually write')
  }
  const unique = visible.find((option) => option.agent.id === 'claude-codorq-runtime-532')
  assert.ok(!unique?.label.includes('claude-codorq-runtime-532'),
    'an uncontested display name stays clean; identity context appears only where it disambiguates')
})

test('identity context stays stable when the escape hatch changes what is visible', () => {
  const task = { id: 'task-dupes-2', status: 'ready', complexity: 2, metadata: { requiredRoles: ['dev'] } }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'agent-live', displayName: 'cl-twin', roles: ['dev'] }),
    agent({ id: 'agent-expired', displayName: 'cl-twin', roles: ['dev'], isLive: false })
  ], [])

  const collapsedLabel = selectReassignmentCandidates(candidates)[0].label
  const expandedLabel = selectReassignmentCandidates(candidates, { showExpired: true })[0].label

  assert.equal(collapsedLabel, expandedLabel,
    'the surviving twin must not silently change identity when the expired one is revealed')
  assert.ok(collapsedLabel.includes('agent-live'),
    'a name shared with a hidden identity is still ambiguous to the operator and must be qualified')
})

test('reassignment uses verified availability across stale freshness but refuses dead, replaced and unverified transport', () => {
  const task = { id: 'freshness-task', status: 'ready', metadata: { requiredRoles: ['dev'] } }
  const candidates = buildReassignmentCandidates(task, [
    agent({ id: 'idle-alive', roles: ['dev'], terminalBinding: { id: 'alive', status: 'stale', availability: 'verified' } }),
    agent({ id: 'unverified', roles: ['dev'], terminalBinding: { id: 'unknown', status: 'stale', availability: 'unverified' } }),
    agent({ id: 'dead', roles: ['dev'], terminalBinding: { id: 'dead', status: 'live', availability: 'unavailable' } }),
    agent({ id: 'replaced', roles: ['dev'], terminalBinding: { id: 'replaced', status: 'replaced', availability: 'verified' } })
  ], [])
  assert.equal(candidates.find(c => c.agent.id === 'idle-alive')?.availability, 'eligible')
  for (const id of ['unverified', 'dead', 'replaced']) assert.equal(candidates.find(c => c.agent.id === id)?.availability, 'expired')
})
