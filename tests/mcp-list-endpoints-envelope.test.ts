import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { deliverLargePayload } from '../src/mcp/response-budget.js'

function makeTempCacheDir(label: string): string {
  const dir = join('/tmp', `codorq-list-envelope-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

// Mirrors the shapes used by the corresponding handlers in src/mcp/server.ts.
// Phase 2 covers: search_memory, get_context, memory_get, memory_flush,
// task_list_by_status, workspace_list, workspace_consistency_check, memory_consistency_check.

test('search_memory envelope: inline when fits; file-ref under forced low budget; summary {ok, query, resultsCount, firstIds[10]}', () => {
  const cacheDirInline = makeTempCacheDir('search-inline')
  const cacheDirRef = makeTempCacheDir('search-ref')
  try {
    const results = Array.from({ length: 25 }, (_, i) => ({
      source: 'session' as const,
      sessionId: `sess-${i}`,
      path: `memory/${i}.md`,
      updatedAt: '2026-05-18T20:00:00.000Z',
      score: 1 - i * 0.01,
      snippet: `snippet ${i}`
    }))
    const buildEnvelope = (cacheDir: string, budget?: number) => {
      const summary = {
        ok: true,
        query: 'demo',
        resultsCount: results.length,
        firstIds: results.slice(0, 10).map((r) => r.sessionId || r.path)
      }
      return deliverLargePayload(summary, results, { toolName: 'search_memory', cacheDir, budget })
    }
    const inline = buildEnvelope(cacheDirInline)
    assert.equal(inline.kind, 'inline')
    if (inline.kind === 'inline') {
      assert.equal(Array.isArray(inline.data), true)
      assert.equal((inline.data as any[]).length, 25)
    }
    const ref = buildEnvelope(cacheDirRef, 80)
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.ok, true)
      assert.equal(ref.summary.query, 'demo')
      assert.equal(ref.summary.resultsCount, 25)
      assert.equal(ref.summary.firstIds.length, 10)
      assert.equal(ref.summary.firstIds[0], 'sess-0')
      assert.ok(existsSync(ref.cachedPath))
      const disk = JSON.parse(readFileSync(ref.cachedPath, 'utf-8'))
      assert.equal(disk.length, 25)
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})

test('get_context envelope: inline when fits; file-ref under forced low budget; summary {ok, sessionId, agent, messagesCount, firstIds[10]}', () => {
  const cacheDirInline = makeTempCacheDir('ctx-inline')
  const cacheDirRef = makeTempCacheDir('ctx-ref')
  try {
    const context = {
      sessionId: 'sess-1',
      agent: 'claude',
      messages: Array.from({ length: 30 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `msg-${i}`,
        timestamp: `2026-05-18T20:0${i % 6}:00.000Z`
      }))
    }
    const buildEnvelope = (cacheDir: string, budget?: number) => {
      const summary = {
        ok: true,
        sessionId: context.sessionId,
        agent: context.agent,
        messagesCount: context.messages.length,
        firstIds: context.messages.slice(0, 10).map((m) => m.timestamp)
      }
      return deliverLargePayload(summary, context, { toolName: 'get_context', cacheDir, budget })
    }
    const inline = buildEnvelope(cacheDirInline)
    assert.equal(inline.kind, 'inline')
    const ref = buildEnvelope(cacheDirRef, 80)
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.sessionId, 'sess-1')
      assert.equal(ref.summary.agent, 'claude')
      assert.equal(ref.summary.messagesCount, 30)
      assert.equal(ref.summary.firstIds.length, 10)
      assert.ok(existsSync(ref.cachedPath))
    }
    // null tolerance: handler returns ok=false summary when context is missing
    const missing = deliverLargePayload({ ok: false, sessionId: 'sess-missing', agent: null, messagesCount: 0, firstIds: [] }, null, { toolName: 'get_context', cacheDir: cacheDirInline })
    assert.equal(missing.kind, 'inline')
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})

test('memory_get envelope: inline when fits; file-ref under forced low budget; summary {ok, path, startLine, endLine, totalLines, contentLength}', () => {
  const cacheDirInline = makeTempCacheDir('memget-inline')
  const cacheDirRef = makeTempCacheDir('memget-ref')
  try {
    const out = {
      path: 'MEMORY.md',
      startLine: 1,
      endLine: 200,
      totalLines: 200,
      content: 'line\n'.repeat(200)
    }
    const buildEnvelope = (cacheDir: string, budget?: number) => {
      const summary = {
        ok: true,
        path: out.path,
        startLine: out.startLine,
        endLine: out.endLine,
        totalLines: out.totalLines,
        contentLength: out.content.length
      }
      return deliverLargePayload(summary, out, { toolName: 'memory_get', cacheDir, budget })
    }
    const inline = buildEnvelope(cacheDirInline)
    assert.equal(inline.kind, 'inline')
    const ref = buildEnvelope(cacheDirRef, 80)
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.path, 'MEMORY.md')
      assert.equal(ref.summary.totalLines, 200)
      assert.equal(ref.summary.contentLength, out.content.length)
      assert.ok(existsSync(ref.cachedPath))
      const disk = JSON.parse(readFileSync(ref.cachedPath, 'utf-8'))
      assert.equal(disk.totalLines, 200)
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})

test('memory_flush envelope: inline (small payload always fits); summary {ok, dailyPath, longTermPath}', () => {
  const cacheDir = makeTempCacheDir('flush')
  try {
    const flushFull = { ok: true, dailyPath: '/tmp/daily.md', longTermPath: null }
    const env = deliverLargePayload(flushFull, flushFull, { toolName: 'memory_flush', cacheDir })
    assert.equal(env.kind, 'inline')
    if (env.kind === 'inline') {
      assert.equal(env.data.ok, true)
      assert.equal(env.data.dailyPath, '/tmp/daily.md')
      assert.equal(env.data.longTermPath, null)
    }
    // forced low budget still produces file-ref correctly when desired
    const ref = deliverLargePayload(flushFull, flushFull, { toolName: 'memory_flush', cacheDir, budget: 30 })
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.ok, true)
      assert.equal(ref.summary.dailyPath, '/tmp/daily.md')
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('task_list_by_status envelope: inline when fits; file-ref under forced low budget; summary {ok, workspaceId, status, count, truncated, firstIds[10]}', () => {
  const cacheDirInline = makeTempCacheDir('tlist-inline')
  const cacheDirRef = makeTempCacheDir('tlist-ref')
  try {
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `task-${i}`,
      title: `Task ${i}`,
      status: 'ready',
      priority: 3,
      complexity: 2,
      updatedAt: '2026-05-18T20:00:00.000Z'
    }))
    const buildEnvelope = (cacheDir: string, budget?: number) => {
      const full = { ok: true, workspaceId: 'ws-1', status: 'ready', items, truncated: false }
      const summary = {
        ok: true,
        workspaceId: 'ws-1',
        status: 'ready',
        count: items.length,
        truncated: false,
        firstIds: items.slice(0, 10).map((t) => t.id)
      }
      return deliverLargePayload(summary, full, { toolName: 'task_list_by_status', cacheDir, budget })
    }
    const inline = buildEnvelope(cacheDirInline)
    assert.equal(inline.kind, 'inline')
    const ref = buildEnvelope(cacheDirRef, 80)
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.workspaceId, 'ws-1')
      assert.equal(ref.summary.status, 'ready')
      assert.equal(ref.summary.count, 50)
      assert.equal(ref.summary.truncated, false)
      assert.equal(ref.summary.firstIds.length, 10)
      assert.equal(ref.summary.firstIds[0], 'task-0')
      assert.ok(existsSync(ref.cachedPath))
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})

test('workspace_list envelope: inline when fits; file-ref under forced low budget; summary {ok, count, firstIds[10]}', () => {
  const cacheDirInline = makeTempCacheDir('wlist-inline')
  const cacheDirRef = makeTempCacheDir('wlist-ref')
  try {
    const workspaces = Array.from({ length: 16 }, (_, i) => ({
      id: `ws-${i}`,
      title: `Workspace ${i}`,
      namespace: 'work',
      paths: [`/tmp/ws-${i}`],
      primaryPath: `/tmp/ws-${i}`,
      status: 'active' as const,
      leadState: 'missing' as const,
      createdAt: '2026-05-18T20:00:00.000Z',
      updatedAt: '2026-05-18T20:00:00.000Z',
      metadata: {}
    }))
    const buildEnvelope = (cacheDir: string, budget?: number) => {
      const full = { ok: true, workspaces }
      const summary = {
        ok: true,
        count: workspaces.length,
        firstIds: workspaces.slice(0, 10).map((w) => w.id)
      }
      return deliverLargePayload(summary, full, { toolName: 'workspace_list', cacheDir, budget })
    }
    const inline = buildEnvelope(cacheDirInline)
    assert.equal(inline.kind, 'inline')
    const ref = buildEnvelope(cacheDirRef, 80)
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.count, 16)
      assert.equal(ref.summary.firstIds.length, 10)
      assert.equal(ref.summary.firstIds[0], 'ws-0')
      assert.ok(existsSync(ref.cachedPath))
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})

test('workspace_consistency_check / memory_consistency_check envelope: inline when fits; file-ref under forced low budget; summary {ok, workspaceId, checksCount, rebalanceCount, firstIds[10]}', () => {
  const cacheDirInline = makeTempCacheDir('cc-inline')
  const cacheDirRef = makeTempCacheDir('cc-ref')
  try {
    const checks = Array.from({ length: 14 }, (_, i) => ({ id: `check-${i}`, severity: 'low', detail: `d${i}` }))
    const rebalanceRecommendations = Array.from({ length: 3 }, (_, i) => ({ from: `a${i}`, to: `b${i}`, score: 0.5 }))
    const buildEnvelope = (cacheDir: string, budget?: number, toolName = 'workspace_consistency_check') => {
      const full = { ok: true, workspaceId: 'ws-1', checks, rebalanceRecommendations }
      const summary = {
        ok: true,
        workspaceId: 'ws-1',
        checksCount: checks.length,
        rebalanceCount: rebalanceRecommendations.length,
        firstIds: checks.slice(0, 10).map((c: any) => c.id ?? null)
      }
      return deliverLargePayload(summary, full, { toolName, cacheDir, budget })
    }
    const inline = buildEnvelope(cacheDirInline)
    assert.equal(inline.kind, 'inline')
    const ref = buildEnvelope(cacheDirRef, 80)
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.workspaceId, 'ws-1')
      assert.equal(ref.summary.checksCount, 14)
      assert.equal(ref.summary.rebalanceCount, 3)
      assert.equal(ref.summary.firstIds.length, 10)
      assert.equal(ref.summary.firstIds[0], 'check-0')
      assert.ok(existsSync(ref.cachedPath))
    }
    // Verify the memory_consistency_check alias also produces a file-ref with the same summary shape
    const aliasRef = buildEnvelope(cacheDirRef, 80, 'memory_consistency_check')
    assert.equal(aliasRef.kind, 'file-ref')
    if (aliasRef.kind === 'file-ref') {
      assert.equal(aliasRef.summary.checksCount, 14)
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})
