import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  setActiveMemoryTelemetry,
  startMemoryTelemetry,
  trackMemoryToolCall,
  type MemoryReading
} from '../src/runtime/memory-telemetry.js'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

const MB = 1024 * 1024
const LIMIT = 1000 * MB

function harness(overrides: Record<string, unknown> = {}) {
  const records: Array<{ level: 'info' | 'warn'; event: string; data?: Record<string, unknown> }> = []
  let heapUsed = 100 * MB
  let clock = 0
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean; unrefCalled: boolean }> = []
  const reading = (): MemoryReading => ({ heapUsed, heapTotal: heapUsed + 50 * MB, rss: heapUsed + 200 * MB, external: 5 * MB, arrayBuffers: 1 * MB })
  const telemetry = startMemoryTelemetry({
    logger: {
      info: (_component, event, data) => { records.push({ level: 'info', event, data }) },
      warn: (_component, event, data) => { records.push({ level: 'warn', event, data }) }
    },
    readMemory: reading,
    heapLimitBytes: LIMIT,
    now: () => clock,
    uptimeSeconds: () => 42,
    pid: 4242,
    runtimeStartId: 'start-1',
    setInterval: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unrefCalled: false }
      timers.push(timer)
      return { unref: () => { timer.unrefCalled = true } }
    },
    clearInterval: () => { for (const timer of timers) timer.cleared = true },
    ...overrides
  })
  return {
    telemetry,
    records,
    timers,
    setHeapMb: (mb: number) => { heapUsed = mb * MB },
    advance: (ms: number) => { clock += ms },
    warnings: (event?: string) => records.filter((r) => r.level === 'warn' && (!event || r.event === event))
  }
}

test('periodic sample records bounded memory and tool correlation without payloads', () => {
  const h = harness()
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].ms, 60_000)
  assert.equal(h.timers[0].unrefCalled, true, 'the sampler must not keep the process alive')

  const endA = h.telemetry.trackToolCall('task_update')
  const endB = h.telemetry.trackToolCall('workspace_my_work')
  h.advance(120)
  endA()
  endB()
  const endC = h.telemetry.trackToolCall('task_update')
  h.advance(30)
  endC()
  const stillRunning = h.telemetry.trackToolCall('capture_checkpoint')

  h.timers[0].fn()
  const [sample] = h.records.filter((r) => r.event === 'memory-sample')
  assert.ok(sample)
  assert.equal(sample.level, 'info')
  assert.equal(sample.data?.pid, 4242)
  assert.equal(sample.data?.runtimeStartId, 'start-1')
  assert.equal(sample.data?.uptimeSeconds, 42)
  assert.equal(sample.data?.heapUsedMb, 100)
  assert.equal(sample.data?.heapTotalMb, 150)
  assert.equal(sample.data?.rssMb, 300)
  assert.equal(sample.data?.externalMb, 5)
  assert.equal(sample.data?.heapLimitMb, 1000)
  assert.equal(sample.data?.inFlight, 1)
  assert.equal(sample.data?.maxInFlight, 2)
  assert.equal(sample.data?.toolCalls, 3)
  assert.deepEqual(sample.data?.tools, [
    { tool: 'task_update', calls: 2, avgDurationMs: 75, maxDurationMs: 120 },
    { tool: 'workspace_my_work', calls: 1, avgDurationMs: 120, maxDurationMs: 120 }
  ])
  assert.equal(h.warnings().length, 0, 'normal operation emits no warnings')

  h.timers[0].fn()
  const second = h.records.filter((r) => r.event === 'memory-sample')[1]
  assert.equal(second.data?.toolCalls, 0, 'the per-interval tool window is cleared on every sample')
  assert.deepEqual(second.data?.tools, [])
  assert.equal(second.data?.maxInFlight, 1)
  stillRunning()
  h.telemetry.stop()
})

test('high-water warnings fire once per step as the heap nears the limit', () => {
  const h = harness()
  for (const mb of [500, 650, 660, 690, 780, 700, 910]) {
    h.setHeapMb(mb)
    h.telemetry.sample()
  }
  const percents = h.warnings('memory-high-water').map((r) => r.data?.heapLimitPercent)
  assert.deepEqual(percents, [65, 78, 91])
  h.telemetry.stop()
})

test('sustained growth warns once per growth run and re-arms after the heap stops growing', () => {
  const h = harness({ growthWindowSamples: 3, growthWarnBytes: 100 * MB, highWaterFraction: 2 })
  for (const mb of [100, 160, 220, 280, 340]) {
    h.setHeapMb(mb)
    h.telemetry.sample()
  }
  assert.equal(h.warnings('memory-sustained-growth').length, 1, 'a continuing run must not flood the log')
  assert.equal(h.warnings('memory-sustained-growth')[0].data?.growthMb, 120)

  h.setHeapMb(200)
  h.telemetry.sample()
  for (const mb of [260, 320]) {
    h.setHeapMb(mb)
    h.telemetry.sample()
  }
  assert.equal(h.warnings('memory-sustained-growth').length, 2)

  const small = harness({ growthWindowSamples: 3, growthWarnBytes: 100 * MB, highWaterFraction: 2 })
  for (const mb of [100, 110, 120, 130]) {
    small.setHeapMb(mb)
    small.telemetry.sample()
  }
  assert.equal(small.warnings().length, 0, 'slow growth below the threshold is not a warning')
  h.telemetry.stop()
  small.telemetry.stop()
})

test('a single tool call that grows the heap past the threshold is named', () => {
  const h = harness({ toolCallGrowthWarnBytes: 200 * MB })
  const other = h.telemetry.trackToolCall('workspace_my_work')
  const end = h.telemetry.trackToolCall('workspace_bootstrap')
  h.advance(900)
  h.setHeapMb(450)
  end()
  const [warning] = h.warnings('memory-tool-call-growth')
  assert.ok(warning)
  assert.equal(warning.data?.tool, 'workspace_bootstrap')
  assert.equal(warning.data?.durationMs, 900)
  assert.equal(warning.data?.heapGrowthMb, 350)
  assert.equal(warning.data?.inFlight, 1)
  assert.deepEqual(warning.data?.inFlightTools, ['workspace_my_work'])
  // A call that overlapped the growth reports it too; the first warning's inFlightTools names the
  // overlap, so the reader can tell it apart from a second culprit.
  other()
  assert.deepEqual(h.warnings('memory-tool-call-growth').map((r) => r.data?.tool), ['workspace_bootstrap', 'workspace_my_work'])

  const small = h.telemetry.trackToolCall('task_get')
  h.setHeapMb(500)
  small()
  assert.equal(h.warnings('memory-tool-call-growth').length, 2, 'growth below the threshold is not a warning')
  h.telemetry.stop()
})

test('stop clears the timer and state, and later calls are inert', () => {
  const h = harness()
  const pending = h.telemetry.trackToolCall('task_update')
  h.telemetry.stop()
  assert.equal(h.timers[0].cleared, true)
  pending()
  h.telemetry.sample()
  const afterStop = h.telemetry.trackToolCall('task_get')
  afterStop()
  h.telemetry.stop()
  assert.equal(h.records.length, 0)
})

test('the process tracker is a no-op until a telemetry is active', () => {
  const end = trackMemoryToolCall('task_get')
  end()
  const h = harness()
  setActiveMemoryTelemetry(h.telemetry)
  try {
    trackMemoryToolCall('task_get')()
    h.telemetry.sample()
    assert.equal(h.records.find((r) => r.event === 'memory-sample')?.data?.toolCalls, 1)
  } finally {
    setActiveMemoryTelemetry(undefined)
    h.telemetry.stop()
  }
})

test('MCP tool calls are tracked by tool name, including calls that fail', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-memory-telemetry-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const h = harness()
  setActiveMemoryTelemetry(h.telemetry)
  try {
    const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
    const post = async (sessionId: string | null, body: unknown) => {
      const res = await fetch(base, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Connection: 'close',
          Accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
        },
        body: JSON.stringify(body)
      })
      await res.text()
      return res.headers.get('mcp-session-id') || sessionId
    }
    const sessionId = await post(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    await post(sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_list', arguments: {} } })
    await post(sessionId, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'task_get', arguments: { taskId: 'missing-task-secret-arg' } } })
    h.telemetry.sample()
    const sample = h.records.find((r) => r.event === 'memory-sample')
    assert.equal(sample?.data?.inFlight, 0, 'every tracked call must end, including failures')
    const tools = (sample?.data?.tools as Array<{ tool: string; calls: number }>).map((t) => [t.tool, t.calls]).sort()
    assert.deepEqual(tools, [['task_get', 1], ['workspace_list', 1]])
    assert.ok(!JSON.stringify(h.records).includes('missing-task-secret-arg'), 'arguments never reach telemetry')
  } finally {
    setActiveMemoryTelemetry(undefined)
    h.telemetry.stop()
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the per-interval tool window is capped against an uncontrolled caller', () => {
  const h = harness()
  for (let index = 0; index < 500; index += 1) h.telemetry.trackToolCall(`name-${index}`)()
  h.telemetry.sample()
  const sample = h.records.find((r) => r.event === 'memory-sample')
  assert.equal(sample?.data?.toolCalls, 500, 'every call is still counted')
  const [top] = sample?.data?.tools as Array<{ tool: string; calls: number }>
  assert.deepEqual([top.tool, top.calls], ['other', 500 - 128], 'names past the category cap share one bucket')
  h.telemetry.stop()
})

// Finding 48448062: the MCP tool name is client-controlled until dispatch rejects it.
test('MCP calls with unregistered or secret-like tool names reach telemetry only as unknown', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-memory-telemetry-names-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const h = harness({ toolCallGrowthWarnBytes: 0 })
  setActiveMemoryTelemetry(h.telemetry)
  try {
    const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
    const post = async (sessionId: string | null, body: unknown) => {
      const res = await fetch(base, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Connection: 'close',
          Accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
        },
        body: JSON.stringify(body)
      })
      await res.text()
      return res.headers.get('mcp-session-id') || sessionId
    }
    const sessionId = await post(null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    const secret = 'sk_live_SECRET_TOKEN_0123456789'
    const names = [secret, 'x'.repeat(4096), ...Array.from({ length: 150 }, (_, index) => `bogus_tool_${index}`)]
    let id = 2
    for (const name of names) {
      await post(sessionId, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: {} } })
    }
    await post(sessionId, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: 'workspace_list', arguments: {} } })
    h.telemetry.sample()
    const sample = h.records.find((r) => r.event === 'memory-sample')
    const tools = (sample?.data?.tools as Array<{ tool: string; calls: number }>).map((t) => [t.tool, t.calls]).sort()
    assert.deepEqual(tools, [['unknown', names.length], ['workspace_list', 1]])
    const logged = JSON.stringify(h.records)
    assert.ok(!logged.includes('SECRET_TOKEN'), 'a caller-supplied name never reaches telemetry rows or warnings')
    assert.ok(!logged.includes('bogus_tool_'))
    assert.ok(h.warnings('memory-tool-call-growth').every((r) => ['unknown', 'workspace_list'].includes(String(r.data?.tool))))
  } finally {
    setActiveMemoryTelemetry(undefined)
    h.telemetry.stop()
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
