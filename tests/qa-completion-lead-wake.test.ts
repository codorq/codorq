process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

async function newService(options: { tmuxRunner?: TmuxRunner } = {}) {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeLeadDebounceMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      if (options.tmuxRunner) return options.tmuxRunner(args)
      calls.push([...args]); return { status: 0, stdout: '', stderr: '' }
    }
  })
  providers.set(service, provider)
  return { db, service, calls }
}

// An active lead (bound MCP work) so flushLeadWakeAsync records an attention
// wake rather than injecting into the pane; either outcome is a lead wake, and
// attention keeps the assertion independent of pane-injection timing.
async function registerActiveLead(service: MemoryService, wsId: string) {
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
  providers.get(service)?.declare({ id: '%900001', session: 'tns-codorq-qacl-lead', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-qacl-lead', primaryWindowIndex: 0, primaryPaneId: '%900001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-qacl-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  await service.touchLivenessAsync('sess-lead', undefined, true)
  return lead
}

// Models the agent (e.g. the QA agent) that just finished and is now idle; its
// presence is what makes an empty executable backlog an actionable lead stall.
async function registerIdleDev(service: MemoryService, wsId: string, suffix = '', roles: Array<'dev' | 'reviewer' | 'qa'> = ['dev', 'reviewer', 'qa']) {
  const sessionId = `sess-idle-dev${suffix}`
  const sessionName = `tns-codorq-qacl-dev${suffix}`
  const paneId = suffix ? `%90000${suffix.replace(/\D/g, '') || '3'}` : '%900002'
  const paneIndex = suffix ? 3 : 2
  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles, sessionId })
  providers.get(service)?.declare({ id: paneId, session: sessionName, window: 0, index: paneIndex, family: 'codex' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId, tmuxSessionName: sessionName, primaryWindowIndex: 0, primaryPaneId: paneId })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: dev.id, sessionId, tmuxSessionName: sessionName, tmuxWindowIndex: 0, tmuxPaneIndex: paneIndex })
  return dev
}

const schedulerRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)

const leadWakeRows = (service: MemoryService, wsId: string) =>
  schedulerRows(service, wsId).filter((row) =>
    typeof row.message === 'string' &&
    (row.message.includes('Scheduler wake attention') || row.message.includes('Scheduler wake sent'))
  )

function createTask(service: MemoryService, db: any, wsId: string, title: string, status: string, extraMeta: Record<string, unknown> = {}) {
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title,
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...extraMeta }
  })
  if (status !== 'ready') {
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id)
    return (service as any).getTaskById(task.id)
  }
  return task
}

test('QA completion with an empty executable backlog wakes the lead (client workspace case)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-empty'
    service.upsertWorkspace({ id: wsId, title: 'QA completion lead wake', paths: ['/tmp/ws-qacl-empty'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createTask(service, db, wsId, 'Phase 1.2 QA task', 'done')
    ;(service as any).invalidateCaches(wsId)

    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    const rows = leadWakeRows(service, wsId)
    assert.ok(rows.length >= 1, 'the lead is woken when a QA completion empties the executable backlog')
    assert.ok(
      rows.some((row) => (row.message as string).includes('Phase 1.2 QA task') && (row.message as string).includes('no executable work remains')),
      'lead wake is title-first and names the completed task plus why action is needed'
    )
  } finally {
    await db.close()
  }
})

test('an active worker handoff triggers lead attention immediately when the next role is unavailable', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-worker-handoff-idle'
    service.upsertWorkspace({ id: wsId, title: 'Worker handoff idle', paths: ['/tmp/ws-qacl-worker-handoff-idle'] })
    await registerActiveLead(service, wsId)
    const implementer = await registerIdleDev(service, wsId, '-implementer', ['dev'])
    await service.touchLivenessAsync(implementer.sessionId!, undefined, true)
    const task = createTask(service, db, wsId, 'Implementation handoff', 'ready')
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
    await tick(500)
    assert.ok(leadWakeRows(service, wsId).some(row =>
      typeof row.message === 'string' &&
      row.message.includes('Non-lead task progress stopped after "Implementation handoff"') &&
      row.message.includes('no live reviewer')
    ), 'the lead is notified on the active-to-handoff transition instead of waiting for routine supervision')
  } finally {
    await db.close()
  }
})

test('empty-backlog lead wake also fires on a qa_failed transition with a stage-aware message', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-qafail'
    service.upsertWorkspace({ id: wsId, title: 'QA fail lead wake', paths: ['/tmp/ws-qacl-qafail'] })
    await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const task = createTask(service, db, wsId, 'Rework trigger task', 'done')
    ;(service as any).invalidateCaches(wsId)

    // AC2: qa_failed (not only QA-done) can trigger empty-executable-backlog lead attention.
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, task, 'qa_failed')
    await tick()

    const rows = leadWakeRows(service, wsId)
    assert.ok(
      rows.some((row) =>
        (row.message as string).includes('moved to qa_failed') &&
        (row.message as string).includes('no executable work remains')
      ),
      'a qa_failed transition triggers empty-backlog lead attention with a stage-aware message'
    )
  } finally {
    await db.close()
  }
})

test('empty-backlog lead wake supports a custom label for watchdog-unassign attention', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-unassign'
    service.upsertWorkspace({ id: wsId, title: 'Watchdog unassign lead wake', paths: ['/tmp/ws-qacl-unassign'] })
    await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const task = createTask(service, db, wsId, 'Unassigned rework task', 'done')
    ;(service as any).invalidateCaches(wsId)

    // watchdog-unassign path passes a custom label (transitionTo omitted).
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, task, undefined, `"${task.title}" was unassigned after retry exhaustion`)
    await tick()

    const rows = leadWakeRows(service, wsId)
    assert.ok(
      rows.some((row) =>
        (row.message as string).includes('was unassigned after retry exhaustion') &&
        (row.message as string).includes('no executable work remains')
      ),
      'watchdog-unassign path raises empty-backlog lead attention with a custom label'
    )
  } finally {
    await db.close()
  }
})

test('ready_backlog_available checkpoint outcome is gated when no executable non-lead work exists (AC1)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-gate'
    service.upsertWorkspace({ id: wsId, title: 'Checkpoint gate', paths: ['/tmp/ws-qacl-gate'] })
    const listId = `work::workspace-${wsId}`
    const checkpoint = service.createTask({
      listId,
      title: 'Replenish ready work: lead backlog checkpoint',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, kind: 'ready_backlog_checkpoint', requiredRoles: ['lead'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // No executable non-lead ready work exists -> the ready_backlog_available claim is gated.
    await service.updateTaskAsync({
      id: checkpoint.id,
      actorAgent: 'human',
      metadata: { checkpointAction: { by: 'cx-lead', outcome: 'ready_backlog_available', notes: 'claims satisfied' } }
    })
    const gated = await (service as any).getTaskByIdAsync(checkpoint.id)
    assert.equal(gated.metadata.checkpointAction.outcome, 'ready_backlog_still_depleted', 'gate rewrites the false available outcome')
    assert.equal(gated.metadata.checkpointAction.gatedFrom, 'ready_backlog_available')

    // Add an executable non-lead ready task -> the same outcome is now honored.
    service.createTask({
      listId,
      title: 'Executable dev task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], executionReady: true, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({
      id: checkpoint.id,
      actorAgent: 'human',
      metadata: { checkpointAction: { by: 'cx-lead', outcome: 'ready_backlog_available', notes: 'now truly available' } }
    })
    const honored = await (service as any).getTaskByIdAsync(checkpoint.id)
    assert.equal(honored.metadata.checkpointAction.outcome, 'ready_backlog_available', 'gate is a no-op when executable non-lead work exists')
  } finally {
    await db.close()
  }
})

test('QA completion does not wake the lead when executable role-ready work remains', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-haswork'
    service.upsertWorkspace({ id: wsId, title: 'QA completion has work', paths: ['/tmp/ws-qacl-haswork'] })
    await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createTask(service, db, wsId, 'Completed QA task', 'done')
    createTask(service, db, wsId, 'Next ready dev task', 'ready')
    ;(service as any).invalidateCaches(wsId)

    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    assert.equal(
      leadWakeRows(service, wsId).filter((row) => (row.message as string).includes('no executable work remains')).length,
      0,
      'no redundant lead wake while executable role-ready work exists'
    )
  } finally {
    await db.close()
  }
})

test('QA completion does not wake the lead while other work is still in progress', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-active'
    service.upsertWorkspace({ id: wsId, title: 'QA completion active work', paths: ['/tmp/ws-qacl-active'] })
    await registerActiveLead(service, wsId)
    const worker = await registerIdleDev(service, wsId)
    const done = createTask(service, db, wsId, 'Completed QA task', 'done')
    const running = createTask(service, db, wsId, 'Still running task', 'ready')
    await service.updateTaskAsync({ id: running.id, status: 'in_progress', actorAgentId: worker.id })
    await service.recordTaskActivityHeartbeatAsync({ workspaceId: wsId, taskId: running.id, actorAgentId: worker.id, phase: 'implementing' })
    ;(service as any).invalidateCaches(wsId)

    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()

    assert.equal(
      leadWakeRows(service, wsId).filter((row) => (row.message as string).includes('no executable work remains')).length,
      0,
      'in-flight work means no delivery-complete lead wake'
    )
  } finally {
    await db.close()
  }
})

test('last useful worker activity wakes for unfinished lead coordination, ignoring lead and stale worker rows', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-qacl-fleet-idle'
    service.upsertWorkspace({ id: wsId, title: 'Fleet idle lead attention', paths: ['/tmp/ws-qacl-fleet-idle'] })
    const lead = await registerActiveLead(service, wsId)
    const worker = await registerIdleDev(service, wsId)
    await service.touchLivenessAsync(worker.sessionId!, undefined, true)

    const coordination = createTask(service, db, wsId, 'Open delivery coordination', 'ready', { assignedAgentId: lead.id, requiredRoles: ['lead'] })
    await service.updateTaskAsync({ id: coordination.id, status: 'in_progress', actorAgentId: lead.id })
    const stale = createTask(service, db, wsId, 'Expired worker execution row', 'ready')
    await service.updateTaskAsync({ id: stale.id, status: 'in_progress', actorAgentId: worker.id })
    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(worker.id)
    const available = await registerIdleDev(service, wsId, '-available')
    await service.touchLivenessAsync(available.sessionId!, undefined, true)
    const done = createTask(service, db, wsId, 'Last completed worker slice', 'done')
    ;(service as any).invalidateCaches(wsId)

    // The production QA-completion path queues this milestone before the idle-state
    // check. It remains the durable retry key if the lead is still working.
    ;(service as any).maybeWakeLeadForEventAsync(wsId, 'QA pass: integrate the completed worker slice', done.id, `${done.id}:done`)
    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick(30)

    const rows = leadWakeRows(service, wsId)
    assert.ok(rows.some(row =>
      typeof row.message === 'string' &&
      /route or release the next work item/i.test(row.message) &&
      /idle|depleted|stopped/i.test(row.message)
    ), 'lead attention explains that useful non-lead progress stopped and names the routing or release action')
    assert.equal(calls.some(args => args.includes('send-keys')), false, 'the actively working lead is not interrupted')
  } finally {
    await db.close()
  }
})

test('active-to-human-wait transition does not create urgent fleet-idle attention', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-transition-human-wait'
    service.upsertWorkspace({ id: wsId, title: 'Human wait transition', paths: ['/tmp/ws-qacl-transition-human-wait'] })
    const lead = await registerActiveLead(service, wsId)
    const worker = await registerIdleDev(service, wsId)
    await service.touchLivenessAsync(worker.sessionId!, undefined, true)

    const coordination = createTask(service, db, wsId, 'Open lead coordination', 'ready', { assignedAgentId: lead.id, requiredRoles: ['lead'] })
    await service.updateTaskAsync({ id: coordination.id, status: 'in_progress', actorAgentId: lead.id })
    const task = createTask(service, db, wsId, 'Operator-gated worker task', 'ready', { assignedAgentId: worker.id })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: worker.id })

    const urgentMessages: string[] = []
    const serviceInternals = service as any
    const maybeWakeLeadForEventAsync = serviceInternals.maybeWakeLeadForEventAsync.bind(service)
    serviceInternals.maybeWakeLeadForEventAsync = (...args: unknown[]) => {
      if (args[4] === true) urgentMessages.push(String(args[1]))
      return maybeWakeLeadForEventAsync(...args)
    }

    await service.updateTaskAsync({
      id: task.id,
      status: 'blocked',
      actorAgentId: worker.id,
      metadata: { activityState: 'waiting_for_human', requiredActor: 'operator', blockedReason: 'awaiting_operator' }
    })
    await tick(100)

    assert.equal(urgentMessages.some(message => /Non-lead task progress stopped|no executable work remains/.test(message)), false,
      'the worker run ending on an operator gate must not emit a fleet-idle prompt because a lead task is open')
  } finally {
    await db.close()
  }
})

test('stale active worker with failed capture or no binding remains uncertain', async () => {
  const { db, service } = await newService({
    tmuxRunner: args => args[0] === 'capture-pane'
      ? { status: 1, stdout: '', stderr: 'capture unavailable' }
      : { status: 0, stdout: '', stderr: '' }
  })
  try {
    const wsId = 'ws-qacl-uncertain-capture'
    service.upsertWorkspace({ id: wsId, title: 'Uncertain pane capture', paths: ['/tmp/ws-qacl-uncertain-capture'] })
    const lead = await registerActiveLead(service, wsId)
    const worker = await registerIdleDev(service, wsId)
    await service.touchLivenessAsync(worker.sessionId!, undefined, true)
    const active = createTask(service, db, wsId, 'Stale worker execution', 'ready', { assignedAgentId: worker.id })
    await service.updateTaskAsync({ id: active.id, status: 'in_progress', actorAgentId: worker.id })
    const staleAt = new Date(Date.now() - 5 * 60_000).toISOString()
    db.raw().prepare(`UPDATE tasks SET metadata_json = json_set(metadata_json, '$.execution.lastActivityAt', ?, '$.execution.lastTransition.at', ?) WHERE id = ?`)
      .run(staleAt, staleAt, active.id)
    const handoff = createTask(service, db, wsId, 'Unstaffed review handoff', 'ready', { requiredRoles: ['reviewer'] })
    db.raw().prepare("UPDATE tasks SET status = 'ready_for_review' WHERE id = ?").run(handoff.id)
    ;(service as any).invalidateCaches(wsId)
    const graph = await service.getTaskGraphAsync(`work::workspace-${wsId}`)
    const knownDispatch = { dispatchable: [worker], diagnostics: [] }

    const captureUnknown = await (service as any).hasRecentOrUncertainNonLeadTaskActivityAsync(
      wsId, graph.tasks, lead.id, knownDispatch
    )
    assert.equal(captureUnknown, true, 'a failed capture is uncertainty, not readable idle evidence')

    const originalGetTerminalBinding = (service as any).getTerminalBinding.bind(service)
    ;(service as any).getTerminalBinding = async () => null
    const bindingUnknown = await (service as any).hasRecentOrUncertainNonLeadTaskActivityAsync(
      wsId, graph.tasks, lead.id, knownDispatch
    )
    ;(service as any).getTerminalBinding = originalGetTerminalBinding
    assert.equal(bindingUnknown, true, 'a missing binding cannot prove that the active worker turn stopped')
  } finally {
    await db.close()
  }
})

test('an intentional family hold does not become a fleet-idle lead wake', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-family-hold'
    service.upsertWorkspace({ id: wsId, title: 'Family hold idle guard', paths: ['/tmp/ws-qacl-family-hold'] })
    await registerActiveLead(service, wsId)
    const worker = await registerIdleDev(service, wsId)
    const running = createTask(service, db, wsId, 'Held worker task', 'ready')
    await service.updateTaskAsync({ id: running.id, status: 'in_progress', actorAgentId: worker.id })
    const staleAt = new Date(Date.now() - 5 * 60_000).toISOString()
    db.raw().prepare(`
      UPDATE tasks
      SET metadata_json = json_set(metadata_json,
        '$.execution.lastTransition.at', ?,
        '$.execution.lastActivityAt', ?,
        '$.execution.firstWorkEvidenceAt', ?)
      WHERE id = ?
    `).run(staleAt, staleAt, staleAt, running.id)
    service.upsertWorkspace({ id: wsId, title: 'Family hold idle guard', paths: ['/tmp/ws-qacl-family-hold'], metadata: {
      familyPauses: { codex: { paused: true, reason: 'operator maintenance window' } }
    } })
    const done = createTask(service, db, wsId, 'Last completed worker slice', 'done')
    ;(service as any).invalidateCaches(wsId)

    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick(30)

    assert.equal(leadWakeRows(service, wsId).length, 0, 'a deliberate family hold is not classified as an idle fleet')
  } finally {
    await db.close()
  }
})

test('missing current worker presence remains uncertain instead of proving fleet idle', async () => {
  const { db, service } = await newService()
  try {
    const staleAt = new Date(Date.now() - 5 * 60_000).toISOString()
    const task = {
      id: 'uncertain-worker-task',
      status: 'in_progress',
      blockedBy: [],
      metadata: {
        assignedAgentId: 'worker-with-unverified-presence',
        execution: {
          lastTransition: { at: staleAt, to: 'in_progress', actorAgentId: 'worker-with-unverified-presence' },
          lastActivityAt: staleAt,
          firstWorkEvidenceAt: staleAt,
          lastActivityActorAgentId: 'worker-with-unverified-presence'
        }
      }
    }
    ;(service as any).getDispatchableAgentsAsync = async () => ({
      dispatchable: [],
      diagnostics: [{
        agentId: 'worker-with-unverified-presence',
        displayName: 'uncertain worker',
        family: 'codex',
        roles: ['dev'],
        reason: 'no_current_channel_state',
        details: 'presence could not be verified'
      }]
    })

    const hasUncertainOwner = await (service as any).hasRecentOrUncertainNonLeadTaskActivityAsync(
      'ws-qacl-uncertain-presence',
      [task],
      'lead-agent'
    )
    assert.equal(hasUncertainOwner, true)
  } finally {
    await db.close()
  }
})

test('closing the last summary sprint does not emit a depleted-backlog wake', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-closed-sprint'
    service.upsertWorkspace({ id: wsId, title: 'Closed sprint idle guard', paths: ['/tmp/ws-qacl-closed-sprint'] })
    await registerActiveLead(service, wsId)
    const closedSprint = createTask(service, db, wsId, 'Completed sprint', 'done', { isSummaryTask: true })
    ;(service as any).invalidateCaches(wsId)

    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, closedSprint)
    await tick(30)

    assert.equal(leadWakeRows(service, wsId).length, 0, 'an explicitly closed final sprint is not reported as an unfinished idle backlog')
  } finally {
    await db.close()
  }
})

test('repeated QA-completion lead wake is rate-limited by cooldown', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-qacl-cooldown'
    service.upsertWorkspace({ id: wsId, title: 'QA completion cooldown', paths: ['/tmp/ws-qacl-cooldown'] })
    const lead = await registerActiveLead(service, wsId)
    await registerIdleDev(service, wsId)
    const done = createTask(service, db, wsId, 'Completed QA task', 'done')
    ;(service as any).invalidateCaches(wsId)

    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()
    assert.ok(leadWakeRows(service, wsId).length >= 1, 'first completion wakes the lead')
    const internals = service as any
    const key = `${wsId}::${lead.id}`
    assert.equal(internals.lastLeadWakeTimes.get(key), undefined, 'attention alone does not start a delivered-wake cooldown')
    assert.equal(internals.leadWakeRefusals.get(key)?.reason, 'lead_attention_pending')
    // A real lead check-in consumes the retained attention and starts the acknowledged cooldown.
    service.noteAgentActionEvidence(lead.id)
    assert.ok(internals.lastLeadWakeTimes.get(key))
    assert.equal(internals.leadWakeRefusals.get(key), undefined)


    await (service as any).maybeWakeLeadOnEmptyExecutableBacklogAsync(wsId, done)
    await tick()
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('cooldown active: lead wake rate-limited')
      ),
      'second identical completion is cooldown-suppressed'
    )
  } finally {
    await db.close()
  }
})
