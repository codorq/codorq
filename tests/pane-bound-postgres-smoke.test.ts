import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'

// Opt-in Unix socket of a private test server; the fixture allocates/drops only
// its own random schema. Never defaults to the operator's runtime database.
test('live Postgres: pane registration and session locks preserve one owner', {
  skip: !process.env.CODORQ_TEST_PANE_PG_SOCKET, timeout: 30000
}, async () => {
  const socket = process.env.CODORQ_TEST_PANE_PG_SOCKET
  assert.ok(socket)
  const config = buildTestMemoryConfig({ dbEngine: 'postgres', postgres: {
    host: socket, port: 58439, database: 'postgres'
  } })
  const db = await createTestMemoryDb(config)
  const pane = namespacedPaneId(1693)
  const service = new MemoryService(db, { ...config, tmuxRunner: (args) => ({
    status: 0, stderr: '', stdout: args[0] === 'list-panes'
      ? `${pane}\ttns-private-pg\t0\t0\t\t/tmp\tnode\t${process.pid}\t0` : ''
  }) })
  try {
    const workspaceId = 'pane-pg-smoke'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Private PG smoke', paths: ['/tmp/pane-pg-smoke'] })
    const a = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'canonical' })
    const session = await service.startRuntimeSessionAsync({ workspaceId, agentId: a.id, sessionId: 'canonical', primaryPaneId: pane, pid: 2147483647 })
    assert.equal(session.pid, process.pid)
    const recovered = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'new-thread', primaryPaneId: pane })
    assert.equal(recovered.id, a.id)
    assert.equal(recovered.sessionId, 'canonical')
    assert.equal((await service.getRuntimeSessionByIdAsync('canonical'))?.primaryPaneId, pane)
    const b = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'intruder' })
    await assert.rejects(service.startRuntimeSessionAsync({ workspaceId, agentId: b.id, primaryPaneId: pane }), /already bound/)
    // A rejected owner must release its advisory lock so the canonical owner can resume.
    await service.startRuntimeSessionAsync({ workspaceId, agentId: a.id, primaryPaneId: pane })
    assert.equal((await service.listTerminalBindings(workspaceId)).filter((row) => row.status === 'live').length, 1)
  } finally { await db.close() }
})
