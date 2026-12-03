import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { retireWakeTracking, wakeInsertedRecord } from '../src/core/wake-submission.js'

for (const { dbEngine, sync } of [{ dbEngine: 'sqlite', sync: true }, { dbEngine: 'sqlite', sync: false }, { dbEngine: 'postgres', sync: false }] as const) {
  test(`${dbEngine} ${sync ? 'sync' : 'async'}: late review wake recovery preserves the newer QA assignment`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true, wakeAssignedNotClaimedTimeoutMs: 120_000 })
    try {
      const ws = `wake-stage-${dbEngine}`
      await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
      const register = (roles: string[]) => service.registerAgentInstance({ workspaceId: ws, family: 'human', roles })
      const lead = await register(['lead'])
      const dev = await register(['dev'])
      const reviewer = await register(['reviewer'])
      const qa = await register(['qa'])
      const task = await service.createTaskAsync({ listId: `work::workspace-${ws}`, title: 'Review to QA handoff', status: 'ready', actorAgentId: lead.id, metadata: { workspaceId: ws, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
      const updateTask = (input: Parameters<MemoryService['updateTaskAsync']>[0]) => sync ? Promise.resolve(service.updateTask(input)) : service.updateTaskAsync(input)
      const update = (status: string, actorAgentId: string) => updateTask({ id: task.id, status, actorAgentId })
      await update('in_progress', dev.id)
      await update('ready_for_review', dev.id)
      let row = await updateTask({ id: task.id, actorAgentId: lead.id, assignedAgentId: reviewer.id })
      const record = wakeInsertedRecord({ bindingId: 'fixture', prompt: 'c', agentId: reviewer.id, at: new Date().toISOString() })
      await (service as any).writeSchedulerTaskStateAsync(ws, row, { metadata: { ...row.metadata, wakeSubmission: record, assignedClaim: { agentId: reviewer.id, status: 'ready_for_review', observedAt: record.insertedAt, deadlineAt: new Date(Date.now() + 120_000).toISOString() } }, eventReason: 'fixture_inserted' })
      t.mock.timers.tick(1000)
      row = await update('review_in_progress', reviewer.id)
      await (service as any).foldWakeSubmissionEvidenceAsync(ws, { tasks: [row] })
      t.mock.timers.tick(1000)
      await update('ready_for_qa', reviewer.id)
      row = await updateTask({ id: task.id, actorAgentId: lead.id, assignedAgentId: qa.id })
      t.mock.timers.tick(180_000)
      await (service as any).foldWakeSubmissionEvidenceAsync(ws, { tasks: [row] })
      const after = (await service.getTaskByIdAsync(task.id))!
      assert.equal(after.metadata?.assignedAgentId, qa.id, 'old review timeout must not clear the newer QA pin')
      assert.equal(after.status, 'ready_for_qa')
      assert.equal(after.metadata?.wakeSubmissionRecovery, undefined)
      assert.equal(after.metadata?.assignedClaim, undefined, 'review deadline is consumed at the stage boundary')
    } finally { await db.close() }
  })
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  for (const scenario of ['legacy-unclaimed', 'stamped-unclaimed', 'new-owner', 'new-stage', 'retired-generation', 'claimed-legacy', 'concurrent-assignment', 'concurrent-redrive', 'stale-claim-watchdog'] as const) {
    test(`${dbEngine}: wake recovery ${scenario}`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
      const db = await createTestMemoryDb({ dbEngine })
      const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true, wakeAssignedNotClaimedTimeoutMs: 120_000 })
      try {
        const ws = `wake-${scenario}-${dbEngine}`
        await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
        const lead = await service.registerAgentInstance({ workspaceId: ws, family: 'human', roles: ['lead'] })
        const dev = await service.registerAgentInstance({ workspaceId: ws, family: 'human', roles: ['dev'] })
        const replacement = await service.registerAgentInstance({ workspaceId: ws, family: 'human', roles: ['dev'] })
        const task = await service.createTaskAsync({ listId: `work::workspace-${ws}`, title: scenario, status: 'ready', actorAgentId: lead.id, metadata: { workspaceId: ws, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
        const insertedAt = new Date().toISOString()
        const record = { ...wakeInsertedRecord({ bindingId: 'fixture', prompt: 'c', agentId: dev.id, at: insertedAt }), state: scenario === 'concurrent-redrive' ? 'inserted' : 'verified', verifiedAt: insertedAt,
          ...(scenario === 'stamped-unclaimed' ? { taskStatus: 'ready' } : {}),
          ...(scenario === 'new-stage' ? { taskStatus: 'ready_for_review' } : {}),
          ...(scenario === 'retired-generation' ? { retiredAt: insertedAt } : {}) }
        const owner = scenario === 'new-owner' ? replacement.id : dev.id
        await (service as any).writeSchedulerTaskStateAsync(ws, task, { metadata: { ...task.metadata, assignedAgentId: owner, wakeSubmission: record,
          ...(scenario === 'stale-claim-watchdog' ? { assignedClaim: { agentId: dev.id, status: 'ready_for_review', observedAt: insertedAt, deadlineAt: insertedAt } } : {}),
          ...(scenario === 'claimed-legacy' ? { execution: { lastTransition: { from: 'in_progress', to: 'ready', at: insertedAt } } } : {}) }, eventReason: 'fixture_inserted' })
        const row = (await service.getTaskByIdAsync(task.id))!
        t.mock.timers.tick(180_000)
        if (scenario === 'concurrent-assignment') {
          await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, assignedAgentId: replacement.id })
        }
        if (scenario === 'stale-claim-watchdog') {
          ;(service as any).options.schedulerDisabled = false
          await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(ws)
          ;(service as any).options.schedulerDisabled = true
        } else if (scenario === 'concurrent-redrive') {
          ;(service as any).getTerminalBinding = async () => {
            await service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, assignedAgentId: replacement.id })
            return null
          }
          await (service as any).maybeRedriveWakeSubmissionAsync(ws, row, record)
        } else {
          await (service as any).releaseUnclaimedWakeSubmissionAsync(ws, row, record)
        }
        const after = (await service.getTaskByIdAsync(task.id))!
        const shouldRelease = scenario === 'legacy-unclaimed' || scenario === 'stamped-unclaimed'
        assert.equal(after.metadata?.assignedAgentId, shouldRelease ? undefined : scenario.startsWith('concurrent-') ? replacement.id : owner)
        assert.equal(Boolean(after.metadata?.wakeSubmissionRecovery), shouldRelease)
        if (scenario === 'stale-claim-watchdog') {
          const claim = after.metadata?.assignedClaim as any
          assert.equal(claim.status, 'ready')
          assert.equal(Date.parse(claim.deadlineAt), Date.now() + 120_000, 'new stage gets a fresh deadline')
        }
        if (shouldRelease) {
          assert.equal((after.metadata?.wakeSubmission as any).state, 'abandoned')
          await (service as any).releaseUnclaimedWakeSubmissionAsync(ws, after, after.metadata?.wakeSubmission)
          assert.equal((await service.getTaskByIdAsync(task.id))!.updatedAt, after.updatedAt, 'release is one-shot')
        }
      } finally { await db.close() }
    })
  }
}


test('a same-owner stage cycle consumes the old generation while ordinary metadata updates retain it', () => {
  const metadata = { assignedAgentId: 'dev', assignedClaim: { agentId: 'dev', status: 'ready' }, wakeSubmission: wakeInsertedRecord({ bindingId: 'b', prompt: 'c', agentId: 'dev', at: '2026-10-08T00:00:00Z' }) }
  assert.equal(retireWakeTracking(metadata, metadata, 'ready', 'ready', '2026-10-08T00:00:01Z'), metadata)
  const claimed = retireWakeTracking(metadata, metadata, 'ready', 'in_progress', '2026-10-08T00:00:01Z')
  const requeued = retireWakeTracking(claimed, claimed, 'in_progress', 'ready', '2026-10-08T00:00:02Z')
  assert.equal(requeued.assignedClaim, undefined)
  assert.equal((requeued.wakeSubmission as any).retiredAt, '2026-10-08T00:00:01Z')
  const reassigned = retireWakeTracking(metadata, { ...metadata, assignedAgentId: 'next' }, 'ready', 'ready', '2026-10-08T00:00:01Z')
  assert.equal(reassigned.assignedClaim, undefined)
  assert.ok((reassigned.wakeSubmission as any).retiredAt)
})
