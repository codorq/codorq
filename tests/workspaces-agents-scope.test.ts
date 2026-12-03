import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'

// Task c5c85f4a: the agents roster read the whole namespace even when the caller named one
// workspace. A workspaceId now scopes the query; without it the namespace inventory is unchanged.
// Task ce2a9192: expired identities are history. The default roster leaves them out in SQL, before
// any per-agent task or availability work; includeExpired=true reads them for retire and recovery.
for (const engine of ['sqlite', 'postgres'] as const) {
  test(`[${engine}] the agents roster honors workspaceId and reads expired history only on request`, async () => {
    const db = await createTestMemoryDb(engine === 'postgres'
      ? { dbEngine: engine, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } }
      : {})
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
    try {
      const [wsA, wsB] = [`ws-roster-a-${randomUUID()}`, `ws-roster-b-${randomUUID()}`]
      for (const id of [wsA, wsB]) await service.upsertWorkspaceAsync({ id, title: id, paths: [`/tmp/${id}`] })
      const register = (workspaceId: string, family: 'claude' | 'codex') =>
        service.registerAgentInstance({ workspaceId, family, roles: ['dev'], metadata: { nonTerminal: true } })
      const a = await register(wsA, 'claude')
      const b = await register(wsB, 'codex')
      const ended = await register(wsA, 'codex')
      assert.equal(await service.unregisterAgentInstanceAsync(ended.id, 'exit'), true)
      assert.equal((await service.getAgentInstanceByIdAsync(ended.id))?.status, 'expired', 'precondition: an ended identity is expired')

      const read = async (query: Record<string, string>) => {
        const res = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents?${new URLSearchParams({ namespace: 'work', ...query })}`)
        assert.equal(res.status, 200)
        return ((await res.json()) as { agents: Array<{ id: string; workspaceId: string; status: string }> }).agents
          .filter((agent) => agent.workspaceId === wsA || agent.workspaceId === wsB)
          .map((agent) => agent.id).sort()
      }
      const sorted = (...ids: string[]) => [...ids].sort()

      assert.deepEqual(await read({}), sorted(a.id, b.id), 'the default namespace roster is live: no expired history')
      assert.deepEqual(await read({ includeExpired: 'true' }), sorted(a.id, b.id, ended.id), 'includeExpired reads the history')
      assert.deepEqual(await read({ includeExpired: 'false' }), sorted(a.id, b.id), 'only the literal true opts in')
      assert.deepEqual(await read({ workspaceId: wsA }), [a.id], 'scoped and live')
      assert.deepEqual(await read({ workspaceId: wsA, includeExpired: 'true' }), sorted(a.id, ended.id), 'scoped history for retire and recovery')
      assert.deepEqual(await read({ workspaceId: wsB, includeExpired: 'true' }), [b.id], 'history never crosses workspaces')
      assert.deepEqual(await read({ workspaceId: `ws-roster-missing-${randomUUID()}` }), [])
    } finally {
      await runtime.close()
      await db.close()
    }
  })
}
