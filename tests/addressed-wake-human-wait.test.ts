process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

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

const tmux = { name: 'tns-addressed-wait', win: 0, pane: 2 }

async function newService() {
  const calls: string[][] = []
  const capturePane = createPaneCaptureStub()
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  return { db, service, calls, provider }
}

async function setup(shape: string) {
  const { db, service, calls, provider } = await newService()
  const wsId = 'ws-addressed-' + shape
  const session = 'sess-addressed-' + shape
  service.upsertWorkspace({ id: wsId, title: shape, paths: ['/tmp/' + wsId] })
  const worker = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: session })
  provider.declare({ id: namespacedPaneId(tmux.pane), session: tmux.name, window: tmux.win, index: tmux.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId, agentId: worker.id, sessionId: session,
    tmuxSessionName: tmux.name, primaryWindowIndex: tmux.win, primaryPaneId: namespacedPaneId(tmux.pane)
  })
  await service.createTerminalBinding({
    workspaceId: wsId, agentId: worker.id, sessionId: session,
    tmuxSessionName: tmux.name, tmuxWindowIndex: tmux.win, tmuxPaneIndex: tmux.pane
  })
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Owned task',
    status: 'draft',
    metadata: { workspaceId: wsId, acceptanceCriteria: ['a'], testPlan: ['b'], requiredRoles: ['dev'], assignedAgentId: worker.id }
  })
  db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready', task.id)
  return { db, service, calls, wsId, session, worker, task }
}

const approvalInput = (wsId: string, session: string, agentId: string, description: string) =>
  ({ workspaceId: wsId, sessionId: session, agentId, requestType: 'protected_command', description })

function rewriteAgentMetadata(db: Awaited<ReturnType<typeof createTestMemoryDb>>, agentId: string, patch: Record<string, unknown>) {
  const row = db.raw().prepare('SELECT metadata_json FROM agent_instances WHERE id = ?').get(agentId) as any
  db.raw().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...JSON.parse(row.metadata_json || '{}'), ...patch }), agentId)
}

// Resolving through the service clears the mirror; a raw status write models the lost mirror
// update that leaves waiting_for_human on the agent row after the operator already decided.
const approveRaw = (db: Awaited<ReturnType<typeof createTestMemoryDb>>, approvalId: string) =>
  db.raw().prepare("UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?").run(new Date().toISOString(), approvalId)

async function sendAddressed(service: MemoryService, wsId: string, agent: any, taskId: string) {
  const binding = await (service as any).getTerminalBinding(agent.id, wsId)
  const current = await service.getAgentInstanceByIdAsync(agent.id)
  return (service as any).sendWakeToBindingAsync({
    workspaceId: wsId, agent: { ...current, sessionId: agent.sessionId }, binding, target: `${tmux.name}:${tmux.win}.${tmux.pane}`,
    prompt: `Read workspace/${wsId}/agent/${agent.id} and act on the lead instruction.`,
    taskId, title: 'Direct instruction', reason: 'channel_attention_direct',
    requireExecutableWork: false, verifiedTerminalDelivery: true
  })
}

async function sendRoutine(service: MemoryService, wsId: string, agent: any, taskId: string) {
  const binding = await (service as any).getTerminalBinding(agent.id, wsId)
  const current = await service.getAgentInstanceByIdAsync(agent.id)
  return (service as any).sendWakeToBindingAsync({
    workspaceId: wsId, agent: current, binding, target: `${tmux.name}:${tmux.win}.${tmux.pane}`,
    taskId, title: 'Worker check-in', reason: 'assigned_task'
  })
}

const skipRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/scheduler`, 50).map((row: any) => String(row.message ?? ''))

const pasteCount = (calls: string[][]) => calls.filter((c) => c[0] === 'paste-buffer').length

test('an addressed wake delivers once the linked approval is no longer pending', async () => {
  const { db, service, calls, wsId, session, worker, task } = await setup('resolved')
  try {
    const approval = await service.createApprovalRequestAsync(approvalInput(wsId, session, worker.id, 'needs operator'))
    approveRaw(db, approval.id)
    assert.equal((await service.getAgentInstanceByIdAsync(worker.id))?.metadata?.activityState, 'waiting_for_human', 'mirror stays stale')
    calls.length = 0
    const result = await sendAddressed(service, wsId, worker, task.id)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(pasteCount(calls), 1)
  } finally { await db.close() }
})

test('a current pending approval still refuses an addressed wake and names the disposition', async () => {
  const { db, service, calls, wsId, session, worker, task } = await setup('pending')
  try {
    await service.createApprovalRequestAsync(approvalInput(wsId, session, worker.id, 'needs operator'))
    calls.length = 0
    const result = await sendAddressed(service, wsId, worker, task.id)
    assert.deepEqual(result, { ok: false, reason: 'agent_waiting_for_human' })
    assert.equal(pasteCount(calls), 0)
    assert.ok(skipRows(service, wsId).some((m) => m.includes('current wait: linked_approval_pending')), skipRows(service, wsId).join('\n'))
  } finally { await db.close() }
})

test('a newer active wait blocks even though the mirrored approval was resolved', async () => {
  const { db, service, calls, wsId, session, worker, task } = await setup('newer')
  try {
    const first = await service.createApprovalRequestAsync(approvalInput(wsId, session, worker.id, 'first'))
    approveRaw(db, first.id)
    await service.createApprovalRequestAsync(approvalInput(wsId, session, worker.id, 'second'))
    rewriteAgentMetadata(db, worker.id, { waitingForHumanApprovalId: first.id })
    calls.length = 0
    const result = await sendAddressed(service, wsId, worker, task.id)
    assert.deepEqual(result, { ok: false, reason: 'agent_waiting_for_human' })
    assert.equal(pasteCount(calls), 0)
    assert.ok(skipRows(service, wsId).some((m) => m.includes('current wait: newer_pending_approval')))
  } finally { await db.close() }
})

test('genuine same-session work after the wait began admits the addressed wake; a heartbeat alone does not', async () => {
  for (const work of [true, false]) {
    const { db, service, calls, wsId, session, worker, task } = await setup(work ? 'work' : 'heartbeat')
    try {
      const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
      await service.touchLivenessAsync(session, minutesAgo(20), true)
      const approval = await service.createApprovalRequestAsync(approvalInput(wsId, session, worker.id, 'needs operator'))
      db.raw().prepare('UPDATE approvals SET created_at = ? WHERE id = ?').run(minutesAgo(10), approval.id)
      await service.touchLivenessAsync(session, minutesAgo(2), work)
      calls.length = 0
      const result = await sendAddressed(service, wsId, worker, task.id)
      if (work) {
        assert.equal(result.ok, true, JSON.stringify(result))
        assert.equal(pasteCount(calls), 1)
      } else {
        assert.deepEqual(result, { ok: false, reason: 'agent_waiting_for_human' })
        assert.equal(pasteCount(calls), 0)
        assert.ok(skipRows(service, wsId).some((m) => m.includes('current wait: linked_approval_pending')))
      }
    } finally { await db.close() }
  }
})

test('a session mismatch is unknown and keeps the refusal', async () => {
  const { db, service, calls, wsId, session, worker, task } = await setup('session')
  try {
    const approval = await service.createApprovalRequestAsync(approvalInput(wsId, session, worker.id, 'needs operator'))
    approveRaw(db, approval.id)
    calls.length = 0
    const result = await sendAddressed(service, wsId, { ...worker, sessionId: 'sess-addressed-other' }, task.id)
    assert.deepEqual(result, { ok: false, reason: 'agent_waiting_for_human' })
    assert.equal(pasteCount(calls), 0)
    assert.ok(skipRows(service, wsId).some((m) => m.includes('unknown wait: session_mismatch')))
  } finally { await db.close() }
})

test('an unrelated routine role pull keeps the metadata-only refusal', async () => {
  const { db, service, calls, wsId, session, worker, task } = await setup('routine')
  try {
    const approval = await service.createApprovalRequestAsync(approvalInput(wsId, session, worker.id, 'needs operator'))
    approveRaw(db, approval.id)
    calls.length = 0
    const result = await sendRoutine(service, wsId, worker, task.id)
    assert.deepEqual(result, { ok: false, reason: 'agent_waiting_for_human' })
    assert.equal(pasteCount(calls), 0)
    assert.ok(skipRows(service, wsId).some((m) => m.includes('agent waiting_for_human') && !m.includes(' wait: ')))
  } finally { await db.close() }
})

test('a missing linked approval without subsequent work refuses an addressed wake as unknown', async () => {
  const { db, service, calls, wsId, worker, task } = await setup('missing-approval')
  try {
    rewriteAgentMetadata(db, worker.id, {
      activityState: 'waiting_for_human',
      waitingForHumanApprovalId: 'approval-missing-123'
    })
    calls.length = 0
    const result = await sendAddressed(service, wsId, worker, task.id)
    assert.deepEqual(result, { ok: false, reason: 'agent_waiting_for_human' })
    assert.equal(pasteCount(calls), 0)
    assert.ok(skipRows(service, wsId).some((m) => m.includes('unknown wait: linked_approval_missing')), skipRows(service, wsId).join('\n'))
  } finally { await db.close() }
})

test('genuine same-session work after wait admits addressed wake even if linked approval is missing', async () => {
  const { db, service, calls, wsId, session, worker, task } = await setup('missing-work')
  try {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    rewriteAgentMetadata(db, worker.id, {
      activityState: 'waiting_for_human',
      waitingForHumanApprovalId: 'approval-missing-123',
      activityUpdatedAt: minutesAgo(10)
    })
    await service.touchLivenessAsync(session, minutesAgo(2), true)
    calls.length = 0
    const result = await sendAddressed(service, wsId, worker, task.id)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(pasteCount(calls), 1)
  } finally { await db.close() }
})
