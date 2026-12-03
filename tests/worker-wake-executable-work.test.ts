process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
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

async function newService(captureStdouts: string[] = []) {
  const calls: string[][] = []
  let captureIndex = 0
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const capturePane = createPaneCaptureStub({ claudeTargets: target => provider.familyOf(target) === 'claude' })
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
      if (args[0] === 'capture-pane' && captureStdouts.length > 0) {
        const stdout = captureStdouts[Math.min(captureIndex, captureStdouts.length - 1)] || ''
        captureIndex++
        return { status: 0, stdout, stderr: '' }
      }
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerBoundAgent(
  service: MemoryService,
  wsId: string,
  session: string,
  tmux: { name: string; win: number; pane: number },
  roles: Array<'lead' | 'dev' | 'reviewer' | 'qa'> = ['dev'],
  bind = true
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles, sessionId: session })
  providers.get(service)?.declare({ id: namespacedPaneId(tmux.pane), session: tmux.name, window: tmux.win, index: tmux.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    primaryWindowIndex: tmux.win,
    primaryPaneId: namespacedPaneId(tmux.pane)
  })
  if (bind) {
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: session,
      tmuxSessionName: tmux.name,
      tmuxWindowIndex: tmux.win,
      tmuxPaneIndex: tmux.pane
    })
  }
  return agent
}

const schedulerRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)

function createTaskInStatus(
  service: MemoryService,
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  wsId: string,
  title: string,
  status: string,
  metadata: Record<string, unknown>
) {
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title,
    status: 'draft',
    metadata: { workspaceId: wsId, acceptanceCriteria: ['a'], testPlan: ['b'], ...metadata }
  })
  db.raw().prepare(`UPDATE tasks SET status = ? WHERE id = ?`).run(status, task.id)
  return task
}


async function sendRoutine(service: MemoryService, wsId: string, agent: any, taskId: string) {
  const binding = await (service as any).getTerminalBinding(agent.id, wsId)
  return (service as any).sendWakeToBindingAsync({
    workspaceId: wsId, agent, binding, target: 'tns-worker-work:0.2',
    taskId, title: 'Worker check-in', reason: 'assigned_task'
  })
}

test('worker wake requires executable recipient work at final delivery', async (t) => {
  for (const shape of ['none', 'draft', 'blocked', 'done', 'cancelled', 'peer', 'routing-peer', 'wrong-role', 'self-review', 'held', 'waiting-human', 'family-disabled', 'task-human', 'dependency', 'ready', 'changes_required', 'qa_failed', 'review', 'qa']) {
    await t.test(shape, async () => {
      const { db, service, calls } = await newService()
      try {
        const wsId = 'ws-worker-' + shape
        service.upsertWorkspace({ id: wsId, title: shape, paths: ['/tmp/' + wsId] })
        const worker = await registerBoundAgent(service, wsId, 'sess-worker-' + shape, { name: 'tns-worker-work', win: 0, pane: 2 }, ['dev', 'reviewer', 'qa'])
        const peer = await registerBoundAgent(service, wsId, 'sess-peer-' + shape, { name: 'tns-worker-peer', win: 0, pane: 3 }, ['dev', 'reviewer', 'qa'])
        const status = ['draft', 'blocked', 'done', 'cancelled', 'changes_required', 'qa_failed'].includes(shape) ? shape : shape === 'review' || shape === 'self-review' ? 'ready_for_review' : shape === 'qa' ? 'ready_for_qa' : 'ready'
        const metadata: Record<string, unknown> = { assignedAgentId: shape === 'peer' ? peer.id : worker.id, requiredRoles: [shape === 'review' || shape === 'self-review' ? 'reviewer' : shape === 'qa' ? 'qa' : shape === 'wrong-role' ? 'lead' : 'dev'] }
        if (shape === 'routing-peer') { delete metadata.assignedAgentId; metadata.routing = { assignedAgentId: peer.id } }
        if (shape === 'task-human') metadata.waitingForHumanReason = 'Operator approval pending'
        if (shape === 'self-review') metadata.lastImplementerAgentId = worker.id
        if (shape === 'held') metadata.releaseExecution = 'hold'
        if (shape === 'family-disabled') metadata.eligibility = { families: ['codex'] }
        const task = shape === 'none' ? null : createTaskInStatus(service, db, wsId, 'Recipient task', status, metadata)
        if (shape === 'routing-peer' && task) db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...task.metadata, ...metadata }), task.id)
        if (shape === 'held' && task) db.raw().prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', task.id)
        if (shape === 'waiting-human') {
          const row = db.raw().prepare('SELECT metadata_json FROM agent_instances WHERE id = ?').get(worker.id) as any
          db.raw().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.metadata_json || '{}'), activityState: 'waiting_for_human' }), worker.id)
        }
        if (shape === 'dependency' && task) {
          const prerequisite = createTaskInStatus(service, db, wsId, 'Unfinished dependency', 'blocked', { requiredRoles: ['dev'] })
          await service.addTaskDependencyAsync({ taskId: task.id, dependsOnTaskId: prerequisite.id })
        }
        calls.length = 0
        const result = await sendRoutine(service, wsId, worker, task?.id || 'idle-checkin')
        const shouldSend = ['ready', 'changes_required', 'qa_failed', 'review', 'qa'].includes(shape)
        assert.equal(result.ok, shouldSend)
        assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, shouldSend ? 1 : 0)
        if (shape === 'held') assert.equal(result.reason, 'release_task_held')
        else if (!shouldSend) assert.match(result.reason, /no_executable_worker_work|agent_waiting_for_human/)
      } finally { await db.close() }
    })
  }
})

test('role attention revalidates peer ownership after its initial queue selection', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-worker-role-peer'
    service.upsertWorkspace({ id: wsId, title: '318e peer-owned QA race shape', paths: ['/tmp/' + wsId] })
    const worker = await registerBoundAgent(service, wsId, 'sess-worker-role', { name: 'tns-worker-work', win: 0, pane: 2 }, ['qa'])
    const peer = await registerBoundAgent(service, wsId, 'sess-peer-role', { name: 'tns-worker-peer', win: 0, pane: 3 }, ['qa'])
    const task = createTaskInStatus(service, db, wsId, 'QA assigned to worker during selection', 'ready_for_qa', { requiredRoles: ['qa'], assignedAgentId: worker.id })
    createTaskInStatus(service, db, wsId, 'Unrelated unassigned QA', 'ready_for_qa', { requiredRoles: ['qa'] })
    const original = (service as any).resolveAgentTerminalWakeabilityAsync.bind(service)
    ;(service as any).resolveAgentTerminalWakeabilityAsync = async (...args: any[]) => {
      const result = await original(...args)
      db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...task.metadata, assignedAgentId: peer.id, routing: { assignedAgentId: peer.id, qaAssignedAgentId: peer.id } }), task.id)
      return result
    }
    calls.length = 0
    await service.handleChannelAttentionWakeAsync({ topic: `workspace/${wsId}/role/qa`, message: 'QA attention', metadata: { taskId: task.id } })
    assert.equal(calls.filter(c => c[0] === 'paste-buffer' && c.includes('tns-worker-work:0.2')).length, 0)
  } finally { await db.close() }
})

test('work eligibility is refreshed after asynchronous pane checks before paste', async (t) => {
  for (const mutation of ['peer', 'done', 'blocked', 'held', 'dependency']) {
    await t.test(mutation, async () => {
      const { db, service, calls } = await newService()
      try {
        const wsId = 'ws-worker-race-' + mutation
        service.upsertWorkspace({ id: wsId, title: mutation, paths: ['/tmp/' + wsId] })
        const worker = await registerBoundAgent(service, wsId, 'sess-race-' + mutation, { name: 'tns-worker-work', win: 0, pane: 2 })
        const task = createTaskInStatus(service, db, wsId, 'Initially executable', 'ready', { requiredRoles: ['dev'], assignedAgentId: worker.id })
        const original = (service as any).hasLiveBoundSessionProcessAsync.bind(service)
        ;(service as any).hasLiveBoundSessionProcessAsync = async (...args: any[]) => {
          const alive = await original(...args)
          if (mutation === 'peer') db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...task.metadata, assignedAgentId: 'live-peer', routing: { assignedAgentId: 'live-peer' } }), task.id)
          else if (mutation === 'held') db.raw().prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', task.id)
          else if (mutation === 'dependency') {
            const prerequisite = createTaskInStatus(service, db, wsId, 'Late dependency', 'blocked', {})
            await service.addTaskDependencyAsync({ taskId: task.id, dependsOnTaskId: prerequisite.id })
          } else db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run(mutation, task.id)
          return alive
        }
        calls.length = 0
        const result = await sendRoutine(service, wsId, worker, task.id)
        assert.equal(result.ok, false)
        assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 0)
        assert.equal(result.reason, 'no_executable_worker_work')
      } finally { await db.close() }
    })
  }
})

test('watchdog resumes only its currently owned executable active task', async (t) => {
  for (const shape of ['active', 'done', 'peer', 'human']) {
    await t.test(shape, async () => {
      const { db, service, calls } = await newService()
      try {
        const wsId = 'ws-worker-watchdog-' + shape
        service.upsertWorkspace({ id: wsId, title: shape, paths: ['/tmp/' + wsId] })
        const worker = await registerBoundAgent(service, wsId, 'sess-watchdog-' + shape, { name: 'tns-worker-work', win: 0, pane: 2 })
        const task = createTaskInStatus(service, db, wsId, 'Watchdog task', shape === 'done' ? 'done' : 'in_progress', { requiredRoles: ['dev'], assignedAgentId: shape === 'peer' ? 'peer' : worker.id, ...(shape === 'human' ? { waitingForHumanApprovalId: 'pending-approval' } : {}) })
        const binding = await (service as any).getTerminalBinding(worker.id, wsId)
        calls.length = 0
        const result = await (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent: worker, binding, target: 'tns-worker-work:0.2', taskId: task.id, title: 'Resume stalled task', reason: 'session_watchdog_stall_resume' })
        assert.equal(result.ok, shape === 'active')
        assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, shape === 'active' ? 1 : 0)
      } finally { await db.close() }
    })
  }
})

test('watchdog does not paste a QA wake while a current PASS needs a lead completion decision', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-qa-policy-wake'
    service.upsertWorkspace({ id: wsId, title: 'QA policy', paths: ['/tmp/' + wsId] })
    const worker = await registerBoundAgent(service, wsId, 'sess-qa-policy-wake', { name: 'tns-worker-work', win: 0, pane: 2 }, ['qa'])
    const task = createTaskInStatus(service, db, wsId, 'QA waiting for policy', 'qa_in_progress', {
      requiredRoles: ['qa'], assignedAgentId: worker.id, lastImplementerAgentId: 'dev-peer', lastReviewerAgentId: 'review-peer'
    })
    await service.addQaResultAsync({ workspaceId: wsId, taskId: task.id, agentId: worker.id, outcome: 'pass', executedChecks: ['source review'] })
    const binding = await (service as any).getTerminalBinding(worker.id, wsId)
    calls.length = 0
    const result = await (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent: worker, binding, target: 'tns-worker-work:0.2', taskId: task.id, title: 'Resume stalled QA', reason: 'session_watchdog_stall_resume' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'no_executable_worker_work')
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 0)
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, worker.id)
  } finally { await db.close() }
})

test('post-handoff check-in is silent when no next task exists', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-worker-handoff-empty'
    service.upsertWorkspace({ id: wsId, title: 'Empty handoff', paths: ['/tmp/' + wsId] })
    const worker = await registerBoundAgent(service, wsId, 'sess-empty-handoff', { name: 'tns-worker-work', win: 0, pane: 2 })
    const task = createTaskInStatus(service, db, wsId, 'Completed handoff', 'done', { assignedAgentId: worker.id, requiredRoles: ['dev'] })
    calls.length = 0
    await (service as any).maybeAutoContinueActorAsync({ workspaceId: wsId, actorAgentId: worker.id, fromStatus: 'in_progress', toStatus: 'done', taskId: task.id, title: task.title })
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 0)
    assert.ok(schedulerRows(service, wsId).some(row => row.message?.includes('no_executable_worker_work')))
  } finally { await db.close() }
})

test('auxiliary queue reads cannot hide a later assignment change', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-worker-capability-race'
    service.upsertWorkspace({ id: wsId, title: 'Auxiliary read race', paths: ['/tmp/' + wsId] })
    const worker = await registerBoundAgent(service, wsId, 'sess-capability-race', { name: 'tns-worker-work', win: 0, pane: 2 })
    const task = createTaskInStatus(service, db, wsId, 'Selected before auxiliary read', 'ready', { requiredRoles: ['dev'], assignedAgentId: worker.id })
    const original = service.listCapabilityMatrixAsync.bind(service)
    service.listCapabilityMatrixAsync = async () => {
      const capabilities = await original()
      db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...task.metadata, assignedAgentId: 'peer', routing: { assignedAgentId: 'peer' } }), task.id)
      return capabilities
    }
    calls.length = 0
    const result = await sendRoutine(service, wsId, worker, task.id)
    assert.equal(result.ok, false)
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 0)
  } finally { await db.close() }
})
