import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

test('postgres: pane retirement preserves a rebound agent and expires a confirmed ghost', async (t) => {
  let db
  try {
    db = await createTestMemoryDb({ dbEngine: 'postgres' })
  } catch {
    return t.skip('no isolated Postgres test database')
  }
  try {
    const provider = providerProcessFixture([{ id: '%900025', session: 'tns-pg-retire', window: 0, index: 1, family: 'codex' }])
    const service = new MemoryService(db, {
      namespace: 'work', dataDir: testFixtureRoot(),
      processLister: provider.processLister,
      processStartTimeReader: provider.processStartTimeReader,
      tmuxRunner: (args: readonly string[]) => provider.evidence(args) ?? defaultTmuxRunner(args)
    } as any)
    const workspaceId = 'ws-pg-pane-retire'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'PG pane retirement', paths: ['/tmp/ws-pg-pane-retire'] })
    const agent = await service.registerAgentInstance({
      workspaceId, family: 'codex', roles: ['dev'], sessionId: 'pg-retire-old'
    })
    await service.startRuntimeSessionAsync({
      workspaceId, agentId: agent.id, sessionId: 'pg-retire-old',
      tmuxSessionName: 'tns-pg-retire', primaryWindowIndex: 0, primaryPaneId: '%900025'
    })
    await service.createTerminalBinding({
      workspaceId, agentId: agent.id, sessionId: 'pg-retire-old',
      tmuxSessionName: 'tns-pg-retire', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900025'
    })
    const request = { workspaceId, agentId: agent.id, cachedSessionId: 'pg-retire-old', tmuxPane: '%900025' }
    const pool = db.getAdapter().requirePostgres()
    const mover = await pool.connect()
    try {
      await mover.query('BEGIN')
      await mover.query('SELECT id FROM agent_instances WHERE id = $1 FOR UPDATE', [agent.id])
      const retirement = service.retireRotatedPaneOccupantAsync(request)
      await new Promise((resolve) => setTimeout(resolve, 25))
      await mover.query(`UPDATE terminal_bindings SET tmux_pane_id = $1 WHERE agent_id = $2`, ['%900044', agent.id])
      await mover.query(`UPDATE sessions SET metadata_json = (metadata_json::jsonb || $1::jsonb)::text WHERE id = $2`,
        [JSON.stringify({ primaryPaneId: '%900044' }), 'pg-retire-old'])
      await mover.query('COMMIT')
      assert.equal(await retirement, false, 'a move committed before the retirement lock is read must win')
    } finally {
      mover.release()
    }
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')

    await pool.query(`UPDATE terminal_bindings SET tmux_pane_id = $1 WHERE agent_id = $2`, ['%900025', agent.id])
    await pool.query(`UPDATE sessions SET metadata_json = (metadata_json::jsonb || $1::jsonb)::text WHERE id = $2`,
      [JSON.stringify({ primaryPaneId: '%900025' }), 'pg-retire-old'])
    assert.equal(await service.retireRotatedPaneOccupantAsync({ ...request, workspaceId: 'other-workspace' }), false)
    assert.equal(await service.retireRotatedPaneOccupantAsync(request), true)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'expired')
  } finally {
    await db.close()
  }
})
