import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

// Task 9ae1a432: an identity the reaper retired because its pane closed or was taken over cannot be
// revived by an old registration path that names it while a live successor holds that pane.

const WS = 'ws-retired-successor'
const PANE = { tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 1, tmuxPaneId: '%4' }
const SOCKET = '/private/tmp/tmux-501/default'
const noTmux = () => ({ status: 1, stdout: '', stderr: 'no server running' })

async function setup(engine: 'sqlite' | 'postgres') {
  const db = await createTestMemoryDb({ dbEngine: engine })
  const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot(), tmuxRunner: noTmux } as any)
  const exec = async (sql: string, params: unknown[]) => {
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') {
      adapter.requireSqlite().prepare(sql).run(...params)
      return
    }
    let index = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
  }
  await service.upsertWorkspaceAsync({ id: WS, title: 'Retired successor', paths: ['/tmp/ws-retired-successor'] })
  const ghost = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-ghost' })
  await service.createTerminalBinding({ workspaceId: WS, agentId: ghost.id, sessionId: 'sess-ghost', ...PANE, tmuxSocketPath: SOCKET })
  await exec("UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?", [ghost.id])
  // Retired only after any successor registered, as in the live case: a successor that registers
  // after the retirement inherits the freed callsign and is a same-identity rebind instead.
  const retireGhost = () => exec("UPDATE agent_instances SET status = 'expired', exit_reason = 'dead-pane' WHERE id = ?", [ghost.id])
  return { db, service, exec, ghost, retireGhost }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  const context = async (t: { skip: (message: string) => void }) => {
    try {
      return await setup(engine)
    } catch (error) {
      if (engine === 'postgres') {
        t.skip(`no reachable Postgres: ${(error as Error).message}`)
        return null
      }
      throw error
    }
  }

  test(`${engine}: a retired identity is not revived by name while a live successor holds its pane`, async (t) => {
    const s = await context(t)
    if (!s) return
    try {
      const successor = await s.service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-successor' })
      await s.service.createTerminalBinding({ workspaceId: WS, agentId: successor.id, sessionId: 'sess-successor', ...PANE, tmuxSocketPath: SOCKET })
      await s.retireGhost()

      await assert.rejects(
        () => s.service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-old-notify', metadata: { warmStartFrom: s.ghost.id } }),
        /warm_start_target_retired_successor_owns_pane/
      )
      const ghost = await s.service.getAgentInstanceByIdAsync(s.ghost.id)
      assert.equal(ghost?.status, 'expired')
      assert.equal(ghost?.exitReason, 'dead-pane')
      assert.equal((await s.service.getAgentInstanceByIdAsync(successor.id))?.status, 'active')
    } finally {
      await s.db.close()
    }
  })

  test(`${engine}: a successor on another tmux server does not block the retired identity's own recovery`, async (t) => {
    const s = await context(t)
    if (!s) return
    try {
      const other = await s.service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-other-server' })
      await s.service.createTerminalBinding({ workspaceId: WS, agentId: other.id, sessionId: 'sess-other-server', ...PANE, tmuxSocketPath: '/tmp/cq-elsewhere/default' })
      const ghostBinding = (await s.service.listTerminalBindings(WS)).find((binding) => binding.agentId === s.ghost.id)
      assert.equal(ghostBinding?.status, 'transport_dead', 'the same %id on another server did not displace the ghost\'s own pane')
      await s.retireGhost()

      const resumed = await s.service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-ghost-resume', metadata: { warmStartFrom: s.ghost.id } })
      assert.equal(resumed.id, s.ghost.id)
    } finally {
      await s.db.close()
    }
  })
}
