import test from 'node:test'
import assert from 'node:assert/strict'
import { runMemoryLoop, memoryLoopDigest, memoryLoopCandidateDigest, type MemoryLoopDeps, type MemoryLoopEvent } from '../src/core/memory-loop.js'
import type { MemoryCandidateRecord } from '../src/core/memory-candidates.js'
import type { DistillRunRecord } from '../src/core/memory-maintenance.js'

function failable(run: DistillRunRecord) { run.status = 'failed' }
function fixture() {
  let actorId = 'author'
  const actors = new Map([
    ['author', { id: 'author', workspaceId: 'ws', roles: ['dev'], status: 'active' }],
    ['reviewer', { id: 'reviewer', workspaceId: 'ws', roles: ['reviewer'], status: 'active' }],
    ['fresh', { id: 'fresh', workspaceId: 'ws', roles: ['dev'], status: 'active' }],
    ['foreign', { id: 'foreign', workspaceId: 'other', roles: ['lead'], status: 'active' }]
  ])
  const tasks = new Map(['origin', 'fresh-task'].map(id => [id, { id, listId: 'work::workspace-ws', metadata: {
    workspaceId: 'ws', assignedAgentId: id === 'origin' ? 'author' : 'fresh'
  } }]))
  const captures: MemoryCandidateRecord[] = [{ id: 'capture-1', createdAt: '2026-10-18T00:00:00Z', source: 'operator', workspaceId: 'ws', scope: 'workspace',
    candidateType: 'capture', summary: 'Use bounded retries for unavailable services.', confidence: 1, status: 'candidate', generation: 0 }]
  const candidates = new Map(captures.map(c => [c.id, c]))
  const runs = new Map<string, DistillRunRecord>()
  const events = new Map<string, MemoryLoopEvent[]>()
  const docs = new Map<string, { path: string; digest: string }>()
  const deps: MemoryLoopDeps = {
    namespace: 'work', get actorId() { return actorId },
    getActor: async id => actors.get(id) ?? null,
    getWorkspace: async id => id === 'ws' ? { id, paths: ['/fixture/ws'] } : null,
    getTask: async id => tasks.get(id) ?? null,
    getCandidate: async id => candidates.get(id) ?? null,
    listCandidates: async ws => [...candidates.values()].filter(c => c.workspaceId === ws),
    createCandidate: async raw => {
      const c = { createdAt: '2026-10-18T00:00:00Z', confidence: 1, status: 'candidate', generation: 0, ...(raw as object) } as MemoryCandidateRecord
      if (candidates.has(c.id)) throw new Error('duplicate candidate')
      candidates.set(c.id, c); return c
    },
    updateCandidate: async (id, updates) => { const c = candidates.get(id)!; Object.assign(c, updates); return c },
    getRun: async id => runs.get(id) ?? null,
    createRun: async input => { const r = { ...input, status: 'running', startedAt: '2026-10-18', inputSessionCount: 0, inputCandidateCount: 1, outputCandidateCount: 0 } as DistillRunRecord; runs.set(r.id, r); return r },
    finishRun: async (id, count) => { Object.assign(runs.get(id)!, { status: 'completed', outputCandidateCount: count }) },
    failRun: async id => { failable(runs.get(id)!) },
    isIndexed: async (path, digest) => [...docs.values()].some(doc => doc.path === path && doc.digest === digest),
    events: async taskId => events.get(taskId) ?? [],
    append: async (task, eventType, payload, actorAgentId) => { events.set(task.id, [...(events.get(task.id) ?? []), { eventType, payload, actorAgentId }]) },
    publish: async c => { const doc = { path: `memory/${c.id}.md`, digest: memoryLoopCandidateDigest(c) }; docs.set(c.id, doc); return doc },
    readPublished: async c => docs.get(c.id) ?? null,
    search: async query => [...docs.entries()].filter(([id]) => candidates.get(id)!.summary.includes(query)).map(([, doc]) => ({ path: doc.path, score: 1, snippet: 'bounded retries' }))
  }
  const call = (action: Record<string, unknown>, taskId = 'origin') => runMemoryLoop(deps, { workspaceId: 'ws', taskId, ...action })
  async function prepared() { return await call({ action: 'prepare', sourceCandidateIds: ['capture-1'], provider: 'fixture-only', model: 'deterministic' }) as any }
  async function submitted(p = [{ key: 'retries', summary: 'Use bounded retries.', sourceIds: ['capture-1'] }]) {
    const run = await prepared()
    const output = await call({ action: 'submit', runId: run.runId, snapshotId: run.snapshotId, proposals: p }) as any
    return { run, c: candidates.get(output.candidateIds[0])! }
  }
  return { call, deps, actors, tasks, candidates, runs, events, docs, prepared, submitted, actor(id: string) { actorId = id } }
}

test('explicit capture → manual candidate → independent review → apply/index → fresh task retrieval/use are distinct records', async () => {
  const f = fixture()
  const { run, c } = await f.submitted()
  assert.equal((await f.prepared()).noop, true)
  assert.equal(f.runs.size, 1)
  const digest = memoryLoopCandidateDigest(c)
  f.actor('reviewer')
  await f.call({ action: 'review', candidateId: c.id, expectedDigest: digest, decision: 'accept' })
  assert.equal(f.docs.size, 0, 'review alone is not apply/index')
  await f.call({ action: 'apply', candidateId: c.id, expectedDigest: digest })
  f.actor('fresh')
  await assert.rejects(f.call({ action: 'use', candidateId: c.id, expectedDigest: digest }, 'fresh-task'), /RETRIEVAL_REQUIRED/)
  const result = await f.call({ action: 'retrieve', query: 'bounded' }, 'fresh-task') as any
  assert.equal(result.results[0].candidateId, c.id)
  assert.equal(result.results[0].digest, digest)
  assert.equal(f.events.get('fresh-task')!.filter(e => e.eventType === 'memory_loop_used').length, 0)
  await f.call({ action: 'use', candidateId: c.id, expectedDigest: digest, feedback: 'helpful' }, 'fresh-task')
  assert.equal(f.events.get('fresh-task')!.at(-1)!.payload!.feedback, 'helpful')
  assert.equal(run.snapshot.sources[0].content, f.candidates.get('capture-1')!.summary)
})

test('authority, scope, independent review and exact content are enforced', async () => {
  const f = fixture(); const { c } = await f.submitted(); const digest = memoryLoopCandidateDigest(c)
  await assert.rejects(f.call({ action: 'review', candidateId: c.id, expectedDigest: digest, decision: 'accept' }), /REVIEW_ROLE/)
  f.actors.get('author')!.roles.push('reviewer')
  await assert.rejects(f.call({ action: 'review', candidateId: c.id, expectedDigest: digest, decision: 'accept' }), /INDEPENDENT_REVIEW/)
  f.actor('foreign')
  await assert.rejects(f.call({ action: 'retrieve', query: 'bounded' }), /ACTOR_SCOPE/)
  f.actor('reviewer')
  await assert.rejects(f.call({ action: 'review', candidateId: c.id, expectedDigest: 'stale', decision: 'accept' }), /REVIEW_CONFLICT/)
  await f.call({ action: 'review', candidateId: c.id, expectedDigest: digest, decision: 'accept' })
  c.summary = 'tampered after review'
  await assert.rejects(f.call({ action: 'apply', candidateId: c.id, expectedDigest: digest }), /CANDIDATE_CONTENT/)
  assert.equal(f.docs.size, 0)
})

test('changed/rejected/foreign source captures and spoofed actor fields fail before synthesis', async () => {
  const f = fixture(); const r = await f.prepared()
  f.candidates.get('capture-1')!.summary = 'changed'
  await assert.rejects(f.call({ action: 'submit', runId: r.runId, snapshotId: r.snapshotId, proposals: [{ key: 'x', summary: 'x', sourceIds: ['capture-1'] }] }), /SOURCE_CHANGED/)
  assert.equal(f.candidates.size, 1)
  f.candidates.get('capture-1')!.status = 'rejected'
  await assert.rejects(f.prepared(), /INVALID_CAPTURE/)
  f.candidates.get('capture-1')!.workspaceId = 'sibling'
  await assert.rejects(f.prepared(), /CANDIDATE_SCOPE/)
  await assert.rejects(f.call({ action: 'retrieve', query: 'x', actorId: 'reviewer' }), /Unrecognized key/)
})

test('rejected and unapplied proposals are never successful retrieval; stale captures invalidate reuse', async () => {
  const f = fixture(); const { c } = await f.submitted(); const digest = memoryLoopCandidateDigest(c)
  f.actor('reviewer'); await f.call({ action: 'review', candidateId: c.id, expectedDigest: digest, decision: 'accept' })
  assert.deepEqual((await f.call({ action: 'retrieve', query: 'bounded' }) as any).results, [])
  await f.call({ action: 'apply', candidateId: c.id, expectedDigest: digest })
  f.candidates.get('capture-1')!.summary = 'stale source'
  assert.deepEqual((await f.call({ action: 'retrieve', query: 'bounded' }) as any).results, [])
  const g = fixture(); const other = await g.submitted(); g.actor('reviewer')
  await g.call({ action: 'review', candidateId: other.c.id, expectedDigest: memoryLoopCandidateDigest(other.c), decision: 'reject' })
  assert.deepEqual((await g.call({ action: 'retrieve', query: 'bounded' }) as any).results, [])
})

test('failed run output cannot mutate reviewed memory; duplicate/input bounds fail closed', async () => {
  const f = fixture(); const r = await f.prepared(); await f.call({ action: 'fail', runId: r.runId, snapshotId: r.snapshotId, reason: 'generation_failed' })
  await assert.rejects(f.call({ action: 'submit', runId: r.runId, snapshotId: r.snapshotId, proposals: [{ key: 'x', summary: 'x', sourceIds: ['capture-1'] }] }), /FAILED_RUN/)
  assert.equal(f.docs.size, 0); assert.equal(f.candidates.size, 1)
  await assert.rejects(f.call({ action: 'prepare', sourceCandidateIds: ['capture-1', 'capture-1'], provider: 'fixture', model: 'fixture' }), /DUPLICATE_SOURCE/)
})

test('explicit reviewed supersession supports repeated revisions and retires only the named accepted item', async () => {
  const f = fixture(); let oldId: string | undefined
  for (let revision = 1; revision <= 3; revision++) {
    f.actor('author')
    const captureId = `revision-${revision}`
    f.candidates.set(captureId, { ...f.candidates.get('capture-1')!, id: captureId, summary: `Revision ${revision} capture` })
    const r = await f.call({ action: 'prepare', sourceCandidateIds: [captureId], provider: 'fixture-only', model: 'deterministic' }) as any
    const result = await f.call({ action: 'submit', runId: r.runId, snapshotId: r.snapshotId, proposals: [
      { key: 'retries', summary: `Use bounded retries revision ${revision}.`, sourceIds: [captureId], ...(oldId ? { supersedesCandidateId: oldId } : {}) }
    ] }) as any
    const c = f.candidates.get(result.candidateIds[0])!
    f.actor('reviewer')
    const digest = memoryLoopCandidateDigest(c)
    await f.call({ action: 'review', candidateId: c.id, expectedDigest: digest, decision: 'accept' })
    await f.call({ action: 'apply', candidateId: c.id, expectedDigest: digest })
    const retrieved = await f.call({ action: 'retrieve', query: 'bounded' }) as any
    assert.deepEqual(retrieved.results.map((row: any) => row.candidateId), [c.id])
    if (oldId) assert.equal(f.candidates.get(oldId)!.status, 'accepted', 'supersession preserves terminal candidate history')
    oldId = c.id
  }
})


test('proposal attribution uses only its explicit snapshot subset and is reviewer-readable', async () => {
  const f = fixture()
  f.candidates.set('capture-2', { ...f.candidates.get('capture-1')!, id: 'capture-2', summary: 'Preserve literal await settleSharedPromises() code.' })
  const r = await f.call({ action: 'prepare', sourceCandidateIds: ['capture-1', 'capture-2'], provider: 'fixture-only', model: 'deterministic' }) as any
  const result = await f.call({ action: 'submit', runId: r.runId, snapshotId: r.snapshotId, proposals: [
    { key: 'retries', summary: 'Use bounded retries.', sourceIds: ['capture-1'] },
    { key: 'code', summary: 'await settleSharedPromises()', sourceIds: ['capture-2'] }
  ] }) as any
  const a = f.candidates.get(result.candidateIds[0])!
  const b = f.candidates.get(result.candidateIds[1])!
  assert.deepEqual(a.evidenceRefs, ['memory_candidate:capture-1'])
  assert.deepEqual(b.evidenceRefs, ['memory_candidate:capture-2'])
  assert.deepEqual((b.metadata!.memoryLoop as any).sourceIds, ['capture-2'])
  assert.equal(b.metadata!.memoryLoopAttributionVersion, 1)
  f.actor('reviewer')
  await f.call({ action: 'review', candidateId: b.id, expectedDigest: memoryLoopCandidateDigest(b), decision: 'accept' })
  b.evidenceRefs = ['memory_candidate:capture-1']
  await assert.rejects(f.call({ action: 'apply', candidateId: b.id, expectedDigest: memoryLoopCandidateDigest(b) }), /PROPOSAL_EVIDENCE_CONFLICT/)
  assert.equal(f.docs.size, 0)
})

test('empty, missing, duplicate, unknown and cross-run proposal sources refuse without candidate writes', async () => {
  for (const sourceIds of [undefined, [], ['capture-1', 'capture-1'], ['unknown'], ['other-run-capture']]) {
    const f = fixture()
    f.candidates.set('other-run-capture', { ...f.candidates.get('capture-1')!, id: 'other-run-capture' })
    const r = await f.prepared()
    const before = f.candidates.size
    await assert.rejects(f.call({ action: 'submit', runId: r.runId, snapshotId: r.snapshotId, proposals: [
      { key: 'first', summary: 'Valid first proposal.', sourceIds: ['capture-1'] },
      { key: 'second', summary: 'Invalid second proposal.', ...(sourceIds === undefined ? {} : { sourceIds }) }
    ] }))
    assert.equal(f.candidates.size, before, 'no valid prefix may be written')
    assert.equal(f.runs.get(r.runId)!.status, 'running')
  }
})

test('genuine old-shape run retains legacy hash and broad-attribution lineage without backfill', async () => {
  const f = fixture()
  const capture = f.candidates.get('capture-1')!
  // Independent b6-shape fixture: never prepare/submit a new-contract run then strip it.
  const snapshot = { version: 1, namespace: 'work', workspaceId: 'ws', taskId: 'origin', provider: 'fixture-only', model: 'deterministic', sources: [{
    id: capture.id, digest: memoryLoopDigest([capture.id, capture.workspaceId, capture.scope, capture.source, capture.candidateType, capture.summary, capture.status, capture.evidenceRefs ?? [], capture.sourceSessionId ?? null]), content: capture.summary
  }] }
  const snapshotId = memoryLoopDigest(snapshot)
  const runId = `memory-loop-${snapshotId}`
  const oldProposal = { key: 'retries', summary: 'Use bounded retries.' }
  f.runs.set(runId, { id: runId, workspaceId: 'ws', agentId: 'author', status: 'completed', startedAt: '2026-10-18', inputSessionCount: 0, inputCandidateCount: 1, outputCandidateCount: 1, metadata: { memoryLoopSnapshot: snapshot } } as DistillRunRecord)
  const c: MemoryCandidateRecord = { ...capture, id: `memory-loop-${memoryLoopDigest([runId, oldProposal.key])}`, source: 'distill', taskId: 'origin', agentId: 'author', distillRunId: runId, candidateType: 'lesson', summary: oldProposal.summary, evidenceRefs: ['memory_candidate:capture-1'], metadata: { memoryLoop: oldProposal, memoryLoopSnapshotId: snapshotId, memoryLoopOutputDigest: memoryLoopDigest([oldProposal]) } }
  f.candidates.set(c.id, c)
  const before = JSON.stringify(c)
  const beforeRun = JSON.stringify(f.runs.get(runId))
  const digest = memoryLoopCandidateDigest(c)
  f.actor('reviewer')
  await f.call({ action: 'review', candidateId: c.id, expectedDigest: digest, decision: 'accept' })
  await f.call({ action: 'apply', candidateId: c.id, expectedDigest: digest })
  assert.equal(memoryLoopCandidateDigest(c), digest)
  assert.equal(JSON.stringify(f.runs.get(runId)), beforeRun)
  const original = JSON.parse(before)
  assert.deepEqual(c.evidenceRefs, original.evidenceRefs)
  assert.deepEqual(c.metadata, original.metadata)
  f.actor('author')
  await assert.rejects(f.call({ action: 'submit', runId, snapshotId, proposals: [{ ...oldProposal, sourceIds: ['capture-1'] }] }), /LEGACY_RUN_READ_ONLY/)
  const current = await f.prepared()
  assert.equal(current.snapshot.attributionContractVersion, 1)
  assert.notEqual(current.snapshotId, snapshotId)
})

test('new run attribution cannot downgrade to legacy by stripping or changing candidate flags', async () => {
  for (const version of [undefined, 2]) {
    const f = fixture(); const { c } = await f.submitted()
    if (version === undefined) {
      delete c.metadata!.memoryLoopAttributionVersion
      delete (c.metadata!.memoryLoop as any).sourceIds
    } else c.metadata!.memoryLoopAttributionVersion = version
    f.actor('reviewer')
    await assert.rejects(f.call({ action: 'review', candidateId: c.id, expectedDigest: memoryLoopCandidateDigest(c), decision: 'accept' }), /ATTRIBUTION_CONTRACT_MISMATCH/)
    assert.equal(c.status, 'candidate')
    assert.equal(f.docs.size, 0)
  }
})

test('unknown run attribution contract refuses before review or submit', async () => {
  const f = fixture(); const { run, c } = await f.submitted()
  const record = f.runs.get(run.runId)!
  const snapshot = record.metadata!.memoryLoopSnapshot as any
  snapshot.attributionContractVersion = 2
  f.actor('reviewer')
  await assert.rejects(f.call({ action: 'review', candidateId: c.id, expectedDigest: memoryLoopCandidateDigest(c), decision: 'accept' }), /ATTRIBUTION_CONTRACT_VERSION/)
  f.actor('author')
  await assert.rejects(f.call({ action: 'submit', runId: run.runId, snapshotId: run.snapshotId, proposals: [{ key: 'x', summary: 'x', sourceIds: ['capture-1'] }] }), /ATTRIBUTION_CONTRACT_VERSION/)
  assert.equal(f.docs.size, 0)
})


test('removing the pinned contract from a new run invalidates its immutable run hash', async () => {
  const f = fixture(); const { run, c } = await f.submitted()
  const snapshot = f.runs.get(run.runId)!.metadata!.memoryLoopSnapshot as any
  delete snapshot.attributionContractVersion
  delete c.metadata!.memoryLoopAttributionVersion
  delete (c.metadata!.memoryLoop as any).sourceIds
  c.metadata!.memoryLoopSnapshotId = memoryLoopDigest(snapshot)
  f.actor('reviewer')
  await assert.rejects(f.call({ action: 'review', candidateId: c.id, expectedDigest: memoryLoopCandidateDigest(c), decision: 'accept' }), /RUN_SNAPSHOT_HASH/)
  assert.equal(f.docs.size, 0)
})
