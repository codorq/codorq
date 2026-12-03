import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTestMemoryDb } from './support/memory-db.js'
import { startWebServer } from '../src/web/server.js'
import { testFixturePath } from './support/fixture-paths.js'

function backupEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]))
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

test('Operator Feed Endpoint Filtering and Scoping', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-feed-test-'))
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

    // Create the channel-events directory
    const historyDir = join(dataDir, 'channel-events')
    mkdirSync(historyDir, { recursive: true })

    // Seed test messages
    const messages = [
      // 1. Valid operator status message
      {
        type: 'message',
        topic: 'workspace/ws-test/status',
        sender: 'ag-codorq-334',
        message: 'Status update: milestones achieved.',
        timestamp: '2026-06-01T07:00:00.000Z',
        metadata: { audience: 'operator', kind: 'status', severity: 'low' }
      },
      // 2. Valid operator blocker message (high severity)
      {
        type: 'message',
        topic: 'workspace/ws-test/blocker',
        sender: 'ag-codorq-334',
        message: 'Tmux pane titles mismatch.',
        timestamp: '2026-06-01T07:05:00.000Z',
        metadata: { audience: 'operator', kind: 'blocker', severity: 'high', taskId: 't-123' }
      },
      // 3. Low-level trace message (should be hidden)
      {
        type: 'message',
        topic: 'workspace/ws-test/tool-calls',
        sender: 'ag-codorq-334',
        message: 'Calling tool read_file with path /tmp/foo.',
        timestamp: '2026-06-01T07:02:00.000Z',
        metadata: { audience: 'agent', kind: 'trace' }
      },
      // 4. Topic-based fallback messages (no audience specified, but should be allowed)
      {
        type: 'message',
        topic: 'workspace/ws-test/instructions',
        sender: 'human',
        message: 'Please focus on operator feed.',
        timestamp: '2026-06-01T07:10:00.000Z'
      },
      {
        type: 'message',
        topic: 'workspace/ws-test/lead',
        sender: 'codex',
        message: 'Task t-123 -> ready_for_review',
        timestamp: '2026-06-01T07:12:00.000Z'
      },
      // 5. Scoped message for a different workspace
      {
        type: 'message',
        topic: 'workspace/ws-other/instructions',
        sender: 'human',
        message: 'Instructions for other workspace.',
        timestamp: '2026-06-01T07:15:00.000Z'
      }
    ]

    const jsonlContent = messages.map((m) => JSON.stringify(m)).join('\n') + '\n'
    writeFileSync(join(historyDir, '2026-06-01.jsonl'), jsonlContent, 'utf-8')

    // Start server
    const db = await createTestMemoryDb({ dataDir })
    const runtime = await startWebServer({
      db,
      host: '127.0.0.1',
      port: 0,
      startIdleWakeTimer: false,
      frontendDistDir: testFixturePath('web-dist')
    })

    try {
      // Test 1: Fetch all operator-facing messages (no workspace filter)
      // Expected items (sorted descending by timestamp):
      // - workspace/ws-other/instructions (07:15:00)
      // - workspace/ws-test/instructions (07:10:00)
      // - workspace/ws-test/blocker (07:05:00)
      // - workspace/ws-test/status (07:00:00)
      // (The tool-calls trace at 07:02 and task-update lead message at 07:12 should be completely hidden)
      {
        const res = await fetch(`http://${runtime.host}:${runtime.port}/api/operator-feed?pageSize=10`)
        assert.equal(res.status, 200)
        const body = await res.json() as any
        assert.ok(body.ok)
        assert.equal(body.items.length, 4)
        // Every seeded row is months old: history only, nothing active.
        assert.equal(body.activeCount, 0)
        assert.deepEqual(body.active, [])
        assert.equal(body.total, 4)

        // Assert sorting is newest first
        assert.equal(body.items[0].topic, 'workspace/ws-other/instructions')
        assert.equal(body.items[1].topic, 'workspace/ws-test/instructions')
        assert.equal(body.items[2].topic, 'workspace/ws-test/blocker')
        assert.equal(body.items[3].topic, 'workspace/ws-test/status')

        // Assert metadata structure
        const blockerMsg = body.items[2]
        assert.equal(blockerMsg.metadata?.audience, 'operator')
        assert.equal(blockerMsg.metadata?.kind, 'blocker')
        assert.equal(blockerMsg.metadata?.severity, 'high')
        assert.equal(blockerMsg.metadata?.taskId, 't-123')
      }

      // Test 2: Scoped to workspace ws-test
      // Expected items:
      // - workspace/ws-test/instructions (07:10:00)
      // - workspace/ws-test/blocker (07:05:00)
      // - workspace/ws-test/status (07:00:00)
      // (ws-other/instructions and ws-test/lead should be filtered out)
      {
        const res = await fetch(`http://${runtime.host}:${runtime.port}/api/operator-feed?workspaceId=ws-test&pageSize=10`)
        assert.equal(res.status, 200)
        const body = await res.json() as any
        assert.ok(body.ok)
        assert.equal(body.items.length, 3)
        assert.equal(body.items[0].topic, 'workspace/ws-test/instructions')
        assert.equal(body.items[1].topic, 'workspace/ws-test/blocker')
        assert.equal(body.items[2].topic, 'workspace/ws-test/status')
      }

      // Test 3: Pagination tests
      {
        const res = await fetch(`http://${runtime.host}:${runtime.port}/api/operator-feed?workspaceId=ws-test&page=1&pageSize=2`)
        assert.equal(res.status, 200)
        const body = await res.json() as any
        assert.ok(body.ok)
        assert.equal(body.items.length, 2)
        assert.equal(body.items[0].topic, 'workspace/ws-test/instructions')
        assert.equal(body.items[1].topic, 'workspace/ws-test/blocker')
        assert.equal(body.total, 3)
        assert.equal(body.page, 1)
        assert.equal(body.pageSize, 2)

        const resPage2 = await fetch(`http://${runtime.host}:${runtime.port}/api/operator-feed?workspaceId=ws-test&page=2&pageSize=2`)
        assert.equal(resPage2.status, 200)
        const bodyPage2 = await resPage2.json() as any
        assert.ok(bodyPage2.ok)
        assert.equal(bodyPage2.items.length, 1)
        assert.equal(bodyPage2.items[0].topic, 'workspace/ws-test/status')
      }

    } finally {
      await runtime.close()
      await db.close()
    }
  } finally {
    restoreEnv(envBackup)
    rmSync(dataDir, { recursive: true, force: true })
  }
})
