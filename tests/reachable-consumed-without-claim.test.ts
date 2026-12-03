import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { metadataView } from './support/task-metadata.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// P0 77082f79: the scheduler redrove a reachable idle Codex pane indefinitely. The pane consumed
// every wake, the P0 stayed ready and unclaimed, and after the single cycle-2 lead notice nothing
// further was recorded - the task simply remained pinned to an agent that never acted.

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

type TmuxRunner = (args: ReadonlyArray<string>) => { status: number | null; stdout: string; stderr: string }

async function newService(tmuxRunner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeAckTimeoutMs: 5,
    wakeAssignedNotClaimedTimeoutMs: 10,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args: ReadonlyArray<string>) => {
      const result = provider.merge(args, tmuxRunner(args))
      if (result.status === 0 && !result.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { ...result, stdout: 'codex\n' }
      }
      return result
    }
  })
  providers.set(service, provider)
  return { db, service }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function reachableAssignedTask(
  db: any,
  service: MemoryService,
  wsId: string,
  opts: { family?: string; roles?: string[]; status?: string; requiredRoles?: string[] } = {}
) {
  service.upsertWorkspace({ id: wsId, title: 'RCWC', paths: [`/tmp/${wsId}`] })
  const agent = await service.registerAgentInstance({
    workspaceId: wsId, family: opts.family || 'codex', roles: opts.roles || ['dev'], sessionId: `sess-${wsId}`
  })
  providers.get(service)?.declare({ id: '%900001', session: `tns-${wsId}`, window: 0, index: 0, family: opts.family || 'codex' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId, agentId: agent.id, sessionId: `sess-${wsId}`,
    tmuxSessionName: `tns-${wsId}`, primaryWindowIndex: 0, primaryPaneId: '%900001'
  })
  await service.createTerminalBinding({
    workspaceId: wsId, agentId: agent.id, sessionId: `sess-${wsId}`,
    tmuxSessionName: `tns-${wsId}`, tmuxWindowIndex: 0, tmuxPaneIndex: 0
  })
  await sleep(20)
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'P0 nobody claims',
    status: 'ready',
    actorAgent: 'human',
    metadata: {
      workspaceId: wsId,
      requiredRoles: opts.requiredRoles || ['dev'],
      assignedAgentId: agent.id,
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  })
  if (opts.status && opts.status !== 'ready') {
    // createTask only accepts draft/ready, so the stage under test is set the same way the rest of
    // this file seeds scheduler state.
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run(opts.status, task.id)
  }
  await sleep(20)
  return { agent, task }
}

// Seeds the state the sweep itself would reach after the configured number of reachable redrive
// cycles, so the cap can be exercised without replaying every alternating retry/redrive step.
function seedExpiredClaimAtCycle(db: any, service: MemoryService, taskId: string, agentId: string, cycleCount: number) {
  const current = service['getTaskById'](taskId)
  const metadata = { ...(current?.metadata || {}) } as Record<string, any>
  metadata.assignedClaim = {
    agentId,
    observedAt: new Date(Date.now() - 120_000).toISOString(),
    deadlineAt: new Date(Date.now() - 1_000).toISOString(),
    retries: 1,
    lastActionAt: new Date(Date.now() - 31_000).toISOString(),
    state: 'tracking'
  }
  metadata.assignedNotClaimed = {
    at: new Date(Date.now() - 31_000).toISOString(),
    taskId,
    targetAgentId: agentId,
    classification: 'reachable_redriven',
    action: 'redrive_wake',
    cycleCount
  }
  db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), taskId)
}

test('a reachable agent that keeps consuming wakes without claiming is unpinned with an actionable record', async () => {
  const { db, service } = await newService(() => ({ status: 0, stdout: '', stderr: '' }))
  try {
    const wsId = 'ws-rcwc'
    const { agent, task } = await reachableAssignedTask(db, service, wsId)
    seedExpiredClaimAtCycle(db, service, task.id, agent.id, 3)

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const after = service['getTaskById'](task.id)
    const view = metadataView(after)
    assert.equal(after?.metadata?.assignedAgentId, undefined, 'the pin must be released once the redrive cap is reached')
    assert.equal(view.assignedNotClaimed?.classification, 'reachable_consumed_without_claim')
    assert.equal(view.assignedNotClaimed?.action, 'unassigned_reachable_redrive_exhausted')
    assert.equal(
      view.assignedNotClaimed?.unreachable,
      false,
      'the pane answered every wake, so the record must not blame an unreachable target'
    )
    assert.equal((after?.metadata?.dispatchDecision as any)?.reasonCode, 'reachable_consumed_without_claim')
    assert.equal((after?.metadata?.dispatchDecision as any)?.outcome, 'held')
    assert.ok(
      service.listChannelHistory(`workspace/${wsId}/lead`, 30).some((row) =>
        typeof row.message === 'string' && row.message.includes('Assigned-but-not-claimed: "P0 nobody claims"')
      ),
      'the lead must be told the episode ended'
    )
  } finally {
    await db.close()
  }
})

test('a reachable agent below the cap is still redriven and keeps its pin', async () => {
  const { db, service } = await newService(() => ({ status: 0, stdout: '', stderr: '' }))
  try {
    const wsId = 'ws-rcwc-under'
    const { agent, task } = await reachableAssignedTask(db, service, wsId)
    seedExpiredClaimAtCycle(db, service, task.id, agent.id, 1)

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const after = service['getTaskById'](task.id)
    assert.equal(after?.metadata?.assignedAgentId, agent.id, 'an early cycle must not unpin the agent')
    assert.equal(after?.metadata?.dispatchDecision, undefined, 'an early cycle must not hold redispatch')
    assert.notEqual(
      metadataView(after).assignedNotClaimed?.classification,
      'reachable_consumed_without_claim'
    )
  } finally {
    await db.close()
  }
})

// Task 89bada37, the Eta lane: the stranded agent was a Claude REVIEWER holding a ready_for_review
// P0, not a Codex dev. The scheduler recorded the wake as delivered/consumed and no review claim
// followed. The episode cap has to be family- and lane-neutral, or the same strand recurs wherever
// the family-specific submit heuristics do not apply.
test('a Claude reviewer lane strands no differently than a dev lane', async () => {
  const { db, service } = await newService(() => ({ status: 0, stdout: '', stderr: '' }))
  try {
    const wsId = 'ws-rcwc-reviewer'
    const { agent, task } = await reachableAssignedTask(db, service, wsId, {
      family: 'claude',
      roles: ['reviewer'],
      status: 'ready_for_review',
      requiredRoles: ['reviewer']
    })
    seedExpiredClaimAtCycle(db, service, task.id, agent.id, 3)

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const after = service['getTaskById'](task.id)
    const view = metadataView(after)
    assert.equal(after?.metadata?.assignedAgentId, undefined, 'the reviewer pin must be released at the cap')
    assert.equal(view.assignedNotClaimed?.classification, 'reachable_consumed_without_claim')
    assert.equal(view.assignedNotClaimed?.roleLane, 'reviewer', 'the durable record must name the lane that stranded')
    assert.equal(view.assignedNotClaimed?.unreachable, false)
    assert.equal((after?.metadata?.dispatchDecision as any)?.reasonCode, 'reachable_consumed_without_claim')
    assert.equal(after?.status, 'ready_for_review', 'the task returns to its own stage queue, not to dev backlog')
  } finally {
    await db.close()
  }
})

// AC1 stated as an assertion rather than a comment: a delivery the scheduler considers successful
// still leaves the episode open. Nothing about consumed terminal input may look like a claim.
test('a successful wake delivery is never recorded as a claim', async () => {
  const { db, service } = await newService(() => ({ status: 0, stdout: '', stderr: '' }))
  try {
    const wsId = 'ws-rcwc-nodelivery'
    const { agent, task } = await reachableAssignedTask(db, service, wsId)
    seedExpiredClaimAtCycle(db, service, task.id, agent.id, 0)

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const after = service['getTaskById'](task.id)
    const claim = (after?.metadata?.assignedClaim || {}) as Record<string, unknown>
    assert.equal(after?.status, 'ready', 'a delivered wake does not advance the task')
    assert.notEqual(claim.state, 'claimed')
    assert.ok(
      claim.state === 'waking' || claim.state === 'tracking',
      `a delivered wake leaves the claim open, got ${String(claim.state)}`
    )
    assert.equal(after?.metadata?.assignedAgentId, agent.id, 'and the pin survives an early cycle')
  } finally {
    await db.close()
  }
})
