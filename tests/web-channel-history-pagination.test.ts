import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryDb } from '../src/db/index.js'
import {
  __channelHistoryRetainedRowCount,
  __channelHistoryScanCount,
  __resetChannelHistoryRetentionPeak,
  startWebServer
} from '../src/web/server.js'
import { partialMemoryConfig } from './support/memory-db.js'

test('channel history paging scans once and retains only the capped newest rows', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-channel-history-page-'))
  const historyDir = join(dataDir, 'channel-events')
  mkdirSync(historyDir)
  const history = Array.from({ length: 50_000 }, (_, index) => ({
    type: 'message',
    topic: 'workspace/demo/tasks',
    message: String(index),
    timestamp: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString()
  }))
  writeFileSync(join(historyDir, '2026-01-01.jsonl'), `${history.map((row) => JSON.stringify(row)).join('\n')}\n`)

  const previousDataDir = process.env.CODORQ_DIR
  process.env.CODORQ_DIR = dataDir
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  __resetChannelHistoryRetentionPeak()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  let eventLoopPulses = 0
  const pulse = setInterval(() => { eventLoopPulses += 1 }, 5)
  try {
    const response = await fetch(`http://${runtime.host}:${runtime.port}/api/channels/history?pageSize=1&page=5001`)
    assert.equal(response.status, 200)
    const result = await response.json() as {
      page: number
      maxPage: number
      total: number
      totalPages: number
      items: Array<{ message: string }>
    }
    assert.equal(result.total, 50_000)
    assert.equal(result.totalPages, 50_000)
    assert.equal(result.maxPage, 5000)
    assert.equal(result.page, 5000)
    assert.equal(result.items[0]?.message, '45000')
    assert.equal(__channelHistoryScanCount(), 1)
    assert.equal(__channelHistoryRetainedRowCount(), 5000)
    assert.ok(eventLoopPulses > 2, `the 50,000-row scan must yield to other event-loop work; saw ${eventLoopPulses} timer pulses`)
  } finally {
    clearInterval(pulse)
    await runtime.close()
    await db.close()
    if (previousDataDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = previousDataDir
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('channel history paging preserves append order for equal timestamps across files', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-channel-history-ties-'))
  const historyDir = join(dataDir, 'channel-events')
  mkdirSync(historyDir)
  const timestamp = '2026-01-01T00:00:00.000Z'
  const groups = [
    ['2026-01-01.jsonl', [0, 1, 2]],
    ['2026-01-02.jsonl', [3, 4, 5]]
  ] as const
  for (const [file, indexes] of groups) {
    const rows = indexes.map((index) => ({
      type: 'message',
      topic: 'workspace/demo/tasks',
      message: String(index),
      timestamp
    }))
    writeFileSync(join(historyDir, file), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`)
  }

  const previousDataDir = process.env.CODORQ_DIR
  process.env.CODORQ_DIR = dataDir
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  try {
    const messages: string[] = []
    for (let page = 1; page <= 6; page += 1) {
      const response = await fetch(`http://${runtime.host}:${runtime.port}/api/channels/history?pageSize=1&page=${page}`)
      assert.equal(response.status, 200)
      const result = await response.json() as { items: Array<{ message: string }> }
      messages.push(...result.items.map((item) => item.message))
    }
    assert.deepEqual(messages, ['0', '1', '2', '3', '4', '5'])
  } finally {
    await runtime.close()
    await db.close()
    if (previousDataDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = previousDataDir
    rmSync(dataDir, { recursive: true, force: true })
  }
})
