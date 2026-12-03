process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { MemoryService } from '../src/core/service.js'
import { taskMirrorPath } from '../src/core/task-file-mirror.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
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

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// Pane fixtures shaped like a real Claude Code composer. Legacy call-index sequences could not align
// with multiple capture-pane reads per tick (input inspection with -e, observation, verification);
// state-driven panes model realistic busy and idle turn states directly.
const BUSY_PANE = '✻ Puzzling… (12s · ↓ 1.2k tokens)\n────────────────\n❯ \n────────────────\n'
const IDLE_PANE = '● Done.\n\n────────────────\n❯ \n────────────────\n'
const INPUT_PANE = 'agent idle\n> draft a reply to the operator'

// A capture source is either a fixed sequence (legacy) or a function over mutable test state.
// Wake preflight, context policy and verification all read the pane, so a call-index sequence
// cannot be aligned with the phase a test means to exercise; state-driven panes can.
type CaptureSource = string[] | (() => string)

async function ensureAgentTopicSession(service: MemoryService, wsId: string, agentId: string) {
  // addMessageAsync has a sessions foreign key; production posts go through ensureControlTopicAsync.
  const topic = `workspace/${wsId}/agent/${agentId}`
  await service.upsertSessionAsync({ id: topic, title: topic, agent: 'system', metadata: { type: 'instructions', workspaceId: wsId } })
}

async function newService(captureStdouts: CaptureSource = []) {
  const calls: string[][] = []
  let captureIndex = 0
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => provider.familyOf(target) === 'claude' })
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    dataDir: testFixturePath('channel-attention-wake'),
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
      if (args[0] === 'capture-pane' && typeof captureStdouts === 'function') {
        return { status: 0, stdout: captureStdouts(), stderr: '' }
      }
      if (args[0] === 'capture-pane' && typeof captureStdouts !== 'function' && captureStdouts.length > 0) {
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
  if (!bind) {
    // Session start materializes a binding for the live pane; an unbound agent has since lost both.
    const materialized = await service.getTerminalBinding(agent.id, wsId)
    if (materialized) await service.deleteTerminalBinding(materialized.id)
    providers.get(service)?.retire(namespacedPaneId(tmux.pane))
  }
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

test('channel post to an agent topic wakes that live bound agent', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-agent'
    service.upsertWorkspace({ id: wsId, title: 'CAW agent', paths: ['/tmp/ws-caw-agent'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-a', win: 0, pane: 1 })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Please pick up the assigned task',
      metadata: { taskId: 'task-abc' }
    })

    assert.ok(
      calls.some((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-caw-a:0.1')),
      'agent-topic wake pastes the wake prompt into the target pane'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('Scheduler wake sent') && row.message.includes(dev.id)
      ),
      'agent-topic wake records a sent audit row'
    )
  } finally {
    await db.close()
  }
})

test('channel handoff with assignment intent makes the task visible in assignedToMe', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-handoff'
    service.upsertWorkspace({ id: wsId, title: 'CAW handoff', paths: ['/tmp/ws-caw-handoff'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-h', win: 0, pane: 1 }, ['dev'])
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Handoff target task',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: `Assigned: Handoff target task (${task.id})`,
      metadata: { taskId: task.id, leadAssignment: true }
    })

    const myWork = await service.workspaceMyWork(wsId, dev.id)
    assert.equal(myWork.ok, true)
    assert.ok(
      myWork.assignedToMe.some((t) => t.id === task.id),
      'assignment-intent handoff makes the task durably visible in assignedToMe'
    )
    assert.ok(
      calls.some((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-caw-h:0.1')),
      'the now-assigned agent is still woken'
    )
  } finally {
    await db.close()
  }
})

test('channel handoff for a role-mismatched task is not force-assigned and does not wake the agent', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-handoff-mismatch'
    service.upsertWorkspace({ id: wsId, title: 'CAW handoff mismatch', paths: ['/tmp/ws-caw-handoff-mismatch'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-hm', win: 0, pane: 1 }, ['dev'])
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Reviewer-only task',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: `Assigned: Reviewer-only task (${task.id})`,
      metadata: { taskId: task.id, leadAssignment: true }
    })

    const myWork = await service.workspaceMyWork(wsId, dev.id)
    assert.equal(myWork.ok, true)
    assert.ok(
      !myWork.assignedToMe.some((t) => t.id === task.id),
      'a role-mismatched task is not force-assigned by a channel handoff'
    )
    assert.ok(
      !calls.some((c) => c[0] === 'paste-buffer'),
      'the agent is not woken to an empty queue when the assignment handoff cannot be applied'
    )
    assert.ok(
      service.listChannelHistory(`workspace/${wsId}/lead`, 50).some((row) =>
        typeof row.message === 'string' && row.message.includes('Channel task handoff') && row.message.includes('not applied')
      ),
      'a non-assignment diagnostic explains why the handoff was not applied'
    )
  } finally {
    await db.close()
  }
})

test('channel post to a role topic wakes eligible role agents that own assigned actionable work', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-role'
    service.upsertWorkspace({ id: wsId, title: 'CAW role', paths: ['/tmp/ws-caw-role'] })
    const reviewer = await registerBoundAgent(service, wsId, 'sess-rev', { name: 'tns-codorq-caw-r', win: 0, pane: 2 }, ['reviewer'])
    await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-r', win: 0, pane: 3 }, ['dev'])
    createTaskInStatus(service, db, wsId, 'Reviewer-role task assigned to the reviewer', 'ready_for_review', {
      requiredRoles: ['reviewer'],
      assignedAgentId: reviewer.id
    })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/reviewer`,
      message: 'Review queue needs attention'
    })

    assert.ok(
      calls.some((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-caw-r:0.2')),
      'role-topic wake pastes into the reviewer pane'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('Scheduler wake sent') && row.message.includes(reviewer.id)
      ),
      'role-topic wake records a sent audit row for the eligible reviewer'
    )
  } finally {
    await db.close()
  }
})

test('role attention does not wake QA for hidden legacy qa_failed work', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-qa-failed'
    service.upsertWorkspace({ id: wsId, title: 'CAW QA failed', paths: ['/tmp/ws-caw-qa-failed'] })
    const qa = await registerBoundAgent(service, wsId, 'sess-qa', { name: 'tns-codorq-caw-qf', win: 0, pane: 2 }, ['reviewer', 'qa'])
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-qf', win: 0, pane: 3 }, ['dev'])
    const reviewer = await registerBoundAgent(service, wsId, 'sess-reviewer', { name: 'tns-codorq-caw-qf', win: 0, pane: 4 }, ['reviewer'])
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Legacy failed QA awaiting an implementer',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
    const queue = await service.workspaceMyWork(wsId, qa.id)
    assert.equal(queue.ok, true)
    if (queue.ok) {
      assert.equal(queue.assignedToMe.length, 0)
      assert.equal(Object.values(queue.readyForMyRoles).flat().length, 0)
    }
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/qa`,
      message: 'Unrelated QA channel update'
    })

    // The valid implementation fix owner may receive its pending task_updated wake.
    // This role broadcast must leave the QA recipient's pane untouched.
    assert.equal(calls.filter(call => call[0] === 'paste-buffer' && call.includes('tns-codorq-caw-qf:0.2')).length, 0)
    assert.ok(schedulerRows(service, wsId).some((row) =>
      typeof row.message === 'string' && row.message.includes('no actionable work for role attention')
    ))
  } finally {
    await db.close()
  }
})

test('role attention does not invite the only active implementer to review their own task', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-own-review'
    service.upsertWorkspace({ id: wsId, title: 'CAW own review', paths: ['/tmp/ws-caw-own-review'] })
    const implementer = await registerBoundAgent(service, wsId, 'sess-implementer', { name: 'tns-codorq-caw-or', win: 0, pane: 2 }, ['dev', 'reviewer'])
    const other = await registerBoundAgent(service, wsId, 'sess-other', { name: 'tns-codorq-caw-or', win: 0, pane: 3 }, ['dev'])
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Implemented by the reviewer',
      status: 'ready',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
    // The other live agent prevented a solo-workflow override at handoff, then
    // became idle. Queue-pin counting now sees only the implementer.
    db.raw().prepare('UPDATE agent_instances SET status = ? WHERE id = ?').run('idle', other.id)
    const queue = await service.workspaceMyWork(wsId, implementer.id)
    assert.equal(queue.ok, true)
    if (queue.ok) {
      assert.deepEqual(Object.values(queue.readyForMyRoles).flat().map((row) => row.id), [])
    }
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/reviewer`,
      message: 'Review queue needs attention'
    })

    assert.ok(schedulerRows(service, wsId).some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('no actionable work for role attention') &&
      row.message.includes(implementer.id)
    ))
    assert.equal(schedulerRows(service, wsId).some((row) =>
      row.metadata?.reason === 'channel_attention_role_topic' && row.metadata?.kind === 'scheduler_wake_sent'
    ), false)
  } finally {
    await db.close()
  }
})

test('channel post to a role topic does not wake a role agent with no actionable work', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-role-idle'
    service.upsertWorkspace({ id: wsId, title: 'CAW role idle', paths: ['/tmp/ws-caw-role-idle'] })
    const reviewer = await registerBoundAgent(service, wsId, 'sess-rev', { name: 'tns-codorq-caw-ri', win: 0, pane: 2 }, ['reviewer'])
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/reviewer`,
      message: 'Routing note about a task owned by someone else'
    })

    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer').length,
      0,
      'no injection into a role holder with an empty queue'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('no actionable work for role attention') &&
        row.message.includes(reviewer.id)
      ),
      'the role-broadcast gate records a skipped audit row'
    )
  } finally {
    await db.close()
  }
})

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

test('role-topic wake stays quiet for idle role holders whose only role-matched work is unassigned or pinned elsewhere', async () => {
  // Live repro (2026-09-25 10:46 UTC): stale qa_failed tasks with no top-level assignee, and a
  // changes_required task routed to Gamma, made the role gate treat every idle dev agent as
  // having work, so each task_updated mirror on role/dev paged Alpha and Eta to empty queues.
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-role-no-work'
    service.upsertWorkspace({ id: wsId, title: 'CAW role no work', paths: ['/tmp/ws-caw-role-no-work'] })
    const alpha = await registerBoundAgent(service, wsId, 'sess-alpha', { name: 'tns-codorq-caw-nw', win: 0, pane: 2 }, ['dev', 'reviewer'])
    const gamma = await registerBoundAgent(service, wsId, 'sess-gamma', { name: 'tns-codorq-caw-nw', win: 0, pane: 3 }, ['dev'])
    const eta = await registerBoundAgent(service, wsId, 'sess-eta', { name: 'tns-codorq-caw-nw', win: 0, pane: 4 }, ['dev'])
    const staleQaFailed = createTaskInStatus(service, db, wsId, 'Stale qa_failed from a departed implementer', 'qa_failed', {
      requiredRoles: ['dev'],
      lastImplementerAgentId: 'claude-departed-561',
      routing: { implementationAssignedAgentId: 'claude-departed-561' }
    })
    createTaskInStatus(service, db, wsId, 'Fix routed to Gamma', 'changes_required', {
      requiredRoles: ['dev'],
      routing: { implementationAssignedAgentId: gamma.id }
    })
    createTaskInStatus(service, db, wsId, 'Gamma active work', 'in_progress', {
      requiredRoles: ['dev'],
      assignedAgentId: gamma.id
    })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/dev`,
      message: `${staleQaFailed.title} -> qa_failed`,
      metadata: { event: 'task_updated', taskId: staleQaFailed.id }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no role holder is paged by unowned role work')
    const rows = schedulerRows(service, wsId)
    for (const agent of [alpha, gamma, eta]) {
      assert.ok(
        rows.some((row) =>
          typeof row.message === 'string' &&
          row.message.includes('Scheduler wake skipped') &&
          row.message.includes('no actionable work for role attention') &&
          row.message.includes(agent.id)
        ),
        `role gate records a skip for ${agent.id}`
      )
    }
  } finally {
    await db.close()
  }
})

test('role-topic wake reaches only the role holder that owns durably assigned work', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-role-owner'
    service.upsertWorkspace({ id: wsId, title: 'CAW role owner', paths: ['/tmp/ws-caw-role-owner'] })
    const owner = await registerBoundAgent(service, wsId, 'sess-owner', { name: 'tns-codorq-caw-ow', win: 0, pane: 2 }, ['dev'])
    const bystander = await registerBoundAgent(service, wsId, 'sess-bystander', { name: 'tns-codorq-caw-ow', win: 0, pane: 3 }, ['dev'])
    createTaskInStatus(service, db, wsId, 'Owner assigned work', 'ready', {
      requiredRoles: ['dev'],
      assignedAgentId: owner.id
    })
    createTaskInStatus(service, db, wsId, 'Unassigned dev backlog', 'ready', { requiredRoles: ['dev'] })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/dev`,
      message: 'dev lane attention'
    })

    const pastes = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(pastes.length, 1, 'exactly one role holder is paged')
    assert.ok(pastes[0].includes('tns-codorq-caw-ow:0.2'), 'the paged pane is the owner of the assigned task')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('no actionable work for role attention') &&
        row.message.includes(bystander.id)
      ),
      'the bystander is skipped although unassigned dev backlog matches its role'
    )
  } finally {
    await db.close()
  }
})

test('channel wake defers while operator input is present in the pane', async () => {
  const { db, service, calls } = await newService(['agent idle\n> draft a reply to the operator'])
  try {
    const wsId = 'ws-caw-userinput'
    service.upsertWorkspace({ id: wsId, title: 'CAW user input', paths: ['/tmp/ws-caw-userinput'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-u', win: 0, pane: 1 })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Routing instruction'
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no injection while operator is typing')
    assert.ok(calls.some((c) => c[0] === 'capture-pane'), 'guard probes the pane before injecting')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('user_input_present')
      ),
      'user-input guard records a skipped audit row'
    )
  } finally {
    await db.close()
  }
})

test('channel wake is suppressed while the workspace is paused', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-paused'
    service.upsertWorkspace({ id: wsId, title: 'CAW paused', paths: ['/tmp/ws-caw-paused'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-p', win: 0, pane: 1 })
    await service.setWorkspaceStatusAsync(wsId, 'paused')
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Routing instruction during pause'
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no injection into a paused workspace pane')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('paused')
      ),
      'paused suppression records skipped evidence'
    )
  } finally {
    await db.close()
  }
})

test('channel wake to an unbound agent records a no-terminal-control skip and stays durable', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-nobind'
    service.upsertWorkspace({ id: wsId, title: 'CAW no binding', paths: ['/tmp/ws-caw-nobind'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-caw-n', win: 0, pane: 1 }, ['dev'], false)
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Routing instruction with no binding'
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no injection without a terminal binding')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes(dev.id)
      ),
      'missing-binding wake records a skipped audit row for the agent'
    )
  } finally {
    await db.close()
  }
})

test('observedowner+idle: addressed direct message to a live idle in_progress owner delivers a guarded check-in without overriding its claim while routine role-pull stays blocked', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-caw-owner-idle'
    service.upsertWorkspace({ id: wsId, title: 'CAW owner idle', paths: ['/tmp/ws-caw-owner-idle'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-owner', { name: 'tns-codorq-caw-oi', win: 0, pane: 1 })
    const ownedTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Owned active implementation task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    assert.equal(
      existsSync(taskMirrorPath(testFixturePath('channel-attention-wake'), wsId, ownedTask.id)),
      true,
      'task mirrors stay inside the owned fixture dataDir, not the real ~/.codorq'
    )
    await service.updateTaskAsync({
      id: ownedTask.id,
      status: 'in_progress',
      actorAgentId: dev.id
    })
    const unrelatedReadyTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Unrelated ready backlog task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    calls.length = 0

    // Routine role broadcast to dev must remain blocked. The broadcast gate only pages a role holder
    // that owns ASSIGNED actionable work; the owner's in_progress claim and the unassigned ready
    // backlog do not qualify, so it is skipped before the occupation guard is even reached.
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/dev`,
      message: 'Generic role broadcast for dev'
    })
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'routine role broadcast must not wake occupied owner')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('no actionable work for role attention') &&
        row.message.includes(dev.id)
      ),
      'routine role broadcast records a skip for the occupied owner'
    )

    // Addressed direct message to the same idle in_progress owner (with taskId + leadAssignment) succeeds without overriding its claim.
    calls.length = 0
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Continuation confirmed: proceed with owned task integration',
      metadata: {
        taskId: ownedTask.id,
        leadAssignment: true
      }
    })

    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-caw-oi:0.1')).length,
      1,
      'addressed follow-up instruction to live idle in_progress owner delivers guarded check-in'
    )
    const afterOwned = await service.getTaskByIdAsync(ownedTask.id)
    assert.equal(afterOwned?.status, 'in_progress', 'owned task remains in_progress')
    assert.equal(afterOwned?.metadata?.assignedAgentId, dev.id, 'owned task claim is preserved without mutation')
    const afterUnrelated = await service.getTaskByIdAsync(unrelatedReadyTask.id)
    assert.equal(afterUnrelated?.metadata?.assignedAgentId, undefined, 'unrelated ready task is not self-dispatched to occupied owner')
  } finally {
    await db.close()
  }
})

test('actualbusy->idle: addressed direct message to a busy or input/modal owner is deferred without Enter/ACK, survives owner task writes and >maxAttempts busy passes, and redelivered once idle', async () => {
  // The pane is driven by test state, not call order: busy -> operator input -> idle.
  let pane = BUSY_PANE
  const { db, service, calls } = await newService(() => pane)
  try {
    const wsId = 'ws-caw-busy-to-idle'
    service.upsertWorkspace({ id: wsId, title: 'CAW busy to idle', paths: ['/tmp/ws-caw-busy-to-idle'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-busy', { name: 'tns-codorq-caw-bi', win: 0, pane: 1 })
    const ownedTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Busy owner task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    await service.updateTaskAsync({
      id: ownedTask.id,
      status: 'in_progress',
      actorAgentId: dev.id
    })
    calls.length = 0

    // Post durable channel message + trigger attention while pane is actively working.
    await ensureAgentTopicSession(service, wsId, dev.id)
    await service.addMessageAsync({
      sessionId: `workspace/${wsId}/agent/${dev.id}`,
      role: 'user',
      content: 'Resume once your current turn finishes',
      metadata: { taskId: ownedTask.id }
    })
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Resume once your current turn finishes',
      metadata: { taskId: ownedTask.id }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no paste while pane is working')
    assert.equal(
      calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter')).length,
      0,
      'no Enter sent after busy probe refusal'
    )

    // While busy, the owner emits routine task_activity_ping and task_update writes;
    // these prove liveness, not channel consumption, so they must NOT drop the deferred wake.
    await service.recordTaskActivityHeartbeatAsync({
      workspaceId: wsId,
      actorAgentId: dev.id,
      taskId: ownedTask.id,
      note: 'Still compiling'
    })
    await service.updateTaskAsync({
      id: ownedTask.id,
      actorAgentId: dev.id,
      metadata: { progressNote: 'Halfway through implementation' }
    })

    // Six busy passes (> wakeAckMaxRetries default of 5) must defer without exhausting retry budget.
    for (let i = 0; i < 6; i++) {
      await (service as unknown as { maybeWakeIdleAgentsForWorkspaceAsync: (id: string) => Promise<void> })
        .maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    }
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no paste across 6 busy ticks')

    // Next tick: pane has operator input -> still deferred, no injection.
    pane = INPUT_PANE
    await (service as unknown as { maybeWakeIdleAgentsForWorkspaceAsync: (id: string) => Promise<void> })
      .maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no paste while operator input is present')

    // Final tick: pane is now idle -> queued addressed attention is redelivered exactly once!
    pane = IDLE_PANE
    await (service as unknown as { maybeWakeIdleAgentsForWorkspaceAsync: (id: string) => Promise<void> })
      .maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-caw-bi:0.1')).length,
      1,
      'queued addressed wake redelivers once the owner pane becomes idle after task writes and >maxAttempts busy ticks'
    )
  } finally {
    await db.close()
  }
})

test('wrongagent/session: queued addressed attention is cancelled if the agent session rotates before the pane goes idle', async () => {
  let pane = BUSY_PANE
  const { db, service, calls } = await newService(() => pane)
  try {
    const wsId = 'ws-caw-session-change'
    service.upsertWorkspace({ id: wsId, title: 'CAW session change', paths: ['/tmp/ws-caw-session-change'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-v1', { name: 'tns-codorq-caw-sc', win: 0, pane: 1 })
    const ownedTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Session rotation task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    await service.updateTaskAsync({
      id: ownedTask.id,
      status: 'in_progress',
      actorAgentId: dev.id
    })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Follow-up for session v1',
      metadata: { taskId: ownedTask.id }
    })
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'deferred while busy')

    // Rotate the agent to a new runtime session before the next tick, with the pane now idle.
    pane = IDLE_PANE
    // A real rotation is a new runtime session start in the same pane (the original fixture called
    // updateAgentInstanceAsync with a sessionId it ignores, so no rotation ever happened).
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-dev-v2',
      tmuxSessionName: 'tns-codorq-caw-sc',
      primaryWindowIndex: 0,
      primaryPaneId: namespacedPaneId(1)
    })
    assert.equal((await service.getAgentInstanceByIdAsync(dev.id))?.sessionId, 'sess-dev-v2', 'the fixture actually rotated the session')

    await (service as unknown as { maybeWakeIdleAgentsForWorkspaceAsync: (id: string) => Promise<void> })
      .maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'queued wake is not redelivered after session rotation')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('addressed_wake_cancelled_session_changed')
      ),
      'session rotation records addressed_wake_cancelled_session_changed audit row'
    )
  } finally {
    await db.close()
  }
})

test('duplicate/unreadmessage: duplicate addressed posts coalesce while busy and wake delivery does not mark channel message read before agent check-in', async () => {
  let pane = BUSY_PANE
  const { db, service, calls } = await newService(() => pane)
  try {
    const wsId = 'ws-caw-dup-unread'
    service.upsertWorkspace({ id: wsId, title: 'CAW dup unread', paths: ['/tmp/ws-caw-dup-unread'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-dup', { name: 'tns-codorq-caw-du', win: 0, pane: 1 })
    const ownedTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Duplicate and unread verification task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    await service.updateTaskAsync({
      id: ownedTask.id,
      status: 'in_progress',
      actorAgentId: dev.id
    })

    // Establish initial verified owner check-in before the follow-up message arrives.
    const ownerService = service.withMcpSession('mcp-dev-dup', undefined, 'sess-dev-dup')
    await ownerService.workspaceMyWork(wsId, dev.id, 10, { callerVerified: true })
    calls.length = 0

    // Persist the addressed channel message and send duplicate attention wakes while busy.
    await ensureAgentTopicSession(service, wsId, dev.id)
    await service.addMessageAsync({
      sessionId: `workspace/${wsId}/agent/${dev.id}`,
      role: 'user',
      content: 'Important follow-up instruction for active owner',
      metadata: { taskId: ownedTask.id }
    })
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Important follow-up instruction for active owner',
      metadata: { taskId: ownedTask.id }
    })
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Important follow-up instruction for active owner',
      metadata: { taskId: ownedTask.id }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'both duplicate posts deferred while busy')

    // Unverified workspace_my_work reads (e.g. pane-title sync with callerVerified: false or cockpit routes)
    // during the busy window must NOT discard the queued wake or reset the owner check-in clock.
    await ownerService.workspaceMyWork(wsId, dev.id, 5, { detail: 'compact', callerVerified: false })
    await service.workspaceMyWork(wsId, dev.id, 5, { detail: 'compact', includeRecentResults: false })

    // Now pane is idle: redelivers exactly once.
    pane = IDLE_PANE
    await (service as unknown as { maybeWakeIdleAgentsForWorkspaceAsync: (id: string) => Promise<void> })
      .maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-caw-du:0.1')).length,
      1,
      'coalesced pending wake delivers exactly once when idle even after unverified workspace_my_work reads'
    )

    // Delivering the terminal wake must NOT have marked the message read. The durable check-in inbox
    // is the unread contract: showing a page never acknowledges, so the message stays pending through
    // the recipient's own verified check-in until it passes that page's cursor as acknowledgeCursor.
    const pendingFollowUp = (work: Awaited<ReturnType<typeof ownerService.workspaceMyWork>>) => {
      assert.ok(work.ok, 'the check-in succeeds')
      const inbox = work.inbox
      assert.ok(inbox, 'a verified check-in carries the durable inbox')
      return inbox.items.some((item) =>
        item.topic === `workspace/${wsId}/agent/${dev.id}` &&
        item.message.includes('Important follow-up instruction for active owner'))
    }
    const myWork = await ownerService.workspaceMyWork(wsId, dev.id, 10, { callerVerified: true })
    assert.equal(myWork.ok, true)
    assert.ok(pendingFollowUp(myWork), 'the addressed message is still unread after wake delivery and a check-in that has not acknowledged it')
    const shownAgain = await ownerService.workspaceMyWork(wsId, dev.id, 10, { callerVerified: true })
    assert.ok(pendingFollowUp(shownAgain), 'showing the inbox again does not acknowledge it')
    assert.ok(shownAgain.ok && shownAgain.nextCursor)
    if (!shownAgain.ok || !shownAgain.nextCursor) return
    await ownerService.workspaceMyWork(wsId, dev.id, 10, { callerVerified: true, acknowledgeCursor: shownAgain.nextCursor })
    const afterAck = await ownerService.workspaceMyWork(wsId, dev.id, 10, { callerVerified: true })
    assert.equal(pendingFollowUp(afterAck), false, 'only the recipient acknowledging the page it read clears the message')
  } finally {
    await db.close()
  }
})

test('taskreplacement/cancel: occupied owner refuses addressed wake for a different task while idle non-owner still receives direct wakes, and queued wake cancels if owned task is cancelled', async () => {
  let pane = IDLE_PANE
  const { db, service, calls } = await newService(() => pane)
  try {
    const wsId = 'ws-caw-task-cancel'
    service.upsertWorkspace({ id: wsId, title: 'CAW task cancel', paths: ['/tmp/ws-caw-task-cancel'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-tc', { name: 'tns-codorq-caw-tc', win: 0, pane: 1 })
    const otherDev = await registerBoundAgent(service, wsId, 'sess-dev-other', { name: 'tns-codorq-caw-tc', win: 0, pane: 2 })
    const ownedTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Owned active task',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    await service.updateTaskAsync({
      id: ownedTask.id,
      status: 'in_progress',
      actorAgentId: dev.id
    })
    const differentTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Different ready task owned by another agent',
      status: 'ready',
      priority: 1,
      metadata: {
        workspaceId: wsId,
        assignedAgentId: otherDev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })
    calls.length = 0

    // Occupied owner (dev) referencing a task assigned to someone else is refused immediately.
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Check different task',
      metadata: { taskId: differentTask.id }
    })
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'occupied owner refuses addressed wake for task assigned to another agent')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('addressed_task_assigned_to_other')
      ),
      'records addressed_task_assigned_to_other skip reason for occupied owner'
    )

    // Idle agent with no active execution (otherDev) receiving a direct message citing dev's task is still delivered as at base!
    calls.length = 0
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${otherDev.id}`,
      message: 'FYI check on peer task',
      metadata: { taskId: ownedTask.id }
    })
    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-caw-tc:0.2')).length,
      1,
      'idle non-occupied recipient still receives direct wake citing another agent task'
    )

    // Queue an addressed wake for the owned task while dev's pane is busy.
    pane = BUSY_PANE
    calls.length = 0
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      message: 'Continue owned task',
      metadata: { taskId: ownedTask.id }
    })
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'deferred while busy')

    // Cancel the owned task before the pane becomes idle.
    pane = IDLE_PANE
    await service.updateTaskAsync({
      id: ownedTask.id,
      status: 'cancelled'
    })

    await (service as unknown as { maybeWakeIdleAgentsForWorkspaceAsync: (id: string) => Promise<void> })
      .maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'cancelled task prevents queued wake redelivery')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('addressed_wake_cancelled_task_cancelled')
      ),
      'records addressed_wake_cancelled_task_cancelled audit row'
    )
  } finally {
    await db.close()
  }
})

test('a non-addressed wake for the owned task stays behind the occupation gate even with requireExecutableWork false', async () => {
  const { db, service, calls } = await newService(() => IDLE_PANE)
  try {
    const wsId = 'ws-caw-non-addressed'
    service.upsertWorkspace({ id: wsId, title: 'CAW non-addressed', paths: ['/tmp/ws-caw-non-addressed'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-na', { name: 'tns-codorq-caw-na', win: 0, pane: 1 })
    const ownedTask = await service.createTaskAsync({
      listId: `work::workspace-${wsId}`,
      title: 'Owned task for a non-addressed retry',
      status: 'ready',
      priority: 1,
      metadata: { workspaceId: wsId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    await service.updateTaskAsync({ id: ownedTask.id, status: 'in_progress', actorAgentId: dev.id })
    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(binding)
    calls.length = 0

    // A scheduler retry such as assigned_not_claimed_retry also passes requireExecutableWork:false
    // for the owned task; only the addressed direct-channel path may pass the occupation gate.
    const send = (service as unknown as {
      sendWakeToBindingAsync: (input: Record<string, unknown>) => Promise<{ ok: boolean; reason?: string }>
    }).sendWakeToBindingAsync.bind(service)
    const result = await send({
      workspaceId: wsId,
      agent: await service.getAgentInstanceByIdAsync(dev.id),
      binding,
      target: 'tns-codorq-caw-na:0.1',
      prompt: 'codorq-wake: check-in',
      taskId: ownedTask.id,
      title: 'Owned task retry',
      reason: 'assigned_not_claimed_retry',
      verifiedTerminalDelivery: true,
      requireExecutableWork: false
    })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'stale_selection_agent_now_occupied')
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'the occupied owner receives no non-addressed wake')
  } finally {
    await db.close()
  }
})
