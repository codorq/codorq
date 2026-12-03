import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  listConversationMessagesAsync,
  recordConversationCaptureStateAsync,
  recordConversationMessagesAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'

// Task fa1eebf3. The Operator <-> Lead view showed "last captured" from whichever agent captured
// most recently, so a worker pane made a never-captured Codex lead look fresh. The header must
// describe the current lead's own capture.

const WS = 'ws-lead-capture-health'

async function run(db: Awaited<ReturnType<typeof createTestMemoryDb>>, sql: string, params: unknown[]): Promise<void> {
  const adapter = db.getAdapter()
  if (adapter.engine === 'postgres') {
    let index = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${index += 1}`), params)
  } else {
    adapter.requireSqlite().prepare(sql).run(...params as any[])
  }
}

async function store(engine: 'sqlite' | 'postgres') {
  const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine: 'postgres' } : undefined)
  const now = new Date().toISOString()
  await run(db, `INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, 'work', 'active', ?, ?)`, [WS, WS, now, now])
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  const leadIs = (agentId: string, createdAt: string) => run(db,
    `INSERT INTO lead_transitions (id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, created_at) VALUES (?, ?, NULL, ?, 'test', ?)`,
    [`${WS}-${agentId}-${createdAt}`, WS, agentId, createdAt])
  return { db, deps, leadIs }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: the operator-lead header reports the current lead's own capture, not a worker's`, async (t) => {
    let s: Awaited<ReturnType<typeof store>>
    try {
      s = await store(engine)
    } catch (error) {
      if (engine === 'postgres') return t.skip(`PostgreSQL test database unavailable: ${(error as Error).message}`)
      throw error
    }
    try {
      await s.leadIs('codex-lead', '2026-10-01T00:00:00.000Z')
      // The previous lead, a Claude agent, was captured long ago; a worker was captured just now.
      await recordConversationMessagesAsync(s.deps, { workspaceId: WS, agentId: 'claude-old-lead', messages: [
        { sourceId: 'old-1', role: 'agent', content: 'old lead turn', occurredAt: '2026-09-30T10:00:00.000Z' }
      ] })
      await recordConversationCaptureStateAsync(s.deps, { workspaceId: WS, agentId: 'claude-old-lead', sourceStream: 'a', restarted: false, retentionPurged: false, windowSkippedPrefix: false, lastSuccessfulCaptureAt: '2026-09-30T10:00:00.000Z' })
      await recordConversationMessagesAsync(s.deps, { workspaceId: WS, agentId: 'claude-worker', messages: [
        { sourceId: 'w-1', role: 'agent', content: 'worker turn', occurredAt: '2026-10-05T19:00:00.000Z' }
      ] })
      await recordConversationCaptureStateAsync(s.deps, { workspaceId: WS, agentId: 'claude-worker', sourceStream: 'b', restarted: false, retentionPurged: false, windowSkippedPrefix: false, lastSuccessfulCaptureAt: '2026-10-05T19:00:00.000Z' })

      const before = await listConversationMessagesAsync(s.deps, { workspaceId: WS, audience: 'operator-lead' })
      assert.equal(before.captureHealth.status, 'not_recording', 'a lead that was never captured must not borrow a worker freshness')
      assert.equal(before.captureHealth.lastSuccessfulCaptureAt, undefined)

      await recordConversationMessagesAsync(s.deps, { workspaceId: WS, agentId: 'codex-lead', messages: [
        { sourceId: 'l-1', role: 'agent', content: 'current lead turn', occurredAt: '2026-10-05T18:00:00.000Z' }
      ] })
      await recordConversationCaptureStateAsync(s.deps, { workspaceId: WS, agentId: 'codex-lead', sourceStream: 'c', restarted: false, retentionPurged: false, windowSkippedPrefix: false, lastSuccessfulCaptureAt: '2026-10-05T18:00:00.000Z' })

      const after = await listConversationMessagesAsync(s.deps, { workspaceId: WS, audience: 'operator-lead' })
      assert.equal(after.captureHealth.lastSuccessfulCaptureAt, '2026-10-05T18:00:00.000Z', 'freshness comes from the current lead lineage')
      assert.ok(after.messages.some((m) => m.content === 'current lead turn'))
      assert.ok(!after.messages.some((m) => m.content === 'worker turn'), 'worker turns stay out of the lead view')

      const workspaceWide = await listConversationMessagesAsync(s.deps, { workspaceId: WS })
      assert.equal(workspaceWide.captureHealth.lastSuccessfulCaptureAt, '2026-10-05T19:00:00.000Z', 'the workspace-wide view keeps its folded state')
    } finally {
      await s.db.close()
    }
  })
}
