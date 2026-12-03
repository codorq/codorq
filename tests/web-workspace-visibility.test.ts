import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { workspaceHasLiveWork } from '../web/src/workspaces/workspace-activity.js'
import type { WorkspaceRecord, WorkspaceSummary } from '../web/src/types.js'

test('operator list and summaries retain non-archived maintenance workspaces and sort newest activity first', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-visible-workspaces-'))
  const previousDir = process.env.CODORQ_DIR
  process.env.CODORQ_DIR = dataDir
  t.after(() => {
    if (previousDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = previousDir
    rmSync(dataDir, { recursive: true, force: true })
  })
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  const states = ['active', 'idle', 'paused', 'draining', 'archived'] as const
  for (const status of states) {
    await service.upsertWorkspaceAsync({ id: status, title: status, namespace: 'work', paths: [`/tmp/${status}`] })
    await service.setWorkspaceStatusAsync(status, status)
    db.getAdapter().requireSqlite().prepare('UPDATE workspaces SET updated_at = ? WHERE id = ?')
      .run(status === 'idle' ? '2099-01-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z', status)
  }
  const task = await service.createTask({ listId: 'work::workspace-paused', title: 'Latest work', status: 'draft' })
  db.getAdapter().requireSqlite().prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
    .run('2026-01-02T00:00:00.000Z', task.id)
  for (const id of ['active', 'draining']) {
    const tied = await service.createTask({ listId: `work::workspace-${id}`, title: 'Tied activity', status: 'draft' })
    db.getAdapter().requireSqlite().prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', tied.id)
  }
  // Invalid activity has no recency; a metadata-only edit must not outrank real work.
  const invalid = await service.createTask({ listId: 'work::workspace-idle', title: 'Invalid date fixture', status: 'draft' })
  db.getAdapter().requireSqlite().prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
    .run('invalid-date', invalid.id)
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  const base = `http://${runtime.host}:${runtime.port}`
  try {
    const response = await fetch(`${base}/api/workspaces?namespace=work`)
    assert.equal(response.status, 200)
    const body = await response.json() as { workspaces: WorkspaceRecord[] }
    assert.deepEqual(body.workspaces.map((workspace) => workspace.id), ['paused', 'active', 'draining', 'idle'])
    const summaries = await (await fetch(`${base}/api/workspaces/summaries?namespace=work`)).json() as { summaries: WorkspaceSummary[] }
    assert.deepEqual(summaries.summaries.map((summary) => summary.workspace.id).sort(), ['active', 'draining', 'idle', 'paused'])
    const all = await (await fetch(`${base}/api/workspaces?namespace=work&includeArchived=true`)).json() as { workspaces: WorkspaceRecord[] }
    assert.deepEqual(all.workspaces.map((workspace) => workspace.id), ['paused', 'active', 'draining', 'archived', 'idle'])
    assert.equal((await service.getWorkspaceByIdAsync('archived'))?.status, 'archived')
    assert.equal(all.workspaces.some((workspace) => workspace.id === 'archived'), true)
    assert.equal((await service.getWorkspaceByIdAsync('paused'))?.status, 'paused')
    // The runtime's active-only enumeration is not broadened by this operator visibility fix.
    assert.deepEqual((await service.listWorkspacesAsync()).map((workspace) => workspace.id), ['active'])
  } finally {
    await runtime.close()
    await db.close()
  }
})

test('Working highlight requires live agents, active work and an executable workspace', () => {
  const workspace = { status: 'active' } as WorkspaceRecord
  const summary = { agentCount: 1, taskCounts: { inProgress: 1, reviewInProgress: 0, qaInProgress: 0 } } as WorkspaceSummary
  assert.equal(workspaceHasLiveWork(workspace, summary), true)
  assert.equal(workspaceHasLiveWork(workspace, { ...summary, agentCount: 0 }), false)
  assert.equal(workspaceHasLiveWork(workspace, { ...summary, taskCounts: { ...summary.taskCounts, inProgress: 0 } }), false)
  for (const status of ['paused', 'draining', 'idle', 'archived'] as const) {
    assert.equal(workspaceHasLiveWork({ ...workspace, status }, summary), false)
  }
  assert.equal(workspaceHasLiveWork(workspace), false)
})

test('Postgres operator summaries retain paused, draining and idle workspaces', async (t) => {
  const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires localhost PostgreSQL codorq-test database')
      return
    }
    throw error
  } finally {
    await probe.end()
  }
  const db = await createTestMemoryDb({ dbEngine: 'postgres', postgres })
  try {
    const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', schedulerDisabled: true }))
    for (const status of ['active', 'idle', 'paused', 'draining', 'archived'] as const) {
      await service.upsertWorkspaceAsync({ id: status, title: status, namespace: 'work', paths: [`/tmp/${status}`] })
      await service.setWorkspaceStatusAsync(status, status)
    }
    const summaries = await service.getWorkspaceSummariesAsync()
    assert.deepEqual(summaries.map((summary) => summary.workspace.id).sort(), ['active', 'draining', 'idle', 'paused'])
    assert.ok(summaries.every((summary) => summary.lastActivity === undefined), 'Postgres must not substitute workspace metadata for absent activity')
    assert.deepEqual((await service.listWorkspacesAsync()).map((workspace) => workspace.id), ['active'])
  } finally {
    await db.close()
  }
})
