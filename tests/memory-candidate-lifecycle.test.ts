import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { partialMemoryConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

async function setup() {
  const dataDir = join(tmpdir(), `codorq-test-candidate-lifecycle-${randomUUID()}`)
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true })
  mkdirSync(join(dataDir, 'memory'), { recursive: true })
  const config = partialMemoryConfig({
    dataDir,
    memoryDir: join(dataDir, 'memory'),
    longTermMemoryPath: join(dataDir, 'memory', 'MEMORY.md'),
    events: { enabled: false, dir: join(dataDir, 'events') },
    namespace: 'test',
    policy: 'default' as const,
    sensitivity: 'public' as const,
    redactSensitive: true,
    db: { engine: 'sqlite' as const, sqlite: { path: join(dataDir, 'memory.db') } },
    semantic: { enabled: false, provider: 'local-hash' as const, maxCandidates: 100, minScore: 0.5, scoreWeight: 0.5 }
  })
  const db = new MemoryDb(config)
  const service = new MemoryService(db, partialServiceOptions({
    dataDir: config.dataDir,
    namespace: config.namespace,
    policy: config.policy,
    sensitivity: config.sensitivity,
    redactSensitive: config.redactSensitive,
    semantic: config.semantic
  }))
  await service.init()
  return { db, service }
}

async function createCandidate(service: MemoryService) {
  await service.upsertWorkspaceAsync({ id: 'ws-1', title: 'WS 1', paths: ['/'] })
  return service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-1',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'Lesson under test',
    generation: 1
  })
}

test('candidate can transition to each terminal status', async () => {
  const { service } = await setup()
  for (const target of ['accepted', 'rejected', 'superseded', 'expired'] as const) {
    const c = await createCandidate(service)
    const updated = await service.updateMemoryCandidateAsync(c.id, { status: target })
    assert.equal(updated.status, target)
    assert.ok(updated.decidedAt, `decided_at must be set after transition to ${target}`)
  }
})

test('terminal -> different terminal is rejected (no drift)', async () => {
  const { service } = await setup()
  const c = await createCandidate(service)
  await service.updateMemoryCandidateAsync(c.id, { status: 'accepted' })

  await assert.rejects(
    service.updateMemoryCandidateAsync(c.id, { status: 'rejected' }),
    /cannot move memory candidate from "accepted" back to "rejected"/
  )
  await assert.rejects(
    service.updateMemoryCandidateAsync(c.id, { status: 'superseded' }),
    /cannot move memory candidate from "accepted" back to "superseded"/
  )
  await assert.rejects(
    service.updateMemoryCandidateAsync(c.id, { status: 'expired' }),
    /cannot move memory candidate from "accepted" back to "expired"/
  )

  const stillAccepted = await service.getMemoryCandidateAsync(c.id)
  assert.equal(stillAccepted?.status, 'accepted')
})

test('terminal -> same terminal is a no-op', async () => {
  const { service } = await setup()
  const c = await createCandidate(service)
  const first = await service.updateMemoryCandidateAsync(c.id, { status: 'rejected' })
  const decidedAt = first.decidedAt
  const second = await service.updateMemoryCandidateAsync(c.id, { status: 'rejected' })
  assert.equal(second.status, 'rejected')
  assert.equal(second.decidedAt, decidedAt, 'no-op same-status must not re-stamp decided_at')
})

test('candidate -> candidate is a no-op', async () => {
  const { service } = await setup()
  const c = await createCandidate(service)
  const updated = await service.updateMemoryCandidateAsync(c.id, { status: 'candidate' })
  assert.equal(updated.status, 'candidate')
  assert.equal(updated.decidedAt, undefined)
})

test('appliedMemoryRefs persists at create time and round-trips', async () => {
  const { service } = await setup()
  await service.upsertWorkspaceAsync({ id: 'ws-2', title: 'WS 2', paths: ['/'] })
  const c = await service.createMemoryCandidateAsync({
    source: 'distill',
    workspaceId: 'ws-2',
    scope: 'workspace',
    candidateType: 'lesson',
    summary: 'With refs',
    generation: 1,
    appliedMemoryRefs: ['memory/foo.md', 'memory/bar.md']
  })
  assert.deepEqual(c.appliedMemoryRefs, ['memory/foo.md', 'memory/bar.md'])

  const fetched = await service.getMemoryCandidateAsync(c.id)
  assert.deepEqual(fetched?.appliedMemoryRefs, ['memory/foo.md', 'memory/bar.md'])
})

test('appliedMemoryRefs can be set on acceptance', async () => {
  const { service } = await setup()
  const c = await createCandidate(service)
  const updated = await service.updateMemoryCandidateAsync(c.id, {
    status: 'accepted',
    appliedMemoryRefs: ['memory/applied-1.md']
  })
  assert.equal(updated.status, 'accepted')
  assert.deepEqual(updated.appliedMemoryRefs, ['memory/applied-1.md'])

  const fetched = await service.getMemoryCandidateAsync(c.id)
  assert.deepEqual(fetched?.appliedMemoryRefs, ['memory/applied-1.md'])
})
