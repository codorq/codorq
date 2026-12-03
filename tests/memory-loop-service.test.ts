import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { memoryLoopCandidateDigest } from '../src/core/memory-loop.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { listMarkdownMemoryDocs } from '../src/memory/files.js'

// SQLite/file integration only. A new facade is not an observed fresh agent or real provider.
test('review, index and explicit use survive a new service facade over the SQLite fixture', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-loop-service-'))
  const memoryDir = join(dataDir, 'memory')
  const db = await createTestMemoryDb({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir, memoryDir })
  const options = { namespace: 'work', dataDir, memoryDir, longTermMemoryPath: join(dataDir, 'MEMORY.md'),
    semantic: { enabled: false }, schedulerDisabled: true, backgroundTimersDisabled: true } as any
  const service = new MemoryService(db, options)
  try {
    await service.upsertWorkspaceAsync({ id: 'loop-ws', title: 'Owned fixture', paths: [dataDir], namespace: 'work' })
    const author = await service.registerAgentInstance({ workspaceId: 'loop-ws', family: 'codex', roles: ['dev'], sessionId: 'fixture-author', metadata: { nonTerminal: true } })
    const reviewer = await service.registerAgentInstance({ workspaceId: 'loop-ws', family: 'codex', roles: ['reviewer'], sessionId: 'fixture-reviewer', metadata: { nonTerminal: true } })
    const consumer = await service.registerAgentInstance({ workspaceId: 'loop-ws', family: 'codex', roles: ['dev'], sessionId: 'fixture-consumer', metadata: { nonTerminal: true } })
    const task = service.createTask({ listId: 'work::workspace-loop-ws', title: 'Capture origin', metadata: { workspaceId: 'loop-ws', assignedAgentId: author.id } })
    const nextTask = service.createTask({ listId: 'work::workspace-loop-ws', title: 'Consumer task', metadata: { workspaceId: 'loop-ws', assignedAgentId: consumer.id } })
    const capture = await service.createMemoryCandidateAsync({ source: 'operator', workspaceId: 'loop-ws', scope: 'workspace', candidateType: 'capture', summary: 'Use bounded retries for transport failures.' })
    const authorService = service.withVerifiedActor(author.id)
    const common = { workspaceId: 'loop-ws', taskId: task.id }
    const prepared = await authorService.memoryLoopAsync({ ...common, action: 'prepare', sourceCandidateIds: [capture.id], provider: 'fixture-only', model: 'manual-output' }) as any
    const submitted = await authorService.memoryLoopAsync({ ...common, action: 'submit', runId: prepared.runId, snapshotId: prepared.snapshotId, proposals: [{ key: 'retries', summary: 'Use bounded retries for transport failures.', sourceIds: [capture.id] }] }) as any
    const candidateId = submitted.candidateIds[0]
    const candidate = await service.getMemoryCandidateAsync(candidateId)
    assert.ok(candidate)
    const expectedDigest = memoryLoopCandidateDigest(candidate)
    await service.withVerifiedActor(reviewer.id).memoryLoopAsync({ ...common, action: 'review', candidateId, expectedDigest, decision: 'accept' })
    let embeddingFailed = true
    let fixtureVector = [2, 1, 0]
    const strictApply = new MemoryService(db, { ...options, memoryLoopVector: {
      model: 'strict-fixture', nativeDims: 3, configuredDims: 3,
      embed: async (content: string) => {
        assert.match(content, /scope=workspace/)
        assert.match(content, /Use bounded retries/)
        if (embeddingFailed) throw new Error('fixture embedding unavailable')
        return fixtureVector
      },
      store: { search: async () => [] }
    } }).withVerifiedActor(author.id)
    await assert.rejects(strictApply.memoryLoopAsync({ ...common, action: 'apply', candidateId, expectedDigest }), /embedding unavailable/)
    assert.equal(existsSync(join(memoryDir, 'loop')), false, 'provider failure never publishes a file')
    assert.equal((db.getAdapter().requireSqlite().prepare('SELECT COUNT(*) AS n FROM memory_docs').get() as any).n, 0)
    assert.equal((await service.listTaskEventsForTaskAsync(task.id, 100)).filter(e => e.eventType === 'memory_loop_applied').length, 0)
    embeddingFailed = false
    fixtureVector = [1]
    await assert.rejects(strictApply.memoryLoopAsync({ ...common, action: 'apply', candidateId, expectedDigest }), /DIMENSION_OR_VALUE/)
    assert.equal(existsSync(join(memoryDir, 'loop')), false, 'wrong dimensions never publish a file')
    fixtureVector = [2, 1, 0]
    await strictApply.memoryLoopAsync({ ...common, action: 'apply', candidateId, expectedDigest })
    const storedVector = db.getAdapter().requireSqlite().prepare('SELECT model, dims, vector_json AS vector FROM memory_doc_vectors').get() as any
    assert.deepEqual(storedVector, { model: 'strict-fixture', dims: 3, vector: '[2,1,0]' })
    // More than the former global 100-hit cap: unrelated corpus must not evict a loop item.
    await service.syncMarkdownDocs([
      ...listMarkdownMemoryDocs(dataDir, memoryDir, options.longTermMemoryPath),
      ...Array.from({ length: 160 }, (_, index) => ({
        path: `memory/distractor-${index}.md`, scope: 'workspace' as const, projectPath: dataDir,
        content: 'bounded retries '.repeat(50), updatedAt: new Date().toISOString()
      }))
    ])
    const newFacade = new MemoryService(db, options).withVerifiedActor(consumer.id)
    const consumerContext = { workspaceId: 'loop-ws', taskId: nextTask.id }
    const retrieved = await newFacade.memoryLoopAsync({ ...consumerContext, action: 'retrieve', query: 'bounded retries' }) as any
    assert.equal(retrieved.results[0]?.candidateId, candidateId)
    assert.equal(retrieved.eligibleCount, 1)
    assert.equal(retrieved.retrievalMode, 'lexical')
    await assert.rejects(newFacade.memoryLoopAsync({ ...consumerContext, action: 'retrieve', query: 'bounded', retrievalMode: 'hybrid' }), /VECTOR_CONFIG_REQUIRED/)
    const beforeUseEvents = await service.listTaskEventsForTaskAsync(nextTask.id, 100)
    assert.equal(beforeUseEvents.filter(e => e.eventType === 'memory_loop_retrieved').length, 1, 'failed hybrid has no success receipt')
    const injectedVectorFacade = new MemoryService(db, { ...options, memoryLoopVector: {
      model: 'fixture-only', nativeDims: 3, configuredDims: 3, embed: async () => [1, 0, 0],
      store: { search: async (request: any) => {
        assert.deepEqual(request.paths, [retrieved.results[0].path], 'only applied product corpus reaches the store')
        return [{ path: request.paths[0], score: 1, snippet: 'bounded retries' }]
      } }
    } }).withVerifiedActor(consumer.id)
    for (const retrievalMode of ['vector', 'hybrid'] as const) {
      const result = await injectedVectorFacade.memoryLoopAsync({ ...consumerContext, action: 'retrieve', query: 'bounded retries', retrievalMode }) as any
      assert.equal(result.results[0]?.candidateId, candidateId)
      assert.equal(result.retrievalMode, retrievalMode)
    }
    await newFacade.memoryLoopAsync({ ...consumerContext, action: 'use', candidateId, expectedDigest, feedback: 'helpful' })
    const events = await service.listTaskEventsForTaskAsync(nextTask.id, 100)
    assert.equal(events.filter(e => e.eventType === 'memory_loop_used').length, 1)
    db.getAdapter().requireSqlite().prepare('UPDATE memory_docs SET archived = 1').run()
    await assert.rejects(newFacade.memoryLoopAsync({ ...consumerContext, action: 'use', candidateId, expectedDigest }), /INDEX_STALE_OR_ARCHIVED/)
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
