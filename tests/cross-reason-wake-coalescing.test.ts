process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

/**
 * Task e80e2ca7. Observed live on cl-codorq-iota: a direct assignment wake and a role/dev
 * attention wake for the SAME task reached the pane about five seconds apart as two byte-identical
 * `codorq-wake: automated runtime check-in` prompts. Per-pane coalescing existed but keyed on the
 * reason code, and those two paths carry different reason codes -- so nothing ever compared what
 * the pane was actually being told.
 */

const WS = 'ws-cross-reason'

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    backgroundTimersDisabled: true
  } as never)
  service.upsertWorkspace({ id: WS, title: 'Cross reason', paths: [`/tmp/${WS}`] })
  return { db, service }
}

async function boundAgent(service: MemoryService) {
  const agent = await service.registerAgentInstance({
    workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'sess-cross'
  } as never)
  const binding = await service.createTerminalBinding({
    workspaceId: WS,
    agentId: agent.id,
    sessionId: 'sess-cross',
    tmuxSessionName: 'tns-cross',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  return { agent, binding }
}

function makeTask(service: MemoryService, agentId: string, title: string) {
  return service.createTask({
    listId: `work::workspace-${WS}`,
    title,
    status: 'ready',
    metadata: {
      workspaceId: WS, requiredRoles: ['dev'], assignedAgentId: agentId,
      acceptanceCriteria: ['a'], testPlan: ['b']
    }
  })
}

async function send(
  service: MemoryService,
  agent: unknown,
  binding: unknown,
  input: { taskId: string; title: string; reason: string; prompt?: string }
) {
  return (service as never as {
    sendWakeToBindingAsync(i: unknown): Promise<{ ok: boolean; reason?: string }>
  }).sendWakeToBindingAsync({
    workspaceId: WS,
    agent,
    binding,
    target: 'tns-cross:0.1',
    prompt: input.prompt ?? AUTOMATED_WAKE_PROMPT,
    taskId: input.taskId,
    title: input.title,
    reason: input.reason,
    skipTerminalInjection: true
  })
}

const schedulerRows = (service: MemoryService) =>
  service.listChannelHistory(`workspace/${WS}/scheduler`, 40)
    .map((row) => row.message)
    .filter((m): m is string => typeof m === 'string')

test('the live sequence: an assignment wake then a role-attention wake for the same task is one prompt', async () => {
  const { db, service } = await newService()
  try {
    const { agent, binding } = await boundAgent(service)
    const task = makeTask(service, agent.id, 'P0: clear stale assignedClaim tracking')

    const assignment = await send(service, agent, binding, {
      taskId: task.id, title: task.title, reason: 'assigned_claim'
    })
    assert.equal(assignment.ok, true, 'the first prompt reaches the pane')

    // Seconds later, the role/dev channel raises attention for the same task. Different reason
    // code, identical text.
    const roleAttention = await send(service, agent, binding, {
      taskId: task.id, title: task.title, reason: 'role_attention'
    })
    assert.equal(roleAttention.ok, false, 'the pane is not told the same thing twice')
    assert.equal(roleAttention.reason, 'coalesced_equivalent_wake')

    // AC3: the record must name BOTH reason codes and which rule fired, or a cross-reason
    // coalesce is indistinguishable from an ordinary repeat.
    const coalesced = schedulerRows(service).find((m) => m.includes('coalesced_equivalent_wake'))
    assert.ok(coalesced, 'the refusal is recorded')
    assert.match(coalesced!, /same_prompt_text/)
    assert.match(coalesced!, /role_attention/)
    assert.match(coalesced!, /assigned_claim/)
  } finally {
    await db.close()
  }
})

test('semantic scope is the pane, not the task: the same generic text about another task is still one prompt', async () => {
  const { db, service } = await newService()
  try {
    const { agent, binding } = await boundAgent(service)
    const first = makeTask(service, agent.id, 'First task')
    const second = makeTask(service, agent.id, 'Second task')

    assert.equal((await send(service, agent, binding, {
      taskId: first.id, title: first.title, reason: 'assigned_claim'
    })).ok, true)

    // Deliberate scope decision. The generic check-in prompt names no task -- it says "run
    // workspace_my_work and resume". Sending that sentence again about a different task tells the
    // agent nothing it will not already find in the check-in it has been asked to run.
    const other = await send(service, agent, binding, {
      taskId: second.id, title: second.title, reason: 'role_attention'
    })
    assert.equal(other.reason, 'coalesced_equivalent_wake')
  } finally {
    await db.close()
  }
})

test('a distinct urgent instruction is delivered even with a check-in prompt outstanding', async () => {
  const { db, service } = await newService()
  try {
    const { agent, binding } = await boundAgent(service)
    const task = makeTask(service, agent.id, 'Some task')

    assert.equal((await send(service, agent, binding, {
      taskId: task.id, title: task.title, reason: 'assigned_claim'
    })).ok, true)

    const urgent = await send(service, agent, binding, {
      taskId: task.id,
      title: 'Stop and re-read the finding',
      reason: 'changes_required',
      prompt: 'codorq-wake: your task was rejected in review, read finding 0146a114 before continuing'
    })
    assert.equal(urgent.ok, true, `different words must get through (refused: ${JSON.stringify(urgent)})`)
  } finally {
    await db.close()
  }
})

test('a promptless attention event is not equivalent to another promptless one', async () => {
  const { db, service } = await newService()
  try {
    const { agent, binding } = await boundAgent(service)
    const task = makeTask(service, agent.id, 'Some task')

    // With no text there is nothing to compare, so these must fall back to reason equivalence
    // rather than all collapsing into one "promptless" bucket.
    assert.equal((await send(service, agent, binding, {
      taskId: task.id, title: task.title, reason: 'assigned_claim', prompt: ''
    })).ok, true)
    const different = await send(service, agent, binding, {
      taskId: task.id, title: task.title, reason: 'stage_return', prompt: ''
    })
    assert.notEqual(different.reason, 'coalesced_equivalent_wake')
  } finally {
    await db.close()
  }
})
