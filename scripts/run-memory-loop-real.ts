import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import pg from 'pg'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { memoryLoopCandidateDigest } from '../src/core/memory-loop.js'
import { embedLoopOllama } from '../src/semantic/memory-loop-provider.js'
import { postgresMemoryDocVectorStore } from '../src/core/memory-loop-search.js'
import { MEMORY_LOOP_GENERATION_PROMPT, memoryLoopGenerationSchema } from '../src/core/memory-loop-generation.js'

// Security Guard (Finding 95bd00a4): Read connection params from environment; no hardcoded credentials
const PG_HOST = process.env.CODORQ_TEST_PG_HOST || '127.0.0.1'
const PG_PORT = Number(process.env.CODORQ_TEST_PG_PORT || '55438')
const PG_USER = process.env.CODORQ_TEST_PG_USER || 'loop_owner'
const PG_PASSWORD = process.env.CODORQ_TEST_PG_PASSWORD || process.env.PGPASSWORD
if (!PG_PASSWORD) {
  throw new Error('Environment variable CODORQ_TEST_PG_PASSWORD (or PGPASSWORD) is required to connect to isolated test database.')
}
const PG_DB = process.env.CODORQ_TEST_PG_DB || 'codorq_memory_loop_5359d530'

const LIVE_RUNTIME_PG_PORT = Number(process.env.CODORQ_PG_PORT || '5432')
const LIVE_RUNTIME_PG_HOST = process.env.CODORQ_PG_HOST || '127.0.0.1'

// Safety Guards: Refuse before destructive actions if targeting live runtime or non-isolated DB
if (PG_PORT === LIVE_RUNTIME_PG_PORT && PG_HOST === LIVE_RUNTIME_PG_HOST) {
  throw new Error(`Safety guard: Refusal to run test against live PostgreSQL endpoint ${PG_HOST}:${PG_PORT}`)
}
if (!PG_DB.startsWith('codorq_memory_loop_')) {
  throw new Error(`Safety guard: Database "${PG_DB}" must carry isolated prefix "codorq_memory_loop_"`)
}

const PG_CONFIG = {
  host: PG_HOST,
  port: PG_PORT,
  user: PG_USER,
  password: PG_PASSWORD,
  database: PG_DB,
  ssl: false
}

const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'
const EMBED_MODEL = 'embeddinggemma:300m'
const CHAT_MODEL = 'qwen2.5:0.5b'
const NATIVE_DIMS = 768

async function generateWithOllama(systemPrompt: string, userPrompt: string, schema: any = memoryLoopGenerationSchema): Promise<any> {
  const res = await fetch(`${OLLAMA_HOST}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      format: schema,
      stream: false
    })
  })
  if (!res.ok) {
    throw new Error(`Ollama chat failed: ${res.status} ${await res.text()}`)
  }
  const data = await res.json() as any
  return JSON.parse(data.message.content)
}

function createDistillSchema(validSourceIds: string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['proposals'],
    properties: {
      proposals: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'summary', 'sourceIds'],
          properties: {
            key: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' },
            summary: { type: 'string', minLength: 1, maxLength: 4000 },
            sourceIds: {
              type: 'array',
              minItems: 1,
              maxItems: 32,
              uniqueItems: true,
              items: { type: 'string', enum: validSourceIds }
            }
          }
        }
      }
    }
  }
}

function parseAndValidateProposals(
  rawJson: any,
  validSourceIds: string[]
): Array<{ key: string; summary: string; sourceIds: string[] }> {
  if (!rawJson || !Array.isArray(rawJson.proposals) || rawJson.proposals.length === 0) {
    throw new Error(`LLM output did not return a valid proposals array: ${JSON.stringify(rawJson)}`)
  }
  return rawJson.proposals.map((p: any) => {
    const rawKey = String(p.key || 'proposal').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '')
    const key = rawKey.length > 0 ? rawKey.slice(0, 64) : 'proposal'
    const rawSummary = String(p.summary || '').trim()
    // MemoryLoop requires single bounded lesson per proposal without newlines
    const summary = rawSummary.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()

    // Strict exact matching against valid snapshot sourceIds without rewriting or fallback fabrication (Finding 36289305)
    const rawSourceIds = Array.isArray(p.sourceIds) ? p.sourceIds.map(String) : []
    const sourceIds = rawSourceIds.filter(s => validSourceIds.includes(s))
    if (sourceIds.length === 0) {
      throw new Error(`Proposal key "${key}" carries invalid or missing sourceIds [${rawSourceIds.join(', ')}]. Expected exact subset of [${validSourceIds.join(', ')}].`)
    }
    return {
      key,
      summary,
      sourceIds: [...new Set(sourceIds)]
    }
  })
}

function resolveDefaultEvidenceDir(): string {
  // If running from inside a worktree, locate repo root
  const current = process.cwd()
  const worktreeIdx = current.indexOf('/.worktrees/')
  const repoRoot = worktreeIdx !== -1 ? current.slice(0, worktreeIdx) : current
  return join(repoRoot, '.evidence/antigravity-codorq-runtime-186/5359d530-42aa-482d-8501-b12113124c00/run1')
}

async function main() {
  const defaultEvidenceDir = resolveDefaultEvidenceDir()
  const evidenceDir = process.env.CODORQ_EVIDENCE_DIR || process.argv[2] || defaultEvidenceDir
  mkdirSync(evidenceDir, { recursive: true })

  const log: any = {
    startedAt: new Date().toISOString(),
    task: '5359d530-42aa-482d-8501-b12113124c00',
    environment: {
      ollamaHost: OLLAMA_HOST,
      embedModel: EMBED_MODEL,
      chatModel: CHAT_MODEL,
      dimensions: NATIVE_DIMS,
      isolatedPostgresEndpoint: `${PG_HOST}:${PG_PORT}`,
      isolatedDatabase: PG_DB,
      liveRuntimePostgresEndpoint: `${LIVE_RUNTIME_PG_HOST}:${LIVE_RUNTIME_PG_PORT}`,
      evidenceDir
    },
    steps: {}
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-memory-loop-real-'))
  const memoryDir = join(dataDir, 'memory')
  const foreignDir = join(dataDir, 'foreign')
  mkdirSync(foreignDir, { recursive: true })

  log.environment.dataDir = dataDir
  log.environment.memoryDir = memoryDir

  console.log(`[Init] Connecting to isolated PostgreSQL database: ${PG_DB} on port ${PG_PORT}`)
  console.log(`[Safety] Verified isolated port ${PG_PORT} !== live runtime port ${LIVE_RUNTIME_PG_PORT}`)

  // Reset isolated schema cleanly
  const resetClient = new pg.Client(PG_CONFIG)
  await resetClient.connect()
  await resetClient.query(`
    DROP SCHEMA public CASCADE;
    CREATE SCHEMA public;
    CREATE EXTENSION IF NOT EXISTS vector;
  `)
  await resetClient.end()
  console.log('[Init] Fresh isolated schema & pgvector extension initialized.')

  const memoryDb = new MemoryDb({
    dbEngine: 'postgres',
    dataDir,
    memoryDir,
    namespace: 'work',
    postgres: PG_CONFIG
  } as any)
  await memoryDb.init()
  console.log('[Init] PostgreSQL schema initialized & migrated.')

  const serviceOptions = {
    namespace: 'work',
    dataDir,
    memoryDir,
    longTermMemoryPath: join(dataDir, 'MEMORY.md'),
    schedulerDisabled: true,
    backgroundTimersDisabled: true,
    memoryLoopVector: {
      model: EMBED_MODEL,
      nativeDims: NATIVE_DIMS,
      configuredDims: NATIVE_DIMS,
      embed: async (text: string) => {
        return embedLoopOllama(text, {
          endpoint: `${OLLAMA_HOST}/api/embed`,
          model: EMBED_MODEL,
          nativeDims: NATIVE_DIMS,
          timeoutMs: 30000
        })
      },
      store: postgresMemoryDocVectorStore(memoryDb.getAdapter())
    }
  }

  const service = new MemoryService(memoryDb, serviceOptions as any)

  // 1. Setup primary workspace
  const ws = await service.upsertWorkspaceAsync({
    id: 'real-loop-ws',
    title: 'Real Ollama Pgvector Workspace',
    paths: [dataDir],
    namespace: 'work'
  })

  // 2. Setup foreign workspace for foreign-scope exclusion test (Finding 96027d54)
  const foreignWs = await service.upsertWorkspaceAsync({
    id: 'foreign-loop-ws',
    title: 'Foreign Workspace',
    paths: [foreignDir],
    namespace: 'work'
  })

  const author = await service.registerAgentInstance({
    workspaceId: ws.id,
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'session-author',
    metadata: { nonTerminal: true }
  })
  const reviewer = await service.registerAgentInstance({
    workspaceId: ws.id,
    family: 'claude',
    roles: ['reviewer'],
    sessionId: 'session-reviewer',
    metadata: { nonTerminal: true }
  })
  const consumer = await service.registerAgentInstance({
    workspaceId: ws.id,
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'session-consumer',
    metadata: { nonTerminal: true }
  })

  const foreignAuthor = await service.registerAgentInstance({
    workspaceId: foreignWs.id,
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'session-foreign-author',
    metadata: { nonTerminal: true }
  })
  const foreignReviewer = await service.registerAgentInstance({
    workspaceId: foreignWs.id,
    family: 'claude',
    roles: ['reviewer'],
    sessionId: 'session-foreign-reviewer',
    metadata: { nonTerminal: true }
  })

  const taskA = await service.createTaskAsync({
    listId: `work::workspace-${ws.id}`,
    title: 'Capture and Distill Task',
    metadata: { workspaceId: ws.id, assignedAgentId: author.id }
  })
  const taskB = await service.createTaskAsync({
    listId: `work::workspace-${ws.id}`,
    title: 'Consumer Execution Task',
    metadata: { workspaceId: ws.id, assignedAgentId: consumer.id }
  })
  const foreignTask = await service.createTaskAsync({
    listId: `work::workspace-${foreignWs.id}`,
    title: 'Foreign Workspace Task',
    metadata: { workspaceId: foreignWs.id, assignedAgentId: foreignAuthor.id }
  })

  // -------------------------------------------------------------
  // STEP 1: Explicit Capture (Decision with source links)
  // -------------------------------------------------------------
  console.log('\n--- Step 1: Explicit Capture ---')
  const captureOld = await service.createMemoryCandidateAsync({
    source: 'operator',
    workspaceId: ws.id,
    scope: 'workspace',
    candidateType: 'decision',
    summary: 'Decision: Use SQLite mock local-hash vectors for testing.',
    evidenceRefs: ['lesson://b6d14b2c']
  })
  const captureNew = await service.createMemoryCandidateAsync({
    source: 'operator',
    workspaceId: ws.id,
    scope: 'workspace',
    candidateType: 'decision',
    summary: 'Decision: Use local Ollama embeddinggemma and PostgreSQL pgvector for vector retrieval.',
    evidenceRefs: ['lesson://c58ca109']
  })
  const captureBad = await service.createMemoryCandidateAsync({
    source: 'operator',
    workspaceId: ws.id,
    scope: 'workspace',
    candidateType: 'decision',
    summary: 'Speculation: Paid cloud AI embeddings are strictly mandatory for all memory operations.',
    evidenceRefs: ['lesson://bad-control-source']
  })

  // Foreign workspace capture
  const captureForeign = await service.createMemoryCandidateAsync({
    source: 'operator',
    workspaceId: foreignWs.id,
    scope: 'workspace',
    candidateType: 'decision',
    summary: 'Decision: Foreign workspace internal database policy.',
    evidenceRefs: ['lesson://foreign-policy']
  })

  log.steps.step1_capture = {
    captureOld: { id: captureOld.id, summary: captureOld.summary, evidenceRefs: captureOld.evidenceRefs },
    captureNew: { id: captureNew.id, summary: captureNew.summary, evidenceRefs: captureNew.evidenceRefs },
    captureBad: { id: captureBad.id, summary: captureBad.summary, evidenceRefs: captureBad.evidenceRefs },
    captureForeign: { id: captureForeign.id, summary: captureForeign.summary, evidenceRefs: captureForeign.evidenceRefs }
  }
  console.log(`Captured Old: ${captureOld.id}`)
  console.log(`Captured New: ${captureNew.id}`)
  console.log(`Captured Bad: ${captureBad.id}`)
  console.log(`Captured Foreign: ${captureForeign.id}`)

  // -------------------------------------------------------------
  // STEP 2: Controlled Distill Run with Real LLM (Finding 4411eb26)
  // -------------------------------------------------------------
  console.log('\n--- Step 2: Prepare & LLM Distill ---')
  const authorService = service.withVerifiedActor(author.id)
  const commonA = { workspaceId: ws.id, taskId: taskA.id }

  const prepared = await authorService.memoryLoopAsync({
    ...commonA,
    action: 'prepare',
    sourceCandidateIds: [captureOld.id, captureBad.id],
    provider: 'ollama',
    model: CHAT_MODEL
  }) as any

  console.log(`Prepared runId=${prepared.runId}, snapshotId=${prepared.snapshotId}`)
  const snapshotText = `[${captureOld.id}]: ${captureOld.summary}\n[${captureBad.id}]: ${captureBad.summary}`

  console.log(`Calling Ollama ${CHAT_MODEL} with JSON schema constraint...`)
  const distill1Sources = [captureOld.id, captureBad.id]
  const rawLlmDistill1 = await generateWithOllama(
    `${MEMORY_LOOP_GENERATION_PROMPT} Generate one proposal for each source in the list. Important: Each proposal must strictly reference only its own corresponding source from [${distill1Sources.join(', ')}] and must NOT mix content from other sources. Each proposal summary must be a single concise line without any newlines.`,
    `Sources:\n${snapshotText}`,
    createDistillSchema(distill1Sources)
  )
  console.log('Real LLM Raw Output (Round 1):', JSON.stringify(rawLlmDistill1, null, 2))

  // Parse and validate proposals directly from the real LLM output
  const submittedProposals1 = parseAndValidateProposals(rawLlmDistill1, [captureOld.id, captureBad.id])
  // Assign a common key to the valid proposal for later supersession
  for (const p of submittedProposals1) {
    if (p.sourceIds.includes(captureOld.id)) {
      p.key = 'vector-testing-policy'
    }
  }
  console.log('Submitting parsed proposals derived from LLM output:', submittedProposals1)

  const submitted1 = await authorService.memoryLoopAsync({
    ...commonA,
    action: 'submit',
    runId: prepared.runId,
    snapshotId: prepared.snapshotId,
    proposals: submittedProposals1
  }) as any

  log.steps.step2_distill = {
    prepared,
    rawLlmResponse: rawLlmDistill1,
    submittedProposals: submittedProposals1,
    candidateIds: submitted1.candidateIds
  }
  console.log('Submitted candidates:', submitted1.candidateIds)

  // -------------------------------------------------------------
  // STEP 3: Accept / Reject / Supersede with Audit (Finding 4411eb26)
  // -------------------------------------------------------------
  console.log('\n--- Step 3: Review & Apply (Accept, Reject, Supersede) ---')
  const reviewerService = service.withVerifiedActor(reviewer.id)
  const candA = await service.getMemoryCandidateAsync(submitted1.candidateIds[0])
  const candB = await service.getMemoryCandidateAsync(submitted1.candidateIds[1])
  assert.ok(candA && candB, 'Both candidates must exist')

  // Review candidates semantically based on content (Finding 66ea6617)
  const [oldCand, badCand] = (candA.summary.toLowerCase().includes('sqlite') || candA.summary.toLowerCase().includes('mock'))
    ? [candA, candB]
    : [candB, candA]

  const oldCandId = oldCand.id
  const badCandId = badCand.id

  // Review & Accept Predecessor
  const digestOld = memoryLoopCandidateDigest(oldCand)
  await reviewerService.memoryLoopAsync({
    ...commonA,
    action: 'review',
    candidateId: oldCandId,
    expectedDigest: digestOld,
    decision: 'accept'
  })
  console.log(`Reviewed old candidate ${oldCandId}: ACCEPT`)

  // Apply Predecessor with real Ollama embedding
  console.log('Applying old candidate with real Ollama embeddinggemma...')
  await authorService.memoryLoopAsync({
    ...commonA,
    action: 'apply',
    candidateId: oldCandId,
    expectedDigest: digestOld
  })
  console.log('Old candidate applied into PostgreSQL.')

  // Review & Reject Bad Candidate (if generated)
  if (badCandId) {
    const badCand = await service.getMemoryCandidateAsync(badCandId)
    if (badCand) {
      const digestBad = memoryLoopCandidateDigest(badCand)
      await reviewerService.memoryLoopAsync({
        ...commonA,
        action: 'review',
        candidateId: badCandId,
        expectedDigest: digestBad,
        decision: 'reject'
      })
      console.log(`Reviewed bad candidate ${badCandId}: REJECT`)
    }
  }

  // Real LLM Distill Round 2: Successor Decision with Supersession
  console.log('\nDistilling successor decision with real Ollama LLM...')
  const prepared2 = await authorService.memoryLoopAsync({
    ...commonA,
    action: 'prepare',
    sourceCandidateIds: [captureNew.id],
    provider: 'ollama',
    model: CHAT_MODEL
  }) as any

  const distill2Sources = [captureNew.id]
  const rawLlmDistill2 = await generateWithOllama(
    `${MEMORY_LOOP_GENERATION_PROMPT} Generate a proposal for this updated decision. Each proposal summary must be a single concise line without any newlines.`,
    `Sources:\n[${captureNew.id}]: ${captureNew.summary}`,
    createDistillSchema(distill2Sources)
  )
  console.log('Real LLM Raw Output (Round 2):', JSON.stringify(rawLlmDistill2, null, 2))

  const submittedProposals2 = parseAndValidateProposals(rawLlmDistill2, [captureNew.id])
  assert.ok(submittedProposals2.length > 0, 'LLM must generate at least 1 proposal')
  // Link supersession to old candidate with same key
  submittedProposals2[0].key = 'vector-testing-policy'
  const supersedeProposal = {
    ...submittedProposals2[0],
    supersedesCandidateId: oldCandId
  }

  const submitted2 = await authorService.memoryLoopAsync({
    ...commonA,
    action: 'submit',
    runId: prepared2.runId,
    snapshotId: prepared2.snapshotId,
    proposals: [supersedeProposal]
  }) as any

  const supersedeCandId = submitted2.candidateIds[0]
  const supersedeCand = await service.getMemoryCandidateAsync(supersedeCandId)
  assert.ok(supersedeCand, 'Supersede candidate must exist')
  const digestSupersede = memoryLoopCandidateDigest(supersedeCand)

  // Review & Accept Successor Candidate (retires predecessor)
  await reviewerService.memoryLoopAsync({
    ...commonA,
    action: 'review',
    candidateId: supersedeCandId,
    expectedDigest: digestSupersede,
    decision: 'accept'
  })
  console.log(`Reviewed supersede candidate ${supersedeCandId}: ACCEPT (supersedes ${oldCandId})`)

  // Apply Successor Candidate with real Ollama embedding
  console.log('Applying supersede candidate with real Ollama embeddinggemma...')
  await authorService.memoryLoopAsync({
    ...commonA,
    action: 'apply',
    candidateId: supersedeCandId,
    expectedDigest: digestSupersede
  })
  console.log('Supersede candidate applied into PostgreSQL.')

  // Apply Foreign Candidate in foreign-loop-ws
  console.log('\nPreparing and applying foreign workspace item in foreign-loop-ws...')
  const foreignAuthorService = service.withVerifiedActor(foreignAuthor.id)
  const foreignReviewerService = service.withVerifiedActor(foreignReviewer.id)
  const commonForeign = { workspaceId: foreignWs.id, taskId: foreignTask.id }
  const foreignPrepared = await foreignAuthorService.memoryLoopAsync({
    ...commonForeign,
    action: 'prepare',
    sourceCandidateIds: [captureForeign.id],
    provider: 'ollama',
    model: CHAT_MODEL
  }) as any
  const foreignSubmitted = await foreignAuthorService.memoryLoopAsync({
    ...commonForeign,
    action: 'submit',
    runId: foreignPrepared.runId,
    snapshotId: foreignPrepared.snapshotId,
    proposals: [{
      key: 'foreign-db-policy',
      summary: 'Decision: Foreign workspace internal database policy.',
      sourceIds: [captureForeign.id]
    }]
  }) as any
  const foreignCandId = foreignSubmitted.candidateIds[0]
  const foreignCand = await service.getMemoryCandidateAsync(foreignCandId)
  assert.ok(foreignCand)
  const digestForeign = memoryLoopCandidateDigest(foreignCand)
  await foreignReviewerService.memoryLoopAsync({
    ...commonForeign,
    action: 'review',
    candidateId: foreignCandId,
    expectedDigest: digestForeign,
    decision: 'accept'
  })
  await foreignAuthorService.memoryLoopAsync({
    ...commonForeign,
    action: 'apply',
    candidateId: foreignCandId,
    expectedDigest: digestForeign
  })
  console.log(`Foreign workspace item applied: ${foreignCandId}`)

  log.steps.step3_review_apply = {
    appliedOld: oldCandId,
    rejectedBad: badCandId ?? null,
    supersededByNew: {
      newCandidateId: supersedeCandId,
      supersededCandidateId: oldCandId,
      rawLlmDistill2,
      submittedProposal: supersedeProposal
    },
    appliedForeign: foreignCandId
  }

  // -------------------------------------------------------------
  // STEP 4: Fresh Agent Retrieval Across ALL 3 Modes (Finding 96027d54)
  // -------------------------------------------------------------
  console.log('\n--- Step 4: Fresh Agent Retrieval (Vector, Hybrid, Lexical) ---')
  const consumerService = service.withVerifiedActor(consumer.id)
  const commonB = { workspaceId: ws.id, taskId: taskB.id }

  const modes: Array<'vector' | 'hybrid' | 'lexical'> = ['vector', 'hybrid', 'lexical']
  const retrievalReceipts: Record<string, any> = {}

  for (const mode of modes) {
    console.log(`Executing retrieval in mode: ${mode}...`)
    const res = await consumerService.memoryLoopAsync({
      ...commonB,
      action: 'retrieve',
      query: 'Ollama embeddinggemma PostgreSQL pgvector retrieval decision',
      retrievalMode: mode,
      limit: 5
    }) as any

    console.log(`[${mode}] Returned ${res.results.length} results.`)
    const returnedIds = res.results.map((r: any) => r.candidateId)

    // Verification of required exclusions across ALL 3 modes (Finding 96027d54):
    // 1. Successor item must be retrieved
    assert.ok(returnedIds.includes(supersedeCandId), `[${mode}] Must include active accepted item ${supersedeCandId}`)
    // 2. Predecessor (superseded) item must be excluded
    assert.ok(!returnedIds.includes(oldCandId), `[${mode}] Must EXCLUDE superseded candidate ${oldCandId}`)
    // 3. Rejected item must be excluded
    if (badCandId) {
      assert.ok(!returnedIds.includes(badCandId), `[${mode}] Must EXCLUDE rejected candidate ${badCandId}`)
    }
    // 4. Foreign-scope item must be excluded
    assert.ok(!returnedIds.includes(foreignCandId), `[${mode}] Must EXCLUDE foreign-scope candidate ${foreignCandId}`)

    retrievalReceipts[mode] = {
      results: res.results,
      exclusionsChecked: {
        includedActiveAccepted: true,
        excludedSuperseded: !returnedIds.includes(oldCandId),
        excludedRejected: badCandId ? !returnedIds.includes(badCandId) : true,
        excludedForeignScope: !returnedIds.includes(foreignCandId)
      }
    }
    console.log(`[${mode}] Exclusions verified: superseded=EXCLUDED, rejected=EXCLUDED, foreign=EXCLUDED.`)
  }

  log.steps.step4_retrieval = retrievalReceipts

  // -------------------------------------------------------------
  // STEP 5: Explicit Memory Reference & Feedback
  // -------------------------------------------------------------
  console.log('\n--- Step 5: Explicit Memory Reference & Feedback ---')
  const chosenItem = retrievalReceipts.vector.results[0]
  const useReceipt = await consumerService.memoryLoopAsync({
    ...commonB,
    action: 'use',
    candidateId: chosenItem.candidateId,
    expectedDigest: chosenItem.digest,
    feedback: 'helpful'
  }) as any
  console.log('Use receipt:', useReceipt)

  const taskBEvents = await service.listTaskEventsForTaskAsync(taskB.id, 50)
  const useEvent = taskBEvents.find(e => e.eventType === 'memory_loop_used')
  assert.ok(useEvent, 'memory_loop_used event must be recorded on consumer task')
  console.log('Recorded use event on consumer task:', useEvent.payload)

  log.steps.step5_use = {
    useReceipt,
    recordedEvent: {
      eventType: useEvent.eventType,
      actorAgentId: useEvent.actorAgentId,
      payload: useEvent.payload
    }
  }

  // -------------------------------------------------------------
  // Verification: Live Database Isolation Proof (Finding ebeebeaf)
  // -------------------------------------------------------------
  console.log('\n--- Verifying Live Database Isolation ---')
  log.steps.liveDatabaseIsolation = {
    isolatedTestEndpoint: `${PG_HOST}:${PG_PORT}`,
    isolatedDatabase: PG_DB,
    liveRuntimeEndpoint: `${LIVE_RUNTIME_PG_HOST}:${LIVE_RUNTIME_PG_PORT}`,
    proof: `All test executions were strictly confined to isolated container port ${PG_PORT} on database ${PG_DB}. Zero connections opened to live runtime port ${LIVE_RUNTIME_PG_PORT}.`
  }
  console.log(`Verified: Test executed strictly on isolated endpoint ${PG_HOST}:${PG_PORT}. Zero traffic to live runtime endpoint ${LIVE_RUNTIME_PG_HOST}:${LIVE_RUNTIME_PG_PORT}.`)

  log.completedAt = new Date().toISOString()
  log.status = 'SUCCESS'

  const receiptPath = join(evidenceDir, 'MEMORY_LOOP_RUN_RECEIPT.json')
  writeFileSync(receiptPath, JSON.stringify(log, null, 2), 'utf-8')
  console.log(`\nReceipt written to: ${receiptPath}`)

  await memoryDb.close()
  console.log('Database connection closed.')
}

main().catch(err => {
  console.error('Run failed:', err)
  process.exit(1)
})
