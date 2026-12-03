import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { createDeliveryRepo, deliveryEvidence } from './support/delivery-receipt-fixture.js'

const pgUrl = process.env.CODORQ_CADENCE_TEST_PG_URL
const modes = [
  { engine: 'sqlite', sync: true },
  { engine: 'sqlite', sync: false },
  { engine: 'postgres', sync: false }
] as const
const scenarios = [
  'unassigned', 'named owner', 'explicit successor', 'explicit clear', 'disabled explicit target',
  'wrong QA actor', 'missing PASS', 'self QA', 'disabled new claims', 'stale owner', 'exited implementer', 'exited author explicit successor', 'ineligible owner', 'disabled owner', 'paused implementer'
] as const

for (const { engine, sync } of modes) {
  for (const scenario of scenarios) {
    test(`${engine} ${sync ? 'sync' : 'async'}: disabled historical implementer / ${scenario}`, { skip: engine === 'postgres' && !pgUrl }, async (t) => {
      const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine: 'postgres', postgres: { url: pgUrl!, host: '127.0.0.1', port: 5432, database: 'codorq-test' } } : {})
      const delivery = createDeliveryRepo()
      const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
      const ws = `ws-disabled-qa-${randomUUID()}`
      const listId = `work::workspace-${ws}`
      try {
        await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: [delivery.repo] })
        const register = async (family: 'claude' | 'codex', roles: string[]) => {
          const sessionId = randomUUID()
          const agent = await service.registerAgentInstance({ workspaceId: ws, family, roles, sessionId })
          await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId })
          return agent
        }
        const lead = await register('codex', ['lead', 'dev'])
        const dev = await register('claude', ['dev', 'reviewer', 'qa'])
        const reviewer = await register('codex', ['reviewer'])
        const qa = await register('codex', ['qa'])
        const successor = await register('codex', ['dev'])
        const update = async (input: Parameters<MemoryService['updateTask']>[0]) => sync ? service.updateTask(input) : service.updateTaskAsync(input)
        const task = await service.createTaskAsync({
          listId, title: scenario, status: 'ready', actorAgentId: lead.id,
          metadata: {
            workspaceId: ws, assignedAgentId: dev.id, requiredRoles: ['dev'], completionPolicy: 'git',
            acceptanceCriteria: ['Independent exact QA can complete with disabled source family'], testPlan: ['Preserve lineage and assignment policy'],
            ...deliveryEvidence(delivery),
            ...(scenario === 'named owner' || scenario === 'stale owner' ? { integrationOwnerAgentId: successor.id } : {}),
            ...(scenario === 'ineligible owner' ? { integrationOwnerAgentId: reviewer.id } : {}),
            ...(scenario === 'disabled owner' ? { integrationOwnerAgentId: dev.id } : {})
          }
        })
        await update({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
        await update({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
        await update({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
        await update({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
        if (scenario === 'self QA') {
          const before = await service.getTaskByIdAsync(task.id)
          await assert.rejects(update({ id: task.id, status: 'qa_in_progress', actorAgentId: dev.id }), /separation|implementer|own|SoD|independent/i)
          assert.deepEqual(await service.getTaskByIdAsync(task.id), before)
          return
        }
        await update({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
        const result = scenario === 'missing PASS' ? null : await service.addQaResultAsync({ workspaceId: ws, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['Exact candidate'], candidateCommit: delivery.commit })
        const pendingClaims = []
        if (scenario === 'disabled new claims') {
          for (const status of ['in_progress', 'review_in_progress', 'qa_in_progress'] as const) {
            const pending = await service.createTaskAsync({ listId, title: `Disabled claim ${status}`, status: 'ready', actorAgentId: lead.id, metadata: { workspaceId: ws, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
            if (status !== 'in_progress') {
              await update({ id: pending.id, status: 'in_progress', actorAgentId: dev.id })
              await update({ id: pending.id, status: 'ready_for_review', actorAgentId: dev.id })
            }
            if (status === 'qa_in_progress') {
              await update({ id: pending.id, status: 'review_in_progress', actorAgentId: reviewer.id })
              await update({ id: pending.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
            }
            pendingClaims.push({ id: pending.id, status })
          }
        }
        if (scenario === 'paused implementer') {
          await service.updateAgentInstanceAsync({ agentId: dev.id, metadata: { paused: true } })
        } else {
          await service.setWorkspaceAgentFamilyPolicyAsync({ workspaceId: ws, family: 'claude', mode: 'disabled', reason: 'Operator disabled new Claude work' })
        }
        if (scenario === 'exited implementer' || scenario === 'exited author explicit successor') {
          await service.unregisterAgentInstanceAsync(dev.id, 'exit')
          const exited = await service.getAgentInstanceByIdAsync(dev.id)
          assert.equal(exited?.status, 'expired')
          assert.equal(exited?.exitReason, 'exit')
        }
        if (scenario === 'stale owner') {
          await service.unregisterAgentInstanceAsync(successor.id)
        }
        const before = await service.getTaskByIdAsync(task.id)
        assert.ok(before)
        if (scenario === 'disabled new claims') {
          for (const role of ['dev', 'reviewer', 'qa']) {
            await assert.rejects(service.createTaskAsync({ listId, title: `Forbidden ${role}`, status: 'ready', actorAgentId: lead.id, metadata: { workspaceId: ws, assignedAgentId: dev.id, requiredRoles: [role], acceptanceCriteria: ['AC'], testPlan: ['TP'] } }), /Assigned agent family claude is paused/)
          }
          for (const pending of pendingClaims) {
            const unchanged = await service.getTaskByIdAsync(pending.id)
            await assert.rejects(update({ id: pending.id, status: pending.status, actorAgentId: dev.id }), /paused|disabled/)
            assert.deepEqual(await service.getTaskByIdAsync(pending.id), unchanged)
          }
          assert.deepEqual(await service.getTaskByIdAsync(task.id), before)
          return
        }
        const actor = scenario === 'wrong QA actor' ? reviewer.id : qa.id
        const assignedAgentId = scenario === 'explicit successor' || scenario === 'exited author explicit successor' ? successor.id : scenario === 'explicit clear' ? null : scenario === 'disabled explicit target' ? dev.id : undefined
        if (scenario === 'disabled explicit target' || scenario === 'wrong QA actor' || scenario === 'missing PASS') {
          await assert.rejects(update({ id: task.id, status: 'tested', actorAgentId: actor, ...(assignedAgentId === undefined ? {} : { assignedAgentId }) }), scenario === 'disabled explicit target' ? /Assigned agent family claude is paused/ : scenario === 'missing PASS' ? /PASS|pass|QA result/i : /QA|qa|claim|actor/i)
          assert.deepEqual(await service.getTaskByIdAsync(task.id), before, 'refusal is atomic, including provenance and acceptance')
          return
        }
        let completed
        try {
          completed = await update({ id: task.id, status: 'tested', actorAgentId: actor, ...(assignedAgentId === undefined ? {} : { assignedAgentId }) })
        } catch (error) {
          t.diagnostic(`EXACT COMPLETION REFUSAL: ${error instanceof Error ? error.message : String(error)}`)
          assert.deepEqual(await service.getTaskByIdAsync(task.id), before, 'failed completion must preserve current claim and unstamped acceptance')
          throw error
        }
        assert.equal(completed.status, 'tested')
        const m = completed.metadata as Record<string, any>
        const owner = scenario === 'named owner' || scenario === 'explicit successor' || scenario === 'exited author explicit successor' ? successor.id : undefined
        assert.equal(m.assignedAgentId, owner)
        assert.equal(m.routing.assignedAgentId, owner)
        assert.equal(m.lastImplementerAgentId, dev.id)
        assert.equal(m.lastReviewerAgentId, reviewer.id)
        assert.equal(m.lastQaAgentId, qa.id)
        assert.equal(m.routing.implementationAssignedAgentId, dev.id, 'delivery reassignment must preserve source attribution')
        assert.deepEqual(m.reviewedCandidate, before.metadata?.reviewedCandidate)
        assert.equal(m.acceptedCandidate.commit, delivery.commit)
        assert.equal(m.acceptedCandidate.qaResultId, result!.id)
        assert.equal(m.acceptedCandidate.qaAgentId, qa.id)
        assert.equal(m.assignedDisplayName === undefined || owner !== undefined, true, 'cleared assignment drops stale display snapshots')
        if (!owner) {
          assert.equal(m.assignedDisplayName, undefined)
          assert.equal(m.routing.assignedDisplayName, undefined)
        }
        assert.equal(m.forceAssignment, undefined)
      } finally {
        delivery.cleanup()
        await db.close()
      }
    })
  }
}
