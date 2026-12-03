import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import pg from 'pg'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { memoryLoopCandidateDigest } from '../src/core/memory-loop.js'
import { embedLoopOllama } from '../src/semantic/memory-loop-provider.js'
import { postgresMemoryDocVectorStore, type MemoryLoopVectorConfig } from '../src/core/memory-loop-search.js'
import { MEMORY_LOOP_GENERATION_PROMPT, memoryLoopGenerationSchema } from '../src/core/memory-loop-generation.js'

// Sibling of run-memory-loop-real.ts: unchanged-input no-op plus four refusal cases
// (missing model, unavailable service, embedding dimension change, unreviewed conflict),
// each proving accepted memory identity/content is byte-identical before and after.
const PG_HOST = process.env.CODORQ_TEST_PG_HOST || '127.0.0.1'
const PG_PORT = Number(process.env.CODORQ_TEST_PG_PORT || '55439')
const PG_USER = process.env.CODORQ_TEST_PG_USER || 'loop_owner'
const PG_PASSWORD = process.env.CODORQ_TEST_PG_PASSWORD || process.env.PGPASSWORD
if (!PG_PASSWORD) throw new Error('CODORQ_TEST_PG_PASSWORD (or PGPASSWORD) is required for the isolated test database.')
const PG_DB = process.env.CODORQ_TEST_PG_DB || 'codorq_memory_loop_7bc5ac1f'
const LIVE_PG_PORT = Number(process.env.CODORQ_PG_PORT || '5432')
const LIVE_PG_HOST = process.env.CODORQ_PG_HOST || '127.0.0.1'
if (PG_PORT === LIVE_PG_PORT && PG_HOST === LIVE_PG_HOST) throw new Error(`Safety guard: refusing live PostgreSQL endpoint ${PG_HOST}:${PG_PORT}`)
if (!PG_DB.startsWith('codorq_memory_loop_')) throw new Error(`Safety guard: database "${PG_DB}" must carry prefix "codorq_memory_loop_"`)
const PG_CONFIG = { host: PG_HOST, port: PG_PORT, user: PG_USER, password: PG_PASSWORD, database: PG_DB, ssl: false }

const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'
const EMBED_MODEL = 'embeddinggemma:300m'
const CHAT_MODEL = 'qwen2.5:0.5b'
const NATIVE_DIMS = 768
const MISSING_MODEL = 'codorq-absent-model-7bc5ac1f:0'
const UNAVAILABLE_HOST = process.env.CODORQ_TEST_UNAVAILABLE_OLLAMA_HOST || 'http://127.0.0.1:9'
const CHANGED_DIMS = 512

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

async function generate(host: string, model: string, system: string, user: string): Promise<any> {
  const res = await fetch(`${host}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], format: memoryLoopGenerationSchema, stream: false })
  })
  if (!res.ok) throw new Error(`OLLAMA_CHAT_HTTP_${res.status} ${await res.text()}`)
  const data = await res.json() as any
  return JSON.parse(data.message.content)
}

function vectorConfig(store: MemoryLoopVectorConfig['store'], over: { host?: string; model?: string; nativeDims?: number; configuredDims?: number } = {}): MemoryLoopVectorConfig {
  const model = over.model ?? EMBED_MODEL
  const nativeDims = over.nativeDims ?? NATIVE_DIMS
  return {
    model,
    nativeDims,
    configuredDims: over.configuredDims ?? nativeDims,
    embed: text => embedLoopOllama(text, { endpoint: `${over.host ?? OLLAMA_HOST}/api/embed`, model, nativeDims, timeoutMs: 30000 }),
    store
  }
}

function listFiles(root: string): string[] {
  try { statSync(root) } catch { return [] }
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = join(root, entry.name)
    return entry.isDirectory() ? listFiles(path) : [path]
  }).sort()
}

async function main() {
  const evidenceDir = process.env.CODORQ_EVIDENCE_DIR || process.argv[2]
  if (!evidenceDir) throw new Error('Pass the evidence directory as CODORQ_EVIDENCE_DIR or the first argument.')
  mkdirSync(evidenceDir, { recursive: true })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-memory-loop-failures-'))
  const memoryDir = join(dataDir, 'memory')
  const log: any = {
    startedAt: new Date().toISOString(),
    task: '7bc5ac1f-749b-4346-a15c-1457ef4b2a9c',
    environment: {
      ollamaHost: OLLAMA_HOST, embeddingModel: EMBED_MODEL, generationModel: CHAT_MODEL, dimensions: NATIVE_DIMS,
      missingModel: MISSING_MODEL, unavailableHost: UNAVAILABLE_HOST, changedDims: CHANGED_DIMS,
      isolatedPostgresEndpoint: `${PG_HOST}:${PG_PORT}`, isolatedDatabase: PG_DB, liveRuntimePostgresEndpoint: `${LIVE_PG_HOST}:${LIVE_PG_PORT}`,
      dataDir, evidenceDir
    },
    steps: {}
  }

  const reset = new pg.Client(PG_CONFIG)
  await reset.connect()
  await reset.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE EXTENSION IF NOT EXISTS vector;')
  await reset.end()

  const memoryDb = new MemoryDb({ dbEngine: 'postgres', dataDir, memoryDir, namespace: 'work', postgres: PG_CONFIG } as any)
  await memoryDb.init()
  const adapter = memoryDb.getAdapter()
  const store = postgresMemoryDocVectorStore(adapter)
  const baseOptions = {
    namespace: 'work', dataDir, memoryDir, longTermMemoryPath: join(dataDir, 'MEMORY.md'),
    schedulerDisabled: true, backgroundTimersDisabled: true
  }
  const serviceWith = (config: MemoryLoopVectorConfig) => new MemoryService(memoryDb, { ...baseOptions, memoryLoopVector: config } as any)
  const service = serviceWith(vectorConfig(store))

  const ws = await service.upsertWorkspaceAsync({ id: 'real-loop-failures-ws', title: 'Real loop failure cases', paths: [dataDir], namespace: 'work' })
  const register = (family: string, roles: string[], sessionId: string) =>
    service.registerAgentInstance({ workspaceId: ws.id, family, roles, sessionId, metadata: { nonTerminal: true } } as any)
  const author = await register('claude', ['dev'], 'session-author')
  const reviewer = await register('codex', ['reviewer'], 'session-reviewer')
  const task = await service.createTaskAsync({ listId: `work::workspace-${ws.id}`, title: 'Failure-case distill task', metadata: { workspaceId: ws.id, assignedAgentId: author.id } })
  const common = { workspaceId: ws.id, taskId: task.id }
  const asAuthor = (s: MemoryService) => s.withVerifiedActor(author.id)
  const asReviewer = (s: MemoryService) => s.withVerifiedActor(reviewer.id)

  const acceptedMemory = async () => {
    const candidates = (await service.listMemoryCandidatesAsync({ workspaceId: ws.id }))
      .filter(c => c.status === 'accepted')
      .map(c => ({ id: c.id, status: c.status, digest: memoryLoopCandidateDigest(c), summary: c.summary }))
      .sort((a, b) => a.id.localeCompare(b.id))
    const rows = await adapter.requirePostgres().query(`SELECT d.id, d.path, d.archived, md5(d.content) AS "contentMd5", d.updated_at::text AS "updatedAt",
      v.model, v.dims, md5(v.vector_json) AS "vectorMd5", v.updated_at::text AS "vectorUpdatedAt"
      FROM memory_docs d LEFT JOIN memory_doc_vectors v ON v.doc_id = d.id WHERE d.path LIKE 'memory/loop/%' ORDER BY d.path`)
    const files = listFiles(join(memoryDir, 'loop')).map(path => ({ path: relative(dataDir, path), sha256: sha256(readFileSync(path)) }))
    const state = { candidates, docs: rows.rows, files }
    return { ...state, digest: sha256(JSON.stringify(state)) }
  }

  const capture = async (summary: string, sourceRef: string) => {
    const captured = await service.createMemoryCandidateAsync({
      source: 'operator', workspaceId: ws.id, scope: 'workspace', candidateType: 'decision', summary, evidenceRefs: [sourceRef]
    })
    assert.deepEqual(captured.evidenceRefs, [sourceRef], 'capture must persist its source link')
    return captured
  }
  const distill = async (sourceId: string, summary: string, key: string, extra: Record<string, unknown> = {}) => {
    const prepared = await asAuthor(service).memoryLoopAsync({ ...common, action: 'prepare', sourceCandidateIds: [sourceId], provider: 'ollama', model: CHAT_MODEL }) as any
    const raw = await generate(OLLAMA_HOST, CHAT_MODEL, `${MEMORY_LOOP_GENERATION_PROMPT} Each proposal summary must be a single concise line without newlines.`, `Sources:\n[${sourceId}]: ${summary}`)
    const first = Array.isArray(raw?.proposals) ? raw.proposals[0] : undefined
    assert.ok(first && typeof first.summary === 'string' && first.summary.trim(), `real generation returned no proposal: ${JSON.stringify(raw)}`)
    const proposal = { key, summary: first.summary.replace(/\s+/g, ' ').trim(), sourceIds: [sourceId], ...extra }
    const submitted = await asAuthor(service).memoryLoopAsync({ ...common, action: 'submit', runId: prepared.runId, snapshotId: prepared.snapshotId, proposals: [proposal] }) as any
    const candidate = await service.getMemoryCandidateAsync(submitted.candidateIds[0])
    assert.ok(candidate)
    return { prepared, raw, proposal, submitted, candidate, digest: memoryLoopCandidateDigest(candidate) }
  }
  const refusal = async (label: string, run: () => Promise<unknown>, expected: RegExp) => {
    const before = await acceptedMemory()
    let message = ''
    try { await run() } catch (error) { message = error instanceof Error ? error.message : String(error) }
    assert.ok(message, `[${label}] expected a refusal but the call succeeded`)
    assert.match(message, expected, `[${label}] unexpected refusal: ${message}`)
    const after = await acceptedMemory()
    assert.deepEqual(after, before, `[${label}] accepted memory changed`)
    console.log(`[${label}] refused: ${message.split('\n')[0]} | accepted memory unchanged ${before.digest}`)
    return { refusal: message, acceptedMemoryBefore: before, acceptedMemoryAfter: after, unchanged: true }
  }

  // Baseline: one accepted, applied and retrievable item under key "vector-policy".
  const sourceA = await capture('Decision: Memory loop retrieval uses local Ollama embeddinggemma with PostgreSQL pgvector.', 'lesson://7bc5ac1f-baseline')
  const a = await distill(sourceA.id, sourceA.summary, 'vector-policy')
  await asReviewer(service).memoryLoopAsync({ ...common, action: 'review', candidateId: a.candidate.id, expectedDigest: a.digest, decision: 'accept' })
  await asAuthor(service).memoryLoopAsync({ ...common, action: 'apply', candidateId: a.candidate.id, expectedDigest: a.digest })
  const baseline = await acceptedMemory()
  log.steps.baseline = { sourceId: sourceA.id, sourceEvidenceRefs: sourceA.evidenceRefs, rawGeneration: a.raw, proposal: a.proposal, candidateId: a.candidate.id, acceptedMemory: baseline }

  // Unchanged inputs: prepare reports noop and an identical resubmission is a no-op.
  const again = await asAuthor(service).memoryLoopAsync({ ...common, action: 'prepare', sourceCandidateIds: [sourceA.id], provider: 'ollama', model: CHAT_MODEL }) as any
  assert.equal(again.noop, true)
  assert.equal(again.runId, a.prepared.runId)
  const resubmit = await asAuthor(service).memoryLoopAsync({ ...common, action: 'submit', runId: again.runId, snapshotId: again.snapshotId, proposals: [a.proposal] }) as any
  assert.equal(resubmit.noop, true)
  const afterNoop = await acceptedMemory()
  assert.deepEqual(afterNoop, baseline, 'unchanged-input no-op changed accepted memory')
  log.steps.unchangedInputNoop = { prepare: { runId: again.runId, noop: again.noop, status: again.status }, submit: resubmit, acceptedMemoryUnchanged: true, digest: afterNoop.digest }

  // A second accepted-but-unapplied item B is the target of every failed apply.
  const sourceB = await capture('Decision: Distillation stays a manual, reviewed run; no automatic scheduling.', 'lesson://7bc5ac1f-pending')
  const b = await distill(sourceB.id, sourceB.summary, 'distill-policy')
  await asReviewer(service).memoryLoopAsync({ ...common, action: 'review', candidateId: b.candidate.id, expectedDigest: b.digest, decision: 'accept' })
  const applyB = (s: MemoryService) => () => asAuthor(s).memoryLoopAsync({ ...common, action: 'apply', candidateId: b.candidate.id, expectedDigest: b.digest })
  const retrieve = (s: MemoryService, retrievalMode: 'vector' | 'hybrid') => () =>
    asAuthor(s).memoryLoopAsync({ ...common, action: 'retrieve', query: 'Ollama pgvector retrieval decision', retrievalMode, limit: 5 })

  // Generation-side failure on a fresh run: the run is failed explicitly and cannot be submitted.
  const sourceC = await capture('Decision: Failed provider runs never produce candidates.', 'lesson://7bc5ac1f-generation-failure')
  const failedRun = async (host: string, model: string, reason: 'provider_unavailable' | 'generation_failed') => {
    const prepared = await asAuthor(service).memoryLoopAsync({ ...common, action: 'prepare', sourceCandidateIds: [sourceC.id], provider: 'ollama', model }) as any
    let providerError = ''
    try { await generate(host, model, MEMORY_LOOP_GENERATION_PROMPT, `Sources:\n[${sourceC.id}]: ${sourceC.summary}`) } catch (error) { providerError = String(error instanceof Error ? error.message : error) }
    assert.ok(providerError, 'provider call was expected to fail')
    await asAuthor(service).memoryLoopAsync({ ...common, action: 'fail', runId: prepared.runId, snapshotId: prepared.snapshotId, reason })
    return { providerError, submitAfterFail: await refusal(`${reason}:${model}:submit-after-fail`, () => asAuthor(service).memoryLoopAsync({
      ...common, action: 'submit', runId: prepared.runId, snapshotId: prepared.snapshotId,
      proposals: [{ key: 'unproven', summary: 'Must never be written.', sourceIds: [sourceC.id] }]
    }), /MEMORY_LOOP_FAILED_RUN_REQUIRES_NEW_INPUT_OR_PLAN/) }
  }

  log.steps.missingModel = {
    generation: await failedRun(OLLAMA_HOST, MISSING_MODEL, 'generation_failed'),
    apply: await refusal('missing-model:apply', applyB(serviceWith(vectorConfig(store, { model: MISSING_MODEL }))), /MEMORY_LOOP_EMBED_HTTP_404/),
    retrieveVector: await refusal('missing-model:retrieve-vector', retrieve(serviceWith(vectorConfig(store, { model: MISSING_MODEL })), 'vector'), /MEMORY_LOOP_EMBED_HTTP_404/)
  }
  const unavailable = serviceWith(vectorConfig(store, { host: UNAVAILABLE_HOST }))
  log.steps.unavailableService = {
    generation: await failedRun(UNAVAILABLE_HOST, CHAT_MODEL, 'provider_unavailable'),
    apply: await refusal('unavailable:apply', applyB(unavailable), /fetch failed|ECONNREFUSED/),
    retrieveHybrid: await refusal('unavailable:retrieve-hybrid', retrieve(unavailable, 'hybrid'), /fetch failed|ECONNREFUSED/)
  }
  log.steps.embeddingDimensionChange = {
    applyNativeMismatch: await refusal('dims:apply-native-mismatch', applyB(serviceWith(vectorConfig(store, { nativeDims: CHANGED_DIMS }))), /MEMORY_LOOP_VECTOR_DIMENSION_OR_VALUE/),
    applyConfiguredMismatch: await refusal('dims:apply-configured-mismatch', applyB(serviceWith(vectorConfig(store, { configuredDims: CHANGED_DIMS }))), /MEMORY_LOOP_VECTOR_CONFIG_REQUIRED/),
    retrieveVector: await refusal('dims:retrieve-vector', retrieve(serviceWith(vectorConfig(store, { nativeDims: CHANGED_DIMS })), 'vector'), /MEMORY_LOOP_VECTOR_DIMENSION_OR_VALUE/)
  }

  // Conflict: a new proposal on an accepted key without explicit supersession cannot be accepted.
  const sourceD = await capture('Decision: Memory loop retrieval uses a hosted embedding API.', 'lesson://7bc5ac1f-conflict')
  const d = await distill(sourceD.id, sourceD.summary, 'vector-policy')
  log.steps.conflict = {
    candidateId: d.candidate.id,
    rawGeneration: d.raw,
    review: await refusal('conflict:review-accept', () => asReviewer(service).memoryLoopAsync({
      ...common, action: 'review', candidateId: d.candidate.id, expectedDigest: d.digest, decision: 'accept'
    }), /MEMORY_LOOP_EXPLICIT_CONFLICT_REVIEW_REQUIRED/),
    candidateStatusAfter: (await service.getMemoryCandidateAsync(d.candidate.id))?.status
  }
  assert.equal(log.steps.conflict.candidateStatusAfter, 'candidate')

  // Recovery control: the same item B applies once the real provider is configured correctly.
  const applied = await asAuthor(service).memoryLoopAsync({ ...common, action: 'apply', candidateId: b.candidate.id, expectedDigest: b.digest }) as any
  const vectorHits = await asAuthor(service).memoryLoopAsync({ ...common, action: 'retrieve', query: 'manual reviewed distillation scheduling', retrievalMode: 'vector', limit: 5 }) as any
  const ids = vectorHits.results.map((r: any) => r.candidateId)
  assert.ok(ids.includes(a.candidate.id) && ids.includes(b.candidate.id) && !ids.includes(d.candidate.id))
  log.steps.recoveryControl = { applied, vectorRetrieval: vectorHits, acceptedMemory: await acceptedMemory() }

  log.completedAt = new Date().toISOString()
  log.status = 'SUCCESS'
  const receiptPath = join(evidenceDir, 'MEMORY_LOOP_FAILURE_CASES_RECEIPT.json')
  writeFileSync(receiptPath, JSON.stringify(log, null, 2), 'utf-8')
  console.log(`Receipt written to: ${receiptPath}`)
  await memoryDb.close()
}

main().catch(error => {
  console.error('Run failed:', error)
  process.exit(1)
})
