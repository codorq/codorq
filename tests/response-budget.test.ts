import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_RESPONSE_BUDGET,
  deliverLargePayload,
  sweepPayloadCache
} from '../src/mcp/response-budget.js'

function makeTempCacheDir(label: string): string {
  const dir = join('/tmp', `codorq-response-budget-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

test('deliverLargePayload returns inline envelope when payload is small', () => {
  const cacheDir = makeTempCacheDir('inline')
  try {
    const payload = { ok: true, items: [1, 2, 3] }
    const envelope = deliverLargePayload({ count: 3 }, payload, {
      toolName: 'test_tool',
      cacheDir,
      budget: 1000
    })

    assert.equal(envelope.kind, 'inline')
    if (envelope.kind === 'inline') {
      assert.deepEqual(envelope.data, payload)
    }

    const entries = readdirSync(cacheDir)
    assert.equal(entries.length, 0, 'no cache files should be written for small payloads')
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('deliverLargePayload writes file-ref envelope when payload exceeds budget', () => {
  const cacheDir = makeTempCacheDir('fileref')
  try {
    const big = { data: 'x'.repeat(200) }
    const envelope = deliverLargePayload({ preview: 'x...', total: 200 }, big, {
      toolName: 'big_tool',
      cacheDir,
      budget: 50,
      ttlSeconds: 3600
    })

    assert.equal(envelope.kind, 'file-ref')
    if (envelope.kind === 'file-ref') {
      assert.deepEqual(envelope.summary, { preview: 'x...', total: 200 })
      assert.ok(envelope.cachedPath.startsWith(cacheDir))
      assert.ok(envelope.cachedPath.includes('big_tool'))
      assert.equal(envelope.ttlSeconds, 3600)
      assert.ok(envelope.size > 50)

      const disk = JSON.parse(readFileSync(envelope.cachedPath, 'utf-8'))
      assert.deepEqual(disk, big)
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('deliverLargePayload sanitizes tool names with path separators', () => {
  const cacheDir = makeTempCacheDir('sanitize')
  try {
    const envelope = deliverLargePayload(
      { summary: 'ok' },
      { blob: 'y'.repeat(200) },
      {
        toolName: '../etc/passwd',
        cacheDir,
        budget: 50
      }
    )

    assert.equal(envelope.kind, 'file-ref')
    if (envelope.kind === 'file-ref') {
      assert.ok(envelope.cachedPath.startsWith(cacheDir))
      const relative = envelope.cachedPath.slice(cacheDir.length)
      assert.ok(!relative.includes('..'), 'sanitized path must not traverse')
      assert.ok(relative.includes('etc_passwd') || relative.includes('_etc_passwd'), 'must sanitize slashes')
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('sweepPayloadCache deletes files older than TTL and keeps fresh ones', () => {
  const cacheDir = makeTempCacheDir('sweep')
  try {
    const toolDir = join(cacheDir, 'demo_tool')
    mkdirSync(toolDir, { recursive: true })

    const oldFile = join(toolDir, 'old.json')
    writeFileSync(oldFile, '"old"', 'utf-8')
    const ancientMs = Date.now() - 10 * 60 * 60 * 1000
    utimesSync(oldFile, ancientMs / 1000, ancientMs / 1000)

    const freshFile = join(toolDir, 'fresh.json')
    writeFileSync(freshFile, '"fresh"', 'utf-8')

    const result = sweepPayloadCache(cacheDir, 60 * 60)
    assert.equal(result.swept, 1)
    assert.equal(result.kept, 1)
    assert.equal(result.errors, 0)

    const remaining = readdirSync(toolDir)
    assert.deepEqual(remaining.sort(), ['fresh.json'])
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('sweepPayloadCache handles missing cache dir without error', () => {
  const missing = join('/tmp', `codorq-sweep-missing-${Date.now()}`)
  const result = sweepPayloadCache(missing, 60)
  assert.deepEqual(result, { swept: 0, kept: 0, errors: 0 })
})

test('RESPONSE_BUDGET default is reasonable for MCP tool results', () => {
  assert.ok(DEFAULT_RESPONSE_BUDGET >= 10000)
  assert.ok(DEFAULT_RESPONSE_BUDGET <= 30000)
})
