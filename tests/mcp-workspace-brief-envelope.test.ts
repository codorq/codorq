import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { deliverLargePayload } from '../src/mcp/response-budget.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  return { db, service }
}

function makeTempCacheDir(label: string): string {
  const dir = join('/tmp', `codorq-brief-envelope-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function buildEnvelope(brief: any, workspaceId: string, opts: { cacheDir: string; budget?: number }) {
  const ok = Boolean(brief)
  const full = { ok, brief }
  const summary = {
    ok,
    workspaceId: brief?.workspaceId ?? workspaceId,
    activeAgentCount: brief?.activeAgentCount ?? 0,
    blockerCount: brief?.blockers?.length ?? 0,
    currentSummaryTaskId: brief?.currentSummaryTask?.id ?? null
  }
  return deliverLargePayload(summary, full, {
    toolName: 'workspace_brief_get',
    cacheDir: opts.cacheDir,
    budget: opts.budget
  })
}

test('workspace_brief_get envelope: inline branch when brief fits budget', async () => {
  const { db, service } = await newService()
  const cacheDir = makeTempCacheDir('inline')
  try {
    const wsId = 'ws-brief-inline'
    service.upsertWorkspace({ id: wsId, title: 'Brief Inline', paths: ['/tmp/' + wsId] })

    const brief = await service.workspaceBrief(wsId)
    assert.ok(brief, 'brief must be returned for an active workspace')

    const envelope = buildEnvelope(brief, wsId, { cacheDir })
    assert.equal(envelope.kind, 'inline')
    if (envelope.kind === 'inline') {
      assert.equal(envelope.data.ok, true)
      assert.equal(envelope.data.brief?.workspaceId, wsId)
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
    await db.close()
  }
})

test('workspace_brief_get envelope: file-ref branch when budget is forced low; summary carries AC2 fields', async () => {
  const { db, service } = await newService()
  const cacheDir = makeTempCacheDir('fileref')
  try {
    const wsId = 'ws-brief-fileref'
    service.upsertWorkspace({ id: wsId, title: 'Brief FileRef', paths: ['/tmp/' + wsId] })

    const brief = await service.workspaceBrief(wsId)
    assert.ok(brief, 'brief must be returned for an active workspace')

    const envelope = buildEnvelope(brief, wsId, { cacheDir, budget: 100 })
    assert.equal(envelope.kind, 'file-ref')
    if (envelope.kind === 'file-ref') {
      assert.equal(envelope.summary.ok, true)
      assert.equal(envelope.summary.workspaceId, wsId)
      assert.equal(typeof envelope.summary.activeAgentCount, 'number')
      assert.equal(typeof envelope.summary.blockerCount, 'number')
      assert.ok('currentSummaryTaskId' in envelope.summary)
      assert.ok(existsSync(envelope.cachedPath), 'cachedPath must exist on disk')
      const disk = JSON.parse(readFileSync(envelope.cachedPath, 'utf-8'))
      assert.equal(disk.ok, true)
      assert.equal(disk.brief.workspaceId, wsId)
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
    await db.close()
  }
})

test('workspace_brief_get envelope: summary tolerates null brief (ok:false)', async () => {
  const cacheDir = makeTempCacheDir('null')
  try {
    const envelope = buildEnvelope(null, 'ws-missing', { cacheDir })
    assert.equal(envelope.kind, 'inline')
    if (envelope.kind === 'inline') {
      assert.equal(envelope.data.ok, false)
      assert.equal(envelope.data.brief, null)
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
})
