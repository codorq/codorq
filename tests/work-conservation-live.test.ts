import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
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

async function newService() {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    // The lead wake is debounced and fire-and-forget, so a test entering through the
    // production tick has to let it flush or it observes the tick before its effect.
    wakeLeadDebounceMs: 5,
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  return { db, service, calls }
}

const flushLeadWakeDebounce = () => new Promise((resolve) => setTimeout(resolve, 50))

// See the note in scheduler-wake-settings.test.ts: TZ-less SQLite datetime() strings are read by
// Date.parse as LOCAL time, so a backdate written that way is inflated by the UTC offset and the
// fixture silently exercises the "lead looks busy" path instead.
function backdatedIso(ms = 180_000): string {
  return new Date(Date.now() - ms).toISOString()
}

function backdateLeadIdle(db: any, leadId: string) {
  for (const table of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`)
      .run(backdatedIso(), backdatedIso(), leadId)
  }
  db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?')
    .run(backdatedIso(), leadId)
}

async function seedLead(service: MemoryService, db: any, wsId: string, paneIndex: number) {
  const lead = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['lead'],
    sessionId: `sess-lead-${wsId}`
  })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: `sess-lead-${wsId}` })
  await service.setWorkspaceLeadAsync({
    workspaceId: wsId,
    agentId: lead.id,
    actorAgentId: lead.id,
    trigger: 'manual',
    leadState: 'locked'
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: lead.id,
    sessionId: `sess-lead-${wsId}`,
    tmuxSessionName: `tns-codorq-${wsId}`,
    tmuxWindowIndex: 0,
    tmuxPaneIndex: paneIndex
  })
  backdateLeadIdle(db, lead.id)
  return lead
}

/**
 * AC8: the observed fleet shape, end to end.
 *
 * Unfinished work exists, nothing is busy, and every reviewer has expired. Before
 * this task the runtime had no opinion about that state: `ready_for_review` with no
 * live reviewer produced a stage stall, but plain `ready` produced nothing at all,
 * and the workspace sat silent until the operator typed `c`. The assertions below
 * are about the runtime reaching the conclusion on its own, and then stopping once a
 * reviewer genuinely returns and claims.
 */
test('unfinished work with all reviewers expired wakes the lead without an operator c, and stops once a reviewer claims', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wc-live-expired-reviewers'
    service.upsertWorkspace({ id: wsId, title: 'Work conservation live', paths: ['/tmp/ws-wc-live-expired-reviewers'] })
    const lead = await seedLead(service, db, wsId, 3)

    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: 'sess-rev-live',
      metadata: { nonTerminal: true }
    })

    const reviewTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Handoff waiting on a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(reviewTask.id)

    const devTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Plain ready backlog nobody can pull',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Healthy baseline: while the reviewer is alive, the review task is not a stall.
    // Without this the later assertion could pass in a fixture that stalls no matter what.
    const healthy = await service.workspaceIdleReport(wsId)
    assert.equal(
      healthy.workConservation?.stalledTasks.some((entry) => entry.taskId === reviewTask.id),
      false,
      'a live reviewer means the review task is not yet a work-conservation stall'
    )

    // The whole reviewer population expires.
    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(reviewer.id)

    const stalled = await service.workspaceIdleReport(wsId)
    assert.equal(stalled.workConservation?.stalled, true)
    assert.deepEqual(
      [...(stalled.workConservation?.taskIds ?? [])].sort(),
      [devTask.id, reviewTask.id].sort(),
      'both the handoff and the plain ready backlog are reported'
    )
    const causes = stalled.workConservation?.stalledTasks ?? []
    assert.equal(causes.every((entry) => entry.cause === 'no_eligible_actor'), true)
    assert.equal(causes.some((entry) => entry.role === 'reviewer'), true)
    assert.equal(causes.some((entry) => entry.role === 'dev'), true)
    assert.equal(stalled.leadAction?.stalled, true, 'and it reaches the lead-action surface the wake gate reads')

    // A reviewer re-registers AND claims. Only the claim is genuine progress.
    const revived = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: 'sess-rev-live-2',
      metadata: { nonTerminal: true, warmStartFrom: reviewer.id }
    })
    service.updateTask({
      id: reviewTask.id,
      status: 'review_in_progress',
      actorAgentId: revived.id,
      metadata: { assignedAgentId: revived.id }
    })

    const afterClaim = await service.workspaceIdleReport(wsId)
    assert.equal(
      afterClaim.workConservation?.stalledTasks.some((entry) => entry.taskId === reviewTask.id),
      false,
      'a claimed, in-flight review is progress and must stop being reported'
    )

    assert.ok(lead.id, 'lead fixture created')
  } finally {
    await db.close()
  }
})

/**
 * Finding 2fad712a. The first cut of this watchdog wired the merged predicate into
 * flushLeadWakeAsync and workspace_idle_report but NOT into the periodic idle tick,
 * which called detectLeadActionStall directly. So on real scheduler cycles nothing
 * fired, and the original AC8 test passed anyway because it only called
 * workspaceIdleReport. This one enters through the production tick and asserts the
 * lead actually gets woken, which is the behaviour the task is about.
 */
test('the periodic idle tick itself escalates ready backlog with no worker, and stops after a claim', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wc-idle-tick'
    service.upsertWorkspace({ id: wsId, title: 'Work conservation idle tick', paths: ['/tmp/ws-wc-idle-tick'] })
    const lead = await seedLead(service, db, wsId, 7)
    const key = `${wsId}::${lead.id}`

    const readyTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready backlog with no live worker',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Asserting on the REASON TEXT, not merely on "a lead wake happened". A wake can be
    // queued by unrelated paths in the same tick, so counting wakes does not prove the
    // watchdog ran - and a test that cannot fail without the fix is the exact trap that
    // let finding 2fad712a through the first time. Only the merged predicate can put a
    // "work conservation" reason into the tick's wake.
    const workConservationWakes = () =>
      service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)
        .filter((row: any) =>
          row.metadata?.agentId === lead.id &&
          typeof row.message === 'string' &&
          row.message.includes('work conservation')
        )

    assert.equal(workConservationWakes().length, 0, 'baseline: nothing yet')
    backdateLeadIdle(db, lead.id)
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    await (service as any).runIdleWakeTick()
    await flushLeadWakeDebounce()

    const woken = workConservationWakes()
    assert.ok(
      woken.length > 0,
      'the production tick must raise the work-conservation cause for ready work with no live worker, without an operator c'
    )
    assert.ok(
      woken.some((row: any) => row.message.includes('no live dev')),
      'and name the missing capacity'
    )

    // A dev registers and claims. The tick must stop escalating.
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-dev-tick',
      metadata: { nonTerminal: true }
    })
    service.updateTask({
      id: readyTask.id,
      status: 'in_progress',
      actorAgentId: dev.id,
      metadata: { assignedAgentId: dev.id }
    })

    const report = await service.workspaceIdleReport(wsId)
    assert.equal(
      report.workConservation?.stalledTasks.some((entry) => entry.taskId === readyTask.id),
      false,
      'a claimed task is progress and stops being reported'
    )
  } finally {
    await db.close()
  }
})

/**
 * Finding 1c2d9e2a. The stall fingerprint hashed grouped reason strings, which carry
 * cause/status/role/count but no identity. Resolve stalled task A, introduce task B
 * with the same shape, and the fingerprint is unchanged - so B is suppressed as
 * "already notified about A" and never reaches the lead with its own id. The earlier
 * test only ADDED a task, changing the count, so it could not see this.
 */
test('a replacement stalled task with an identical cause shape is not suppressed as the previous one', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wc-replacement'
    service.upsertWorkspace({ id: wsId, title: 'Work conservation replacement', paths: ['/tmp/ws-wc-replacement'] })
    const lead = await seedLead(service, db, wsId, 9)
    const key = `${wsId}::${lead.id}`

    const taskA = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stalled task A',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const fingerprintNow = async () => {
      const stall = await (service as any).detectLeadActionStallAsync(wsId)
      return (service as any).computeLeadWakeTasksFingerprint(wsId, lead.id, false, stall)
    }

    const withA = await fingerprintNow()

    // A is resolved and B appears. Same cause, same status, same role, same count -
    // so the grouped reasons are byte-identical.
    db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(taskA.id)
    const taskB = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stalled task B',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const withB = await fingerprintNow()
    assert.notEqual(withA, withB, 'a different stalled task must produce a different fingerprint')
    assert.equal(withA.includes(taskA.id), true)
    assert.equal(withB.includes(taskB.id), true)
    assert.equal(withB.includes(taskA.id), false, 'the resolved task drops out')

    // Guard the property the fingerprint was narrowed for in the first place: churn on a
    // task that is NOT part of the stall must still not change it.
    const unrelated = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Unrelated, parked outside every stall status',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(unrelated.id)
    const withUnrelatedChurn = await fingerprintNow()
    assert.equal(withUnrelatedChurn, withB, 'churn outside the stall must not reset the streak')
    assert.ok(key)
  } finally {
    await db.close()
  }
})

/**
 * Finding 26aae3c4 and the test plan's restart-safety line. Grace windows and the
 * once-per-cause operator escalation used to live in process-local Maps/Sets, so a
 * runtime restart handed an already-refused worker a fresh 90s of benefit of the
 * doubt and could notify the operator a second time about the same condition. Both
 * are now derived from durable channel rows; this constructs a SECOND MemoryService
 * over the same database, which is what a restart looks like from the data's side.
 */
test('a restarted runtime does not forget grace windows or re-notify an already-escalated cause', async () => {
  const db = await createTestMemoryDb()
  try {
    const wsId = 'ws-wc-restart'
    const build = () => new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      wakeLeadDebounceMs: 5,
      tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
    })

    const first = build()
    first.upsertWorkspace({ id: wsId, title: 'Work conservation restart', paths: ['/tmp/ws-wc-restart'] })
    const lead = await seedLead(first, db, wsId, 11)
    const key = `${wsId}::${lead.id}`

    const dev = await first.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-dev-restart',
      metadata: { nonTerminal: true }
    })
    const readyTask = first.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Dispatched but never claimed',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // A dispatch attempt is recorded durably, well outside any grace window.
    const devAgent = await first.getAgentInstanceByIdAsync(dev.id)
    await (first as any).recordSchedulerWakeAsync({
      workspaceId: wsId,
      kind: 'skipped',
      title: readyTask.title,
      agent: devAgent,
      reason: 'dead pane; wake refused',
      taskId: readyTask.id
    })
    db.raw().prepare(
      'UPDATE messages SET timestamp = ? WHERE session_id = ?'
    ).run(new Date(Date.now() - 10 * 60_000).toISOString(), `workspace/${wsId}/scheduler`)
    // The task must have entered its stage BEFORE that attempt, or the attempt is
    // correctly excluded as belonging to an earlier run (finding d8f4ca81).
    db.raw().prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 20 * 60_000).toISOString(), readyTask.id)

    // Restart: a brand-new service instance, no in-process state at all.
    const restarted = build()
    const report = await restarted.workspaceIdleReport(wsId)
    const entry = report.workConservation?.stalledTasks.find((row) => row.taskId === readyTask.id)
    assert.ok(entry, 'the restarted runtime must still see the matured stall, not restart its grace window')
    assert.equal(entry?.cause, 'dispatch_not_converted')
    assert.equal(entry?.lastDispatch?.outcome, 'skipped', 'and report the durable per-task dispatch outcome')
    assert.equal(entry?.lastDispatch?.reason?.includes('dead pane'), true)

    // An operator escalation recorded before the restart must not repeat after it.
    const causeBefore = JSON.stringify([...(report.workConservation?.reasons ?? [])].sort())
    assert.equal(await (restarted as any).hasDurableWorkConservationEscalationAsync(wsId, causeBefore), false)
    await (restarted as any).ensureControlTopicAsync(`workspace/${wsId}/human`, wsId)
    await (restarted as any).addMessageAsync({
      sessionId: `workspace/${wsId}/human`,
      role: 'system',
      content: 'OPERATOR ATTENTION: seeded',
      metadata: { type: 'instruction', kind: 'work_conservation_operator_escalation', escalationCause: causeBefore }
    })

    const afterRestart = build()
    assert.equal(
      await (afterRestart as any).hasDurableWorkConservationEscalationAsync(wsId, causeBefore),
      true,
      'a fresh process must still know the operator was already told about this cause'
    )
    assert.ok(key)
  } finally {
    await db.close()
  }
})

/**
 * Finding 26aae3c4, reopened. The earlier restart test seeded a COMPLETED escalation,
 * which only proved the duplicate-suppression half. The pre-escalation streak was
 * still a process-local Map, so a restart after cycle 1 or 2 reset it to zero and the
 * third-cycle escalation could be postponed indefinitely by repeated restarts. This
 * accumulates partial cycles, restarts between each, and asserts the cause still
 * escalates exactly once.
 */
test('accumulated pre-escalation cycles survive restarts and still escalate exactly once', async () => {
  const db = await createTestMemoryDb()
  try {
    const wsId = 'ws-wc-streak-restart'
    const build = () => new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      wakeLeadDebounceMs: 5,
      tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
    })

    const seed = build()
    seed.upsertWorkspace({ id: wsId, title: 'Streak restart', paths: ['/tmp/ws-wc-streak-restart'] })
    const lead = await seedLead(seed, db, wsId, 13)
    const key = `${wsId}::${lead.id}`
    seed.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready work with no live dev',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const escalations = (svc: MemoryService) =>
      svc.listChannelHistory(`workspace/${wsId}/human`, 200)
        .filter((row: any) => row.metadata?.kind === 'work_conservation_operator_escalation')

    // Every cycle runs on a FRESH service instance: maximum hostility to any state
    // that only lives in process memory.
    let service = seed
    for (let cycle = 0; cycle < 10; cycle += 1) {
      service = build()
      backdateLeadIdle(db, lead.id)
      ;(service as any).lastLeadWakeTimes.set(key, 0)
      await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    }

    const after = escalations(build())
    assert.equal(after.length, 1, 'restarting between every cycle must neither lose the streak nor double-notify')
    assert.equal(after[0].metadata?.requiredActor, 'operator')
  } finally {
    await db.close()
  }
})

/**
 * AC5: three unchanged lead cycles escalate to the operator, exactly once per cause
 * window. The "exactly once" half is the point — an alert that repeats every three
 * cycles for a condition the operator has already read is how the surface stops being
 * worth reading.
 */
test('an unchanged work-conservation cause escalates to the operator exactly once, and re-arms when the cause changes', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wc-operator-escalation'
    service.upsertWorkspace({ id: wsId, title: 'Work conservation escalation', paths: ['/tmp/ws-wc-operator-escalation'] })
    const lead = await seedLead(service, db, wsId, 4)
    const key = `${wsId}::${lead.id}`

    const first = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Ready work with no live dev',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const readOperatorEscalations = () =>
      service.listChannelHistory(`workspace/${wsId}/human`, 50)
        .filter((row: any) => row.metadata?.kind === 'work_conservation_operator_escalation')

    for (let cycle = 0; cycle < 5; cycle += 1) {
      backdateLeadIdle(db, lead.id)
      ;(service as any).lastLeadWakeTimes.set(key, 0)
      await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    }

    const escalations = readOperatorEscalations()
    assert.equal(escalations.length, 1, 'five unchanged cycles produce exactly one operator escalation')
    assert.equal(escalations[0].metadata?.requiredActor, 'operator')
    assert.deepEqual(escalations[0].metadata?.taskIds, [first.id], 'carrying the concrete task id')
    assert.equal(escalations[0].message.includes('OPERATOR ATTENTION'), true)

    // A genuine cause change re-arms the window.
    const second = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'A second ready task with no live dev',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    // More cycles than the bare threshold on purpose. Each escalation posts to the
    // `human` topic, which is one of the topics folded into the lead-wake fingerprint,
    // so the cycle immediately after an escalation reads as "changed" and is spent on
    // an injection rather than on the suppressed streak. The threshold is 3 suppressed
    // cycles, not 3 calls.
    for (let cycle = 0; cycle < 12; cycle += 1) {
      backdateLeadIdle(db, lead.id)
      ;(service as any).lastLeadWakeTimes.set(key, 0)
      await (service as any).flushLeadWakeAsync(wsId, ['Test event'])
    }

    const afterChange = readOperatorEscalations()
    assert.equal(afterChange.length, 2, 'a changed cause earns a new notification')
    // listChannelHistory returns newest first.
    assert.deepEqual(
      [...(afterChange[0].metadata?.taskIds as string[])].sort(),
      [first.id, second.id].sort(),
      'and the new payload reflects the changed cause'
    )
    assert.ok(second.id, 'second fixture task created')
  } finally {
    await db.close()
  }
})

/**
 * Task 729b6e09: release execution policy (task 4081bcaa) landed on main after the watchdog was
 * written. A member of a release in `planning_only` is not dispatchable to anyone, so ready work
 * there with no live worker is correctly parked, not silent: counting it would wake the lead, and
 * after three cycles the operator, about work the roadmap has deliberately not opened.
 */
test('ready work in a release that is not open for execution is not a work-conservation stall', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wc-release-policy'
    service.upsertWorkspace({ id: wsId, title: 'Work conservation release policy', paths: ['/tmp/ws-wc-release-policy'] })
    await seedLead(service, db, wsId, 5)

    const createReady = (title: string) => service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title,
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const parked = await createReady('Planned work the release has not opened')
    const unreleased = await createReady('Ready work outside every release')
    const release = await service.createReleaseAsync({ workspaceId: wsId, name: 'Later', executionMode: 'planning_only' })
    await service.moveTasksToReleaseAsync({
      workspaceId: wsId,
      targetReleaseId: release.id,
      items: [{ taskId: parked.id, expectedUpdatedAt: parked.updatedAt }]
    })

    const report = await service.workspaceIdleReport(wsId)
    // Control: the same shape outside the release is a stall, so the exclusion below is the policy
    // and not a fixture that never stalls.
    assert.deepEqual(report.workConservation?.taskIds, [unreleased.id])
    assert.equal(report.workConservation?.pendingDispatchTaskIds.includes(parked.id), false)

    await service.updateReleaseAsync({ releaseId: release.id, expectedRevision: release.revision, executionMode: 'open' })
    const opened = await service.workspaceIdleReport(wsId)
    assert.deepEqual(
      [...(opened.workConservation?.taskIds ?? [])].sort(),
      [parked.id, unreleased.id].sort(),
      'once the release opens, its unpulled ready work counts like any other'
    )
  } finally {
    await db.close()
  }
})
