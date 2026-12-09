import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('saveLesson persists and listRecentLessonsAsync maps the selected columns', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    const id = service.saveLesson({
      id: 'lesson-1',
      category: 'decision',
      title: 'Use the facade',
      insight: 'Keep MemoryService delegators thin.',
      confidence: 0.8,
      importance: 2,
      sensitivity: 'private',
      topic: 'runtime/split'
    })
    assert.equal(id, 'lesson-1')

    const recent = await service.listRecentLessonsAsync(10)
    const lesson = recent.find((item) => item.id === 'lesson-1')
    assert.ok(lesson, 'saved lesson is listed')
    assert.equal(lesson.category, 'decision')
    assert.equal(lesson.title, 'Use the facade')
    assert.equal(lesson.insight, 'Keep MemoryService delegators thin.')
    assert.equal(lesson.confidence, 0.8)
    assert.equal(lesson.importance, 2)
    assert.equal(lesson.sensitivity, 'private')
    assert.equal(lesson.status, 'active')
    assert.equal(lesson.metadata?.namespace, 'work')
    assert.equal(lesson.metadata?.sensitivity, 'private')
    assert.equal(lesson.metadata?.topic, 'runtime/split')
    // The recent-lessons SELECT intentionally omits generation/evidence_refs;
    // the row mapper defaults them. Lock this existing behavior.
    assert.equal(lesson.generation, 0)
    assert.equal(lesson.evidenceRefs, undefined)
  } finally {
    await db.close()
  }
})

test('saveLesson with a reused key expires the prior active lesson', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    service.saveLesson({
      id: 'keyed-old',
      key: 'shared-key',
      category: 'lesson',
      title: 'Old insight',
      insight: 'Superseded soon.'
    })
    service.saveLesson({
      id: 'keyed-new',
      key: 'shared-key',
      category: 'lesson',
      title: 'New insight',
      insight: 'Replaces the old one.'
    })

    const recent = await service.listRecentLessonsAsync(10)
    const keyed = recent.filter((item) => item.key === 'shared-key')
    assert.equal(keyed.length, 1, 'only the newest keyed lesson stays active')
    assert.equal(keyed[0].id, 'keyed-new')
  } finally {
    await db.close()
  }
})

test('saveLesson flags driftRisk metadata for high-generation lessons without evidence', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    service.saveLesson({
      id: 'drift-lesson',
      category: 'lesson',
      title: 'Drift candidate',
      insight: 'Generation 3 with no supporting evidence.',
      generation: 3
    })
    service.saveLesson({
      id: 'fresh-lesson',
      category: 'lesson',
      title: 'Fresh lesson',
      insight: 'Generation 0, no drift.',
      generation: 0
    })

    const recent = await service.listRecentLessonsAsync(10)
    const drift = recent.find((item) => item.id === 'drift-lesson')
    const fresh = recent.find((item) => item.id === 'fresh-lesson')
    assert.equal(drift?.metadata?.driftRisk, true, 'high-generation lesson without evidence is drift-flagged')
    assert.equal(fresh?.metadata?.driftRisk, undefined, 'low-generation lesson is not drift-flagged')
  } finally {
    await db.close()
  }
})

test('saveLesson rejects ephemeral callsign routing decisions without reusable principle or sourceRef', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    assert.throws(
      () => service.saveLesson({
        id: 'transient-routing',
        category: 'decision',
        title: 'Route Phase 1 QA batch to cx-samplesi-alpha',
        insight: 'Send current QA batch to cx-samplesi-alpha.'
      }),
      /Transient routing or callsign-specific decisions belong in memory_post_status/
    )
  } finally {
    await db.close()
  }
})

test('saveLesson rejects one-off callsign routing notes with generic rationale words', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    assert.throws(
      () => service.saveLesson({
        id: 'transient-routing-because',
        category: 'decision',
        title: 'Route Phase 1 QA batch to cx-codorq-alpha',
        insight: 'Use cx-codorq-alpha because alpha is the only dispatchable QA right now.'
      }),
      /Transient routing or callsign-specific decisions belong in memory_post_status/
    )
    assert.throws(
      () => service.saveLesson({
        id: 'transient-routing-when',
        category: 'decision',
        title: 'Send current review batch to cx-codorq-alpha',
        insight: 'When alpha is idle, send this batch there.'
      }),
      /Transient routing or callsign-specific decisions belong in memory_post_status/
    )
  } finally {
    await db.close()
  }
})

test('saveLesson allows routing lessons with a reusable principle', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    const id = service.saveLesson({
      id: 'routing-principle',
      category: 'lesson',
      title: 'Prefer role queues over callsigns for QA routing',
      insight: 'When routing QA, prefer role-ready queues over callsign-specific assignments because callsigns can change after restart.'
    })
    assert.equal(id, 'routing-principle')
  } finally {
    await db.close()
  }
})

test('saveLesson allows source-linked routing decisions', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    const id = service.saveLesson({
      id: 'source-linked-routing',
      category: 'decision',
      title: 'Route Phase 1 QA batch to cx-samplesi-alpha',
      insight: 'Send current QA batch to cx-samplesi-alpha.',
      sourceRef: {
        kind: 'task',
        id: 'task-123'
      }
    })
    assert.equal(id, 'source-linked-routing')
  } finally {
    await db.close()
  }
})

test('reconciles memory_docs(scope=lessons) with stats.lessons and listRecentLessonsAsync without duplicating shared keys', async () => {
  const db = await createTestMemoryDb()
  const emptyDb = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  const emptyService = new MemoryService(emptyDb, { namespace: 'work' } as any)
  try {
    const now = new Date().toISOString()
    const sqlite = db.raw()
    // 1. Store a lesson only via memory_docs(scope='lessons') (the evaluator memory_upsert path)
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES (?, 'lessons', ?, ?, ?, 'public', 2, ?, 'lesson', ?, 0.9, 0)
    `).run(
      'lessons/handoff-key.md',
      '/tmp/ws-affected',
      'Always verify the returned memory key after upsert.',
      now,
      'lesson-upsert-key',
      'trial/handoff'
    )
    // 2. Store an archived lesson doc (must be excluded)
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES (?, 'lessons', ?, ?, ?, 'public', 0, ?, 'lesson', ?, 0.5, 1)
    `).run(
      'lessons/archived.md',
      '/tmp/ws-affected',
      'Old archived lesson.',
      now,
      'archived-lesson-key',
      'trial/archived'
    )

    const stats = await service.getMemoryStatsAsync()
    assert.equal(stats.docs.byScope.lessons, 1)
    assert.deepEqual(stats.topTopics, [{ topic: 'trial/handoff', count: 1 }])
    assert.equal(stats.lessons.total, 1, 'lessons.total includes active lesson-scoped memory_doc')
    assert.equal(stats.lessons.byCategory.lesson, 1)

    const recent = await service.listRecentLessonsAsync(10)
    assert.equal(recent.length, 1, 'Recent lessons includes active lesson-scoped memory_doc')
    assert.equal(recent[0].key, 'lesson-upsert-key')
    assert.equal(recent[0].metadata?.scope, 'lessons')
    assert.equal(recent[0].metadata?.topic, 'trial/handoff')

    // 3. Adding a lessons-table row with the same scoped key & project_path must not double-count.
    sqlite.prepare(`
      INSERT INTO lessons (id, key, category, title, insight, confidence, importance, sensitivity, project_path, created_at, updated_at, status)
      VALUES ('lesson-table-same-key', 'lesson-upsert-key', 'lesson', 'Canonical lesson row', 'Matches the same scoped key.', 0.8, 1, 'public', '/tmp/ws-affected', ?, ?, 'active')
    `).run(now, now)
    const dedupedStats = await service.getMemoryStatsAsync()
    assert.equal(dedupedStats.lessons.total, 1, 'shared key is counted once')
    const dedupedRecent = await service.listRecentLessonsAsync(10)
    assert.equal(dedupedRecent.length, 1, 'shared key appears once in recent lessons')
    assert.equal(dedupedRecent[0].id, 'lesson-table-same-key')

    // 4. A second store/workspace with no lessons reports 0 and empty list.
    const emptyStats = await emptyService.getMemoryStatsAsync()
    assert.equal(emptyStats.lessons.total, 0)
    assert.equal(emptyStats.docs.byScope.lessons, undefined)
    assert.deepEqual(await emptyService.listRecentLessonsAsync(10), [])
  } finally {
    await db.close()
    await emptyDb.close()
  }
})

test('listRecentLessonsAsync applies limit after deduplication and normalizes text confidence to number (b0c394c0, 27cadc5c)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    const sqlite = db.raw()
    // 1 active lesson with key k1 (older)
    sqlite.prepare(`
      INSERT INTO lessons (id, key, category, title, insight, confidence, importance, sensitivity, created_at, updated_at, status)
      VALUES ('l-k1', 'k1', 'lesson', 'Canonical k1', 'From lessons table', 0.8, 1, 'public', '2026-12-04T10:00:00.000Z', '2026-12-04T10:00:00.000Z', 'active')
    `).run()
    // Overlapping newer memory_doc with key k1 + non-overlapping older memory_doc with key k2 and text confidence 'high'
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES ('lessons/k1.md', 'lessons', 'Duplicate k1', '2026-12-04T11:00:00.000Z', 'public', 1, 'k1', 'lesson', 't1', 'medium', 0)
    `).run()
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES ('lessons/k2.md', 'lessons', 'Distinct k2', '2026-12-04T09:00:00.000Z', 'public', 1, 'k2', 'lesson', 't2', 'high', 0)
    `).run()

    const recent = await service.listRecentLessonsAsync(2)
    assert.equal(recent.length, 2, 'limit=2 still returns both distinct lessons despite newer overlapping k1 doc')
    assert.deepEqual(recent.map((l) => l.key), ['k1', 'k2'])
    assert.equal(typeof recent[1].confidence, 'number')
    assert.equal(recent[1].confidence, 0.9)
  } finally {
    await db.close()
  }
})

test('preserves scoped document/document same-key rows across project paths for counts and recent list (78c6ac38)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    const sqlite = db.raw()
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES ('ws1/lessons/shared.md', 'lessons', '/tmp/ws1', 'WS1 insight', '2026-12-04T12:00:00.000Z', 'public', 1, 'shared-doc-key', 'lesson', 't1', 'high', 0)
    `).run()
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES ('ws2/lessons/shared.md', 'lessons', '/tmp/ws2', 'WS2 insight', '2026-12-04T11:00:00.000Z', 'public', 1, 'shared-doc-key', 'lesson', 't2', 'medium', 0)
    `).run()
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES ('ws3/lessons/other.md', 'lessons', '/tmp/ws3', 'WS3 insight', '2026-12-04T10:00:00.000Z', 'public', 1, 'other-doc-key', 'lesson', 't3', 'low', 0)
    `).run()

    const stats = await service.getMemoryStatsAsync()
    assert.equal(stats.lessons.total, 3)

    const allRecent = await service.listRecentLessonsAsync(10)
    assert.equal(allRecent.length, 3, 'counts and recent list match on same-key docs across project paths')
    assert.deepEqual(allRecent.map((l) => l.id), [
      'doc:ws1/lessons/shared.md',
      'doc:ws2/lessons/shared.md',
      'doc:ws3/lessons/other.md'
    ])

    const limitedRecent = await service.listRecentLessonsAsync(2)
    assert.equal(limitedRecent.length, 2, 'limit=2 returns 2 scoped rows without post-LIMIT JS collapse')
  } finally {
    await db.close()
  }
})

test('canonical lesson for workspace A does not hide workspace B same-key memory_doc (78c6ac38)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    const sqlite = db.raw()
    sqlite.prepare(`
      INSERT INTO lessons (id, key, category, title, insight, confidence, importance, sensitivity, project_path, created_at, updated_at, status)
      VALUES ('canonical-a', 'shared-key', 'lesson', 'Canonical A', 'From workspace A.', 0.9, 1, 'public', 'workspace-a', '2026-12-04T12:00:00.000Z', '2026-12-04T12:00:00.000Z', 'active')
    `).run()
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES ('workspace-a/lesson.md', 'lessons', 'workspace-a', 'Duplicate A doc', '2026-12-04T11:30:00.000Z', 'public', 1, 'shared-key', 'lesson', 'ta', 'high', 0)
    `).run()
    sqlite.prepare(`
      INSERT INTO memory_docs (path, scope, project_path, content, updated_at, sensitivity, importance, key, memory_type, topic, confidence, archived)
      VALUES ('workspace-b/lesson.md', 'lessons', 'workspace-b', 'Unrelated B doc', '2026-12-04T11:00:00.000Z', 'public', 1, 'shared-key', 'lesson', 'tb', 'medium', 0)
    `).run()

    const stats = await service.getMemoryStatsAsync()
    assert.equal(stats.lessons.total, 2, 'counts canonical-a and workspace-b doc, deduplicating only workspace-a doc')

    const recent = await service.listRecentLessonsAsync(10)
    assert.deepEqual(recent.map((l) => l.id), ['canonical-a', 'doc:workspace-b/lesson.md'])
  } finally {
    await db.close()
  }
})
