import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { computeAttention } from '../src/core/attention.js'
import {
  WAKE_STALL_MIN_AGE_MS,
  WAKE_STALL_MIN_ATTEMPTS,
  classifyWakeRefusalRecovery,
  readWakeDeliveryStall
} from '../src/core/wake-delivery-stall.js'
import { buildOperatorInbox } from '../web/src/cockpit/operator-inbox.js'
import type { AttentionSignal as WebAttentionSignal } from '../web/src/cockpit/types.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task 70d90967: persistent failed wake delivery for assigned work, shown in Cockpit.

const NOW = Date.parse('2026-11-27T12:00:00.000Z')
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

function markerTask(marker: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: 'task-097b37ba',
    metadata: {
      assignedAgentId: 'agent-gamma',
      directedWakeRedelivery: {
        state: 'pending',
        agentId: 'agent-gamma',
        reason: 'target_claude_composer_unverified',
        target: 'orb2:1.3',
        createdAt: minutesAgo(1),
        episodeStartedAt: minutesAgo(30),
        attempts: 5,
        ...marker
      },
      ...extra
    }
  }
}

test('five refused composer checks over half an hour are one operator-actionable stall (ORB2 097b37ba)', () => {
  const stall = readWakeDeliveryStall(markerTask({}), { nowMs: NOW })
  assert.ok(stall)
  assert.equal(stall.recovery, 'operator')
  assert.equal(stall.attempts, 5)
  assert.equal(stall.agentId, 'agent-gamma')
  assert.equal(stall.pane, 'orb2:1.3')
  assert.equal(stall.episodeStartedAt, minutesAgo(30))
  assert.equal(stall.lastAttemptAt, minutesAgo(1))
  assert.match(stall.nextStep, /Claude composer could not be verified/)
})

test('a stall needs both the attempt count and the age past the retry cadence', () => {
  assert.equal(readWakeDeliveryStall(markerTask({ attempts: WAKE_STALL_MIN_ATTEMPTS - 1 }), { nowMs: NOW }), null)
  const young = new Date(NOW - WAKE_STALL_MIN_AGE_MS + 60_000).toISOString()
  assert.equal(readWakeDeliveryStall(markerTask({ episodeStartedAt: young }), { nowMs: NOW }), null)
  assert.ok(readWakeDeliveryStall(markerTask({ attempts: WAKE_STALL_MIN_ATTEMPTS }), { nowMs: NOW }))
})

test('busy and draft deferrals, holds and separately signalled suppressions stay quiet', () => {
  for (const reason of [
    'target_busy_agent_work_visible',
    'target_busy_before_insert',
    'target_busy_before_submit',
    'target_claude_composer_occupied',
    'user_input_present',
    'workspace_paused_or_draining',
    'release_task_held',
    'agent_paused',
    'provider_capacity_blocked',
    'agent_family_paused:claude'
  ]) {
    assert.equal(classifyWakeRefusalRecovery(reason), null, reason)
    assert.equal(readWakeDeliveryStall(markerTask({ reason }), { nowMs: NOW }), null, reason)
  }
})

test('a pending lifecycle directive is automatic recovery for the lead and runtime, not the operator', () => {
  assert.equal(classifyWakeRefusalRecovery('pending_context_directive_takes_precedence'), 'automatic')
  assert.equal(classifyWakeRefusalRecovery('pending_context_directive_takes_precedence:compact'), 'automatic')
  assert.equal(classifyWakeRefusalRecovery('target_composer_not_receptive'), 'automatic')
  assert.equal(classifyWakeRefusalRecovery('target_claude_composer_unverified'), 'operator')
  assert.equal(classifyWakeRefusalRecovery('something_new_and_unknown'), 'operator')
})

test('reassignment, a consumed marker or a stage change end the episode', () => {
  assert.equal(readWakeDeliveryStall(markerTask({}, { assignedAgentId: 'agent-other' }), { nowMs: NOW }), null)
  assert.equal(readWakeDeliveryStall(markerTask({ state: 'consumed' }), { nowMs: NOW }), null)
  assert.equal(readWakeDeliveryStall(markerTask({}), { nowMs: NOW, stageEnteredAt: minutesAgo(0.5) }), null)
  assert.ok(readWakeDeliveryStall(markerTask({}), { nowMs: NOW, stageEnteredAt: minutesAgo(45) }))
})

test('a marker written before attempts were counted falls back to the backoff counter', () => {
  const legacy = (createdMinutesAgo: number) => markerTask(
    { attempts: undefined, episodeStartedAt: undefined, createdAt: minutesAgo(createdMinutesAgo) },
    { wakeBackoff: { agentId: 'agent-gamma', consecutiveNoOpCount: 4 } }
  )
  assert.equal(readWakeDeliveryStall(legacy(20), { nowMs: NOW })?.attempts, 4)
  assert.equal(readWakeDeliveryStall(legacy(2), { nowMs: NOW }), null, 'the last attempt stands in for the episode start')
})

// ---------------------------------------------------------------------------------------------
// Runtime path: the real marker writer, the attention projection, restart and resolution.

function newService(db: Awaited<ReturnType<typeof createTestMemoryDb>>) {
  return new MemoryService(db, {
    // The fixture drives every refusal itself; the live scheduler would add its own.
    backgroundTimersDisabled: true,
    schedulerDisabled: true,
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
}

function backdateEpisode(db: any, taskId: string, minutes: number) {
  const sqlite = db.getAdapter().requireSqlite()
  const row = sqlite.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(taskId)
  const metadata = JSON.parse(row.metadata_json)
  metadata.directedWakeRedelivery.episodeStartedAt = new Date(Date.now() - minutes * 60_000).toISOString()
  sqlite.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), taskId)
}

async function stalledSignals(service: MemoryService, workspaceId: string) {
  const result = await computeAttention({ service }, { workspaceId })
  return result.signals.filter((signal) => signal.category === 'wake_delivery_stalled')
}

test('replayed refusals raise one Cockpit item that survives restart and resolves on check-in', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = newService(db)
    await service.init()
    const wsId = 'ws-wake-stall'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Wake stall', paths: ['/tmp/ws-wake-stall'] })
    await service.upsertWorkspaceAsync({ id: 'ws-other', title: 'Other', paths: ['/tmp/ws-other'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      sessionId: 'sess-wake-stall',
      metadata: { displayName: 'cl-orb2-gamma' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-wake-stall' })
    const task = await service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Review the ORB2 change',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const record = (reason: string) => (service as any).recordDirectedWakeRedeliveryMarkerAsync({
      workspaceId: wsId,
      taskId: task.id,
      agent,
      reason,
      target: 'orb2:1.3'
    })

    for (let attempt = 0; attempt < 5; attempt++) await record('target_claude_composer_unverified')
    const marker = (await service.getTaskByIdAsync(task.id))?.metadata?.directedWakeRedelivery as Record<string, unknown>
    assert.equal(marker.attempts, 5, 'every refusal while the marker is pending continues one episode')
    assert.ok(Date.parse(String(marker.episodeStartedAt)) <= Date.parse(String(marker.createdAt)))

    assert.deepEqual(await stalledSignals(service, wsId), [], 'quiet until the retry cadence has passed')
    backdateEpisode(db, task.id, 30)

    const [signal, ...rest] = await stalledSignals(service, wsId)
    assert.equal(rest.length, 0, 'one item per episode')
    assert.ok(signal)
    assert.equal(signal.taskId, task.id)
    assert.equal(signal.workspaceId, wsId)
    assert.equal(signal.requiresOperator, true)
    assert.equal(signal.operatorGate?.state, 'decision')
    assert.match(signal.operatorGate?.action || '', /cl-orb2-gamma's terminal in pane orb2:1\.3/)
    assert.equal(signal.wakeDelivery?.attempts, 5)
    assert.equal(signal.wakeDelivery?.reasonCode, 'target_claude_composer_unverified')
    assert.match(signal.reason, /5 wake attempts to cl-orb2-gamma in pane orb2:1\.3 refused since/)
    assert.doesNotMatch(signal.reason, /codorq-wake|check-in/i, 'no prompt text')
    assert.deepEqual(await stalledSignals(service, 'ws-other'), [], 'scoped to its own workspace')

    const inbox = buildOperatorInbox({ signals: [signal as unknown as WebAttentionSignal] })
    assert.equal(inbox.actionRequired.length, 1, 'shown under the operator actions')
    assert.match(inbox.actionRequired[0].title, /Check cl-orb2-gamma's terminal/)

    const restarted = newService(db)
    await restarted.init()
    const afterRestart = await stalledSignals(restarted, wsId)
    assert.deepEqual(afterRestart.map((item) => item.id), [signal.id], 'the episode survives a restart')

    await (restarted as any).consumeDirectedWakeRedeliveryMarkersAsync(wsId, agent.id, 'workspace_my_work')
    assert.deepEqual(await stalledSignals(restarted, wsId), [], 'a verified check-in resolves it')

    await (restarted as any).recordDirectedWakeRedeliveryMarkerAsync({
      workspaceId: wsId, taskId: task.id, agent, reason: 'target_claude_composer_unverified', target: 'orb2:1.3'
    })
    const next = (await restarted.getTaskByIdAsync(task.id))?.metadata?.directedWakeRedelivery as Record<string, unknown>
    assert.equal(next.attempts, 1, 'a refusal after resolution starts a new episode')
    assert.notEqual(next.episodeStartedAt, marker.episodeStartedAt)
  } finally {
    await db.close()
  }
})

test('automatic recovery goes to the lead queue; reassignment, busy panes and holds stay quiet', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = newService(db)
    await service.init()
    const wsId = 'ws-wake-stall-quiet'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Wake stall quiet', paths: ['/tmp/ws-wake-stall-quiet'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-quiet' })
    const other = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-quiet-other' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-quiet' })
    const listId = `work::workspace-${wsId}`
    const newTask = (title: string) => service.createTask({
      listId, title, status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const refuse = async (taskId: string, reason: string) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        await (service as any).recordDirectedWakeRedeliveryMarkerAsync({ workspaceId: wsId, taskId, agent, reason, target: 'codorq:1.5' })
      }
      backdateEpisode(db, taskId, 30)
    }

    const directive = await newTask('Rework after compact')
    await refuse(directive.id, 'pending_context_directive_takes_precedence')
    const busy = await newTask('Agent is working')
    await refuse(busy.id, 'target_busy_agent_work_visible')
    const reassigned = await newTask('Moved to another agent')
    await refuse(reassigned.id, 'target_claude_composer_unverified')
    await service.updateTaskAsync({ id: reassigned.id, metadata: { assignedAgentId: other.id } })
    const held = await newTask('Held on purpose')
    await refuse(held.id, 'target_claude_composer_unverified')
    await service.updateTaskAsync({ id: held.id, releaseExecution: 'hold' } as any)

    const signals = await stalledSignals(service, wsId)
    assert.deepEqual(signals.map((signal) => signal.subject.label), ['Rework after compact'])
    const [signal] = signals
    assert.equal(signal.requiresOperator, false)
    assert.equal(signal.leadActionable, true)
    assert.equal(signal.operatorGate?.state, 'informational')
    const inbox = buildOperatorInbox({ signals: [signal as unknown as WebAttentionSignal] })
    assert.equal(inbox.actionRequired.length, 0)
    assert.equal(inbox.leadRuntimeQueue.length, 1, 'kept visible in the lead/runtime section')
  } finally {
    await db.close()
  }
})

// Review finding 840686ad: only stall-eligible refusals count toward an episode.
test('busy deferrals never count toward an episode; interleaved real failures still do', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = newService(db)
    await service.init()
    const wsId = 'ws-wake-stall-mixed'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Wake stall mixed', paths: ['/tmp/ws-wake-stall-mixed'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-mixed' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-mixed' })
    const listId = `work::workspace-${wsId}`
    const newTask = (title: string) => service.createTask({
      listId, title, status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const record = (taskId: string, reason: string) => (service as any).recordDirectedWakeRedeliveryMarkerAsync({
      workspaceId: wsId, taskId, agent, reason, target: 'codorq:1.5'
    })
    const marker = async (taskId: string) =>
      (await service.getTaskByIdAsync(taskId))?.metadata?.directedWakeRedelivery as Record<string, unknown>

    const busyThenOne = await newTask('Busy for a long stretch')
    for (let attempt = 0; attempt < 4; attempt++) await record(busyThenOne.id, 'target_busy_agent_work_visible')
    assert.equal((await marker(busyThenOne.id)).attempts, 0, 'a busy pane is a deferral, not a failed delivery')
    assert.equal((await marker(busyThenOne.id)).episodeStartedAt, undefined)
    backdateEpisode(db, busyThenOne.id, 30)
    await record(busyThenOne.id, 'target_claude_composer_unverified')
    const afterOne = await marker(busyThenOne.id)
    assert.equal(afterOne.attempts, 1, 'the first real refusal opens the episode')
    assert.equal(afterOne.episodeStartedAt, afterOne.createdAt, 'its start is that refusal, not the busy stretch')
    assert.deepEqual(await stalledSignals(service, wsId), [])

    const interleaved = await newTask('Failing between busy turns')
    for (const reason of [
      'target_claude_composer_unverified',
      'target_busy_agent_work_visible',
      'target_claude_composer_unverified',
      'user_input_present',
      'target_claude_composer_unverified'
    ]) await record(interleaved.id, reason)
    const counted = await marker(interleaved.id)
    assert.equal(counted.attempts, 3, 'only the three real refusals count')
    backdateEpisode(db, interleaved.id, 30)
    const signals = await stalledSignals(service, wsId)
    assert.deepEqual(signals.map((signal) => signal.subject.label), ['Failing between busy turns'])
    assert.equal(signals[0].wakeDelivery?.attempts, 3)

    await record(interleaved.id, 'target_busy_agent_work_visible')
    assert.deepEqual(await stalledSignals(service, wsId), [], 'while the agent is busy again the card is quiet')
    assert.equal((await marker(interleaved.id)).attempts, 3, 'and the episode is kept, not reset')
  } finally {
    await db.close()
  }
})

// Review finding 12736358: a pause or hold applied after the episode began silences it.
test('a workspace pause, operator hold, family pause or agent pause after the episode keeps it quiet', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = newService(db)
    await service.init()
    const wsId = 'ws-wake-stall-hold'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Wake stall hold', paths: ['/tmp/ws-wake-stall-hold'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-hold' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-hold' })
    const task = await service.createTask({
      listId: `work::workspace-${wsId}`, title: 'Stalled before the pause', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    for (let attempt = 0; attempt < 4; attempt++) {
      await (service as any).recordDirectedWakeRedeliveryMarkerAsync({
        workspaceId: wsId, taskId: task.id, agent, reason: 'target_claude_composer_unverified', target: 'codorq:1.5'
      })
    }
    backdateEpisode(db, task.id, 30)
    const count = async () => (await stalledSignals(service, wsId)).length
    assert.equal(await count(), 1)

    await service.setWorkspaceStatusAsync(wsId, 'paused')
    assert.equal(await count(), 0, 'workspace paused')
    await service.setWorkspaceStatusAsync(wsId, 'draining')
    assert.equal(await count(), 0, 'workspace draining')
    await service.setWorkspaceStatusAsync(wsId, 'active')
    assert.equal(await count(), 1, 'the unresolved episode returns when the pause ends')

    const hold = await service.createOperatorHoldAsync({ scope: 'workspace', workspaceId: wsId, families: ['claude'], actor: 'operator:test' })
    assert.equal(await count(), 0, 'operator hold covering the agent family')
    await service.endOperatorHoldAsync({ holdId: hold.id, actor: 'operator:test' })
    const otherFamily = await service.createOperatorHoldAsync({ scope: 'workspace', workspaceId: wsId, families: ['codex'], actor: 'operator:test' })
    assert.equal(await count(), 1, 'a hold for another family does not cover this agent')
    await service.endOperatorHoldAsync({ holdId: otherFamily.id, actor: 'operator:test' })

    await service.setWorkspaceFamilyPauseAsync({ workspaceId: wsId, family: 'claude', paused: true })
    assert.equal(await count(), 0, 'family paused')
    await service.setWorkspaceFamilyPauseAsync({ workspaceId: wsId, family: 'claude', paused: false })
    assert.equal(await count(), 1)

    await service.updateAgentInstanceAsync({ agentId: agent.id, metadata: { paused: true } })
    assert.equal(await count(), 0, 'agent paused')
  } finally {
    await db.close()
  }
})
