import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import {
  classifyEvidenceRefs,
  countDistillOnlyMemory,
  createDistillRun,
  getDistillRunById,
  getLastSuccessfulDistillRun,
  getLatestDistillRun,
  updateDistillRun,
  type MemoryMaintenanceDeps
} from '../src/core/memory-maintenance.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('MemoryService delegates stats, archive, and GC maintenance', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db)
    const sqlite = db.raw()
    const now = new Date().toISOString()
    const old = '2020-01-01T00:00:00.000Z'
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, content, updated_at, sensitivity, importance, topic, access_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('memory/old.md', 'repo', 'old', old, 'public', 0, 'maintenance', 0)
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, content, updated_at, sensitivity, importance, topic, access_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('memory/current.md', 'global', 'current', now, 'public', 10, 'maintenance', 5)
    sqlite.prepare(`
      INSERT INTO lessons (id, category, title, insight, created_at, updated_at, status)
      VALUES (?, ?, ?, ?, ?, ?, 'active')
    `).run('lesson-1', 'workflow', 'Lesson', 'Insight', now, now)

    const stats = await service.getMemoryStatsAsync()
    assert.deepEqual(stats.docs, { total: 2, byScope: { global: 1, repo: 1 } })
    assert.deepEqual(stats.lessons, { total: 1, byCategory: { workflow: 1 } })
    assert.deepEqual(stats.topTopics, [{ topic: 'maintenance', count: 2 }])

    assert.equal(service.archiveMemoryDocs(['memory/current.md', 'memory/current.md'], true), 1)
    assert.equal(service.archiveMemoryDocs(['memory/current.md'], false), 1)

    const dryRun = service.gcMemoryDocs({
      olderThanDays: 30,
      maxImportance: 1,
      maxAccessCount: 0,
      dryRun: true
    })
    assert.equal(dryRun.archived, 0)
    assert.deepEqual(dryRun.candidates.map((candidate) => candidate.path), ['memory/old.md'])

    const collected = await service.gcMemoryDocsAsync({
      olderThanDays: 30,
      maxImportance: 1,
      maxAccessCount: 0
    })
    assert.equal(collected.archived, 1)
    const archivedRow = sqlite.prepare('SELECT archived FROM memory_docs WHERE path = ?').get('memory/old.md') as { archived?: number } | undefined
    assert.equal(archivedRow?.archived, 1)
  } finally {
    await db.close()
  }
})

test('memory maintenance deps own distill run persistence', async () => {
  const db = await createTestMemoryDb()
  try {
    const deps: MemoryMaintenanceDeps = {
      getAdapter: () => db.getAdapter(),
      logEvent: () => undefined
    }
    const first = await createDistillRun(deps, {
      id: 'distill-1',
      agentFamily: 'codex',
      metadata: { source: 'test' }
    })
    assert.equal(first.status, 'running')
    assert.deepEqual((await getDistillRunById(deps, first.id))?.metadata, { source: 'test' })

    await updateDistillRun(deps, first.id, {
      status: 'completed',
      endedAt: '2026-07-21T12:00:00.000Z',
      outputCandidateCount: 2
    })
    assert.equal((await getLatestDistillRun(deps))?.id, first.id)
    assert.equal((await getLastSuccessfulDistillRun(deps))?.outputCandidateCount, 2)
  } finally {
    await db.close()
  }
})

test('memory maintenance classifies distill-derived evidence', async () => {
  const db = await createTestMemoryDb()
  try {
    const deps: MemoryMaintenanceDeps = {
      getAdapter: () => db.getAdapter(),
      logEvent: () => undefined
    }
    const sqlite = db.raw()
    await createDistillRun(deps, { id: 'distill-evidence' })
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, content, updated_at, dream_run_id, generation)
      VALUES (?, 'global', ?, ?, ?, 1)
    `).run('memory/distilled.md', 'distilled', new Date().toISOString(), 'distill-evidence')
    sqlite.prepare(`
      INSERT INTO memory_candidates (
        id, created_at, source, scope, candidate_type, summary, status, dream_run_id, generation
      ) VALUES (?, ?, 'distill', 'global', 'lesson', 'distilled candidate', 'candidate', ?, 1)
    `).run('candidate-distilled', new Date().toISOString(), 'distill-evidence')

    const classified = await classifyEvidenceRefs(deps, ['candidate-distilled', 'operator-note'])
    assert.deepEqual([...classified.distillDerivedIds], ['candidate-distilled'])
    assert.equal(classified.hasFreshNonDistill, true)
    assert.equal(await countDistillOnlyMemory(deps), 1)
  } finally {
    await db.close()
  }
})
