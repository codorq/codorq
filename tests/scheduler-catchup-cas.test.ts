import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildIdleWakeAssignmentMetadata } from '../src/core/scheduler-assignment.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semantic: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

async function fixture(workspaceId: string) {
  const db = await createTestMemoryDb()
  const calls: string[][] = []
  const capture = createPaneCaptureStub({ codexTurnEvidence: true })
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic,
    wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {},
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunnerAsync: provider.observationRunner(),
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'codex\n', stderr: '' }
      }
      return capture(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  const task = await service.createTask({
    listId: `work::workspace-${workspaceId}`, title: 'Existing eligible work', status: 'ready', actorAgent: 'human',
    metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  // Produce the inherited durable refusal and arm the production floor before new capacity.
  await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(workspaceId)
  const worker = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: `${workspaceId}-worker` })
  provider.declare({ id: '%900031', session: 'tns-catchup-cas', window: 0, index: 31, family: 'codex' })
  await service.startRuntimeSessionAsync({
    workspaceId, agentId: worker.id, sessionId: `${workspaceId}-worker`,
    tmuxSessionName: 'tns-catchup-cas', primaryWindowIndex: 0, primaryPaneId: '%900031'
  })
  await service.createTerminalBinding({
    workspaceId, agentId: worker.id, sessionId: `${workspaceId}-worker`,
    tmuxSessionName: 'tns-catchup-cas', tmuxWindowIndex: 0, tmuxPaneIndex: 31
  })
  calls.length = 0
  return { db, service, calls, task, worker }
}

for (const [winnerStatus, sameOwner] of [['ready', false], ['ready', true], ['done', false]] as const) {
  const caseId = `${winnerStatus}-${sameOwner ? 'same-owner' : 'other-owner'}`
  test(`refusal resolution returns its own immutable version when a newer ${caseId} winner commits during notice delivery`, async () => {
    const env = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    const { db, service, task, worker } = await fixture(`ws-refusal-winner-${caseId}`)
    try {
      const snapshot = await service.getTaskByIdAsync(task.id)
      assert.ok(snapshot)
      const before = structuredClone(snapshot)
      const winner = sameOwner ? worker : await service.registerAgentInstance({ workspaceId: `ws-refusal-winner-${caseId}`, family: 'codex', roles: ['dev'], sessionId: 'winner' })
      const originalMessage = service.addMessageAsync.bind(service)
      let winnerVersion: string | undefined
      ;(service as any).addMessageAsync = async (input: any) => {
        if (input.metadata?.kind === 'dispatch_no_eligible_agent_resolved') {
          const current = await service.getTaskByIdAsync(task.id)
          assert.ok(current)
          const metadata = buildIdleWakeAssignmentMetadata({ task: current, agent: winner, reason: 'newer winner', now: new Date().toISOString() })
          metadata.dispatchGeneration = 'newer-generation'
          assert.equal(await (service as any).writeSchedulerTaskStateAsync(`ws-refusal-winner-${caseId}`, current, {
            status: winnerStatus, metadata, eventReason: 'test_newer_winner'
          }), true)
          winnerVersion = (await service.getTaskByIdAsync(task.id))?.updatedAt
        }
        return originalMessage(input)
      }
      const resolved = await (service as any).resolveDispatchRefusalAsync(`ws-refusal-winner-${caseId}`, snapshot, 'eligible_agent_available')
      assert.ok(resolved)
      assert.notEqual(resolved, snapshot)
      assert.deepEqual(snapshot, before, 'shared caller metadata and CAS version remain immutable')
      assert.notEqual(resolved.updatedAt, before.updatedAt)
      assert.notEqual(resolved.updatedAt, winnerVersion, 'resolution never adopts a concurrent winner by reloading it')
      assert.equal(resolved.metadata.dispatchDecision.outcome, 'resolved')
      const assigned = await (service as any).assignTaskForIdleWakeAsync(`ws-refusal-winner-${caseId}`, resolved, worker, 'stale follow-on assignment')
      assert.equal(assigned, null)
      const stored = await service.getTaskByIdAsync(task.id)
      assert.equal(stored?.status, winnerStatus)
      assert.equal(stored?.metadata?.assignedAgentId, winner.id)
      assert.equal(stored?.metadata?.dispatchGeneration, 'newer-generation')
      assert.equal(await (service as any).resolveDispatchRefusalAsync(`ws-refusal-winner-${caseId}`, snapshot, 'eligible_agent_available'), null, 'stale refusal resolution also loses its CAS')
    } finally {
      process.env.NODE_ENV = env
      await db.close()
    }
  })
}

for (const failure of ['cas', 'delivery'] as const) {
  test(`catch-up retains a ${failure} failure, bounds retries and consumes exactly one successful dispatch`, async () => {
    const env = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    const workspaceId = `ws-catchup-retained-${failure}`
    const { db, service, calls, task, worker } = await fixture(workspaceId)
    try {
      const internals = service as any
      const armedAt = internals.lastWorkerWakeTimes.get(workspaceId)
      const originalWrite = internals.writeSchedulerTaskStateAsync.bind(service)
      const originalSend = internals.sendWakeToBindingAsync.bind(service)
      let attempts = 0
      if (failure === 'cas') {
        internals.writeSchedulerTaskStateAsync = async (ws: string, snapshot: any, input: any) => {
          if (input.eventReason === 'idle_agent_dispatched' && ++attempts === 1) {
            assert.equal(await originalWrite(ws, snapshot, {
              metadata: { ...snapshot.metadata, dispatchGeneration: 'competing-bookkeeping' },
              eventReason: 'test_competing_same_status_writer'
            }), true)
            const lost = await originalWrite(ws, snapshot, input)
            assert.equal(lost, false, 'assignment actually loses its CAS to a newer same-status writer')
            return lost
          }
          return originalWrite(ws, snapshot, input)
        }
      } else {
        internals.sendWakeToBindingAsync = async (input: any) => {
          if (++attempts === 1) return { ok: false, reason: 'user_input_present' }
          return originalSend(input)
        }
      }
      await internals.maybeWakeIdleAgentsForWorkspaceAsync(workspaceId)
      assert.equal(attempts, 1)
      if (failure === 'cas') assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.dispatchGeneration, 'competing-bookkeeping')
      assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0)
      assert.equal(internals.pendingIdleCatchupAgentIds.get(workspaceId)?.has(worker.id), true)
      assert.equal(internals.lastWorkerWakeTimes.get(workspaceId), armedAt, 'failed catch-up never resets the unrelated worker floor')
      assert.ok(internals.idleCatchupRetryAfter.get(workspaceId).get(worker.id) > Date.now())
      await internals.maybeWakeIdleAgentsForWorkspaceAsync(workspaceId)
      assert.equal(attempts, 1, 'immediate ticks cannot retry an undelivered marker without spacing')

      // Advance only this agent's retry deadline; the unrelated 240-second floor is still armed.
      internals.idleCatchupRetryAfter.get(workspaceId).set(worker.id, Date.now() - 1)
      await Promise.all([
        internals.maybeWakeIdleAgentsForWorkspaceAsync(workspaceId),
        internals.maybeWakeIdleAgentsForWorkspaceAsync(workspaceId)
      ])
      assert.equal(attempts, 2, 'overlapping scans produce only one retry')
      assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.assignedAgentId, worker.id)
      if (failure === 'cas') assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.dispatchGeneration, 'competing-bookkeeping', 'retry preserves the newer bookkeeping winner')
      assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1)
      assert.equal(internals.pendingIdleCatchupAgentIds.get(workspaceId)?.has(worker.id) ?? false, false)
      assert.equal(internals.idleCatchupRetryAfter.get(workspaceId)?.has(worker.id) ?? false, false)
      assert.equal(internals.lastWorkerWakeTimes.get(workspaceId), armedAt)
      await internals.maybeWakeIdleAgentsForWorkspaceAsync(workspaceId)
      assert.equal(attempts, 2)
      assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1)
    } finally {
      process.env.NODE_ENV = env
      await db.close()
    }
  })
}
