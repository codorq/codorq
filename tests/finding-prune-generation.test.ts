import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { pruneClosedFindingSqlite } from '../src/core/finding-events.js'
import { withFindingStateSqlite } from '../src/core/finding-state-transaction.js'

test('finding close and fresh metadata pruning roll back together', () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, finding_generation INTEGER NOT NULL, status TEXT NOT NULL, metadata_json TEXT, updated_at TEXT NOT NULL); CREATE TABLE review_findings (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL)')
    const metadata = JSON.stringify({ assignedAgentId: 'reviewer', openFindingRouting: { findingVersions: { f: 'old' } } })
    db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)').run('t', 1, 'changes_required', metadata, '2026-10-30T10:00:00.000Z')
    db.prepare('INSERT INTO review_findings VALUES (?, ?, ?)').run('f', 't', 'open')
    const finding = { id: 'f', taskId: 't', workspaceId: 'w', status: 'fixed' } as any
    assert.throws(() => withFindingStateSqlite(db, 't', (connection, _generation, advance) => {
      connection.prepare('UPDATE review_findings SET status = ? WHERE id = ?').run('fixed', 'f')
      pruneClosedFindingSqlite(connection, finding)
      advance()
      throw new Error('abort')
    }), /abort/)
    assert.equal((db.prepare('SELECT metadata_json FROM tasks WHERE id = ?').get('t') as any).metadata_json, metadata)
    assert.equal((db.prepare('SELECT status FROM review_findings WHERE id = ?').get('f') as any).status, 'open')
    assert.equal((db.prepare('SELECT finding_generation FROM tasks WHERE id = ?').get('t') as any).finding_generation, 1)
    assert.throws(() => pruneClosedFindingSqlite(db, finding), /finding_state_transaction_required/)
  } finally {
    db.close()
  }
})
