import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { deliverLargePayload } from '../src/mcp/response-budget.js'

function makeTempCacheDir(label: string): string {
  const dir = join('/tmp', `codorq-role-brief-envelope-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function buildEnvelope(brief: any, workspaceId: string, role: string, agentId: string | undefined, opts: { cacheDir: string; budget?: number }) {
  const ok = Boolean(brief)
  const full = { ok, brief }
  const summary = {
    ok,
    workspaceId: brief?.workspaceId ?? workspaceId,
    role: brief?.role ?? role,
    agentId: brief?.agentId ?? agentId ?? null,
    immediateWorkCount: brief?.immediateWork?.length ?? 0,
    blockerCount: brief?.blockers?.length ?? 0
  }
  return deliverLargePayload(summary, full, {
    toolName: 'role_brief_get',
    cacheDir: opts.cacheDir,
    budget: opts.budget
  })
}

test('role_brief_get envelope: inline when fits; file-ref under forced low budget with AC2 summary', () => {
  const cacheDirInline = makeTempCacheDir('inline')
  const cacheDirRef = makeTempCacheDir('fileref')
  try {
    const brief = {
      workspaceId: 'ws-1',
      role: 'dev',
      agentId: 'claude-1',
      focus: ['ship phase 1'],
      immediateWork: ['task-a', 'task-b'],
      blockers: ['task-c'],
      memoryHighlights: [],
      preferences: [],
      text: 'demo brief'
    }
    const inline = buildEnvelope(brief, 'ws-1', 'dev', 'claude-1', { cacheDir: cacheDirInline })
    assert.equal(inline.kind, 'inline')
    if (inline.kind === 'inline') {
      assert.equal(inline.data.ok, true)
      assert.equal(inline.data.brief?.workspaceId, 'ws-1')
    }

    const ref = buildEnvelope(brief, 'ws-1', 'dev', 'claude-1', { cacheDir: cacheDirRef, budget: 80 })
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.ok, true)
      assert.equal(ref.summary.workspaceId, 'ws-1')
      assert.equal(ref.summary.role, 'dev')
      assert.equal(ref.summary.agentId, 'claude-1')
      assert.equal(ref.summary.immediateWorkCount, 2)
      assert.equal(ref.summary.blockerCount, 1)
      assert.ok(existsSync(ref.cachedPath))
      const disk = JSON.parse(readFileSync(ref.cachedPath, 'utf-8'))
      assert.equal(disk.brief.role, 'dev')
    }

    const missing = buildEnvelope(null, 'ws-1', 'dev', undefined, { cacheDir: cacheDirInline })
    assert.equal(missing.kind, 'inline')
    if (missing.kind === 'inline') {
      assert.equal(missing.data.ok, false)
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})
