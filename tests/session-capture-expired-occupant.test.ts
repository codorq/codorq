import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

// Task b4772936, live 2026-10-01: a Codex notify running outside tmux kept warm-starting the
// repaired ghost codex-codorq-runtime-346 onto the lead's session 01a09ee8. The lead's own agent row
// had expired, but its process was still running that session. The occupant guard only counted an
// active/idle agent row as the owner, so the session was handed to the ghost on every turn.

const WS = 'ws-session-capture'
const SESSION = 'sess-capture-lead'

async function createService(engine: 'sqlite' | 'postgres') {
  const db = await createTestMemoryDb({ dbEngine: engine })
  const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot() } as any)
  const exec = async (sql: string, params: unknown[]) => {
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') {
      adapter.requireSqlite().prepare(sql).run(...params)
      return
    }
    let index = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
  }
  return { db, service, exec }
}

async function seedCapturedShape(service: MemoryService, exec: (sql: string, params: unknown[]) => Promise<void>) {
  await service.upsertWorkspaceAsync({ id: WS, title: 'Session capture', paths: ['/tmp/ws-session-capture'] })
  const lead = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: SESSION })
  await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: lead.id, sessionId: SESSION, pid: process.pid })
  const ghost = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-capture-ghost' })
  await exec("UPDATE agent_instances SET status = 'expired', exit_reason = 'bound-session-process-dead' WHERE id = ?", [lead.id])
  await exec("UPDATE agent_instances SET status = 'expired', exit_reason = 'operator-repair' WHERE id = ?", [ghost.id])
  return { lead, ghost }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: an expired identity cannot warm-start onto a running session recorded for another agent`, async (t) => {
    let context: Awaited<ReturnType<typeof createService>>
    try {
      context = await createService(engine)
    } catch {
      return t.skip('no reachable Postgres; run one on localhost:5432 with a codorq-test database')
    }
    const { db, service, exec } = context
    try {
      const { lead, ghost } = await seedCapturedShape(service, exec)

      await assert.rejects(
        () => service.registerAgentInstance({
          workspaceId: WS,
          family: 'codex',
          roles: ['dev'],
          sessionId: SESSION,
          metadata: { warmStartFrom: ghost.id }
        }),
        /Session already bound to another agent/
      )

      const session = await service.getRuntimeSessionByIdAsync(SESSION)
      assert.equal(session?.agentId, lead.id)
      assert.equal((await service.getAgentInstanceByIdAsync(ghost.id))?.status, 'expired')
    } finally {
      await db.close()
    }
  })

  test(`${engine}: session_start refuses to move a running session to another agent after its owner row expired`, async (t) => {
    let context: Awaited<ReturnType<typeof createService>>
    try {
      context = await createService(engine)
    } catch {
      return t.skip('no reachable Postgres; run one on localhost:5432 with a codorq-test database')
    }
    const { db, service, exec } = context
    try {
      const { lead, ghost } = await seedCapturedShape(service, exec)
      await exec("UPDATE agent_instances SET status = 'active', exit_reason = NULL WHERE id = ?", [ghost.id])

      await assert.rejects(
        () => service.startRuntimeSessionAsync({ workspaceId: WS, agentId: ghost.id, sessionId: SESSION }),
        /Session already bound to another agent/
      )
      assert.equal((await service.getRuntimeSessionByIdAsync(SESSION))?.agentId, lead.id)
    } finally {
      await db.close()
    }
  })

  test(`${engine}: the expired owner itself still recovers its own running session`, async (t) => {
    let context: Awaited<ReturnType<typeof createService>>
    try {
      context = await createService(engine)
    } catch {
      return t.skip('no reachable Postgres; run one on localhost:5432 with a codorq-test database')
    }
    const { db, service, exec } = context
    try {
      const { lead } = await seedCapturedShape(service, exec)

      const recovered = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: SESSION })
      assert.equal(recovered.id, lead.id)
      assert.equal((await service.getRuntimeSessionByIdAsync(SESSION))?.agentId, lead.id)
    } finally {
      await db.close()
    }
  })
}
