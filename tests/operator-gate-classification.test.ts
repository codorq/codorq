import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { computeAttention } from '../src/core/attention.js'
import type { AttentionSignal } from '../src/core/attention.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { projectWorkspaceOperatorActions } from '../web/src/workspaces/operatorActions.js'
import { classifyAttentionCategory, explicitOperatorAction, needsOperatorClarification } from '../web/src/cockpit/operator-inbox.js'

// Task 50646319: "Needs you" carries only genuine, current, unresolved operator decisions. Every
// fixture below is a shape that used to reach the operator band (or could) and must now land
// where its owner is: dead transport and a clock-bound guard refusal are lead-owned; prose-only
// human requests are clarifications, never guessed urgent decisions; a
// structured decision or a pending approval is the only way into the band.

async function makeService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    // Classification fixtures have no terminal panes; approval settlement must not probe tmux.
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    semantic: { enabled: false } as any
  })
  await service.init()
  await service.upsertWorkspaceAsync({ id: 'ws1', title: 'Workspace 1', paths: ['/tmp/ws1'] })
  return { db, service, listId: 'work::workspace-ws1' }
}

async function blockedTask(service: MemoryService, listId: string, title: string, metadata: Record<string, unknown>) {
  const task = await service.createTaskAsync({
    listId,
    title,
    status: 'ready',
    ...(typeof metadata.ownerAgent === 'string' ? { ownerAgent: metadata.ownerAgent } : {}),
    metadata: { acceptanceCriteria: ['AC1'], testPlan: ['TP1'], ...metadata }
  })
  await service.updateTaskAsync({ id: task.id, status: 'blocked' })
  return task
}

function byTask(signals: AttentionSignal[], taskId: string): AttentionSignal | undefined {
  return signals.find((signal) => signal.taskId === taskId)
}

test('a structured decision is the only task shape that is a genuine operator decision', async () => {
  const { service, listId } = await makeService()
  const decided = await blockedTask(service, listId, 'Choose the release scope', {
    ownerAgent: 'human',
    waitingForHumanReason: 'Approve the 1.0 deferral of the live Antigravity gate'
  })
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const signal = byTask(result.signals, decided.id)
  assert.ok(signal, 'decision signal present')
  assert.equal(signal.category, 'human_requested')
  assert.equal(signal.requiresOperator, true)
  assert.equal(signal.operatorGate?.state, 'decision')
  assert.equal(signal.operatorGate?.owner, 'operator')
  assert.equal(signal.operatorGate?.action, 'Approve the 1.0 deferral of the live Antigravity gate')
  assert.match(signal.operatorGate?.consequence ?? '', /stays blocked/)
  assert.equal(typeof signal.operatorGate?.urgency.ageMs, 'number')
  assert.ok((signal.operatorGate?.evidence.length ?? 0) >= 2, 'inclusion carries its evidence')
  assert.equal(result.counts.operatorActionRequired, 1)
  assert.equal(result.counts.operatorClarification, 0)

  const projected = projectWorkspaceOperatorActions(result.signals, 'ws1')
  assert.equal(projected.needsYou.length, 1)
  assert.equal(projected.needsYou[0].action, 'Approve the 1.0 deferral of the live Antigravity gate')
  assert.equal(projected.needsClarification.length, 0)
})

test('unknown ownership: a prose-only human request is a clarification, never a guessed urgent decision', async () => {
  const { service, listId } = await makeService()
  const prose = await blockedTask(service, listId, 'Stale restart request', {
    ownerAgent: 'human',
    blockedReason: 'Await rebuild and restart on the accepted candidate, then rerun the smoke'
  })
  const bare = await blockedTask(service, listId, 'Who owns this', {
    ownerAgent: 'codex',
    blockedReason: 'awaiting_operator'
  })
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  for (const task of [prose, bare]) {
    const signal = byTask(result.signals, task.id)
    assert.ok(signal, `signal for ${task.title}`)
    assert.equal(signal.requiresOperator, true, 'still human-owned')
    assert.equal(signal.operatorGate?.state, 'clarification')
    assert.equal(signal.operatorGate?.action, undefined, 'no action is invented from prose')
    assert.equal(signal.requestedAction, 'Details required')
    assert.equal(needsOperatorClarification(signal), true)
    assert.equal(explicitOperatorAction(signal), null)
  }
  assert.equal(result.counts.operatorActionRequired, 0, 'clarifications are not counted as decisions')
  assert.equal(result.counts.operatorClarification, 2)
  const projected = projectWorkspaceOperatorActions(result.signals, 'ws1')
  assert.equal(projected.needsYou.length, 0)
  assert.equal(projected.needsClarification.length, 2)
})

test('a human-owned summary container with unverified holds stays a clarification and never becomes generic lead work (finding 6559c34d)', async () => {
  const { service, listId } = await makeService()
  const container = await blockedTask(service, listId, 'Coordination container', {
    ownerAgent: 'human',
    requiredActor: 'operator',
    isSummaryTask: true,
    blockedReason: 'Restart clause met; a clean idle Antigravity pane is still required before the smoke can run'
  })
  await blockedTask(service, listId, 'Open child of the container', {
    ownerAgent: 'codex',
    parentTaskId: container.id,
    blockedReason: 'Waiting on the container decision'
  })
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const signal = byTask(result.signals, container.id)
  assert.ok(signal)
  assert.equal(signal.category, 'human_requested', 'the flag alone never demotes a human-owned container to lead work')
  assert.equal(signal.requiresOperator, true)
  assert.equal(signal.leadActionable, false)
  assert.equal(signal.operatorGate?.state, 'clarification')
  assert.equal(signal.operatorGate?.action, undefined, 'the remaining clause is not rewritten into a guessed decision')
  assert.match(signal.reason, /clean idle Antigravity pane/, 'the remaining clause is preserved on the card')
  assert.ok(signal.operatorGate?.evidence.some((line) => /isSummaryTask is true; child completion and remaining operator holds are not verified here/.test(line)))
  assert.equal(result.signals.some((item) => item.taskId === container.id && item.category === 'blocked_task'), false, 'no blocked_task row, so no generic Mark ready action is exposed for the gate')
  assert.equal(result.counts.operatorActionRequired, 0)
  assert.equal(result.counts.operatorClarification, 1)
  assert.equal(classifyAttentionCategory(signal.category, signal.requiresOperator, signal.leadActionable), 'operator_required')
  assert.equal(needsOperatorClarification(signal), true)
})

test('a clock-bound capacity suppression is a lead-owned guard refusal; only a clearance-required one is a decision (finding efbb21ba)', async () => {
  const { service } = await makeService()
  const detectedAt = new Date(Date.now() - 60_000).toISOString()
  const nextRetryAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString()
  const suppression = { active: true, sourceClass: 'provider_error_line', evidenceHash: 'h', reason: 'provider limit', detectedAt }
  await service.upsertWorkspaceAsync({
    id: 'ws1',
    title: 'Workspace 1',
    paths: ['/tmp/ws1'],
    metadata: {
      capacitySuppressions: {
        'agent:ag-quota': { ...suppression, provider: 'antigravity', kind: 'individual_quota', scope: 'agent', family: 'antigravity', agentId: 'ag-quota', nextRetryAt, clearRequired: false, fingerprint: 'antigravity:individual_quota:agent' },
        'family:claude': { ...suppression, provider: 'claude', kind: 'organization_spend_limit', scope: 'family', family: 'claude', clearRequired: true, fingerprint: 'claude:organization_spend_limit:family' }
      }
    }
  })
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })

  const clockBound = result.signals.find((signal) => signal.id === 'provider_capacity:agent:ag-quota')
  assert.ok(clockBound, 'clock-bound suppression signal present')
  assert.equal(clockBound.requiresOperator, false)
  assert.equal(clockBound.leadActionable, true)
  assert.equal(clockBound.operatorGate?.state, 'informational')
  assert.equal(clockBound.operatorGate?.owner, 'lead_runtime')
  assert.equal(clockBound.operatorGate?.action, undefined)
  assert.ok(clockBound.operatorGate?.consequence.includes(nextRetryAt), 'consequence names when wakes resume')

  const clearance = result.signals.find((signal) => signal.id === 'provider_capacity:family:claude')
  assert.ok(clearance, 'clearance-required suppression signal present')
  assert.equal(clearance.requiresOperator, true)
  assert.equal(clearance.leadActionable, false)
  assert.equal(clearance.operatorGate?.state, 'decision')
  assert.equal(clearance.operatorGate?.owner, 'operator')
  assert.match(clearance.operatorGate?.action ?? '', /^Clear the claude capacity suppression/)

  assert.equal(result.counts.operatorActionRequired, 1)
  assert.equal(result.counts.operatorClarification, 0)
  assert.equal(result.counts.leadRuntimeQueue, 1)

  const projected = projectWorkspaceOperatorActions(result.signals, 'ws1')
  assert.deepEqual(projected.needsYou.map((item) => item.action), [clearance.operatorGate?.action])
})

test('a lead-owned blocked task never reaches the operator band', async () => {
  const { service, listId } = await makeService()
  const leadOwned = await blockedTask(service, listId, 'Implementation blocked on a dependency', {
    ownerAgent: 'codex',
    blockedReason: 'Waiting for the serial integration lane'
  })
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const signal = byTask(result.signals, leadOwned.id)
  assert.ok(signal)
  assert.equal(signal.category, 'blocked_task')
  assert.equal(signal.requiresOperator, false)
  assert.equal(signal.operatorGate, undefined)
  assert.equal(result.counts.operatorActionRequired, 0)
  assert.equal(projectWorkspaceOperatorActions(result.signals, 'ws1').needsYou.length, 0)
})

test('a retired agent with a dead transport is lead-owned and carries no generic restore action', async () => {
  const { db, service } = await makeService()
  const retired = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'claude',
    roles: ['dev'],
    sessionId: 'retired-dev',
    metadata: { displayName: 'cl-retired' }
  })
  const recoveryTask = await service.createTaskAsync({
    listId: 'work::workspace-ws1', title: 'Interrupted implementation', status: 'ready', actorAgent: 'human',
    metadata: { workspaceId: 'ws1', assignedAgentId: retired.id, requiredRoles: ['dev'], acceptanceCriteria: ['Resume owned work'], testPlan: ['Inspect recovery attention'] }
  })
  await service.updateTaskAsync({ id: recoveryTask.id, status: 'in_progress', actorAgentId: retired.id })
  db.getAdapter().requireSqlite()
    .prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?")
    .run(retired.id)
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  const signal = result.signals.find((item) => item.category === 'transport_dead')
  assert.ok(signal, 'dead transport with owned recoverable work is visible')
  assert.equal(signal.taskId, recoveryTask.id)
  assert.equal(signal.requiresOperator, false)
  assert.equal(signal.leadActionable, true)
  assert.equal(signal.operatorGate?.state, 'informational')
  assert.equal(signal.operatorGate?.owner, 'lead_runtime')
  assert.equal(explicitOperatorAction(signal), null)
  assert.equal(result.counts.operatorActionRequired, 0)
  assert.equal(result.counts.leadRuntimeQueue, 1)
  assert.equal(classifyAttentionCategory('transport_dead', false, true), 'lead_runtime_queue')
  const projected = projectWorkspaceOperatorActions(result.signals, 'ws1')
  assert.equal(projected.needsYou.length, 0)
  assert.equal(projected.teamQueue.length, 1)
})

test('a taskless retired non-lead does not create recovery attention', async () => {
  const { db, service } = await makeService()
  const retired = await service.registerAgentInstance({ workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'taskless-retired' })
  db.raw().prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?").run(retired.id)
  const result = await computeAttention({ service }, { workspaceId: 'ws1' })
  assert.equal(result.signals.some(signal => signal.category === 'transport_dead' && signal.subject.id === retired.id), false)
  assert.equal(result.counts.operatorActionRequired, 0)
  assert.equal(result.counts.leadRuntimeQueue, 0)
})

test('a pending approval is a decision; a decided approval leaves the band with its evidence', async () => {
  const { service, listId } = await makeService()
  const agent = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'codex',
    roles: ['dev'],
    sessionId: 'approval-dev',
    metadata: { displayName: 'cx-approval' }
  })
  const approval = await service.createApprovalRequestAsync({
    workspaceId: 'ws1',
    sessionId: 'approval-dev',
    agentId: agent.id,
    requestType: 'protected_command',
    description: 'Run the authenticated fleet rehearsal'
  })
  const linked = await blockedTask(service, listId, 'Fleet rehearsal', {
    ownerAgent: 'codex',
    waitingForHumanApprovalId: approval.id
  })

  const pending = await computeAttention({ service }, { workspaceId: 'ws1' })
  const taskSignal = byTask(pending.signals, linked.id)
  assert.equal(taskSignal?.operatorGate?.state, 'decision')
  const approvalSignal = pending.signals.find((item) => item.approval?.id === approval.id)
  assert.equal(approvalSignal?.operatorGate?.state, 'decision')
  assert.match(approvalSignal?.operatorGate?.action ?? '', /^Decide approval for /)
  assert.equal(pending.counts.operatorActionRequired, 2)

  await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' })
  const decided = await computeAttention({ service }, { workspaceId: 'ws1' })
  assert.equal(decided.signals.some((item) => item.approval?.id === approval.id), false, 'decided approval is gone')
  const afterSignal = byTask(decided.signals, linked.id)
  assert.ok(afterSignal, 'the task is still blocked and still visible')
  assert.equal(afterSignal.category, 'blocked_task', 'without the live approval it is lead work, not an operator gate')
  assert.equal(decided.counts.operatorActionRequired, 0)
})

test('web classification follows the server gate: clarification is never operator_required by guessing', () => {
  const base: AttentionSignal = {
    id: 'human_requested:task:t1',
    category: 'human_requested',
    severity: 'critical',
    workspaceId: 'ws1',
    subject: { kind: 'task', id: 't1', label: 'Task' },
    taskId: 't1',
    reason: 'Awaiting operator: some prose',
    requestedAction: 'Details required',
    detectedAt: new Date().toISOString(),
    requiresOperator: true,
    leadActionable: false,
    operatorGate: {
      state: 'clarification',
      owner: 'operator',
      consequence: 'The task stays blocked until the lead states the decision or the operator inspects it.',
      urgency: { since: new Date().toISOString(), ageMs: 0 },
      evidence: ['ownerAgent is human']
    }
  }
  assert.equal(classifyAttentionCategory(base.category, base.requiresOperator, base.leadActionable), 'operator_required')
  assert.equal(needsOperatorClarification(base), true)
  assert.equal(explicitOperatorAction(base), null)
  const decision: AttentionSignal = {
    ...base,
    id: 'human_requested:task:t2',
    requestedAction: 'Approve the window',
    operatorGate: { ...base.operatorGate!, state: 'decision', action: 'Approve the window' }
  }
  assert.equal(needsOperatorClarification(decision), false)
  assert.equal(explicitOperatorAction(decision), 'Approve the window')
})
