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
