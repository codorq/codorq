import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('task event actor identity fields stay consistent across MemoryService and web reader', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-task-events-identity-'))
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

  let runtime: Awaited<ReturnType<typeof startWebServer>> | null = null

  try {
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

    service.upsertWorkspace({ id: 'ws-events', title: 'WS Events', paths: [dataDir] })
    service.upsertTaskList({ id: 'work::workspace-ws-events', title: 'WS Events List' })

    const actor = await service.registerAgentInstance({
      workspaceId: 'ws-events',
      family: 'codex',
      roles: ['dev', 'qa']
    })

    const enrichedTask = service.createTask({
      listId: 'work::workspace-ws-events',
      title: 'Enriched actor task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws-events',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b'],
        assignedAgentId: actor.id
      }
    })
    service.updateTask({ id: enrichedTask.id, status: 'in_progress', actorAgentId: actor.id })

    const legacyTask = service.createTask({
      listId: 'work::workspace-ws-events',
      title: 'Legacy actor task',
      status: 'draft',
      metadata: {
        workspaceId: 'ws-events'
      }
    })

    const serviceEvents = service.listTaskEvents('work::workspace-ws-events', 20)
    const enrichedServiceEvent = serviceEvents.find((entry) => entry.taskId === enrichedTask.id && entry.actorAgentId === actor.id)
    const legacyServiceEvent = serviceEvents.find((entry) => entry.taskId === legacyTask.id && !entry.actorAgentId)

    assert.ok(enrichedServiceEvent)
    assert.equal(enrichedServiceEvent.actorAgentDisplayName, actor.displayName)
    assert.deepEqual(enrichedServiceEvent.actorAgentRoles, ['dev', 'qa'])
    assert.equal(enrichedServiceEvent.actorAgentLabel, `${actor.displayName} [dev, qa]`)

    assert.ok(legacyServiceEvent)
    assert.equal(legacyServiceEvent.actorAgentDisplayName, undefined)
    assert.deepEqual(legacyServiceEvent.actorAgentRoles, undefined)
    assert.equal(legacyServiceEvent.actorAgentLabel, 'system')

    runtime = await startWebServer({
      host: '127.0.0.1',
      port: 0,
      frontendDistDir: join(process.cwd(), 'web', 'dist')
    })

    const response = await fetch(`http://${runtime.host}:${runtime.port}/api/tasks/events?namespace=work&listId=${encodeURIComponent('work::workspace-ws-events')}&pageSize=50`)
    assert.equal(response.status, 200)
    const payload = await response.json() as {
      items: Array<{
        taskId: string | null
        actorAgentId?: string
        actorAgentDisplayName?: string | null
        actorAgentRoles?: string[]
        actorAgentLabel?: string
      }>
    }

    const enrichedWebEvent = payload.items.find((entry) => entry.taskId === enrichedTask.id && entry.actorAgentId === actor.id)
    const legacyWebEvent = payload.items.find((entry) => entry.taskId === legacyTask.id && !entry.actorAgentId)

    assert.ok(enrichedWebEvent)
    console.log('WEB EVENT:', JSON.stringify(enrichedWebEvent, null, 2)); assert.equal(enrichedWebEvent.actorAgentDisplayName, actor.displayName)
    assert.deepEqual(enrichedWebEvent.actorAgentRoles, ['dev', 'qa'])
    assert.equal(enrichedWebEvent.actorAgentLabel, `${actor.displayName} [dev, qa]`)

    assert.ok(legacyWebEvent)
    assert.equal(legacyWebEvent.actorAgentDisplayName, null)
    assert.deepEqual(legacyWebEvent.actorAgentRoles, [])
    assert.equal(legacyWebEvent.actorAgentLabel, 'system')

    const taskSpecificResponse = await fetch(`http://${runtime.host}:${runtime.port}/api/tasks/events?namespace=work&listId=${encodeURIComponent('work::workspace-ws-events')}&taskId=${encodeURIComponent(enrichedTask.id)}&pageSize=50`)
    assert.equal(taskSpecificResponse.status, 200)
    const taskSpecificPayload = await taskSpecificResponse.json() as {
      taskId?: string
      items: Array<{ taskId: string | null }>
    }
    assert.equal(taskSpecificPayload.taskId, enrichedTask.id)
    assert.ok(taskSpecificPayload.items.length > 0)
    assert.ok(taskSpecificPayload.items.every((entry) => entry.taskId === enrichedTask.id))
  } finally {
    runtime?.close()
    restoreEnv(envBackup)
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

function backupEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]))
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}
