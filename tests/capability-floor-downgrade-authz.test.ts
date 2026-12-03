import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`[${engine}] a separate complexity downgrade cannot prepare an underqualified claim or sign-off`, async () => {
    const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine: 'postgres', postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } } : {})
    try {
      const service = new MemoryService(db, { namespace: 'work' } as any)
      const workspaceId = `ws-two-call-${engine}`
      await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp'] })
      const register = (family: string, roles: string[], model?: string) => service.registerAgentInstance({ workspaceId, family, roles, model, metadata: { nonTerminal: true } })
      const lead = await register('human', ['lead'])
      const dev = await register('human', ['dev'])
      const reviewer = await register('claude', ['reviewer'], 'claude-opus-5-5')
      const weak = await register('antigravity', ['reviewer', 'qa'], 'Gemini 2.5 Flash')
      const create = (priority = 0, tags: string[] = []) => service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Protected task', status: 'ready', priority, tags, complexity: 5, actorAgent: 'human', metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
      const task = await create()
      await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
      for (const caller of [{ actorAgentId: weak.id }, { actorAgentId: lead.id }, { actorAgent: 'human' }]) {
        await assert.rejects(service.updateTaskAsync({ id: task.id, complexity: 3, ...caller }), /verified workspace lead or operator/)
      }
      await assert.rejects(service.withVerifiedActor(weak.id).updateTaskAsync({ id: task.id, complexity: 3 }), /verified workspace lead or operator/)
      await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: weak.id }), /capability_below_task_complexity/)
      assert.equal((await service.getTaskByIdAsync(task.id))?.complexity, 5)
      await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
      await service.withVerifiedActor(lead.id).updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { capabilityFloorOverride: { agentId: weak.id, authorizedBy: lead.id, reason: 'mechanical QA' } } })
      await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: weak.id })
      await assert.rejects(service.updateTaskAsync({ id: task.id, complexity: 3 }), /verified workspace lead or operator/)
      await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: weak.id }), /qualified final sign-off/)
      await assert.rejects(service.updateTaskAsync({ id: task.id, priority: 2 }), /verified workspace lead or operator/, 'dropping P0 first cannot erase protection')
      const security = await create(2, ['security'])
      await assert.rejects(service.updateTaskAsync({ id: security.id, tags: [] }), /verified workspace lead or operator/)
      await assert.rejects(service.updateTaskAsync({ id: security.id, complexity: 3 }), /verified workspace lead or operator/)
      await service.updateTaskAsync({ id: security.id, title: 'Ordinary edit', complexity: 5 })
      await service.withVerifiedActor(lead.id).updateTaskAsync({ id: security.id, complexity: 3 })
      assert.equal((await service.getTaskByIdAsync(security.id))?.complexity, 3)
      assert.ok(JSON.stringify(await service.listTaskEventsAsync(security.listId, 20)).includes(JSON.stringify({ capabilityFloorAuthorization: { authority: lead.id } }).slice(1, -1)))
      const otherWorkspace = `${workspaceId}-other`
      await service.upsertWorkspaceAsync({ id: otherWorkspace, title: 'Other', paths: ['/tmp'] })
      const otherLead = await service.registerAgentInstance({ workspaceId: otherWorkspace, family: 'human', roles: ['lead'], metadata: { nonTerminal: true } })
      await assert.rejects(service.withVerifiedActor(otherLead.id).updateTaskAsync({ id: security.id, complexity: 2 }), /verified workspace lead or operator/)
      await service.withVerifiedActor(lead.id).updateTaskAsync({ id: security.id, tags: [] })
      const ordinary = await create(2)
      await service.updateTaskAsync({ id: ordinary.id, complexity: 3 })
      assert.equal((await service.getTaskByIdAsync(ordinary.id))?.complexity, 3)
      if (engine === 'sqlite') {
        const concurrent = await create(2)
        const lowering = service.updateTaskAsync({ id: concurrent.id, complexity: 3 })
        service.updateTask({ id: concurrent.id, priority: 0 })
        await assert.rejects(lowering, /verified workspace lead or operator/, 'a newly protected row cannot use an earlier unprotected preflight')
        assert.equal((await service.getTaskByIdAsync(concurrent.id))?.complexity, 5)
        const reused = { id: task.id, title: 'Authorized ordinary write', complexity: 5, actorAgentId: weak.id }
        await service.updateTaskAsync(reused)
        reused.complexity = 3
        assert.throws(() => service.updateTask(reused), /verified workspace lead or operator/, 'a prior async call cannot authorize a reused input')
        assert.throws(() => service.updateTask({ id: task.id, complexity: 3, actorAgent: 'human' }), /verified workspace lead or operator/)
      }
    } finally {
      await db.close()
    }
  })
}
