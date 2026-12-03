import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

// Task 136b2a3b: a pane exported CODORQ_AGENT_ROLES=docs_dev, the notify-path registration
// reclaimed an existing row, and the row kept dev/reviewer/qa/backend_dev because reclaim merges
// roles. An exported role set is a restriction, so it replaces the reclaimed roles instead.

async function newService() {
  const db = await createTestMemoryDb()
  const events: Array<{ event: string; payload: Record<string, unknown> }> = []
  const record = (_scope: string, event: string, payload?: Record<string, unknown>) => { events.push({ event, payload: payload || {} }) }
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    runtimeLogger: { debug: () => {}, info: record, warn: record, error: () => {} }
  } as any)
  await service.upsertWorkspaceAsync({ id: 'ws-roles', title: 'Roles', paths: ['/tmp/ws-roles'] })
  return { db, service, events }
}

function markSessionLive(db: any, sessionId: string) {
  const now = new Date().toISOString()
  db.raw()
    .prepare("UPDATE sessions SET status = 'active', pid = ?, updated_at = ?, last_heartbeat_at = ? WHERE id = ?")
    .run(process.pid, now, now, sessionId)
}

test('reclaim with replaceRoles replaces the row roles and records the previous ones', async () => {
  const { db, service, events } = await newService()
  try {
    service.upsertSession({ id: 'sess-codex', agent: 'codex' })
    const first = await service.registerAgentInstance({
      workspaceId: 'ws-roles', family: 'codex', roles: ['dev', 'reviewer', 'qa', 'backend_dev'], sessionId: 'sess-codex'
    })

    const again = await service.registerAgentInstance({
      workspaceId: 'ws-roles', family: 'codex', roles: ['docs_dev'], sessionId: 'sess-codex', replaceRoles: true
    })

    assert.equal(again.id, first.id, 'the same identity is reclaimed')
    assert.deepEqual(again.roles, ['docs_dev'])
    const audit = events.find((entry) => entry.event === 'agent-roles-replaced-on-reclaim')
    assert.ok(audit, 'the role replacement is recorded')
    assert.equal(audit.payload.agentId, first.id)
    assert.deepEqual(audit.payload.previousRoles, ['dev', 'reviewer', 'qa', 'backend_dev'])
    assert.deepEqual(audit.payload.roles, ['docs_dev'])
  } finally {
    await db.close()
  }
})

test('reclaim without replaceRoles still merges the requested roles into the row', async () => {
  const { db, service, events } = await newService()
  try {
    service.upsertSession({ id: 'sess-merge', agent: 'codex' })
    await service.registerAgentInstance({ workspaceId: 'ws-roles', family: 'codex', roles: ['dev', 'reviewer'], sessionId: 'sess-merge' })
    const again = await service.registerAgentInstance({ workspaceId: 'ws-roles', family: 'codex', roles: ['docs_dev'], sessionId: 'sess-merge' })
    assert.deepEqual([...again.roles].sort(), ['dev', 'docs_dev', 'reviewer'])
    assert.equal(events.some((entry) => entry.event === 'agent-roles-replaced-on-reclaim'), false)
  } finally {
    await db.close()
  }
})

test('replaceRoles never rewrites an identity that is live on another session', async () => {
  const { db, service } = await newService()
  try {
    service.upsertSession({ id: 'sess-live', agent: 'codex' })
    const live = await service.registerAgentInstance({
      workspaceId: 'ws-roles', family: 'codex', roles: ['dev', 'reviewer'], sessionId: 'sess-live'
    })
    markSessionLive(db, 'sess-live')

    service.upsertSession({ id: 'sess-other', agent: 'codex' })
    let other: { id: string } | null = null
    try {
      other = await service.registerAgentInstance({
        workspaceId: 'ws-roles', family: 'codex', roles: ['docs_dev'], sessionId: 'sess-other',
        replaceRoles: true, metadata: { warmStartFrom: live.id }
      })
    } catch (error) {
      assert.match(String(error), /agent_attach_refused|live|already bound/i, 'a refusal must name why')
    }
    if (other) assert.notEqual(other.id, live.id, 'a live identity is not reclaimed by another session')
    const after = await service.getAgentInstanceByIdAsync(live.id)
    assert.deepEqual([...(after?.roles ?? [])].sort(), ['dev', 'reviewer'], 'the live identity keeps its roles')
  } finally {
    await db.close()
  }
})
