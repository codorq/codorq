import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyStaleDirectAssignment } from '../src/core/scheduler-wake.js'
import { partitionTaskMetadata } from '../src/core/task-metadata-contract.js'

// Defect ef403aaa: the 0.5 documentation gate was pinned to claude-codorq-runtime-608, that agent
// expired and was replaced, and the task sat ready with no wake and no diagnostic until a human
// looked. A stale pin is invisible to both scheduler loops — the assigned pass iterates live
// bindings so an expired agent is never visited, and the role fan-out excludes any task that has an
// assignedAgentId at all.

const task = (assignedAgentId?: string, status = 'ready') => ({
  id: 'task-doc-gate',
  title: '0.5 documentation gate',
  status,
  priority: 0,
  metadata: assignedAgentId
    ? { workspaceId: 'ws-1', assignedAgentId, assignedDisplayName: assignedAgentId }
    : { workspaceId: 'ws-1' },
  dependsOn: [],
  blockedBy: []
}) as any

const agent = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  family: 'claude',
  roles: ['dev'],
  status: 'idle',
  displayName: id,
  registeredAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  metadata: {},
  ...overrides
}) as any

const binding = (agentId: string, status = 'live') => ({
  agentId,
  status
}) as any

test('an expired assignee replaced by a new pane occupant clears the pin, and never transfers to the occupant', () => {
  // The incident shape: 608 expired, pane %112 now resolves to 609.
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-608'),
    agents: [agent('claude-codorq-runtime-608', { status: 'expired' }), agent('claude-codorq-runtime-609')],
    bindings: [binding('claude-codorq-runtime-609')]
  })

  assert.ok(stale, 'an expired assignee must be classified, not skipped')
  assert.equal(stale.reason, 'assignee_expired')
  assert.equal(stale.disposition, 'clear_pin')
  assert.equal(stale.assignedAgentId, 'claude-codorq-runtime-608')
  // The classifier reports the dead pin only. It must not nominate the pane's new occupant:
  // re-selection goes through role routing, which applies SoD and every other guard.
  assert.equal(
    JSON.stringify(stale).includes('claude-codorq-runtime-609'),
    false,
    'the new pane occupant must not appear anywhere in the disposition'
  )
})

test('an assignee missing from the roster entirely clears the pin', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('codex-codorq-runtime-228'),
    agents: [agent('claude-codorq-runtime-603')],
    bindings: [binding('claude-codorq-runtime-603')]
  })

  assert.ok(stale)
  assert.equal(stale.reason, 'assignee_not_in_roster')
  assert.equal(stale.disposition, 'clear_pin')
})

test('a paused assignee holds the pin rather than reshuffling ownership', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-603'),
    agents: [agent('claude-codorq-runtime-603', { metadata: { paused: true } })],
    bindings: [binding('claude-codorq-runtime-603')]
  })

  assert.ok(stale)
  assert.equal(stale.reason, 'assignee_paused')
  assert.equal(stale.disposition, 'hold_pin', 'a paused agent is expected back; do not clear its work')
})

test('a paused family holds the pin', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-603'),
    agents: [agent('claude-codorq-runtime-603')],
    bindings: [binding('claude-codorq-runtime-603')],
    pausedFamilies: new Set(['claude'])
  })

  assert.ok(stale)
  assert.equal(stale.reason, 'assignee_family_paused')
  assert.equal(stale.disposition, 'hold_pin')
})

test('a live assignee whose pane binding is gone holds the pin until it re-registers', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-603'),
    agents: [agent('claude-codorq-runtime-603')],
    bindings: []
  })

  assert.ok(stale)
  assert.equal(stale.reason, 'assignee_no_live_binding')
  assert.equal(stale.disposition, 'hold_pin')
})

test('a replaced binding that is no longer live is treated as no binding', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-603'),
    agents: [agent('claude-codorq-runtime-603')],
    bindings: [binding('claude-codorq-runtime-603', 'replaced')]
  })

  assert.ok(stale)
  assert.equal(stale.reason, 'assignee_no_live_binding')
})

test('a normal live directed assignment is left completely alone', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-603'),
    agents: [agent('claude-codorq-runtime-603')],
    bindings: [binding('claude-codorq-runtime-603')]
  })

  assert.equal(stale, null, 'a healthy pin must not be disturbed')
})

test('a non-terminal assignee does not need a pane binding to be considered healthy', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('human-operator'),
    agents: [agent('human-operator', { family: 'human' })],
    bindings: []
  })

  assert.equal(stale, null, 'a human/non-terminal identity is reachable without a pane')
})

test('an unassigned task is not a stale pin', () => {
  const stale = classifyStaleDirectAssignment({
    task: task(undefined),
    agents: [agent('claude-codorq-runtime-603')],
    bindings: [binding('claude-codorq-runtime-603')]
  })

  assert.equal(stale, null)
})

test('transport_dead holds the pin: it has been observed on provably live agents', () => {
  // OPERATOR_COCKPIT_UX_AUDIT D1: a binding read transport_dead while that agent held a 39-second
  // heartbeat and the correct current task. Clearing on that signal would reshuffle in-flight
  // review/QA ownership on a false negative.
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-603'),
    agents: [agent('claude-codorq-runtime-603', { status: 'transport_dead' })],
    bindings: [binding('claude-codorq-runtime-603')]
  })

  assert.ok(stale)
  assert.equal(stale.reason, 'assignee_transport_dead')
  assert.equal(stale.disposition, 'hold_pin', 'a dead transport is not proof the agent is gone')
})

test('the escalation record survives metadata partitioning instead of being archived off the row', () => {
  // The dedupe guard reads metadata.staleAssignmentEscalation back each tick. Archived as a
  // non-contract key it would read as absent, and a held pin would re-escalate every tick —
  // the opposite of AC3's once-per-reason promise.
  const { state, history, archivedKeys } = partitionTaskMetadata(
    {
      assignedAgentId: 'claude-codorq-runtime-608',
      staleAssignmentEscalation: { reason: 'assignee_expired', disposition: 'clear_pin' },
      someUncontractedKey: 'archive me'
    },
    '2026-09-16T19:00:00.000Z'
  )

  assert.ok(state.staleAssignmentEscalation, 'the escalation must stay on the task row')
  assert.equal(
    (state.staleAssignmentEscalation as Record<string, unknown>).reason,
    'assignee_expired'
  )
  assert.equal(archivedKeys.includes('staleAssignmentEscalation'), false)
  assert.equal(history.staleAssignmentEscalation, undefined)
  // Control: an uncontracted key really is archived, so the assertion above is not vacuous.
  assert.equal(archivedKeys.includes('someUncontractedKey'), true)
})

test('a task in a non-wake status is out of scope even with a dead assignee', () => {
  const stale = classifyStaleDirectAssignment({
    task: task('claude-codorq-runtime-608', 'done'),
    agents: [agent('claude-codorq-runtime-608', { status: 'expired' })],
    bindings: []
  })

  assert.equal(stale, null, 'completed work is not a routing problem')
})
