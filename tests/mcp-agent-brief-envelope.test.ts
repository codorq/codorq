import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { deliverLargePayload } from '../src/mcp/response-budget.js'

function makeTempCacheDir(label: string): string {
  const dir = join('/tmp', `codorq-agent-brief-envelope-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function buildEnvelope(brief: any, workspaceId: string, agentId: string, opts: { cacheDir: string; budget?: number }) {
  const ok = Boolean(brief)
  const full = { ok, brief }
  const summary = {
    ok,
    workspaceId: brief?.workspaceId ?? workspaceId,
    agentId: brief?.agentId ?? agentId,
    displayName: brief?.displayName ?? null,
    rolesCount: brief?.roles?.length ?? 0,
    assignedWorkCount: brief?.assignedWork?.length ?? 0,
    findingsCount: brief?.relevantFindings?.length ?? 0
  }
  return deliverLargePayload(summary, full, {
    toolName: 'agent_brief_get',
    cacheDir: opts.cacheDir,
    budget: opts.budget
  })
}

test('agent_brief_get envelope: inline when fits; file-ref under forced low budget with AC2 summary', () => {
  const cacheDirInline = makeTempCacheDir('inline')
  const cacheDirRef = makeTempCacheDir('fileref')
  try {
    const brief = {
      workspaceId: 'ws-1',
      agentId: 'claude-1',
      displayName: 'claude-1',
      roles: ['dev', 'reviewer'],
      assignedWork: ['task-a', 'task-b'],
      actionableWork: [],
      relevantFindings: ['[high] something'],
      qaSignals: [],
      memoryHighlights: [],
      preferences: [],
      text: 'demo brief'
    }
    const inline = buildEnvelope(brief, 'ws-1', 'claude-1', { cacheDir: cacheDirInline })
    assert.equal(inline.kind, 'inline')
    if (inline.kind === 'inline') {
      assert.equal(inline.data.ok, true)
      assert.equal(inline.data.brief?.agentId, 'claude-1')
    }

    const ref = buildEnvelope(brief, 'ws-1', 'claude-1', { cacheDir: cacheDirRef, budget: 80 })
    assert.equal(ref.kind, 'file-ref')
    if (ref.kind === 'file-ref') {
      assert.equal(ref.summary.ok, true)
      assert.equal(ref.summary.workspaceId, 'ws-1')
      assert.equal(ref.summary.agentId, 'claude-1')
      assert.equal(ref.summary.displayName, 'claude-1')
      assert.equal(ref.summary.rolesCount, 2)
      assert.equal(ref.summary.assignedWorkCount, 2)
      assert.equal(ref.summary.findingsCount, 1)
      assert.ok(existsSync(ref.cachedPath))
      const disk = JSON.parse(readFileSync(ref.cachedPath, 'utf-8'))
      assert.equal(disk.brief.agentId, 'claude-1')
    }

    const missing = buildEnvelope(null, 'ws-1', 'claude-missing', { cacheDir: cacheDirInline })
    assert.equal(missing.kind, 'inline')
    if (missing.kind === 'inline') {
      assert.equal(missing.data.ok, false)
    }
  } finally {
    rmSync(cacheDirInline, { recursive: true, force: true })
    rmSync(cacheDirRef, { recursive: true, force: true })
  }
})
