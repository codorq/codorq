import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { deliverLargePayload } from '../src/mcp/response-budget.js'

function makeTempCacheDir(label: string): string {
  const dir = join('/tmp', `codorq-summary-brief-envelope-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function buildEnvelope(brief: any, summaryTaskId: string, opts: { cacheDir: string; budget?: number }) {
  const ok = Boolean(brief)
  const full = { ok, ...brief }
  const summary = {
    ok,
    summaryTaskId: brief?.summaryTaskId ?? summaryTaskId,
    workspaceId: brief?.workspaceId ?? null,
    updatedAt: brief?.updatedAt ?? null,
    livingBriefLength: brief?.livingBrief?.length ?? 0
  }
  return deliverLargePayload(summary, full, {
    toolName: 'summary_task_brief_get',
    cacheDir: opts.cacheDir,
    budget: opts.budget
  })
}

test('summary_task_brief_get envelope: inline when fits; file-ref under forced low budget with AC2 summary', () => {
  const cacheDirInline = makeTempCacheDir('inline')
  const cacheDirRef = makeTempCacheDir('fileref')
  try {
    const brief = {
      summaryTaskId: 'sum-1',
      workspaceId: 'ws-1',
      livingBrief: 'demo brief body',
      updatedAt: '2026-05-18T19:00:00.000Z'
    }
    const inline = buildEnvelope(brief, 'sum-1', { cacheDir: cacheDirInline })
    assert.equal(inline.kind, 'inline')
    if (inline.kind === 'inline') {
      assert.equal(inline.data.ok, true)
      assert.equal(inline.data.summaryTaskId, 'sum-1')
    }

    const ref = buildEnvelope(brief, 'sum-1', { cacheDir: cacheDirRef, budget: 80 })
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.ok, true)
      assert.equal(ref.summary.summaryTaskId, 'sum-1')
      assert.equal(ref.summary.workspaceId, 'ws-1')
      assert.equal(ref.summary.updatedAt, '2026-05-18T19:00:00.000Z')
      assert.equal(ref.summary.livingBriefLength, brief.livingBrief.length)
      assert.ok(existsSync(ref.cachedPath))
      const disk = JSON.parse(readFileSync(ref.cachedPath, 'utf-8'))
      assert.equal(disk.summaryTaskId, 'sum-1')
    }

    const missing = buildEnvelope(null, 'sum-missing', { cacheDir: cacheDirInline })
    assert.equal(missing.kind, 'inline')
    if (missing.kind === 'inline') {
      assert.equal(missing.data.ok, false)
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})
