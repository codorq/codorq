import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_WORK_CONSERVATION_GRACE_MS,
  WORK_CONSERVATION_STATUSES,
  detectWorkConservationStall,
  isHumanWaitOnlyBacklog,
  hasRecentNonLeadTaskActivity,
  isWaitingForHuman,
  workConservationActorRole,
  type WorkConservationActor,
  type WorkConservationInput,
  type WorkConservationTaskView
} from '../src/core/work-conservation.js'
import type { AgentRole } from '../src/agents.js'
import type { TaskStatus } from '../src/tasks/status.js'

const NOW = Date.parse('2026-08-16T12:00:00.000Z')

function task(over: Partial<WorkConservationTaskView> & { id: string; status: TaskStatus }): WorkConservationTaskView {
  return {
    blockedBy: [],
    metadata: {},
    ...over
  }
}

function actor(id: string, roles: AgentRole[]): WorkConservationActor {
  return { id, roles }
}

function attempts(taskId: string, atMs: number, outcome = 'sent') {
  return new Map([[taskId, [{ atMs, at: new Date(atMs).toISOString(), outcome }]]])
}

function detect(over: Partial<WorkConservationInput> = {}) {
  return detectWorkConservationStall({
    tasks: [],
    dispatchableAgents: [],
    occupiedAgentIds: new Set<string>(),
    now: NOW,
    ...over
  })
}

test('plain ready work participates in work conservation (AC3)', () => {
  assert.equal(WORK_CONSERVATION_STATUSES.includes('ready'), true)
  const result = detect({ tasks: [task({ id: 't1', status: 'ready' })] })
  assert.equal(result.stalled, true)
  assert.deepEqual(result.taskIds, ['t1'])
  assert.equal(result.stalledTasks[0].cause, 'no_eligible_actor')
})

test('recent worker task evidence counts as activity; lead-owned and stale rows do not', () => {
  const freshAt = new Date(NOW - 1_000).toISOString()
  const staleAt = new Date(NOW - 2 * DEFAULT_WORK_CONSERVATION_GRACE_MS).toISOString()
  const makeActive = (id: string, assignedAgentId: string, at: string) => task({
    id,
    status: 'in_progress',
    metadata: {
      assignedAgentId,
      execution: {
        inProgressSince: at,
        lastTransition: { at, to: 'in_progress', actorAgentId: assignedAgentId },
        lastActivityAt: at,
        lastActivityActorAgentId: assignedAgentId
      }
    }
  })
  const dispatchableAgentIds = new Set(['lead-1', 'worker-1'])

  assert.equal(hasRecentNonLeadTaskActivity({
    tasks: [makeActive('fresh', 'worker-1', freshAt)], dispatchableAgentIds, leadAgentId: 'lead-1', now: NOW
  }), true)
  assert.equal(hasRecentNonLeadTaskActivity({
    tasks: [makeActive('lead', 'lead-1', freshAt)], dispatchableAgentIds, leadAgentId: 'lead-1', now: NOW
  }), false)
  assert.equal(hasRecentNonLeadTaskActivity({
    tasks: [makeActive('stale', 'worker-1', staleAt)], dispatchableAgentIds, leadAgentId: 'lead-1', now: NOW
  }), false)
})

test('explicit operator waits are recognized separately from idle worker backlog', () => {
  assert.equal(isWaitingForHuman(task({ id: 'human-wait', status: 'ready', metadata: { activityState: 'waiting_for_human' } })), true)
  assert.equal(isWaitingForHuman(task({ id: 'worker-work', status: 'ready' })), false)
})

test('human-only wait suppression excludes lead coordination but yields to worker work and actionable findings', () => {
  const wait = task({ id: 'operator-wait', status: 'blocked', metadata: { activityState: 'waiting_for_human', requiredActor: 'operator' } })
  const leadCoordination = task({ id: 'lead-plan', status: 'in_progress', metadata: { assignedAgentId: 'lead-1' } })
  assert.equal(isHumanWaitOnlyBacklog([wait, leadCoordination], 'lead-1', false), true)
  assert.equal(isHumanWaitOnlyBacklog([wait, leadCoordination], 'lead-1', true), false)
  assert.equal(isHumanWaitOnlyBacklog([wait, task({ id: 'worker-task', status: 'ready' }), leadCoordination], 'lead-1', false), false)
})

test('every handoff status keeps its own stage role (AC3)', () => {
  const cases: Array<[TaskStatus, AgentRole]> = [
    ['ready_for_review', 'reviewer'],
    ['ready_for_qa', 'qa'],
    ['changes_required', 'dev'],
    ['qa_failed', 'dev']
  ]
  for (const [status, expectedRole] of cases) {
    const result = detect({ tasks: [task({ id: `t-${status}`, status })] })
    assert.equal(result.stalled, true, status)
    assert.equal(result.stalledTasks[0].role, expectedRole, status)
  }
})

test('plain ready honours requiredRoles and ignores a lead-only pin', () => {
  assert.equal(workConservationActorRole('ready', { requiredRoles: ['frontend_dev'] }), 'frontend_dev')
  assert.equal(workConservationActorRole('ready', {}), 'dev')
  assert.equal(workConservationActorRole('ready', { requiredRoles: ['lead', 'qa'] }), 'qa')
})

test('unfinished work with zero live non-lead actors stalls with concrete ids (AC1)', () => {
  const result = detect({
    tasks: [task({ id: 't1', status: 'ready_for_review' }), task({ id: 't2', status: 'ready' })],
    dispatchableAgents: [actor('lead-1', ['lead', 'dev'])],
    leadAgentId: 'lead-1'
  })
  assert.equal(result.stalled, true)
  assert.deepEqual(result.taskIds, ['t1', 't2'])
  assert.equal(result.totalStalledCount, 2)
  assert.equal(result.reasons.some((r) => r.includes('no live reviewer')), true)
  assert.equal(result.reasons.some((r) => r.includes('no live dev')), true)
})

test('an eligible idle actor gets a grace window before it counts as a stall (AC2)', () => {
  const base = {
    tasks: [task({ id: 't1', status: 'ready' })],
    dispatchableAgents: [actor('dev-1', ['dev'])]
  }

  const undispatched = detect(base)
  assert.equal(undispatched.stalled, false)
  assert.deepEqual(undispatched.pendingDispatchTaskIds, ['t1'])

  const insideWindow = detect({
    ...base,
    dispatchAttemptsByTaskId: attempts('t1', NOW - (DEFAULT_WORK_CONSERVATION_GRACE_MS - 1_000))
  })
  assert.equal(insideWindow.stalled, false)
  assert.deepEqual(insideWindow.pendingDispatchTaskIds, ['t1'])

  const pastWindow = detect({
    ...base,
    dispatchAttemptsByTaskId: attempts('t1', NOW - (DEFAULT_WORK_CONSERVATION_GRACE_MS + 1_000))
  })
  assert.equal(pastWindow.stalled, true)
  assert.equal(pastWindow.stalledTasks[0].cause, 'dispatch_not_converted')
  assert.deepEqual(pastWindow.pendingDispatchTaskIds, [])
})

test('the grace window is configurable (AC2)', () => {
  const result = detect({
    tasks: [task({ id: 't1', status: 'ready' })],
    dispatchableAgents: [actor('dev-1', ['dev'])],
    dispatchAttemptsByTaskId: attempts('t1', NOW - 61_000),
    graceMs: 60_000
  })
  assert.equal(result.stalled, true)
  assert.equal(result.stalledTasks[0].cause, 'dispatch_not_converted')
})

test('an occupied eligible actor means saturated, not stalled', () => {
  const result = detect({
    tasks: [task({ id: 't1', status: 'ready' })],
    dispatchableAgents: [actor('dev-1', ['dev'])],
    occupiedAgentIds: new Set(['dev-1']),
    dispatchAttemptsByTaskId: attempts('t1', NOW - 10 * DEFAULT_WORK_CONSERVATION_GRACE_MS)
  })
  assert.equal(result.stalled, false)
  assert.deepEqual(result.pendingDispatchTaskIds, [])
})

test('a task already held by a busy assignee is progress, not silence', () => {
  const result = detect({
    tasks: [task({ id: 't1', status: 'ready_for_review', metadata: { assignedAgentId: 'rev-1' } })],
    dispatchableAgents: [actor('rev-1', ['reviewer'])],
    occupiedAgentIds: new Set(['rev-1'])
  })
  assert.equal(result.stalled, false)
})

test('registering an agent does not clear the stall, it only defers it (AC4)', () => {
  const tasks = [task({ id: 't1', status: 'ready_for_qa' })]

  const beforeRegistration = detect({ tasks })
  assert.equal(beforeRegistration.stalled, true)
  assert.equal(beforeRegistration.stalledTasks[0].cause, 'no_eligible_actor')

  // A QA agent registers. This is exactly the "agent registration" event AC4 says
  // must not clear the stall on its own.
  const atRegistration = detect({
    tasks,
    dispatchableAgents: [actor('qa-1', ['qa'])],
    dispatchAttemptsByTaskId: attempts('t1', NOW)
  })
  assert.equal(atRegistration.stalled, false, 'bounded grace window, not a clear')
  assert.deepEqual(atRegistration.pendingDispatchTaskIds, ['t1'])

  // It registered and then did nothing. The stall returns under a different cause.
  const afterGrace = detect({
    tasks,
    dispatchableAgents: [actor('qa-1', ['qa'])],
    dispatchAttemptsByTaskId: attempts('t1', NOW - (DEFAULT_WORK_CONSERVATION_GRACE_MS + 1))
  })
  assert.equal(afterGrace.stalled, true)
  assert.equal(afterGrace.stalledTasks[0].cause, 'dispatch_not_converted')

  // Only genuine claim evidence clears it.
  const afterClaim = detect({
    tasks: [task({ id: 't1', status: 'ready_for_qa', metadata: { assignedAgentId: 'qa-1' } })],
    dispatchableAgents: [actor('qa-1', ['qa'])],
    occupiedAgentIds: new Set(['qa-1']),
    dispatchAttemptsByTaskId: attempts('t1', NOW - (DEFAULT_WORK_CONSERVATION_GRACE_MS + 1))
  })
  assert.equal(afterClaim.stalled, false)
})

test('progressing to a new stage grants a fresh grace window, it does not inherit the old one', () => {
  // The task was dispatched as `ready` long ago and never claimed, so at that stage
  // it was genuinely stalled.
  const staleAtMs = NOW - 10 * DEFAULT_WORK_CONSERVATION_GRACE_MS
  const staleStamp = attempts('t1', staleAtMs)
  const enteredAt = (atMs: number) => ({
    execution: { lastTransition: { at: new Date(atMs).toISOString(), to: 'changes_required' } }
  })

  const atReady = detect({
    tasks: [task({ id: 't1', status: 'ready', updatedAt: new Date(staleAtMs).toISOString() })],
    dispatchableAgents: [actor('dev-1', ['dev'])],
    dispatchAttemptsByTaskId: staleStamp
  })
  assert.equal(atReady.stalled, true)

  // It then moved through implementation and came back as changes_required. That is
  // real progress; the new stage must not be born already past its grace window.
  const afterProgress = detect({
    tasks: [task({ id: 't1', status: 'changes_required', metadata: enteredAt(NOW - 1_000) })],
    dispatchableAgents: [actor('dev-1', ['dev'])],
    dispatchAttemptsByTaskId: staleStamp
  })
  assert.equal(afterProgress.stalled, false)
  assert.deepEqual(afterProgress.pendingDispatchTaskIds, ['t1'])
})

test('re-entering the SAME stage gets a fresh grace window, not the previous run\'s (finding d8f4ca81)', () => {
  // ready_for_review -> review_in_progress -> changes_required -> in_progress ->
  // ready_for_review is an ordinary review/fix loop. The second entry must not inherit
  // the first entry's dispatch attempt; a status-scoped key alone could not see this,
  // because both entries share the same status.
  const firstEntryAttempt = attempts('t1', NOW - 10 * DEFAULT_WORK_CONSERVATION_GRACE_MS, 'skipped')
  const reEntered = {
    execution: { lastTransition: { at: new Date(NOW - 1_000).toISOString(), to: 'ready_for_review' } }
  }

  const secondEntry = detect({
    tasks: [task({ id: 't1', status: 'ready_for_review', metadata: reEntered })],
    dispatchableAgents: [actor('rev-1', ['reviewer'])],
    dispatchAttemptsByTaskId: firstEntryAttempt
  })
  assert.equal(secondEntry.stalled, false, 'the fresh handoff is not born past grace')
  assert.deepEqual(secondEntry.pendingDispatchTaskIds, ['t1'])
  assert.equal(secondEntry.pendingDispatch[0].lastDispatch, undefined, 'and the stale outcome is not reported as this run\'s')

  // Once the CURRENT run has its own attempt and that matures, it does stall - so the
  // fix defers the stall rather than disabling it. Stage entry has to predate the
  // attempt here, otherwise the attempt is not part of this run at all.
  const currentRunMatured = detect({
    tasks: [task({
      id: 't1',
      status: 'ready_for_review',
      metadata: {
        execution: {
          lastTransition: {
            at: new Date(NOW - (DEFAULT_WORK_CONSERVATION_GRACE_MS + 5_000)).toISOString(),
            to: 'ready_for_review'
          }
        }
      }
    })],
    dispatchableAgents: [actor('rev-1', ['reviewer'])],
    dispatchAttemptsByTaskId: attempts('t1', NOW - (DEFAULT_WORK_CONSERVATION_GRACE_MS + 1), 'skipped')
  })
  assert.equal(currentRunMatured.stalled, true)
  assert.equal(currentRunMatured.stalledTasks[0].lastDispatch?.outcome, 'skipped')
})

test('paused and draining workspaces never trigger the watchdog (AC6)', () => {
  for (const workspaceStatus of ['paused', 'draining']) {
    const result = detect({
      tasks: [task({ id: 't1', status: 'ready' })],
      workspaceStatus
    })
    assert.equal(result.stalled, false, workspaceStatus)
    assert.deepEqual(result.reasons, [], workspaceStatus)
  }
})

test('non-executable and correctly-waiting work is excluded (AC6)', () => {
  const excluded: WorkConservationTaskView[] = [
    task({ id: 'draft', status: 'draft' as TaskStatus }),
    task({ id: 'done', status: 'done' as TaskStatus }),
    task({ id: 'cancelled', status: 'cancelled' as TaskStatus }),
    task({ id: 'dep-blocked', status: 'ready', blockedBy: ['other'] }),
    task({ id: 'summary', status: 'ready', metadata: { isSummaryTask: true } }),
    task({ id: 'unreleased', status: 'ready', metadata: { executionReady: false } }),
    task({ id: 'lead-only', status: 'ready', metadata: { requiredRoles: ['lead'] } }),
    task({ id: 'checkpoint', status: 'ready', metadata: { kind: 'ready_backlog_checkpoint' } }),
    task({ id: 'waiting-human', status: 'ready', metadata: { activityState: 'waiting_for_human' } }),
    task({ id: 'awaiting-approval', status: 'ready', metadata: { waitingForHumanApprovalId: 'ap-1' } }),
    task({ id: 'operator-actor', status: 'ready', metadata: { requiredActor: 'operator' } }),
    task({ id: 'awaiting-operator', status: 'ready', metadata: { blockedReason: 'awaiting_operator' } })
  ]

  for (const candidate of excluded) {
    const result = detect({ tasks: [candidate] })
    assert.equal(result.stalled, false, candidate.id)
  }

  // Control: the same shape without the exclusion marker does stall, so the test
  // above cannot pass merely because the fixture never stalls.
  assert.equal(detect({ tasks: [task({ id: 'control', status: 'ready' })] }).stalled, true)
})

test('a lead-assigned task is lead-lane work, not a non-lead stall', () => {
  const result = detect({
    tasks: [task({ id: 't1', status: 'ready', metadata: { assignedAgentId: 'lead-1' } })],
    dispatchableAgents: [actor('lead-1', ['lead', 'dev'])],
    leadAgentId: 'lead-1'
  })
  assert.equal(result.stalled, false)
})

test('reasons are cause-scoped and stable while task ids churn (AC5 fingerprint safety)', () => {
  const first = detect({
    tasks: [task({ id: 'aaa', status: 'ready_for_review' }), task({ id: 'bbb', status: 'ready_for_review' })]
  })
  const second = detect({
    tasks: [task({ id: 'ccc', status: 'ready_for_review' }), task({ id: 'ddd', status: 'ready_for_review' })]
  })
  assert.deepEqual(first.reasons, second.reasons, 'same cause and count => same fingerprint input')
  assert.notDeepEqual(first.taskIds, second.taskIds, 'but the concrete ids still differ')

  const changed = detect({ tasks: [task({ id: 'aaa', status: 'ready_for_review' })] })
  assert.notDeepEqual(first.reasons, changed.reasons, 'a genuine count delta does change the fingerprint')
})

test('task id lists are bounded but the total count is not (AC7)', () => {
  const tasks = Array.from({ length: 25 }, (_, index) =>
    task({ id: `t${String(index).padStart(2, '0')}`, status: 'ready' })
  )
  const result = detect({ tasks, taskLimit: 5 })
  assert.equal(result.stalled, true)
  assert.equal(result.taskIds.length, 5)
  assert.equal(result.stalledTasks.length, 5)
  assert.equal(result.totalStalledCount, 25)
  assert.deepEqual(result.taskIds, ['t00', 't01', 't02', 't03', 't04'])
  assert.equal(result.reasons.length, 1, 'grouped, not one reason per task')
  assert.equal(result.reasons[0].includes('25 task(s)'), true)
})

test('lastGenuineProgressAt dates execution, not queue churn (AC7)', () => {
  const queuedOnly = detect({
    tasks: [
      task({ id: 'q1', status: 'ready', updatedAt: '2026-08-16T11:59:00.000Z' }),
      task({ id: 'q2', status: 'ready_for_review', updatedAt: '2026-08-16T11:59:30.000Z' })
    ]
  })
  assert.equal(queuedOnly.lastGenuineProgressAt, null, 'sitting in a queue is not progress')

  const withExecution = detect({
    tasks: [
      task({ id: 'q1', status: 'ready', updatedAt: '2026-08-16T11:59:00.000Z' }),
      task({ id: 'e1', status: 'in_progress', updatedAt: '2026-08-16T10:00:00.000Z' }),
      task({ id: 'e2', status: 'done', updatedAt: '2026-08-16T11:00:00.000Z' })
    ]
  })
  assert.equal(withExecution.lastGenuineProgressAt, '2026-08-16T11:00:00.000Z', 'newest execution wins')

  // Task 05b9e61a: a QA pass into tested moves the task as much as a close into done does.
  const qaPassed = detect({
    tasks: [
      task({ id: 'e1', status: 'in_progress', updatedAt: '2026-08-16T10:00:00.000Z' }),
      task({ id: 't1', status: 'tested', updatedAt: '2026-08-16T11:30:00.000Z' })
    ]
  })
  assert.equal(qaPassed.lastGenuineProgressAt, '2026-08-16T11:30:00.000Z', 'a QA pass into tested is progress')

  const malformed = detect({
    tasks: [task({ id: 'e1', status: 'in_progress', updatedAt: 'not-a-date' })]
  })
  assert.equal(malformed.lastGenuineProgressAt, null)
})

test('ANY of a task\'s requiredRoles satisfies it, matching scheduler eligibility (finding f2dc2f6e)', () => {
  // metadata.requiredRoles ['dev','reviewer','qa'] with only a live reviewer: the
  // scheduler would dispatch to that reviewer, so the watchdog must not claim there
  // is no capacity. Collapsing requiredRoles to [0] made the two disagree.
  const multiRole = detect({
    tasks: [task({ id: 't1', status: 'ready', metadata: { requiredRoles: ['dev', 'reviewer', 'qa'] } })],
    dispatchableAgents: [actor('rev-1', ['reviewer'])],
    dispatchAttemptsByTaskId: attempts('t1', NOW)
  })
  assert.equal(multiRole.stalled, false, 'a live reviewer satisfies a dev/reviewer/qa task')
  assert.deepEqual(multiRole.pendingDispatchTaskIds, ['t1'])

  // Control: an actor matching none of them is still no capacity.
  const noMatch = detect({
    tasks: [task({ id: 't1', status: 'ready', metadata: { requiredRoles: ['dev', 'reviewer', 'qa'] } })],
    dispatchableAgents: [actor('doc-1', ['docs_dev'])]
  })
  assert.equal(noMatch.stalled, true)
  assert.equal(noMatch.stalledTasks[0].cause, 'no_eligible_actor')

  // A handoff status still demands its stage role regardless of requiredRoles.
  const handoff = detect({
    tasks: [task({ id: 't1', status: 'ready_for_qa', metadata: { requiredRoles: ['dev', 'reviewer'] } })],
    dispatchableAgents: [actor('dev-1', ['dev', 'reviewer'])]
  })
  assert.equal(handoff.stalled, true, 'ready_for_qa needs qa, not the task\'s requiredRoles')
  assert.equal(handoff.stalledTasks[0].role, 'qa')
})

test('a role-mismatched live actor is not an eligible actor', () => {
  const result = detect({
    tasks: [task({ id: 't1', status: 'ready_for_qa' })],
    dispatchableAgents: [actor('dev-1', ['dev'])]
  })
  assert.equal(result.stalled, true)
  assert.equal(result.stalledTasks[0].cause, 'no_eligible_actor')
  assert.equal(result.stalledTasks[0].role, 'qa')
})

// Task 729b6e09: main's occupation gate (task 49252d4d AC2) treats an agent as still executing when
// a blocking finding demoted its task to changes_required underneath it -- the execution record's
// open run is authoritative, not the top-level status. Occupancy derived from top-level status
// alone read that agent as idle, so the watchdog reported its own in-flight task as dispatched but
// unclaimed and woke the lead about work that was actively being done.
for (const status of ['tested', 'done', 'cancelled'] as const) {
  test(`a ${status} task with historical QA execution leaves its integration owner available`, () => {
    const finished = task({
      id: 'b06f0e74-cfa8-4f72-9bd7-41aed5e3eef0',
      status,
      metadata: {
        assignedAgentId: 'codex-codorq-runtime-381',
        lastQaAgentId: 'codex-codorq-runtime-387',
        execution: {
          inProgressSince: '2026-10-07T18:48:33.044Z',
          lastTransition: {
            at: '2026-10-07T18:56:05.457Z',
            from: 'ready_for_qa',
            to: 'qa_in_progress',
            actorAgentId: 'codex-codorq-runtime-387'
          }
        }
      }
    })
    const result = detect({
      tasks: [finished, task({ id: 'queued', status: 'ready', metadata: { requiredRoles: ['dev'] } })],
      dispatchableAgents: [actor('codex-codorq-runtime-381', ['dev'])]
    })
    assert.equal(result.stalled, false)
    assert.deepEqual(result.pendingDispatchTaskIds, ['queued'],
      'an idle actor remains available rather than falsely saturating the workspace')
  })
}

// Task 28a5152e: the live shapes that kept idle agents occupied after the restart. Only the finding
// sweep's changes_required overlay can hide a still-running execution; task_update closes a run into
// blocked/ready/draft without restamping execution.lastTransition, and the sweep's restoration and
// assignment recovery return work to a queue the same way. A replacement fix agent is not the actor
// of the demoted run either.
const historicalRun = (actorAgentId: string, to: TaskStatus = 'in_progress') => ({
  inProgressSince: '2026-10-07T19:59:48.773Z',
  lastTransition: { at: '2026-10-07T19:59:48.773Z', from: 'ready', to, actorAgentId }
})
for (const [label, status, execution] of [
  ['blocked by its own executor (cde17e88)', 'blocked', historicalRun('owner-1')],
  ['returned to draft', 'draft', historicalRun('owner-1')],
  ['returned to ready', 'ready', historicalRun('owner-1')],
  ['restored to ready_for_qa after another agent\'s QA run (7fa1c0fe)', 'ready_for_qa', historicalRun('qa-other', 'qa_in_progress')],
  ['demoted under another agent\'s review run (ce7aa6df)', 'changes_required', historicalRun('reviewer-other', 'review_in_progress')]
] as const) {
  test(`a task ${label} with a historical open run leaves its assignee available`, () => {
    const historical = task({
      id: 't-historical',
      status,
      metadata: { assignedAgentId: 'owner-1', requiredRoles: ['qa'], execution }
    })
    const result = detect({
      tasks: [historical, task({ id: 'queued', status: 'ready', metadata: { requiredRoles: ['dev'] } })],
      dispatchableAgents: [actor('owner-1', ['dev'])]
    })
    assert.ok(result.pendingDispatchTaskIds.includes('queued'),
      `the assignee is idle, so queued work waits on it: ${JSON.stringify(result.pendingDispatchTaskIds)}`)
  })
}

test('a finding-demoted task its assignee is still executing is progress, and keeps that assignee busy', () => {
  const runStartedAt = new Date(NOW - 10 * 60_000).toISOString()
  const demoted = task({
    id: 't-demoted',
    status: 'changes_required',
    updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    metadata: {
      requiredRoles: ['dev'],
      assignedAgentId: 'dev-1',
      execution: { inProgressSince: runStartedAt, lastTransition: { at: runStartedAt, from: 'ready', to: 'in_progress' } }
    }
  })
  const queued = task({ id: 't-queued', status: 'ready', metadata: { requiredRoles: ['dev'] } })
  const result = detect({
    tasks: [demoted, queued],
    dispatchableAgents: [actor('dev-1', ['dev'])],
    // The occupation gate cancelled a wake for the demoted task four minutes ago: an attempt in
    // the current stage run, well past the grace window.
    dispatchAttemptsByTaskId: attempts('t-demoted', NOW - 4 * 60_000, 'skipped')
  })
  assert.equal(result.stalled, false, 'neither the in-flight task nor the task queued behind it is a stall')
  assert.deepEqual(result.pendingDispatchTaskIds, [], 'the only dev is busy, so nothing is waiting on an idle actor')

  // Control: once the run is closed by a real transition away from an active status, the same
  // shape is an unclaimed rework handoff again.
  const closedAt = new Date(NOW - 5 * 60_000).toISOString()
  const closed = detect({
    tasks: [{
      ...demoted,
      metadata: { ...demoted.metadata, execution: { inProgressSince: runStartedAt, lastTransition: { at: closedAt, from: 'review_in_progress', to: 'changes_required' } } }
    }],
    dispatchableAgents: [actor('dev-1', ['dev'])],
    dispatchAttemptsByTaskId: attempts('t-demoted', NOW - 4 * 60_000, 'sent')
  })
  assert.equal(closed.stalled, true)
  assert.equal(closed.stalledTasks[0].cause, 'dispatch_not_converted')
})

function staleOccupied(status: TaskStatus = 'qa_in_progress'): WorkConservationTaskView {
  const at = new Date(NOW - 300_000).toISOString()
  return task({ id: 'old-claim', status, updatedAt: new Date(NOW).toISOString(),
    metadata: { assignedAgentId: 'worker', requiredRoles: ['dev', 'qa'], execution: {
      lastTransition: { at, to: status, actorAgentId: 'worker' }, firstWorkEvidenceAt: at
    } } })
}

for (const observation of ['idle', 'unknown', 'busy', 'held'] as const) {
  test(`occupied stale claims with ${observation} observations retain truthful progress semantics`, () => {
    const claimed = staleOccupied()
    const before = structuredClone(claimed)
    const result = detect({ tasks: [claimed], occupiedAgentIds: new Set(['worker']),
      dispatchableAgents: [actor('worker', ['dev', 'qa'])], workerObservations: new Map([['worker', observation]]) })
    assert.equal(result.stalled, observation === 'idle' || observation === 'unknown')
    if (result.stalled) {
      assert.equal(result.stalledTasks[0].cause, observation === 'idle' ? 'occupied_without_progress' : 'progress_unknown')
      assert.equal(result.stalledTasks[0].ownerAgentId, 'worker')
      assert.equal(result.stalledTasks[0].observation, observation)
      assert.equal(result.stalledTasks[0].lastProgressAt, new Date(NOW - 300_000).toISOString())
      if (observation === 'unknown') assert.doesNotMatch(result.reasons.join(' '), /observed idle/)
    }
    assert.deepEqual(claimed, before, 'diagnosis must never clear or steal the active claim')
  })
}

test('fresh genuine task evidence suppresses an occupied-fleet alert, generic updatedAt does not', () => {
  const claimed = staleOccupied('in_progress')
  const input = { tasks: [claimed], occupiedAgentIds: new Set(['worker']),
    dispatchableAgents: [actor('worker', ['dev'])], workerObservations: new Map([['worker', 'unknown' as const]]) }
  assert.equal(detect(input).stalled, true, 'fresh bookkeeping row version is not task progress')
  const execution = claimed.metadata!.execution as Record<string, unknown>
  execution.lastActivityAt = new Date(NOW - 1_000).toISOString()
  execution.lastActivityActorAgentId = 'other-owner'
  assert.equal(detect(input).stalled, true, 'foreign evidence cannot refresh the assigned owner')
  execution.lastActivityActorAgentId = 'worker'
  execution.lastActivityAt = new Date(NOW + 300_000).toISOString()
  assert.equal(detect(input).stalled, true, 'future timestamps are not verified progress')
  execution.lastActivityAt = new Date(NOW - 1_000).toISOString()
  assert.equal(detect(input).stalled, false)
  assert.equal(detect({ ...input, now: NOW + DEFAULT_WORK_CONSERVATION_GRACE_MS }).stalled, true, 'renewed inactivity rearms')
})

test('configured grace, explicit pause, blocked-only work and operator waits stay distinct', () => {
  const claimed = staleOccupied()
  const input = { tasks: [claimed], occupiedAgentIds: new Set(['worker']), workerObservations: new Map([['worker', 'idle' as const]]) }
  assert.equal(detect({ ...input, graceMs: 600_000 }).stalled, false)
  assert.equal(detect({ ...input, workspaceStatus: 'paused' }).stalled, false)
  assert.equal(detect({ ...input, workspaceStatus: 'draining' }).stalled, false)
  const blocked = task({ id: 'blocked', status: 'blocked', createdAt: new Date(NOW - 300_000).toISOString(), metadata: { blockedReason: 'missing dependency', requiredRoles: ['dev'] } })
  assert.equal(detect({ tasks: [blocked], workerObservations: new Map() }).stalledTasks[0].cause, 'progress_unknown')
  blocked.metadata!.requiredActor = 'operator'
  assert.equal(detect({ tasks: [blocked], workerObservations: new Map() }).stalled, false, 'known operator waits are reminders, not worker stalls')
})

test('a current finding-demoted run still supplies positive work observations, closed history does not', () => {
  const run = staleOccupied('in_progress')
  run.status = 'changes_required'
  const input = { tasks: [run], occupiedAgentIds: new Set<string>(), workerObservations: new Map([['worker', 'busy' as const]]),
    dispatchableAgents: [actor('worker', ['dev'])] }
  ;(run.metadata!.execution as any).inProgressSince = new Date(NOW - 300_000).toISOString()
  assert.equal(detect(input).stalled, false, 'current demoted execution can still be visibly working')
  run.status = 'tested'
  assert.equal(detect(input).stalled, false, 'terminal historical runs never trigger the fallback')
})

test('held or ineligible queued work does not become an unknown-progress escape hatch', () => {
  const queued = task({ id: 'held-queue', status: 'ready', createdAt: new Date(NOW - 300_000).toISOString(),
    metadata: { requiredRoles: ['reviewer'], executionReady: false } })
  assert.equal(detect({ tasks: [queued], occupiedAgentIds: new Set(['worker']), workerObservations: new Map(),
    dispatchableAgents: [actor('worker', ['reviewer'])] }).stalled, false)
})

test('completion and integration timestamps survive old creation and first-work epochs', () => {
  const old = new Date(NOW - 300_000).toISOString()
  const current = new Date(NOW - 1_000).toISOString()
  for (const status of ['done', 'tested'] as const) {
    const completed = task({ id: status, status, createdAt: old, updatedAt: current,
      metadata: { execution: { firstWorkEvidenceAt: old, lastTransition: { at: old, to: 'in_progress' } } } })
    assert.equal(detect({ tasks: [completed] }).lastGenuineProgressAt, current)
  }
  const active = staleOccupied('in_progress')
  assert.equal(detect({ tasks: [active] }).lastGenuineProgressAt, old,
    'fresh active bookkeeping does not inherit the terminal completion clock')
})

test('the old unowned active noise fixture genuinely changes cause after the grace window', () => {
  const oldNoise = task({ id: 'old-noise', status: 'in_progress', createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(), metadata: { requiredRoles: ['dev'] } })
  const input = { tasks: [oldNoise], workerObservations: new Map() }
  assert.equal(detect(input).stalled, false)
  const aged = detect({ ...input, now: NOW + 120_000 })
  assert.equal(aged.stalledTasks[0].cause, 'progress_unknown')
  assert.equal(aged.stalledTasks[0].taskId, oldNoise.id)
  assert.equal(detect({ ...input, tasks: [{ ...oldNoise, status: 'draft' }], now: NOW + 120_000 }).stalled, false)
  assert.equal(detect({ ...input, tasks: [{ ...oldNoise, status: 'cancelled' }], now: NOW + 120_000 }).stalled, false)
})
