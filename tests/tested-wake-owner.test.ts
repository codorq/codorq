process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { findAssignedSchedulerWakeTask, testedWakeRefusal } from '../src/core/scheduler-wake.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { claudeComposerCapture } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

// Task 90065f8e. A tested task whose integration belongs to the lead kept waking its historical
// implementer every idle tick ("agent-wake-sent idle_tick" every two minutes), although that agent
// had nothing to do and its queue said so. A tested task wakes only its integration owner, and only
// while the integration is still owed.

const delivered = { deliveryReceipt: { integration: { state: 'released', candidateCommit: 'a'.repeat(40), targetBranch: 'main', targetCommit: 'b'.repeat(40), method: 'merge' } } }

test('the tested wake predicate names the delivery owner and stops once integration is recorded', () => {
  const tested = (metadata: Record<string, unknown>) => ({ status: 'tested' as const, metadata })
  assert.equal(testedWakeRefusal(tested({ assignedAgentId: 'beta', integrationOwnerAgentId: 'eta' }), 'beta'), 'tested_delivery_not_owned')
  assert.equal(testedWakeRefusal(tested({ assignedAgentId: 'beta', integrationOwnerAgentId: 'beta' }), 'beta'), null)
  assert.equal(testedWakeRefusal(tested({ assignedAgentId: 'beta' }), 'beta'), null, 'without a named owner the assignee owns the integration')
  assert.equal(testedWakeRefusal(tested({ assignedAgentId: 'beta', ...delivered }), 'beta'), 'tested_already_integrated')
  assert.equal(testedWakeRefusal(tested({ assignedAgentId: 'beta', deliveryReceipt: { integration: { state: 'released' } } }), 'beta'), 'tested_already_integrated')
  assert.equal(testedWakeRefusal(tested({ assignedAgentId: 'beta', deliveryReceipt: { integration: { state: 'in_progress' } } }), 'beta'), null, 'a claimed lane is still owed')
  assert.equal(testedWakeRefusal({ status: 'ready', metadata: { assignedAgentId: 'beta', integrationOwnerAgentId: 'eta', ...delivered } }, 'beta'), null, 'other stages are unaffected')

  const graph = (metadata: Record<string, unknown>) => ({
    list: null, dependencies: [],
    tasks: [{ id: 't', listId: 'l', title: 'Tested', status: 'tested', priority: 1, createdAt: '', updatedAt: '', dependsOn: [], blockedBy: [], isReady: false, metadata }]
  }) as any
  const beta = { id: 'beta', family: 'claude' }
  assert.equal(findAssignedSchedulerWakeTask(graph({ assignedAgentId: 'beta', integrationOwnerAgentId: 'eta' }), beta), null)
  assert.equal(findAssignedSchedulerWakeTask(graph({ assignedAgentId: 'beta', ...delivered }), beta), null)
  assert.equal(findAssignedSchedulerWakeTask(graph({ assignedAgentId: 'beta' }), beta)?.id, 't')
})

async function newService(dbEngine: 'sqlite' | 'postgres' = 'sqlite') {
  const calls: string[][] = []
  const provider = providerProcessFixture()
  // The agents run Claude Code. The static pane shows a pasted wake in its composer but never
  // acknowledges the submission, so a paste stays unacknowledged.
  let pasted = ''
  const buffers = new Map<string, string>()
  const runner: TmuxRunner = (args) => {
    // Calls are injection witnesses, so fixture topology answers stay out of the record.
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
    if (args[0] === 'set-buffer') buffers.set(args[2], args[args.length - 1])
    if (args[0] === 'paste-buffer') pasted = buffers.get(args[args.indexOf('-b') + 1]) ?? ''
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0\n', stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: claudeComposerCapture([`❯ ${pasted}`]), stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const db = await createTestMemoryDb({ dbEngine })
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    schedulerDisabled: true, backgroundTimersDisabled: true,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => undefined,
    dataDir: mkdtempSync(join(tmpdir(), 'codorq-tested-wake-')),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: runner
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function bound(service: MemoryService, wsId: string, session: string, pane: number, roles: Array<'lead' | 'dev'>) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles, sessionId: session })
  const tmux = { tmuxSessionName: `tns-codorq-tw-${wsId}`, primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(pane) }
  providers.get(service)?.declare({ id: tmux.primaryPaneId, session: tmux.tmuxSessionName, window: 0, index: pane, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: session, ...tmux })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: session, tmuxSessionName: tmux.tmuxSessionName, tmuxWindowIndex: 0, tmuxPaneIndex: pane, tmuxPaneId: tmux.primaryPaneId })
  return agent
}

// Writes the stored row directly: the live incident's tested state, then later delivery metadata.
async function writeTaskRow(service: MemoryService, wsId: string, taskId: string, metadata: Record<string, unknown>, status?: string) {
  const adapter = (service as any).getAdapter()
  const current = (await service.getTaskByIdAsync(taskId))!.metadata ?? {}
  const json = JSON.stringify({ ...current, ...metadata })
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('UPDATE tasks SET status = COALESCE(?, status), metadata_json = ? WHERE id = ?').run(status ?? null, json, taskId)
  } else {
    await adapter.requirePostgres().query('UPDATE tasks SET status = COALESCE($1, status), metadata_json = $2 WHERE id = $3', [status ?? null, json, taskId])
  }
  ;(service as any).invalidateCaches(wsId)
}

async function testedTask(service: MemoryService, wsId: string, title: string, metadata: Record<string, unknown>) {
  const task = await service.createTaskAsync({ listId: `work::workspace-${wsId}`, title, status: 'ready', actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git' } })
  await writeTaskRow(service, wsId, task.id, metadata, 'tested')
  return task.id
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
test(`${dbEngine}: an idle tick writes nothing to a historical implementer whose tested work belongs to another owner or is integrated`, async () => {
  const { db, service, calls } = await newService(dbEngine)
  try {
    const wsId = `tw-owner-${dbEngine}-${Date.now().toString(36)}`
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Tested wake owner', paths: [`/tmp/${wsId}`] })
    const beta = await bound(service, wsId, 'sess-beta', 1, ['dev'])
    const eta = await bound(service, wsId, 'sess-eta', 2, ['dev'])
    await testedTask(service, wsId, 'Owned by another integrator', { assignedAgentId: beta.id, lastImplementerAgentId: beta.id, integrationOwnerAgentId: eta.id })
    await testedTask(service, wsId, 'Already integrated', { assignedAgentId: beta.id, lastImplementerAgentId: beta.id, ...delivered })
    calls.length = 0

    const graph = await service.getTaskGraphAsync(`work::workspace-${wsId}`)
    assert.equal(findAssignedSchedulerWakeTask(graph, beta), null, 'the stored tasks select nothing for the historical implementer')
    for (let cycle = 0; cycle < 3; cycle++) await (service as any).runIdleWakeTick()

    assert.equal(calls.filter((call) => call[0] === 'set-buffer' || call[0] === 'paste-buffer' || call[0] === 'send-keys').length, 0,
      'no terminal write for workless tested assignments')
    const queue = await service.workspaceMyWork(wsId, beta.id, 0, { callerVerified: false }) as { ok: boolean; myInProgressCount?: number; readyForMyRolesCount?: number }
    assert.equal(queue.ok, true)
    assert.deepEqual([queue.myInProgressCount ?? 0, queue.readyForMyRolesCount ?? 0], [0, 0], 'the queue agrees: nothing actionable')
  } finally {
    await db.close()
  }
})

test(`${dbEngine}: the owner of a pending tested integration is still woken, and a receipt recorded before delivery stops it`, async () => {
  const { db, service, calls } = await newService(dbEngine)
  try {
    const wsId = `tw-pending-${dbEngine}-${Date.now().toString(36)}`
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Tested wake pending', paths: [`/tmp/${wsId}`] })
    const owner = await bound(service, wsId, 'sess-owner', 1, ['dev'])
    const taskId = await testedTask(service, wsId, 'Pending integration', { assignedAgentId: owner.id, integrationOwnerAgentId: owner.id })
    const graph = await service.getTaskGraphAsync(`work::workspace-${wsId}`)
    assert.equal(findAssignedSchedulerWakeTask(graph, owner)?.id, taskId, 'the integration owner is selected while delivery is owed')
    const [binding] = await service.listTerminalBindings(wsId)
    const send = () => (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent: owner, binding, target: `${binding.tmuxSessionName}:0.1`, taskId, title: 'Pending integration', reason: 'idle_tick'
    })
    calls.length = 0
    // Later delivery guards (submission check, tick rate limit) are outside this change; the tested
    // guard must simply let the owner's wake through.
    const first = await send()
    assert.ok(!['tested_delivery_not_owned', 'tested_already_integrated'].includes(first.reason), JSON.stringify(first))

    // The selection is stale by the time of delivery: integration landed in between.
    await writeTaskRow(service, wsId, taskId, delivered)
    ;(service as any).lastEquivalentWakeAt?.clear?.()
    calls.length = 0
    const result = await send()
    assert.deepEqual(result, { ok: false, reason: 'tested_already_integrated' })
    assert.equal(calls.filter((call) => call[0] === 'set-buffer' || call[0] === 'paste-buffer').length, 0, 'the final send re-read refuses before any write')
    assert.equal((await service.getTaskByIdAsync(taskId))?.status, 'tested', 'the task stays tested')
  } finally {
    await db.close()
  }
})

for (const scenario of ['owner_changed', 'receipt_recorded', 'still_owed'] as const) {
test(`${dbEngine}: a tested ownership change during the pane checks stops the final write (${scenario})`, async () => {
  const { db, service, calls } = await newService(dbEngine)
  try {
    const wsId = `tw-race-${dbEngine}-${scenario}-${Date.now().toString(36)}`
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Tested wake race', paths: [`/tmp/${wsId}`] })
    const owner = await bound(service, wsId, 'sess-owner', 1, ['dev'])
    const taskId = await testedTask(service, wsId, 'Pending integration', { assignedAgentId: owner.id, integrationOwnerAgentId: owner.id })
    const [binding] = await service.listTerminalBindings(wsId)
    // The early tested guard has already passed when the asynchronous quiet-pane conflict check runs;
    // the lead reassigns the integration or records it while that check is in flight.
    const svc = service as any
    const conflictCheck = svc.resolvePaneBindingConflictAsync.bind(service)
    let checks = 0
    const pasteCountsAtChecks: number[] = []
    svc.resolvePaneBindingConflictAsync = async (...args: unknown[]) => {
      const result = await conflictCheck(...args)
      checks++
      pasteCountsAtChecks.push(calls.filter((call) => call[0] === 'paste-buffer').length)
      if (scenario === 'owner_changed') await writeTaskRow(service, wsId, taskId, { integrationOwnerAgentId: 'another-integrator' })
      if (scenario === 'receipt_recorded') await writeTaskRow(service, wsId, taskId, delivered)
      return result
    }
    calls.length = 0
    const result = await svc.sendWakeToBindingAsync({
      workspaceId: wsId, agent: owner, binding, target: `${binding.tmuxSessionName}:0.1`, taskId, title: 'Pending integration', reason: 'idle_tick'
    })
    // A Claude routine wake sends its single Enter as the final write (4965d4c5): an unacknowledged
    // submission is not reconciled by a second paste, so ownership is checked once, before injection.
    assert.equal(checks, 1, 'ownership is checked before the injection')
    const writes = calls.filter((call) => call[0] === 'set-buffer' || call[0] === 'paste-buffer' || call[0] === 'send-keys')
    if (scenario === 'still_owed') {
      // The static fixture pane cannot acknowledge the submission; the paste itself is the control.
      assert.ok(writes.some((call) => call[0] === 'paste-buffer'), JSON.stringify(result))
      assert.deepEqual(pasteCountsAtChecks, [0], 'ownership is checked before injection')
      assert.equal(writes.filter((call) => call[0] === 'paste-buffer').length, 1, 'safety rechecks must not duplicate the paste')
      assert.equal((await service.getTaskByIdAsync(taskId))?.metadata?.integrationOwnerAgentId, owner.id)
    } else {
      assert.deepEqual(result, { ok: false, reason: scenario === 'owner_changed' ? 'tested_delivery_not_owned' : 'tested_already_integrated' })
      assert.equal(writes.length, 0, 'no terminal write once delivery authority changed')
      assert.equal(svc.pendingWakeTargets.has(`${binding.tmuxSessionName}:0.1`), false, 'the pane reservation is released')
    }
    assert.equal((await service.getTaskByIdAsync(taskId))?.status, 'tested')
  } finally {
    await db.close()
  }
})
}
}
