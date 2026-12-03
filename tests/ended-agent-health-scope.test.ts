process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

// Task 3148f8cb: health loads an expired identity only when it still leads the workspace or holds
// outstanding work there. The candidate set is now one uncorrelated subquery instead of an EXISTS
// per expired row; the selected identities must be exactly the same on both engines.
const semanticDisabled = { enabled: false, provider: 'local-hash' as const, model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: ended identities load only for current lead ownership or outstanding work in the same workspace`, async () => {
    const db = await createTestMemoryDb({ dbEngine: engine })
    const service = new MemoryService(db, { redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: semanticDisabled, namespace: 'work',
      dataDir: testFixtureRoot(), backgroundTimersDisabled: true, startupSweepsDisabled: true, schedulerDisabled: true,
      tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) })
    const exec = async (sql: string, params: unknown[] = []) => {
      if (engine === 'sqlite') return db.raw().prepare(sql).run(...params)
      let i = 0
      return db.getAdapter().requirePostgres().query(sql.replace(/\?/g, () => `$${++i}`), params)
    }
    try {
      await service.init()
      for (const id of ['ended-a', 'ended-b']) {
        await service.upsertWorkspaceAsync({ id, title: id, paths: [testFixtureRoot()] })
        await service.upsertTaskListAsync({ id: `work::workspace-${id}`, title: id })
      }
      const register = (workspaceId: string) => service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
      const withWork = await register('ended-a')
      const formerLead = await register('ended-a')
      const idle = await register('ended-a')
      const workElsewhere = await register('ended-a')
      const doneWork = await register('ended-a')
      const live = await register('ended-a')
      // The assignment is written directly: a legacy row may name an agent the API would not
      // assign today (another workspace's agent), and the selection must still read it correctly.
      const seed = async (listWorkspace: string, agentId: string, status: string) => {
        const task = await service.createTaskAsync({ listId: `work::workspace-${listWorkspace}`, title: `work for ${agentId}`, status: 'ready',
          metadata: { workspaceId: listWorkspace, requiredRoles: ['dev'], acceptanceCriteria: ['ok'], testPlan: ['ok'] } })
        await exec('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?',
          [status, JSON.stringify({ ...task.metadata, assignedAgentId: agentId }), task.id])
      }
      await seed('ended-a', withWork.id, 'in_progress')
      await seed('ended-b', workElsewhere.id, 'in_progress')
      await seed('ended-a', doneWork.id, 'done')
      await exec('UPDATE workspaces SET lead_agent_id = ? WHERE id = ?', [formerLead.id, 'ended-a'])
      for (const agent of [withWork, formerLead, idle, workElsewhere, doneWork]) {
        await exec("UPDATE agent_instances SET status = 'expired', exit_reason = 'process-lost' WHERE id = ?", [agent.id])
      }

      const ids = async (includeEnded: boolean) =>
        (await service.listRegisteredAgentsAsync('ended-a', { includeEnded })).map((agent) => agent.id).sort()
      assert.deepEqual(await ids(true), [withWork.id, formerLead.id, live.id].sort(),
        'outstanding work and current lead ownership in this workspace keep an ended identity; idle, finished or foreign work does not')
      assert.deepEqual(await ids(false), [live.id], 'without includeEnded only open identities load')
    } finally {
      await service.close()
      await db.close()
    }
  })
}
