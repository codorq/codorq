import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { liveEventBus, type LiveEvent } from '../src/core/event-bus.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('SSE endpoint streams task and finding events in monotonic order', async () => {
  const harness = await createHarness()
  try {
    liveEventBus.clear()
    harness.service.upsertWorkspace({ id: 'ws-sse', title: 'WS SSE', paths: [harness.dataDir] })
    harness.service.upsertTaskList({ id: 'work::workspace-ws-sse', title: 'WS SSE List' })
    const agent = await harness.service.registerAgentInstance({
      workspaceId: 'ws-sse',
      family: 'codex',
      roles: ['dev', 'reviewer']
    })
    const task = harness.service.createTask({
      listId: 'work::workspace-ws-sse',
      title: 'SSE task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-sse',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: agent.id
      }
    })
    // createTask kicks off detached scheduler wake work that records its
    // dispatch decision as a task update; let it settle before clearing.
    await new Promise((resolve) => setTimeout(resolve, 150))
    liveEventBus.clear()

    const eventsPromise = collectSseEvents(`${harness.baseUrl}/api/events?workspaceId=ws-sse`, 3)
    await waitForSubscriber()
    harness.service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agent.id })
    harness.service.createReviewFinding({
      workspaceId: 'ws-sse',
      taskId: task.id,
      authorAgentId: agent.id,
      severity: 'medium',
      category: 'bug',
      title: 'SSE finding',
      detail: 'finding detail'
    })

    const events = await eventsPromise
    assert.deepEqual(events.map((event) => event.type), ['task.updated', 'task.transition', 'finding.created'])
    assert.ok(events[0].id < events[1].id)
    assert.ok(events[1].id < events[2].id)
    assert.equal(events.every((event) => event.workspaceId === 'ws-sse'), true)
  } finally {
    await harness.close()
  }
})

test('SSE endpoint replays missed events from since cursor', async () => {
  const harness = await createHarness()
  try {
    liveEventBus.clear()
    const first = liveEventBus.publish({ type: 'workspace.updated', workspaceId: 'ws-sse', payload: { marker: 'first' } })
    liveEventBus.publish({ type: 'workspace.updated', workspaceId: 'ws-sse', payload: { marker: 'second' } })

    const events = await collectSseEvents(`${harness.baseUrl}/api/events?workspaceId=ws-sse&since=${first.id}`, 1)
    assert.equal(events.length, 1)
    assert.equal(events[0].payload.marker, 'second')
    assert.ok(events[0].id > first.id)
  } finally {
    await harness.close()
  }
})

async function createHarness() {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-live-events-'))
  const dbPath = join(dataDir, 'memory.db')
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const eventsDir = join(dataDir, 'events')
  const logsDir = join(dataDir, 'logs')
  const snapshotsDir = join(dataDir, 'snapshots')
  const envBackup = backupEnv([
    'CODORQ_DIR',
    'CODORQ_DB_ENGINE',
    'NODE_ENV',
    'CODORQ_NAMESPACE',
    'CODORQ_EVENTS_ENABLED',
    'CODORQ_EVENTS_DIR',
    'CODORQ_LOGGING_ENABLED',
    'CODORQ_LOGGING_DIR',
    'CODORQ_LOGGING_CONSOLE',
    'CODORQ_WATCH_ENABLED',
    'CODORQ_SEMANTIC_ENABLED'
  ])

  const db = await createTestMemoryDb({
    dataDir,
    dbPath,
    memoryDir,
    longTermMemoryPath,
    events: { enabled: false, dir: eventsDir },
    logging: { enabled: false, dir: logsDir, console: false, minLevel: 'info' },
    snapshots: { dir: snapshotsDir }
  })
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir,
    eventLogger: undefined
  } as any)

  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_DB_ENGINE = 'sqlite'
  process.env.NODE_ENV = 'test'
  process.env.CODORQ_NAMESPACE = 'work'
  process.env.CODORQ_EVENTS_ENABLED = 'false'
  process.env.CODORQ_EVENTS_DIR = eventsDir
  process.env.CODORQ_LOGGING_ENABLED = 'false'
  process.env.CODORQ_LOGGING_DIR = logsDir
  process.env.CODORQ_LOGGING_CONSOLE = 'false'
  process.env.CODORQ_WATCH_ENABLED = 'false'
  process.env.CODORQ_SEMANTIC_ENABLED = 'false'

  const runtime = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    frontendDistDir: join(process.cwd(), 'web', 'dist')
  })

  return {
    dataDir,
    service,
    baseUrl: `http://${runtime.host}:${runtime.port}`,
    close: async () => {
      runtime.close()
      restoreEnv(envBackup)
      await db.close()
      liveEventBus.clear()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

async function collectSseEvents(url: string, count: number): Promise<LiveEvent[]> {
  const controller = new AbortController()
  const response = await fetch(url, { signal: controller.signal })
  assert.equal(response.status, 200)
  assert.ok(response.body)

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events: LiveEvent[] = []
  try {
    while (events.length < count) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '))
        if (dataLine) {
          const event = JSON.parse(dataLine.slice(6)) as LiveEvent
          if (event.type !== 'heartbeat') events.push(event)
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    controller.abort()
  }
  return events
}

function waitForSubscriber(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

function backupEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]))
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}
