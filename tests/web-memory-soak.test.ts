import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { liveEventBus } from '../src/core/event-bus.js'
import { startWebServer, __channelHistoryRetainedRowCount } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task d1374f16, AC1 and AC2, rewritten after review finding ba5badbc was reopened.
//
// The previous version of this soak was unsound in ways that mattered. It never called the bootstrap
// or consistency endpoints the incident log actually implicated; it asserted nothing about response
// status, so it would have passed just as happily against a server returning 500 on every route; and
// its SSE helper swallowed every error, so a broken stream read as success. It also seeded only small
// daily files, hiding the case where one busy day is the whole problem.
//
// Asserted here instead: every request succeeded, SSE actually delivered a frame before disconnect,
// listener and subscriber counts return to baseline, and the number of channel-history rows the web
// layer RETAINS stays bounded as history grows. That last one is the real regression signal, because
// the operator-web path used to hold every message in a module-level cache.

const WS = 'ws-soak'
const LIST = `work::workspace-${WS}`

function backupEnv(keys: string[]): Array<[string, string | undefined]> {
  return keys.map((key) => [key, process.env[key]] as [string, string | undefined])
}

function restoreEnv(entries: Array<[string, string | undefined]>): void {
  for (const [key, value] of entries) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * Seeds daily history. `bigDayMessages` deliberately makes the CURRENT day far larger than the rest:
 * a window bounded only by file date is still unbounded if one file can grow without limit, and that
 * is the case the earlier soak could not see.
 */
function seedChannelHistory(dataDir: string, days: number, perDay: number, bigDayMessages: number): void {
  const dir = join(dataDir, 'channel-events')
  mkdirSync(dir, { recursive: true })
  const today = new Date().toISOString().slice(0, 10)
  for (let day = 0; day < days; day += 1) {
    const date = new Date(Date.now() - day * 86_400_000).toISOString().slice(0, 10)
    const count = date === today ? bigDayMessages : perDay
    const lines: string[] = []
    for (let index = 0; index < count; index += 1) {
      lines.push(JSON.stringify({
        type: 'message',
        topic: `workspace/${WS}/lead`,
        sender: 'agent-1',
        message: `seeded ${date} #${index} ${'x'.repeat(200)}`,
        timestamp: `${date}T${String(index % 24).padStart(2, '0')}:00:00.000Z`
      }))
    }
    writeFileSync(join(dir, `${date}.jsonl`), `${lines.join('\n')}\n`, 'utf-8')
  }
}

async function createHarness(options: {
  days: number
  perDay: number
  bigDayMessages: number
  /** Enables the runtime logger so the pre-OOM pressure warning can be read back off disk. */
  captureLogs?: boolean
}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-soak-'))
  const envBackup = backupEnv([
    'CODORQ_DIR', 'CODORQ_DB_ENGINE', 'NODE_ENV', 'CODORQ_NAMESPACE',
    'CODORQ_EVENTS_ENABLED', 'CODORQ_EVENTS_DIR', 'CODORQ_LOGGING_ENABLED',
    'CODORQ_LOGGING_DIR', 'CODORQ_LOGGING_CONSOLE', 'CODORQ_WATCH_ENABLED',
    'CODORQ_SEMANTIC_ENABLED'
  ])

  seedChannelHistory(dataDir, options.days, options.perDay, options.bigDayMessages)

  const db = await createTestMemoryDb({
    dataDir,
    dbPath: join(dataDir, 'memory.db'),
    memoryDir: join(dataDir, 'memory'),
    longTermMemoryPath: join(dataDir, 'MEMORY.md'),
    events: { enabled: false, dir: join(dataDir, 'events') },
    logging: {
      enabled: Boolean(options.captureLogs),
      dir: join(dataDir, 'logs'),
      console: false,
      minLevel: 'info'
    },
    snapshots: { dir: join(dataDir, 'snapshots') }
  })
  const service = new MemoryService(db, { namespace: 'work', dataDir, eventLogger: undefined } as never)

  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_DB_ENGINE = 'sqlite'
  process.env.NODE_ENV = 'test'
  process.env.CODORQ_NAMESPACE = 'work'
  process.env.CODORQ_EVENTS_ENABLED = 'false'
  process.env.CODORQ_EVENTS_DIR = join(dataDir, 'events')
  process.env.CODORQ_LOGGING_ENABLED = options.captureLogs ? 'true' : 'false'
  process.env.CODORQ_LOGGING_DIR = join(dataDir, 'logs')
  process.env.CODORQ_LOGGING_CONSOLE = 'false'
  process.env.CODORQ_WATCH_ENABLED = 'false'
  process.env.CODORQ_SEMANTIC_ENABLED = 'false'

  await service.upsertWorkspace({ id: WS, title: 'Soak', paths: [dataDir] })
  service.upsertTaskList({ id: LIST, title: 'Soak list' })
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'] })

  const runtime = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    frontendDistDir: join(process.cwd(), 'web', 'dist')
  })

  return {
    dataDir,
    service,
    agent,
    logDir: join(dataDir, 'logs'),
    baseUrl: `http://${runtime.host}:${runtime.port}`,
    close: async () => {
      await runtime.close()
      await service.close()
      restoreEnv(envBackup)
      await db.close()
      liveEventBus.clear()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

/** A request that must succeed. A soak that tolerates 500s proves nothing about memory. */
async function getOk(baseUrl: string, path: string): Promise<void> {
  const response = await fetch(`${baseUrl}${path}`)
  const body = await response.text()
  assert.ok(
    response.ok,
    `${path} must return 2xx for this soak to mean anything, got ${response.status}: ${body.slice(0, 200)}`
  )
}

/** One SSE connect, read, and clean disconnect. Receiving nothing is a failure, not a pass. */
async function sseChurn(baseUrl: string): Promise<void> {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/events?workspaceId=${WS}`, { signal: controller.signal })
  assert.ok(response.ok, `SSE endpoint must return 2xx, got ${response.status}`)
  assert.ok(response.body, 'SSE response must have a body')
  const reader = response.body.getReader()
  try {
    const first = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3000))
    ])
    assert.notEqual(first, 'timeout', 'SSE must deliver at least one frame before disconnect')
  } finally {
    await reader.cancel().catch(() => {})
    controller.abort()
  }
}

interface Sample {
  heapUsed: number
  rss: number
  sseSubscribers: number
  processListeners: number
  retainedHistoryRows: number
}

function sample(): Sample {
  const memory = process.memoryUsage()
  return {
    heapUsed: memory.heapUsed,
    rss: memory.rss,
    sseSubscribers: liveEventBus.subscriberCount(),
    processListeners:
      process.listenerCount('uncaughtException') +
      process.listenerCount('unhandledRejection') +
      process.listenerCount('exit'),
    retainedHistoryRows: __channelHistoryRetainedRowCount()
  }
}

test('the web layer does not retain channel history rows as the archive grows', async () => {
  const harness = await createHarness({ days: 6, perDay: 40, bigDayMessages: 4000 })
  try {
    for (let cycle = 0; cycle < 5; cycle += 1) {
      await getOk(harness.baseUrl, `/api/channels/history?workspaceId=${WS}&pageSize=25`)
      await getOk(harness.baseUrl, `/api/channels/topics?workspaceId=${WS}`)
    }

    const retained = __channelHistoryRetainedRowCount()
    assert.ok(
      retained < 500,
      `the web layer must not hold the archive in memory; it retained ${retained} rows for a 25-row page`
    )
  } finally {
    await harness.close()
  }
})

test('a quiet topic and a large single day stay bounded on the web history route', async () => {
  const harness = await createHarness({ days: 4, perDay: 30, bigDayMessages: 6000 })
  try {
    await getOk(harness.baseUrl, `/api/channels/history?workspaceId=${WS}&topic=workspace/${WS}/nothing-here&pageSize=25`)
    const afterQuiet = __channelHistoryRetainedRowCount()
    assert.ok(afterQuiet < 500, `a no-match query must not materialise the window; retained ${afterQuiet} rows`)

    await getOk(harness.baseUrl, `/api/channels/history?workspaceId=${WS}&pageSize=10`)
    const afterBigDay = __channelHistoryRetainedRowCount()
    assert.ok(
      afterBigDay < 500,
      `a 10-row page against a 6000-message day must not retain the day; retained ${afterBigDay} rows`
    )
  } finally {
    await harness.close()
  }
})

test('a combined refresh, SSE, bootstrap and wake soak does not accumulate listeners or heap', async () => {
  const harness = await createHarness({ days: 6, perDay: 40, bigDayMessages: 2000 })
  try {
    const cycles = 30

    // Warm-up: first-touch caching and lazy init are one-off costs, not a leak, and folding them into
    // the measured window is how a soak produces a false positive.
    for (let index = 0; index < 4; index += 1) {
      await getOk(harness.baseUrl, `/api/overview?workspaceId=${WS}`)
      await sseChurn(harness.baseUrl)
    }

    const baseline = sample()
    const samples: Sample[] = []

    for (let cycle = 0; cycle < cycles; cycle += 1) {
      await getOk(harness.baseUrl, `/api/workspaces/bootstrap?workspaceId=${WS}`)
      await getOk(harness.baseUrl, `/api/workspaces/consistency?workspaceId=${WS}`)
      await getOk(harness.baseUrl, `/api/overview?workspaceId=${WS}`)
      await getOk(harness.baseUrl, `/api/attention?workspaceId=${WS}`)
      await getOk(harness.baseUrl, `/api/channels/history?workspaceId=${WS}&pageSize=25`)
      await getOk(harness.baseUrl, `/api/channels/topics?workspaceId=${WS}`)
      await sseChurn(harness.baseUrl)

      const task = harness.service.createTask({
        listId: LIST,
        title: `soak task ${cycle}`,
        status: 'ready',
        metadata: {
          workspaceId: WS,
          requiredRoles: ['dev'],
          acceptanceCriteria: ['a'],
          testPlan: ['b'],
          assignedAgentId: harness.agent.id
        }
      })
      harness.service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: harness.agent.id })

      samples.push(sample())
    }

    const maxSubscribers = Math.max(...samples.map((entry) => entry.sseSubscribers))
    assert.ok(
      maxSubscribers <= baseline.sseSubscribers + 1,
      `SSE subscribers must not accumulate across reconnects: baseline ${baseline.sseSubscribers}, peak ${maxSubscribers}`
    )
    assert.equal(
      samples.at(-1)!.sseSubscribers,
      baseline.sseSubscribers,
      'subscriber count must return to baseline once the churn stops'
    )
    assert.equal(
      samples.at(-1)!.processListeners,
      baseline.processListeners,
      'process-level listeners must not grow across the soak'
    )

    const maxRetained = Math.max(...samples.map((entry) => entry.retainedHistoryRows))
    assert.ok(
      maxRetained < 500,
      `retained channel-history rows must stay bounded across the soak, peaked at ${maxRetained}`
    )

    // Heap is evidence, asserted only against a generous bound: V8 occupancy is not deterministic and
    // a tight threshold would be flakiness dressed as proof. The guarded failure is unbounded growth.
    const half = Math.floor(samples.length / 2)
    const mean = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length
    const firstHalfHeap = mean(samples.slice(0, half).map((entry) => entry.heapUsed))
    const secondHalfHeap = mean(samples.slice(half).map((entry) => entry.heapUsed))

    assert.ok(
      secondHalfHeap - firstHalfHeap < 64 * 1024 * 1024,
      `heap must plateau rather than climb: first half ${Math.round(firstHalfHeap / 1e6)} MB, second half ${Math.round(secondHalfHeap / 1e6)} MB`
    )
  } finally {
    await harness.close()
  }
})

// AC4, reopened as review finding 2ebfe54d: the pressure warning existed only on the MCP
// `channel_read` path, while the process that actually died was operator-web. A warning nobody in
// the dying process emits is not a pre-OOM signal, so each web route that scans channel history has
// to report its own read cost.
//
// The finding named /api/conversation as the fourth route; it reads conversation rows from the
// database and never touches channel history. The four routes below are every caller of the history
// reader in src/web/server.ts, /api/live being the one the finding meant.

function readPressureWarnings(logDir: string): Array<{ route: string; bytesRead: number }> {
  const warnings: Array<{ route: string; bytesRead: number }> = []
  for (const file of readdirSync(logDir).filter((name) => name.endsWith('.jsonl'))) {
    for (const line of readFileSync(join(logDir, file), 'utf-8').split('\n')) {
      if (!line.trim()) continue
      const row = JSON.parse(line) as { event?: string; data?: { route?: string; bytesRead?: number } }
      if (row.event !== 'channel-read-window-pressure') continue
      warnings.push({ route: String(row.data?.route), bytesRead: Number(row.data?.bytesRead) })
    }
  }
  return warnings
}

test('every operator-web route that scans channel history raises the pre-OOM signal itself', async () => {
  // Over the 16 MiB warn threshold: the seeded rows are ~348 bytes each.
  const harness = await createHarness({ days: 2, perDay: 20, bigDayMessages: 55_000, captureLogs: true })
  try {
    await getOk(harness.baseUrl, `/api/channels/history?workspaceId=${WS}&pageSize=25`)
    await getOk(harness.baseUrl, `/api/channels/topics?workspaceId=${WS}`)
    await getOk(harness.baseUrl, `/api/operator-feed?workspaceId=${WS}&pageSize=25`)
    await getOk(harness.baseUrl, `/api/live?workspaceId=${WS}`)

    const warnings = readPressureWarnings(harness.logDir)
    const routes = new Set(warnings.map((warning) => warning.route))
    for (const route of ['/api/channels/history', '/api/channels/topics', '/api/operator-feed', '/api/live']) {
      assert.ok(routes.has(route), `${route} must warn before the heap runs out; saw ${[...routes].join(', ') || 'nothing'}`)
    }
    assert.ok(
      warnings.every((warning) => warning.bytesRead >= 16 * 1024 * 1024),
      'the warning must carry the evidence an operator needs after the fact'
    )
  } finally {
    await harness.close()
  }
})

test('a quiet archive does not cry wolf on any web route', async () => {
  const harness = await createHarness({ days: 3, perDay: 20, bigDayMessages: 40, captureLogs: true })
  try {
    await getOk(harness.baseUrl, `/api/channels/history?workspaceId=${WS}&pageSize=25`)
    await getOk(harness.baseUrl, `/api/channels/topics?workspaceId=${WS}`)
    await getOk(harness.baseUrl, `/api/operator-feed?workspaceId=${WS}&pageSize=25`)
    await getOk(harness.baseUrl, `/api/live?workspaceId=${WS}`)

    assert.deepEqual(readPressureWarnings(harness.logDir), [], 'a small archive must stay silent')
  } finally {
    await harness.close()
  }
})
