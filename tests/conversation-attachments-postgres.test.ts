import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTestMemoryDb } from './support/memory-db.js'
import { applyPendingMigrations, MIGRATIONS } from '../src/db/migrations.js'
import { recordConversationMessagesAsync, listConversationMessagesAsync, deleteConversationAsync } from '../src/core/conversation-store.js'
import { conversationAttachmentsForMessage, readConversationAttachment } from '../src/core/conversation-attachments.js'

// Point only at an explicitly provisioned isolated PostgreSQL fixture, never the runtime database.
test('real PostgreSQL upgrade, attachment replay, namespace scope and cascading cleanup', { skip: !process.env.CODORQ_ATTACHMENT_TEST_PG_URL }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cq388-attachment-pg-'))
  const db = await createTestMemoryDb({ dataDir: root, dbEngine: 'postgres', postgres: { host: '127.0.0.1', port: 5432, database: 'postgres', url: process.env.CODORQ_ATTACHMENT_TEST_PG_URL } })
  const deps = { getAdapter: () => db.getAdapter(), dataDir: root, namespace: 'work' }
  try {
    const pool = db.getAdapter().requirePostgres()
    await pool.query('INSERT INTO workspaces (id,title,namespace,status,created_at,updated_at) VALUES ($1,$1,$2,$3,$4,$4)', ['pg-images', 'work', 'active', new Date().toISOString()])
    // Simulate an existing accepted schema before this additive migration.
    await pool.query('DROP TABLE conversation_attachments')
    await pool.query('DELETE FROM schema_migrations WHERE id = $1', ['20261011_conversation_attachments'])
    const migrations = MIGRATIONS.filter(item => item.id === '20261011_conversation_attachments')
    assert.equal((await applyPendingMigrations('postgres', pool, migrations)).applied.length, 1)
    assert.equal((await applyPendingMigrations('postgres', pool, migrations)).skipped.length, 1)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNn0AAAAASUVORK5CYII=', 'base64')
    const input = { workspaceId: 'pg-images', agentId: 'lead', messages: [{ sourceId: 'native', role: 'operator' as const, occurredAt: new Date().toISOString(), content: 'before <image name="attachment"/> after', imageReferences: [{ ordinal: 0, dataUrl: `data:image/png;base64,${png.toString('base64')}` }] }] }
    assert.equal((await recordConversationMessagesAsync(deps, input)).inserted, 1)
    assert.equal((await recordConversationMessagesAsync(deps, input)).inserted, 0)
    const row = (await listConversationMessagesAsync(deps, { workspaceId: 'pg-images', agentId: 'lead' })).messages[0]
    const [view] = await conversationAttachmentsForMessage(deps, { namespace: 'work', workspaceId: 'pg-images', messageId: row.id })
    assert.equal(view.status, 'available')
    const scope = { id: view.id!, namespace: 'work', workspaceId: 'pg-images', messageId: row.id }
    assert.deepEqual((await readConversationAttachment(deps, scope))?.bytes, png)
    assert.equal(await readConversationAttachment(deps, { ...scope, namespace: 'private' }), undefined)
    assert.equal((await pool.query('SELECT COUNT(*) FROM conversation_attachments')).rows[0].count, '1')
    assert.equal((await deleteConversationAsync(deps, { workspaceId: 'pg-images', lineageKey: 'lead' })).deleted, 1)
    assert.equal((await pool.query('SELECT COUNT(*) FROM conversation_attachments')).rows[0].count, '0')
    assert.equal(existsSync(join(root, 'conversation-attachments', view.id!)), false)
  } finally { await db.close(); rmSync(root, { recursive: true, force: true }) }
})
