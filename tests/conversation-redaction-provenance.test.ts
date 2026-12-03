import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import type { ConversationMessage } from '../src/core/conversation-log.js'
import {
  isExportableConversationRow,
  listConversationMessagesAsync,
  recordConversationMessagesAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'

const WS = 'ws-redaction-provenance'
// Assembled at runtime so no credential-shaped literal is checked in; the value still matches the
// GitHub token redaction pattern in src/security.ts.
const SECRET = ['ghp', 'SYNTHETICTESTFIXTURENOTAREALTOKEN000'].join('_')

function insertWorkspaceRow(db: Awaited<ReturnType<typeof createTestMemoryDb>>, id: string): void {
  const now = new Date().toISOString()
  db.getAdapter().requireSqlite().prepare(
    `INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at)
     VALUES (?, ?, 'work', 'active', ?, ?)`
  ).run(id, id, now, now)
}

async function newStore() {
  const db = await createTestMemoryDb()
  insertWorkspaceRow(db, WS)
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  return { db, deps }
}

function message(index: number, overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    sourceId: `src-${index}`,
    role: index % 2 === 0 ? 'operator' : 'agent',
    content: `message ${index}`,
    occurredAt: new Date(Date.UTC(2026, 8, 1, 12, 0, index)).toISOString(),
    sessionId: 'sess-1',
    ...overrides
  }
}

/**
 * A row exactly as it existed before the provenance column: real content, no redaction_state. This
 * is the only way to produce one now, which is itself the point — the write path cannot create an
 * unprovable row any more.
 */
function insertLegacyRow(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  sourceId: string,
  content: string,
  occurredAt: string
): void {
  db.getAdapter().requireSqlite().prepare(
    `INSERT INTO conversation_messages
       (workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, created_at, lineage_key, redaction_state)
     VALUES (?, 'agent-legacy', 'cl-legacy', 'sess-legacy', 'operator', ?, ?, ?, ?, 'cl-legacy', NULL)`
  ).run(WS, content, occurredAt, sourceId, new Date().toISOString())
}

test('every newly stored row records that redaction was applied', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-1', displayName: 'cl-one', messages: [message(0), message(1)]
    })
    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(page.messages.length, 2)
    for (const m of page.messages) {
      assert.equal(m.redactionState, 'redacted', 'a freshly written row must carry its provenance')
    }
  } finally { db.close() }
})

test('conversation redaction cannot be disabled through the general redaction switch', async () => {
  const { db, deps } = await newStore()
  try {
    // The old code passed config.redactSensitive straight through as `redact`, so a workspace with
    // the general switch off stored operator prose verbatim. There is no longer a parameter to pass:
    // this call is the same shape the production caller uses, and the secret must not survive it.
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-1',
      displayName: 'cl-one',
      messages: [message(0, { content: `token is ${SECRET} keep it safe` })]
    })

    const stored = db.getAdapter().requireSqlite()
      .prepare('SELECT content, redaction_state FROM conversation_messages').all() as any[]
    assert.equal(stored.length, 1)
    assert.equal(stored[0].content.includes(SECRET), false, 'the credential reached storage verbatim')
    assert.equal(stored[0].redaction_state, 'redacted')
  } finally { db.close() }
})

test('a row whose redaction state cannot be proved is withheld from ordinary reads', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-1', displayName: 'cl-one', messages: [message(0)]
    })
    insertLegacyRow(db, 'legacy-1', `pasted ${SECRET}`, new Date(Date.UTC(2026, 8, 1, 11, 0, 0)).toISOString())

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    const bodies = page.messages.map((m) => m.content).join('\n')
    assert.equal(page.messages.length, 1, 'only the provably redacted row may be served')
    assert.equal(bodies.includes(SECRET), false, 'an unprovable row must not reach a reader')
  } finally { db.close() }
})

test('the withheld interval is reported as partial history, not silently dropped', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-1', displayName: 'cl-one', messages: [message(5)]
    })
    const early = new Date(Date.UTC(2026, 8, 1, 10, 0, 0)).toISOString()
    const late = new Date(Date.UTC(2026, 8, 1, 11, 30, 0)).toISOString()
    insertLegacyRow(db, 'legacy-1', 'old prose', early)
    insertLegacyRow(db, 'legacy-2', 'more old prose', late)

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    // Dropping these quietly would render a complete-looking thread that is missing two turns,
    // which is worse than showing a gap: the reader cannot tell it is looking at a subset.
    assert.ok(page.withheld, 'the reader must be told history was withheld')
    assert.equal(page.withheld?.reason, 'unprovable_redaction')
    assert.equal(page.withheld?.count, 2)
    assert.equal(page.withheld?.earliestOccurredAt, early)
    assert.equal(page.withheld?.latestOccurredAt, late)
  } finally { db.close() }
})

test('a thread with nothing withheld reports no gap', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-1', displayName: 'cl-one', messages: [message(0), message(1)]
    })
    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(page.withheld, undefined, 'a clean thread must not claim a gap it does not have')
    assert.equal(page.messages.length, 2)
  } finally { db.close() }
})

test('export excludes unprovable rows and still carries provably redacted ones', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-1', displayName: 'cl-one', messages: [message(0)]
    })
    insertLegacyRow(db, 'legacy-1', 'old prose', new Date(Date.UTC(2026, 8, 1, 10, 0, 0)).toISOString())

    const all = db.getAdapter().requireSqlite()
      .prepare('SELECT * FROM conversation_messages ORDER BY occurred_at').all() as any[]
    const asStored = all.map((r) => ({
      id: Number(r.id), workspaceId: r.workspace_id, lineageKey: r.lineage_key, agentId: r.agent_id,
      role: r.role, content: r.content, occurredAt: r.occurred_at, sourceId: r.source_id,
      redactionState: r.redaction_state === 'redacted' ? ('redacted' as const) : undefined
    }))
    const exportable = asStored.filter(isExportableConversationRow)

    // The negative control matters as much as the positive one: if the rule simply turned export
    // off, this would be 0 and the test would still "pass" the exclusion half.
    assert.equal(exportable.length, 1, 'a provably redacted row must remain exportable')
    assert.equal(exportable[0].sourceId, 'src-0')
    assert.equal(exportable.some((r) => r.sourceId === 'legacy-1'), false)
  } finally { db.close() }
})

test('the migration marks no legacy row safe', async () => {
  const { db } = await newStore()
  try {
    insertLegacyRow(db, 'legacy-1', 'old prose', new Date(Date.UTC(2026, 8, 1, 10, 0, 0)).toISOString())
    // Re-running migrations must not backfill a value onto a row nobody can verify.
    const { applyPendingMigrations } = await import('../src/db/migrations.js')
    await applyPendingMigrations('sqlite', db.getAdapter().requireSqlite() as any)
    const row = db.getAdapter().requireSqlite()
      .prepare("SELECT redaction_state FROM conversation_messages WHERE source_id = 'legacy-1'").get() as any
    assert.equal(row.redaction_state, null, 'a backfill would assert safety without evidence')
  } finally { db.close() }
})
