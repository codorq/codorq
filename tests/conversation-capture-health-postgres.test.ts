process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import { sweepConversationRetentionAsync } from '../src/core/conversation-retention-sweep.js'
import {
  deleteConversationAsync,
  listConversationMessagesAsync,
  recordConversationCaptureStateAsync,
  recordConversationMessagesAsync,
  recordConversationTruncationMarkersAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'

// The capture-health SQL has a separate PostgreSQL branch per statement, and the SQLite suites
// cannot reach any of them.

const WS = 'ws-capture-health-pg'

const BASE = Date.now()
const at = (second: number) => new Date(BASE - (600 - second) * 1000).toISOString()

async function newStore() {
  const db = await createTestMemoryDb({
    dbEngine: 'postgres',
    postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER }
  })
  const now = new Date().toISOString()
  await db.getAdapter().requirePostgres().query(
    `INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at)
     VALUES ($1, $1, 'work', 'active', $2, $2) ON CONFLICT (id) DO NOTHING`,
    [WS, now]
  )
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  return { db, deps }
}

test('PostgreSQL: capture health folds lineages, and sweep and delete mark the retention boundary', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha',
      messages: [1, 2, 3, 4].map((index) => ({
        sourceId: `a-${index}`, role: 'operator' as const, content: `a${index}`, occurredAt: at(index), sourceStream: 'a:1', sourcePosition: index * 10
      }))
    })
    await recordConversationTruncationMarkersAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', sourceStream: 'a:1', sourcePositions: [35]
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', sourceStream: 'a:1', restarted: false, retentionPurged: false,
      lastSuccessfulCaptureAt: at(5)
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-b', displayName: 'cl-beta', sourceStream: 'b:1', restarted: false, retentionPurged: false,
      lastSuccessfulCaptureAt: at(6)
    })

    const whole = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(whole.captureHealth?.status, 'truncation')
    assert.equal(whole.captureHealth?.oldestRetainedIsTrueStart, true)
    assert.equal(whole.captureHealth?.lastSuccessfulCaptureAt, at(6))
    assert.equal(typeof whole.messages[0].sourcePosition, 'number', 'BIGINT arrives as a string from pg')
    assert.deepEqual(whole.truncationMarkers?.map((marker) => marker.sourcePosition), [35], 'an anchored marker is returned on PostgreSQL too')

    const swept = await sweepConversationRetentionAsync(deps, { workspaceId: WS, policy: { maxAgeDays: 14, maxPerAgent: 2 } })
    assert.equal(swept.purged, 2)
    const alpha = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'cl-alpha' })
    assert.equal(alpha.captureHealth?.status, 'truncation', 'the marker between a3 and a4 is still anchored')
    assert.equal(alpha.captureHealth?.oldestRetainedIsTrueStart, false)
    assert.equal((await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'cl-beta' })).captureHealth?.oldestRetainedIsTrueStart, true,
      'a lineage the sweep did not touch keeps its true start')
    assert.equal((await listConversationMessagesAsync(deps, { workspaceId: WS })).captureHealth?.oldestRetainedIsTrueStart, false)

    const { deleted } = await deleteConversationAsync(deps, { workspaceId: WS, lineageKey: 'cl-alpha' })
    assert.equal(deleted, 2)
    const after = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'cl-alpha' })
    assert.equal(after.messages.length, 0)
    assert.equal(after.captureHealth?.status, 'retention_trimmed', 'the marker went with its rows and the boundary stays marked')
  } finally {
    await db.close()
  }
})

test('PostgreSQL: the operator-lead audience pages past other lineages before the limit', async () => {
  const { db, deps } = await newStore()
  const ws = `ws-audience-pg-${BASE}`
  try {
    const pool = db.getAdapter().requirePostgres()
    await pool.query(
      `INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES ($1, $1, 'work', 'active', $2, $2) ON CONFLICT (id) DO NOTHING`,
      [ws, at(0)]
    )
    await pool.query(
      `INSERT INTO lead_transitions (id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, created_at) VALUES ($1, $2, NULL, 'agent-lead', 'test', $3)`,
      [`lead-${ws}`, ws, at(0)]
    )
    await recordConversationMessagesAsync(deps, {
      workspaceId: ws, agentId: 'agent-lead', displayName: 'cl-lead',
      messages: [
        { sourceId: 'l-op', role: 'operator', content: 'status please', occurredAt: at(10) },
        { sourceId: 'l-ag', role: 'agent', content: 'two in review', occurredAt: at(11) }
      ]
    })
    await recordConversationMessagesAsync(deps, {
      workspaceId: ws, agentId: 'agent-worker', displayName: 'cl-worker',
      messages: [1, 2, 3, 4, 5].map((index) => ({ sourceId: `w-${index}`, role: 'agent' as const, content: `w${index}`, occurredAt: at(20 + index) }))
    })
    const page = await listConversationMessagesAsync(deps, { workspaceId: ws, limit: 2, audience: 'operator-lead' })
    assert.deepEqual(page.messages.map((message) => message.content), ['status please', 'two in review'])
    assert.deepEqual(page.messages.map((message) => message.leadAttribution), ['lead', 'lead'])
    assert.equal(page.hasOlder, false)
  } finally {
    await db.close()
  }
})
