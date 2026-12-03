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


const batch = [
  { key: 'first', summary: 'First bounded lesson.', sourceIds: ['capture-1'] },
  { key: 'second', summary: 'Second bounded lesson.', sourceIds: ['capture-1'] }
]
async function partial() {
  const f = fixture(); const run = await f.prepared()
  const original = f.deps.createCandidate
  let count = 0
  f.deps.createCandidate = async input => { if (++count === 2) throw new Error('INJECTED_SECOND_CREATE_FAILURE'); return original(input) }
  const request = { action: 'submit', runId: run.runId, snapshotId: run.snapshotId, proposals: batch }
  await assert.rejects(f.call(request), /INJECTED_SECOND_CREATE_FAILURE/)
  f.deps.createCandidate = original
  assert.equal(f.runs.get(run.runId)!.status, 'running')
  assert.equal(f.candidates.size, 2, 'one capture plus the retained first proposal')
  const first = [...f.candidates.values()].find(c => c.source === 'distill')!
  return { f, run, request, first }
}

test('completed identical submission is a no-op bound to its recorded output digest', async () => {
  const f = fixture(); const { run } = await f.submitted()
  const before = JSON.stringify([...f.candidates]); const events = JSON.stringify([...f.events])
  const result = await f.call({ action: 'submit', runId: run.runId, snapshotId: run.snapshotId,
    proposals: [{ key: 'retries', summary: 'Use bounded retries.', sourceIds: ['capture-1'] }] }) as any
  assert.equal(result.noop, true)
  assert.equal(JSON.stringify([...f.candidates]), before)
  assert.equal(JSON.stringify([...f.events]), events)
})

test('completed different valid output refuses without mutation', async () => {
  const f = fixture(); const { run } = await f.submitted(); const before = JSON.stringify([...f.candidates])
  await assert.rejects(f.call({ action: 'submit', runId: run.runId, snapshotId: run.snapshotId,
    proposals: [{ key: 'retries', summary: 'Changed otherwise valid output.', sourceIds: ['capture-1'] }] }), /OUTPUT_CONFLICT/)
  assert.equal(JSON.stringify([...f.candidates]), before)
})

test('completed run without an unambiguous submission receipt refuses instead of inferring success', async () => {
  for (const duplicate of [false, true]) {
    const f = fixture(); const { run } = await f.submitted()
    const events = f.events.get('origin')!
    const submitted = events.find(e => e.eventType === 'memory_loop_submitted')!
    f.events.set('origin', duplicate ? [...events, submitted] : events.filter(e => e !== submitted))
    await assert.rejects(f.call({ action: 'submit', runId: run.runId, snapshotId: run.snapshotId,
      proposals: [{ key: 'retries', summary: 'Use bounded retries.', sourceIds: ['capture-1'] }] }), /SUBMITTED_OUTPUT_UNPROVEN/)
  }
})

test('identical partial retry reuses the exact stored proposal despite JSON object key ordering', async () => {
  const { f, request, first } = await partial()
  first.metadata!.memoryLoop = { sourceIds: ['capture-1'], summary: batch[0].summary, key: batch[0].key }
  const result = await f.call(request) as any
  assert.equal(result.noop, false)
  assert.equal(result.candidateIds[0], first.id)
  assert.equal(f.candidates.size, 3)
})

test('different partial retry refuses while retaining the original partial state', async () => {
  const { f, request } = await partial(); const before = JSON.stringify([...f.candidates])
  await assert.rejects(f.call({ ...request, proposals: [{ ...batch[0], summary: 'Different output.' }, batch[1]] }), /OUTPUT_CONFLICT/)
  assert.equal(JSON.stringify([...f.candidates]), before)
})

test('partial retry refuses tampered attribution, supersession and unknown stored proposal fields', async () => {
  for (const change of [
    { sourceIds: ['unknown-source'] },
    { supersedesCandidateId: 'unexpected-predecessor' },
    { extra: 'unrecognized' }
  ]) {
    const { f, request, first } = await partial()
    Object.assign(first.metadata!.memoryLoop as object, change)
    const before = JSON.stringify([...f.candidates])
    await assert.rejects(f.call(request), /OUTPUT_CONFLICT/)
    assert.equal(JSON.stringify([...f.candidates]), before)
    assert.equal(f.runs.get(request.runId)!.status, 'running')
  }
})

test('partial retry refuses mismatched candidate lineage or evidence without repairing it', async () => {
  for (const change of ['snapshot', 'version', 'evidence', 'task', 'status']) {
    const { f, request, first } = await partial()
    if (change === 'snapshot') first.metadata!.memoryLoopSnapshotId = 'wrong-snapshot'
    if (change === 'version') first.metadata!.memoryLoopAttributionVersion = 2
    if (change === 'evidence') first.evidenceRefs = ['memory_candidate:unknown']
    if (change === 'task') first.taskId = 'other-task'
    if (change === 'status') first.status = 'accepted'
    const before = JSON.stringify([...f.candidates])
    await assert.rejects(f.call(request), /OUTPUT_CONFLICT/)
    assert.equal(JSON.stringify([...f.candidates]), before)
  }
})


test('partial batch intent rejects all-new keys, removed, appended and reordered output before writes', async () => {
  for (const proposals of [
    batch.map((p, i) => ({ ...p, key: `replaced-${i}` })),
    batch.slice(0, 1),
    [...batch, { key: 'third', summary: 'New extra output.', sourceIds: ['capture-1'] }],
    [...batch].reverse()
  ]) {
    const { f, request, first } = await partial()
    const before = JSON.stringify([...f.candidates]); const events = JSON.stringify([...f.events])
    await assert.rejects(f.call({ ...request, proposals }), /OUTPUT_CONFLICT/)
    assert.equal(JSON.stringify([...f.candidates]), before)
    assert.equal(JSON.stringify([...f.events]), events)
    assert.equal(f.runs.get(request.runId)!.status, 'running')
    f.actor('reviewer')
    await assert.rejects(f.call({ action: 'review', candidateId: first.id, expectedDigest: memoryLoopCandidateDigest(first), decision: 'accept' }), /RUN_INCOMPLETE/)
    f.actor('author')
    const original = await f.call(request) as any
    assert.deepEqual(original.candidateIds, [first.id, `memory-loop-${memoryLoopDigest([request.runId, 'second'])}`])
  }
})

test('intent binds output even if the first candidate write fails', async () => {
  const f = fixture(); const run = await f.prepared(); const original = f.deps.createCandidate
  f.deps.createCandidate = async () => { throw new Error('INJECTED_FIRST_CREATE_FAILURE') }
  const request = { action: 'submit', runId: run.runId, snapshotId: run.snapshotId, proposals: batch }
  await assert.rejects(f.call(request), /INJECTED_FIRST_CREATE_FAILURE/)
  f.deps.createCandidate = original
  const before = JSON.stringify([...f.candidates])
  await assert.rejects(f.call({ ...request, proposals: batch.map(p => ({ ...p, key: `new-${p.key}` })) }), /OUTPUT_CONFLICT/)
  assert.equal(JSON.stringify([...f.candidates]), before)
  assert.equal((await f.call(request) as any).candidateIds.length, 2)
})

test('missing or ambiguous partial intent fails closed without inventing a binding', async () => {
  for (const duplicate of [false, true]) {
    const { f, request } = await partial(); const events = f.events.get('origin')!
    const intent = events.find(e => e.eventType === 'memory_loop_submission_started')!
    f.events.set('origin', duplicate ? [...events, intent] : events.filter(e => e !== intent))
    const before = JSON.stringify([...f.candidates])
    await assert.rejects(f.call(request), /SUBMISSION_INTENT_UNPROVEN/)
    assert.equal(JSON.stringify([...f.candidates]), before)
  }
})

test('an orphan candidate outside the final submitted output cannot become reviewable', async () => {
  const f = fixture(); const { run, c } = await f.submitted()
  const orphan = { ...c, id: `memory-loop-${memoryLoopDigest([run.runId, 'orphan'])}`, metadata: {
    ...c.metadata, memoryLoop: { key: 'orphan', summary: c.summary, sourceIds: ['capture-1'] }
  } }
  f.candidates.set(orphan.id, orphan)
  f.actor('reviewer')
  await assert.rejects(f.call({ action: 'review', candidateId: orphan.id, expectedDigest: memoryLoopCandidateDigest(orphan), decision: 'accept' }), /CANDIDATE_OUTPUT_UNPROVEN/)
  assert.equal(orphan.status, 'candidate')
  assert.equal(f.docs.size, 0)
})
