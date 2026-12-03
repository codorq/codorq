import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { LiveItem } from '../web/src/types.js'
import { collapseLiveTimeline, describeLiveState } from '../web/src/LiveTab.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

function makeItem(overrides: Partial<LiveItem>): LiveItem {
  return {
    source: overrides.source || 'task',
    timestamp: overrides.timestamp || '2026-08-02T10:00:00.000Z',
    payload: overrides.payload || {}
  }
}

test('describeLiveState surfaces fetch failure first with last-poll context', () => {
  const result = describeLiveState({
    error: 'HTTP 500',
    updatedAt: '2026-08-02T10:00:00.000Z',
    itemCount: 3
  })
  assert.equal(result.kind, 'error')
  assert.match(result.label, /Live feed unavailable: HTTP 500/)
  assert.match(result.label, /last successful poll/)
})

test('describeLiveState reports failure before any successful poll without Updated: n/a', () => {
  const result = describeLiveState({ error: 'fetch failed', updatedAt: '', itemCount: 0 })
  assert.equal(result.kind, 'error')
  assert.match(result.label, /No data has been loaded yet/)
  assert.doesNotMatch(result.label, /Updated: n\/a/)
})

test('describeLiveState reports loading before the first poll completes', () => {
  const result = describeLiveState({ error: '', updatedAt: '', itemCount: 0 })
  assert.equal(result.kind, 'loading')
  assert.match(result.label, /Loading/)
})

test('describeLiveState keeps successful empty history distinct from fetch failure', () => {
  const result = describeLiveState({
    error: '',
    updatedAt: '2026-08-02T10:00:00.000Z',
    itemCount: 0
  })
  assert.equal(result.kind, 'empty')
  assert.match(result.label, /No events match/)
  assert.doesNotMatch(result.label, /unavailable/)
})

test('describeLiveState reports ready with update timestamp when items exist', () => {
  const result = describeLiveState({
    error: '',
    updatedAt: '2026-08-02T10:00:00.000Z',
    itemCount: 5
  })
  assert.equal(result.kind, 'ready')
  assert.match(result.label, /^Updated: /)
})

test('collapseLiveTimeline collapses consecutive duplicate rows with a count', () => {
  const payload = { eventType: 'TASK_UPDATED', taskId: 'task-1', taskTitle: 'Fix live tab' }
  const rows = collapseLiveTimeline([
    makeItem({ payload, timestamp: '2026-08-02T10:00:00.000Z' }),
    makeItem({ payload, timestamp: '2026-08-02T10:00:01.000Z' }),
    makeItem({ payload, timestamp: '2026-08-02T10:00:02.000Z' })
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].count, 3)
})

test('collapseLiveTimeline preserves distinct transitions between duplicates', () => {
  const updated = { eventType: 'TASK_UPDATED', taskId: 'task-1', taskTitle: 'Fix live tab', status: 'ready' }
  const created = { eventType: 'TASK_CREATE', taskId: 'task-2', taskTitle: 'Another task', status: 'draft' }
  const rows = collapseLiveTimeline([
    makeItem({ payload: updated }),
    makeItem({ payload: updated }),
    makeItem({ payload: created }),
    makeItem({ payload: updated })
  ])
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map((row) => row.count), [2, 1, 1])
})

test('collapseLiveTimeline does not merge identical previews across sources', () => {
  const payload = { message: 'same text' }
  const rows = collapseLiveTimeline([
    makeItem({ source: 'memory', payload }),
    makeItem({ source: 'task', payload })
  ])
  assert.equal(rows.length, 2)
})

test('collapseLiveTimeline row preview resolves task titles from the payload', () => {
  const rows = collapseLiveTimeline([
    makeItem({
      payload: { eventType: 'TASK_UPDATED', taskId: 'aaaabbbb-cccc-dddd-eeee-ffff00001111', taskTitle: 'Resolved title' }
    })
  ])
  assert.equal(rows.length, 1)
  assert.match(rows[0].preview, /Resolved title/)
})

test('collapseLiveTimeline handles empty input', () => {
  assert.deepEqual(collapseLiveTimeline([]), [])
})

test('/api/live stamps resolved task titles onto task event payloads', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-live-tab-test-'))
  const envBackup = backupEnv([
    'CODORQ_DIR',
    'CODORQ_DB_ENGINE',
    'NODE_ENV',
    'CODORQ_NAMESPACE',
    'CODORQ_EVENTS_ENABLED',
    'CODORQ_LOGGING_ENABLED',
    'CODORQ_WATCH_ENABLED',
    'CODORQ_SEMANTIC_ENABLED'
  ])
  try {
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_DB_ENGINE = 'sqlite'
    process.env.NODE_ENV = 'test'
    process.env.CODORQ_NAMESPACE = 'work'
    process.env.CODORQ_EVENTS_ENABLED = 'false'
    process.env.CODORQ_LOGGING_ENABLED = 'false'
    process.env.CODORQ_WATCH_ENABLED = 'false'
    process.env.CODORQ_SEMANTIC_ENABLED = 'false'

    const db = await createTestMemoryDb({ dataDir })
    const service = new MemoryService(db, {
      namespace: 'work',
      dataDir,
      eventLogger: undefined
    } as any)
    service.upsertWorkspace({ id: 'ws-live-tab', title: 'WS Live Tab', paths: [dataDir] })
    service.upsertTaskList({ id: 'work::workspace-ws-live-tab', title: 'WS Live Tab List' })
    const task = service.createTask({
      listId: 'work::workspace-ws-live-tab',
      title: 'Resolve me in the live feed',
      status: 'draft',
      metadata: { workspaceId: 'ws-live-tab' }
    })
    await new Promise((resolve) => setTimeout(resolve, 150))

    const runtime = await startWebServer({
      db,
      host: '127.0.0.1',
      port: 0,
      startIdleWakeTimer: false,
      frontendDistDir: '/tmp/codorq-test-web-dist'
    })
    try {
      const res = await fetch(`http://${runtime.host}:${runtime.port}/api/live`)
      assert.equal(res.status, 200)
      const body = await res.json() as { ok: boolean; timeline: LiveItem[] }
      assert.ok(body.ok)
      const taskEvents = body.timeline.filter(
        (item) => item.source === 'task' && item.payload.taskId === task.id
      )
      assert.ok(taskEvents.length > 0, 'expected at least one task event for the created task')
      for (const event of taskEvents) {
        assert.equal(event.payload.taskTitle, 'Resolve me in the live feed')
      }
    } finally {
      runtime.close()
    }
  } finally {
    restoreEnv(envBackup)
    rmSync(dataDir, { recursive: true, force: true })
  }
})

function backupEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]))
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}
