import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { buildTaskReviewTimeline, findingResolution } from '../src/core/task-review-timeline.js'
import type { ReviewFindingRecord } from '../src/core/findings.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 3))

test('a done task with two review rounds projects one chronological timeline with per-round evidence and finding states', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      wakeLeadDebounceMs: 5
    })
    const workspaceId = 'ws-review-timeline'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: 'Review timeline', paths: [`/tmp/${workspaceId}`] })
    const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
    const qa = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa'] })

    const task = service.createTask({
      listId,
      title: 'Two-round implementation',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'non_git' }
    })

    // Round 1: handoff with the first commit, blocking finding, changes required.
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: dev.id,
      metadata: { evidence: { branch: 'feat/two-round', commit: 'c1c1c1c' } }
    })
    await tick()
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await tick()
    const blocker = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Missing guard',
      detail: 'Must be fixed before QA.',
      blocking: true
    })
    await tick()
    if ((await service.getTaskByIdAsync(task.id))?.status !== 'changes_required') {
      service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    }
    await tick()

    // Rework, then the reviewer verifies the fix: the implementer does not resolve its own finding
    // (task fc02429e). Second handoff with the second commit.
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    service.updateReviewFinding({ id: blocker.id, status: 'fixed', actorAgentId: reviewer.id })
    await tick()
    service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: dev.id,
      metadata: { evidence: { branch: 'feat/two-round', commit: 'c2c2c2c' }, implementationNotes: 'Added the guard and a regression test.' }
    })
    await tick()

    // Round 2: review pass recorded as an accepted (not fixed) finding, then QA.
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await tick()
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'low',
      category: 'risk',
      title: 'Review pass',
      detail: 'Residual risk: none beyond the documented follow-up.',
      status: 'accepted',
      blocking: false
    })
    await tick()
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await tick()
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    await tick()
    const qaPass = service.addQaResult({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['typecheck', 'tests'] })
    await tick()
    service.updateTask({ id: task.id, status: 'done', actorAgentId: qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: qaPass.id } } })

    const timeline = await service.getTaskReviewTimelineAsync(workspaceId, task.id)
    assert.ok(timeline)
    assert.equal(timeline.rounds, 2)

    const kinds = timeline.entries.map((entry) => `${entry.round}:${entry.kind}`)
    assert.deepEqual(kinds, [
      '0:created',
      '0:status',
      '1:handoff',
      '1:review_started',
      '1:finding_opened',
      '1:review_verdict',
      '1:rework_started',
      '1:finding_resolved',
      '2:handoff',
      '2:review_started',
      '2:finding_opened',
      '2:review_verdict',
      '2:qa_started',
      '2:qa_result',
      '2:qa_verdict'
    ])

    const handoffs = timeline.entries.filter((entry) => entry.kind === 'handoff')
    assert.equal(handoffs[0].evidence?.commit, 'c1c1c1c', 'round 1 keeps its own commit from the durable handoff event')
    assert.equal(handoffs[1].evidence?.commit, 'c2c2c2c')
    assert.equal(handoffs[1].detail, 'Added the guard and a regression test.')
    assert.equal(handoffs[0].actorAgentId, dev.id)

    const verdicts = timeline.entries.filter((entry) => entry.kind === 'review_verdict')
    assert.equal(verdicts[0].title, 'Review round 1: changes required')
    assert.equal(verdicts[1].title, 'Review round 2: accepted, ready for QA')
    assert.equal(verdicts[1].actorAgentId, reviewer.id)

    const opened = timeline.entries.filter((entry) => entry.kind === 'finding_opened')
    assert.equal(opened[0].title, 'Finding opened: Missing guard')
    assert.equal(opened[0].finding?.status, 'open', 'the opening row keeps the state recorded before the later transition')
    assert.equal(opened[0].finding?.resolution, 'open')
    assert.equal(opened[0].finding?.blocking, true)
    assert.equal(opened[1].title, 'Finding recorded as accepted as residual risk (not fixed): Review pass')
    assert.equal(opened[1].finding?.resolution, 'accepted_residual_risk')

    const resolved = timeline.entries.find((entry) => entry.kind === 'finding_resolved')
    assert.equal(resolved?.title, 'Finding fixed: Missing guard')
    assert.equal(resolved?.round, 1, 'the fix lands in the round whose review demanded it')
    assert.equal(resolved?.actorAgentId, reviewer.id, 'the durable status transition attributes the reviewer who resolved it')

    const qaResult = timeline.entries.find((entry) => entry.kind === 'qa_result')
    assert.equal(qaResult?.qa?.outcome, 'pass')
    assert.equal(qaResult?.actorAgentId, qa.id)
    assert.equal(timeline.entries.at(-1)?.title, 'QA passed, task done')

    // The handoff event itself now carries the evidence, so round 1 is reconstructible after round 2 overwrote it.
    const events = await service.listTaskEventsForTaskAsync(task.id)
    const handoffEvents = events.filter((event) => (event.payload?.status as { to?: string } | undefined)?.to === 'ready_for_review')
    assert.deepEqual(handoffEvents.map((event) => (event.payload?.evidence as { commit: string }).commit).sort(), ['c1c1c1c', 'c2c2c2c'])
    const resolutionEvent = events.find((event) => event.eventType === 'review_finding_status_updated')
    assert.deepEqual(resolutionEvent?.payload?.status, { from: 'open', to: 'fixed' })
    assert.equal(resolutionEvent?.actorAgentId, reviewer.id)

    assert.equal(await service.getTaskReviewTimelineAsync(workspaceId, 'missing-task'), null)
  } finally {
    await db.close()
  }
})

test('a legacy finding keeps an unknown opening state but still states its outcome, marked approximate', () => {
  assert.equal(findingResolution('accepted'), 'accepted_residual_risk')
  assert.equal(findingResolution('fixed'), 'fixed')
  assert.equal(findingResolution('rejected'), 'rejected')
  assert.equal(findingResolution('open'), 'open')

  const finding: ReviewFindingRecord = {
    id: 'f-1',
    workspaceId: 'ws',
    taskId: 't-1',
    authorAgentId: 'reviewer',
    severity: 'medium',
    category: 'design',
    title: 'Accepted follow-up',
    detail: 'Left as is.',
    status: 'accepted',
    createdAt: '2026-09-01T10:00:00.000Z',
    updatedAt: '2026-09-01T11:00:00.000Z'
  }
  const timeline = buildTaskReviewTimeline({
    task: { id: 't-1', metadata: { evidence: { commit: 'deadbee' } } },
    events: [],
    findings: [finding],
    qaResults: [],
    history: []
  })
  assert.equal(timeline.rounds, 0)
  // The opening state of a pre-events row is genuinely unknown, so it is not guessed. The outcome
  // is known - it is the row's current status - so it is stated on its own row with the timestamp
  // marked approximate, rather than leaving a resolved finding looking permanently open.
  assert.deepEqual(timeline.entries.map((entry) => [entry.round, entry.kind, entry.title]), [
    [0, 'finding_opened', 'Finding opened: Accepted follow-up'],
    [0, 'finding_resolved', 'Finding accepted as residual risk (not fixed): Accepted follow-up']
  ])
  assert.equal(timeline.entries[0].finding?.status, 'open')
  assert.equal(timeline.entries[0].finding?.resolution, 'open')
  assert.equal(timeline.entries[0].approximateAt, undefined, 'the opening row is anchored on createdAt')
  assert.equal(timeline.entries[1].at, finding.updatedAt)
  assert.equal(timeline.entries[1].approximateAt, true)
  assert.equal(timeline.entries[1].finding?.resolution, 'accepted_residual_risk')
  assert.ok(timeline.entries.every((entry) => !entry.evidence), 'current evidence is not attached without a durable handoff event')
})

test('durable status transitions distinguish fixed, accepted residual risk, and rejected resolutions', () => {
  const statuses = ['fixed', 'accepted', 'rejected'] as const
  const findings: ReviewFindingRecord[] = statuses.map((status, index) => ({
    id: `f-${status}`,
    workspaceId: 'ws',
    taskId: 't-statuses',
    authorAgentId: 'reviewer',
    severity: 'medium',
    category: 'design',
    title: `Finding ${index + 1}`,
    detail: 'Current mutable detail.',
    status,
    createdAt: `2026-09-01T10:0${index}:00.000Z`,
    updatedAt: `2026-09-01T11:0${index}:00.000Z`
  }))
  const events = statuses.map((status, index) => ({
    id: index + 1,
    listId: 'l',
    taskId: 't-statuses',
    eventType: 'review_finding_status_updated',
    actorAgentId: `resolver-${index + 1}`,
    createdAt: `2026-09-01T11:0${index}:00.000Z`,
    payload: {
      findingId: `f-${status}`,
      status: { from: 'open', to: status },
      finding: { severity: 'medium', title: `Finding ${index + 1}`, detail: `Resolution ${index + 1}` }
    }
  }))
  const timeline = buildTaskReviewTimeline({
    task: { id: 't-statuses', metadata: {} },
    events,
    findings,
    qaResults: [],
    history: []
  })

  assert.ok(timeline.entries.filter((entry) => entry.kind === 'finding_opened').every((entry) => entry.finding?.status === 'open'))
  assert.deepEqual(
    timeline.entries.filter((entry) => entry.kind === 'finding_resolved').map((entry) => [entry.finding?.resolution, entry.actorAgentId, entry.detail]),
    [
      ['fixed', 'resolver-1', 'Resolution 1'],
      ['accepted_residual_risk', 'resolver-2', 'Resolution 2'],
      ['rejected', 'resolver-3', 'Resolution 3']
    ]
  )
})

test('a finding opening sorts before its durable resolution when timestamps are identical', () => {
  const at = '2026-09-01T10:00:00.000Z'
  const timeline = buildTaskReviewTimeline({
    task: { id: 't-same-time', metadata: {} },
    events: [
      {
        id: 1,
        listId: 'l',
        taskId: 't-same-time',
        eventType: 'task_created',
        createdAt: at,
        payload: {}
      },
      {
        id: 2,
        listId: 'l',
        taskId: 't-same-time',
        eventType: 'review_finding_status_updated',
        actorAgentId: 'resolver',
        createdAt: at,
        payload: {
          findingId: 'f-same-time',
          status: { from: 'open', to: 'fixed' },
          finding: { severity: 'high', title: 'Same-time finding', detail: 'Fixed immediately.' }
        }
      }
    ],
    findings: [{
      id: 'f-same-time',
      workspaceId: 'ws',
      taskId: 't-same-time',
      authorAgentId: 'reviewer',
      severity: 'high',
      category: 'bug',
      title: 'Same-time finding',
      detail: 'Opened and fixed in one clock tick.',
      status: 'fixed',
      createdAt: at,
      updatedAt: at
    }],
    qaResults: [],
    history: []
  })

  assert.deepEqual(
    timeline.entries.map((entry) => [entry.kind, entry.finding?.status]),
    [
      ['created', undefined],
      ['finding_opened', 'open'],
      ['finding_resolved', 'fixed']
    ]
  )
})

test('the timeline uses the metadata-history archive for superseded narrative instead of the current row', () => {
  const timeline = buildTaskReviewTimeline({
    task: { id: 't-2', metadata: {} },
    events: [
      { id: 1, listId: 'l', taskId: 't-2', eventType: 'task_created', createdAt: '2026-09-01T09:00:00.000Z', payload: {} },
      { id: 2, listId: 'l', taskId: 't-2', eventType: 'task_updated', createdAt: '2026-09-01T10:00:00.000Z', payload: { status: { from: 'in_progress', to: 'ready_for_review' } } },
      { id: 4, listId: 'l', taskId: 't-2', eventType: 'task_updated', createdAt: '2026-09-01T12:00:00.000Z', payload: { status: { from: 'changes_required', to: 'in_progress' } } },
      { id: 9, listId: 'l', taskId: 'other', eventType: 'task_updated', createdAt: '2026-09-01T12:30:00.000Z', payload: { status: { from: 'ready', to: 'in_progress' } } }
    ],
    findings: [],
    qaResults: [],
    history: [
      { id: 5, eventType: 'task_metadata_history', createdAt: '2026-09-01T12:00:00.000Z', actorAgentId: 'dev', fields: { fixCycle1: 'Replaced the guard.', reviewCycle1: { verdict: 'changes_required' } } }
    ]
  })
  assert.deepEqual(timeline.entries.map((entry) => [entry.round, entry.kind]), [
    [0, 'created'],
    [1, 'handoff'],
    [1, 'rework_started'],
    [1, 'metadata_archived']
  ])
  const archived = timeline.entries.at(-1)
  assert.deepEqual(archived?.archivedKeys, ['fixCycle1', 'reviewCycle1'])
  assert.equal(archived?.detail, 'fixCycle1: Replaced the guard.')
})

test('a finding recorded as accepted keeps that opening state after an edit that does not change status', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      wakeLeadDebounceMs: 5
    })
    const workspaceId = 'ws-review-timeline-accepted'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: 'Accepted opening state', paths: [`/tmp/${workspaceId}`] })
    const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })

    const task = service.createTask({
      listId,
      title: 'Accepted with residual risk',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await tick()

    const pass = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'low',
      category: 'risk',
      title: 'Review pass',
      detail: 'No blocking issues.',
      status: 'accepted',
      blocking: false
    })
    await tick()
    // A wording edit only: the status never changes, so no status transition is recorded and the
    // opening row must still come from the durable creation event rather than from updatedAt.
    service.updateReviewFinding({ id: pass.id, detail: 'No blocking issues; residual risk noted.', actorAgentId: reviewer.id })
    await tick()

    const timeline = await service.getTaskReviewTimelineAsync(workspaceId, task.id)
    const opening = timeline?.entries.find((entry) => entry.finding?.id === pass.id)
    assert.equal(opening?.finding?.status, 'accepted')
    assert.equal(opening?.finding?.resolution, 'accepted_residual_risk')
    assert.match(opening?.title || '', /accepted as residual risk/)
    assert.equal(timeline?.entries.filter((entry) => entry.kind === 'finding_resolved').length, 0)
  } finally {
    await db.close()
  }
})

test('a finding resolved before status events existed still shows its outcome, marked approximate', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      wakeLeadDebounceMs: 5
    })
    const workspaceId = 'ws-review-timeline-legacy'
    const listId = `work::workspace-${workspaceId}`
    service.upsertWorkspace({ id: workspaceId, title: 'Legacy resolution', paths: [`/tmp/${workspaceId}`] })
    const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })

    const task = service.createTask({
      listId,
      title: 'Resolved before events existed',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await tick()
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()

    const blocker = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Guard is missing',
      detail: 'The guard never runs.',
      status: 'open',
      blocking: true
    })
    await tick()

    // Pre-branch data: the row was moved to fixed without any status event, and the creation
    // event is removed so the finding looks exactly like one written before this feature existed.
    const sqlite = db.getAdapter().requireSqlite()
    sqlite.prepare("DELETE FROM task_events WHERE event_type IN ('review_finding_opened', 'review_finding_status_updated')").run()
    sqlite.prepare('UPDATE review_findings SET status = ?, updated_at = ? WHERE id = ?')
      .run('fixed', new Date(Date.now() + 1000).toISOString(), blocker.id)

    const timeline = await service.getTaskReviewTimelineAsync(workspaceId, task.id)
    const rows = timeline?.entries.filter((entry) => entry.finding?.id === blocker.id) ?? []
    assert.equal(rows.length, 2, 'the finding contributes an opening row and a resolution row')
    assert.equal(rows[0].kind, 'finding_opened')
    assert.equal(rows[0].finding?.resolution, 'open')
    const resolved = rows[1]
    assert.equal(resolved.kind, 'finding_resolved')
    assert.equal(resolved.finding?.resolution, 'fixed')
    assert.match(resolved.title, /Finding fixed: Guard is missing/)
    assert.equal(resolved.approximateAt, true, 'the timestamp is the last update, not the resolution time')
    assert.match(resolved.detail || '', /last update/)
  } finally {
    await db.close()
  }
})

test('a Git QA pass shows as tested and the lead close as the integration result (f83b1e7b)', () => {
  const transition = (id: number, from: string, to: string, actorAgentId: string) => ({
    id,
    taskId: 't-tested',
    eventType: 'task_updated',
    actorAgentId,
    createdAt: `2026-10-04T12:0${id}:00.000Z`,
    payload: { status: { from, to } }
  })
  const timeline = buildTaskReviewTimeline({
    task: { id: 't-tested', metadata: {} },
    events: [transition(1, 'ready_for_qa', 'qa_in_progress', 'qa-1'), transition(2, 'qa_in_progress', 'tested', 'qa-1'), transition(3, 'tested', 'done', 'lead-1')] as any,
    findings: [],
    qaResults: [],
    history: []
  })
  assert.deepEqual(timeline.entries.map((entry) => entry.title).slice(-2), ['QA passed, tested: awaiting integration', 'Integrated and closed by the lead'])
  assert.equal(timeline.entries.at(-2)?.kind, 'qa_verdict')
})
