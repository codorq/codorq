import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot()
  } as any)
  return { db, service }
}

// Keeps a session looking exactly like one the SessionStart hook has just resolved and touched:
// active, alive pid, heartbeat now. That is the state the reported incident registered against.
function markSessionLive(db: any, sessionId: string) {
  const now = new Date().toISOString()
  db.raw()
    .prepare("UPDATE sessions SET status = 'active', pid = ?, updated_at = ?, last_heartbeat_at = ? WHERE id = ?")
    .run(process.pid, now, now, sessionId)
}

// Task c35da4c3 / finding c5ce41f5: agent_register was called with BOTH an explicit
// priorAgentId naming the pane's own live identity AND the sessionId that identity was bound to,
// and returned a brand-new backend id instead of reclaiming. Both continuity signals were ignored.
//
// Reading the reclaim ladder (src/core/service.ts registerAgentInstanceSqliteLocked, the
// warmStartFrom branch then the sessionId branch), the two have to fail together for a new id to
// be minted, so these probes pin which combination actually does it.

test('probe A: priorAgentId naming a live own identity, sessionId also supplied', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-reclaim', title: 'Reclaim', paths: ['/tmp/ws-reclaim'] })
    service.upsertSession({ id: 'sess-live', agent: 'claude' })
    const a = await service.registerAgentInstance({
      workspaceId: 'ws-reclaim', family: 'claude', roles: ['dev'], sessionId: 'sess-live'
    })
    markSessionLive(db, 'sess-live')

    const again = await service.registerAgentInstance({
      workspaceId: 'ws-reclaim', family: 'claude', roles: ['dev'], sessionId: 'sess-live',
      metadata: { warmStartFrom: a.id }
    })
    assert.equal(again.id, a.id, 'priorAgentId + matching sessionId must reclaim the same backend id')
  } finally {
    await db.close()
  }
})

// The shape the ladder cannot resolve on its own: more than one agent row carries the same
// session_id, so the sessionId branch logs `agent-session-id-reclaim-ambiguous` and declines to
// pick, while the warmStartFrom branch has already declined because the named target is live.
// A duplicate row sharing a session is exactly what a previously-mis-minted sibling leaves behind,
// which is how one incident can seed the next.
test('probe B: priorAgentId is live AND a duplicate row shares its sessionId', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-dup', title: 'Dup', paths: ['/tmp/ws-dup'] })
    service.upsertSession({ id: 'sess-dup', agent: 'claude' })
    const a = await service.registerAgentInstance({
      workspaceId: 'ws-dup', family: 'claude', roles: ['dev'], sessionId: 'sess-dup'
    })
    const sibling = await service.registerAgentInstance({
      workspaceId: 'ws-dup', family: 'claude', roles: ['dev']
    })
    // The sibling ends up pointing at the same session row, the duplicate-identity state the
    // finding describes ("538 and 555 are both live rows for one process").
    db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('sess-dup', sibling.id)
    markSessionLive(db, 'sess-dup')

    const again = await service.registerAgentInstance({
      workspaceId: 'ws-dup', family: 'claude', roles: ['dev'], sessionId: 'sess-dup',
      metadata: { warmStartFrom: a.id }
    })
    assert.equal(again.id, a.id, 'an explicit priorAgentId must break the sessionId ambiguity, not be ignored')
  } finally {
    await db.close()
  }
})
