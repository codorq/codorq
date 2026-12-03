import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: rotated reviewer cannot self-QA with a replacement identity`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } })
    const workspaceId = `lineage-${dbEngine}`
    const listId = `work::workspace-${workspaceId}`
    try {
      await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Lineage fixture', paths: ['/tmp/lineage-fixture'] })
      const original = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev', 'reviewer', 'qa'] })
      const workerRecovery = await (service as any).unrecoverableIdentityResultAsync(workspaceId, original)
      assert.equal(workerRecovery.recovery.claimLeadIfMissing, false)
      assert.match(workerRecovery.recovery.message, /same authorized execution roles/)
      const replacement = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev', 'reviewer', 'qa'], claimLeadIfMissing: true })
      assert.equal(replacement.isLead, false, 'worker roles cannot elect lead on recovery')
      const finalReplacement = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev', 'reviewer', 'qa'] })
      const unrelated = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer', 'qa'] })
      await service.updateAgentInstanceAsync({ agentId: unrelated.id, metadata: { warmStartFrom: original.id, replacedByAgentId: replacement.id } })
      const implementer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
      const lead = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['lead'], claimLeadIfMissing: true })
      const lockedRecovery = await (service as any).unrecoverableIdentityResultAsync(workspaceId, original)
      assert.equal(lockedRecovery.recovery.claimLeadIfMissing, false)
      const priorLeadRecovery = await (service as any).unrecoverableIdentityResultAsync(workspaceId, lead)
      assert.equal(priorLeadRecovery.recovery.claimLeadIfMissing, false)
      assert.match(priorLeadRecovery.recovery.message, /explicit operator-authorized lead continuity/)
      assert.deepEqual((await service.getAgentInstanceByIdAsync(replacement.id))?.roles, ['dev', 'reviewer', 'qa'])
      for (const agent of [original, replacement, finalReplacement, unrelated, implementer, lead]) {
        await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `fixture-${agent.id}` })
      }
      const task = await service.createTaskAsync({ listId, title: 'Correction reviewed by predecessor', status: 'ready', actorAgent: 'human', actorAgentId: original.id, metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: implementer.id, acceptanceCriteria: ['Independent QA'], testPlan: ['Lineage'] } })
      await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
      await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: original.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: original.id })
      const ownTask = await service.createTaskAsync({ listId, title: 'Predecessor implementation', status: 'ready', actorAgent: 'human', metadata: { workspaceId, assignedAgentId: original.id, requiredRoles: ['dev'], acceptanceCriteria: ['Independent review'], testPlan: ['Rotation'] } })
      await service.updateTaskAsync({ id: ownTask.id, status: 'in_progress', actorAgentId: original.id })
      await service.updateTaskAsync({ id: ownTask.id, status: 'ready_for_review', actorAgentId: original.id })
      const reviewReceipt = await service.createReviewFindingAsync({ workspaceId, taskId: ownTask.id, authorAgentId: unrelated.id, severity: 'high', category: 'bug', title: 'Independent defect', detail: 'Correction needs independent verification' })
      await service.unregisterAgentInstanceAsync(original.id, 'rotate', replacement.id)
      await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: replacement.id }), /lineage|self-QA|Distinct QA/)
      await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: replacement.id, outcome: 'pass', executedChecks: ['self'] }), /lineage|self-QA|Distinct QA/)
      await assert.rejects(service.updateTaskAsync({ id: ownTask.id, status: 'review_in_progress', actorAgentId: replacement.id }), /lineage|own implementation/)
      await service.unregisterAgentInstanceAsync(replacement.id, 'rotate', finalReplacement.id)
      await assert.rejects(service.updateTaskAsync({ id: ownTask.id, status: 'review_in_progress', actorAgentId: finalReplacement.id }), /lineage|own implementation/)
      await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: finalReplacement.id, outcome: 'fail', executedChecks: ['self'] }), /lineage|self-QA/)
      await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: original.id, outcome: 'pass', executedChecks: ['stale'] }), /not active/)
      await assert.rejects(service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: original.id, severity: 'low', category: 'docs', title: 'Stale author', detail: 'Old identities cannot submit results' }), /not active/)
      await service.updateTaskAsync({ id: ownTask.id, status: 'review_in_progress', actorAgentId: unrelated.id, metadata: { assignedAgentId: unrelated.id, reviewAssignedAgentId: unrelated.id, routing: { assignedAgentId: unrelated.id, reviewAssignedAgentId: unrelated.id } } })
      await service.updateTaskAsync({ id: ownTask.id, status: 'changes_required', actorAgentId: unrelated.id })
      await assert.rejects(service.updateReviewFindingAsync({ id: reviewReceipt.id, actorAgentId: finalReplacement.id, status: 'fixed' }), /lineage/)
      await assert.rejects(service.updateReviewFindingAsync({ id: reviewReceipt.id, actorAgentId: finalReplacement.id, blocking: false }), /lineage/)
      await assert.rejects(service.createReviewFindingAsync({ workspaceId, taskId: ownTask.id, authorAgentId: finalReplacement.id, severity: 'low', category: 'docs', title: 'Self review receipt', detail: 'Review result from a rotated implementer' }), /lineage/)
      assert.equal((await service.updateReviewFindingAsync({ id: reviewReceipt.id, actorAgentId: unrelated.id, status: 'fixed' })).status, 'fixed')
      await service.updateTaskAsync({ id: ownTask.id, status: 'in_progress', actorAgentId: finalReplacement.id })
      await service.updateReviewFindingAsync({ id: reviewReceipt.id, actorAgentId: finalReplacement.id, detail: 'Correction evidence, independent verification remains required' })
      await assert.rejects(service.updateReviewFindingAsync({ id: reviewReceipt.id, actorAgentId: finalReplacement.id, status: 'fixed' }), /lineage/)
      await assert.rejects(service.updateReviewFindingAsync({ id: reviewReceipt.id, actorAgentId: finalReplacement.id, blocking: false }), /lineage/)
      await service.updateTaskAsync({ id: ownTask.id, status: 'ready_for_review', actorAgentId: finalReplacement.id })
      await service.updateTaskAsync({ id: ownTask.id, status: 'review_in_progress', actorAgentId: unrelated.id, metadata: { assignedAgentId: unrelated.id, reviewAssignedAgentId: unrelated.id, routing: { assignedAgentId: unrelated.id, reviewAssignedAgentId: unrelated.id } } })
      const accepted = await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: unrelated.id, outcome: 'pass', executedChecks: ['independent'] })
      assert.equal(accepted.agentId, unrelated.id, 'caller metadata does not invent trusted lineage')
      assert.equal((await service.getTaskByIdAsync(ownTask.id))?.metadata?.lastImplementerAgentId, finalReplacement.id, 'current correction actor is recorded; prior events remain authoritative')
      // Attribution can move to a later corrector; original event actors must still exclude a predecessor.
      const stored = await service.getTaskByIdAsync(ownTask.id)
      const newerMetadata = { ...stored!.metadata, implementerAgentId: implementer.id, lastImplementerAgentId: implementer.id, implementationAssignedAgentId: implementer.id,
        routing: { ...(stored!.metadata?.routing as Record<string, unknown>), implementerAgentId: implementer.id, lastImplementerAgentId: implementer.id, implementationAssignedAgentId: implementer.id } }
      if (dbEngine === 'sqlite') (service as any).getAdapter().requireSqlite().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(newerMetadata), ownTask.id)
      else await (service as any).getAdapter().requirePostgres().query('UPDATE tasks SET metadata_json = $1 WHERE id = $2', [JSON.stringify(newerMetadata), ownTask.id])
      ;(service as any).invalidateCaches(workspaceId)
      await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: ownTask.id, agentId: finalReplacement.id, outcome: 'pass', executedChecks: ['old correction history'] }), /predecessor/)
      await assert.rejects(service.unregisterAgentInstanceAsync(original.id, 'rotate', unrelated.id), /already has a successor/)
      const mutate = async (value: string | null) => {
        if (dbEngine === 'sqlite') (service as any).getAdapter().requireSqlite().prepare('UPDATE agent_instances SET recovery_successor_id = ? WHERE id = ?').run(value, finalReplacement.id)
        else await (service as any).getAdapter().requirePostgres().query('UPDATE agent_instances SET recovery_successor_id = $1 WHERE id = $2', [value, finalReplacement.id])
      }
      await mutate(original.id)
      await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: finalReplacement.id, outcome: 'pass', executedChecks: ['cycle'] }), /cyclic/)
      await mutate('nonexistent-agent')
      await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: finalReplacement.id, outcome: 'pass', executedChecks: ['missing'] }), /missing or cross-workspace/)
      await service.upsertWorkspaceAsync({ id: `${workspaceId}-other`, title: 'Other', paths: ['/tmp/lineage-other'] })
      const outsider = await service.registerAgentInstance({ workspaceId: `${workspaceId}-other`, family: 'human', roles: ['qa'] })
      await mutate(outsider.id)
      await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: finalReplacement.id, outcome: 'pass', executedChecks: ['cross workspace'] }), /cross-workspace/)
      await mutate(null)
      const legacy = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
      await service.unregisterAgentInstanceAsync(legacy.id, 'rotate')
      const legacyMetadata = JSON.stringify({ replacedByAgentId: unrelated.id })
      if (dbEngine === 'sqlite') (service as any).getAdapter().requireSqlite().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?').run(legacyMetadata, legacy.id)
      else await (service as any).getAdapter().requirePostgres().query('UPDATE agent_instances SET metadata_json = $1 WHERE id = $2', [legacyMetadata, legacy.id])
      ;(service as any).invalidateCaches(workspaceId)
      assert.equal((await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: unrelated.id, outcome: 'pass', executedChecks: ['incidental legacy hint'] })).agentId, unrelated.id)
      await service.unregisterAgentInstanceAsync(legacy.id, 'rotate', unrelated.id)
      const repaired = await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: unrelated.id, outcome: 'pass', executedChecks: ['verified recovery provenance'] })
      assert.equal(repaired.agentId, unrelated.id)

    } finally { await db.close() }
  })
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: unrelated pane reuse preserves review and QA independence`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) }))
    const workspaceId = `pane-reuse-${dbEngine}`
    try {
      await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Pane reuse', paths: ['/tmp/pane-reuse'] })
      const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
      const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
      const qa = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer', 'qa'] })
      for (const actor of [dev, reviewer, qa]) await service.startRuntimeSessionAsync({ workspaceId, agentId: actor.id, sessionId: `pane-fixture-${actor.id}` })
      const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Independent actors', status: 'ready', actorAgent: 'human', metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['Independent results'], testPlan: ['Pane reuse'] } })
      await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
      const adapter = (service as any).getAdapter()
      const args = [`pane-${dbEngine}`, workspaceId, dev.id, qa.id, new Date().toISOString()]
      if (dbEngine === 'sqlite') adapter.requireSqlite().prepare("INSERT INTO terminal_bindings (id, workspace_id, agent_id, replaced_by_agent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'replaced', ?, ?)").run(...args, args[4])
      else await adapter.requirePostgres().query("INSERT INTO terminal_bindings (id, workspace_id, agent_id, replaced_by_agent_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'replaced', $5, $5)", args)
      assert.equal((await service.getAgentInstanceByIdAsync(dev.id))?.status, 'active')
      await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: qa.id })
      await service.updateTaskAsync({ id: task.id, status: 'changes_required', actorAgentId: qa.id })
      await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
      // Use a separate task so the QA participant has no genuine review conflict.
      const qaTask = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Unrelated QA', status: 'ready', actorAgent: 'human', metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['Independent QA'], testPlan: ['Recycled pane'] } })
      await service.updateTaskAsync({ id: qaTask.id, status: 'in_progress', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: qaTask.id, status: 'ready_for_review', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: qaTask.id, status: 'review_in_progress', actorAgentId: reviewer.id })
      await service.updateTaskAsync({ id: qaTask.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
      await service.updateTaskAsync({ id: qaTask.id, status: 'qa_in_progress', actorAgentId: qa.id })
      assert.equal((await service.addQaResultAsync({ workspaceId, taskId: qaTask.id, agentId: qa.id, outcome: 'pass', executedChecks: ['Unrelated pane occupant'] })).agentId, qa.id)
    } finally { await db.close() }
  })

  test(`${dbEngine}: duplicate retirement does not record recovery or abort another actor`, async () => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) }))
    const workspaceId = `cleanup-${dbEngine}`
    try {
      await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Cleanup', paths: ['/tmp/cleanup'] })
      const stale = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
      const current = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['qa'] })
      const priorSuccessor = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
      const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
      for (const actor of [stale, current, priorSuccessor, reviewer]) await service.startRuntimeSessionAsync({ workspaceId, agentId: actor.id, sessionId: `cleanup-fixture-${actor.id}` })
      const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Housekeeping during QA claim', status: 'ready', actorAgent: 'human', metadata: { workspaceId, assignedAgentId: priorSuccessor.id, requiredRoles: ['dev'], acceptanceCriteria: ['Independent QA'], testPlan: ['Cleanup cannot abort claim'] } })
      await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: priorSuccessor.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: priorSuccessor.id })
      await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
      const adapter = (service as any).getAdapter()
      if (dbEngine === 'sqlite') adapter.requireSqlite().prepare('UPDATE agent_instances SET recovery_successor_id = ? WHERE id = ?').run(priorSuccessor.id, stale.id)
      else await adapter.requirePostgres().query('UPDATE agent_instances SET recovery_successor_id = $1 WHERE id = $2', [priorSuccessor.id, stale.id])
      await service.createTerminalBinding({ workspaceId, agentId: stale.id, tmuxSessionName: 'tns-fixture-cleanup', tmuxPaneIndex: 0, tmuxPaneId: '%999999' })
      await service.createTerminalBinding({ workspaceId, agentId: current.id, tmuxSessionName: 'tns-fixture-cleanup', tmuxPaneIndex: 0, tmuxPaneId: '%999999' })
      // The pane replacement link drives ordinary housekeeping, but cannot rewrite explicit recovery.
      await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: current.id })
      assert.equal((await service.getAgentInstanceByIdAsync(stale.id))?.status, 'expired')
      const row = dbEngine === 'sqlite'
        ? adapter.requireSqlite().prepare('SELECT recovery_successor_id AS successor FROM agent_instances WHERE id = ?').get(stale.id)
        : (await adapter.requirePostgres().query('SELECT recovery_successor_id AS successor FROM agent_instances WHERE id = $1', [stale.id])).rows[0]
      assert.equal(row.successor, priorSuccessor.id)
      assert.equal((await service.getAgentInstanceByIdAsync(current.id))?.status, 'active')
      await service.getDispatchableAgentsAsync(workspaceId)
    } finally { await db.close() }
  })
}
