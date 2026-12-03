import assert from 'node:assert/strict'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { memoryLoopCandidateDigest } from '../src/core/memory-loop.js'
import { MEMORY_LOOP_GENERATION_PROMPT, memoryLoopGenerationSchema } from '../src/core/memory-loop-generation.js'

// Seeds one reviewed, applied memory-loop item for an observed fresh interactive consumer.
// It writes into the same CODORQ_DIR an isolated `mcp-http` server will load, so the
// consumer session retrieves through the real MCP transport, not this process.
const PG_HOST = process.env.CODORQ_TEST_PG_HOST || '127.0.0.1'
const PG_PORT = Number(process.env.CODORQ_TEST_PG_PORT || '55439')
const PG_USER = process.env.CODORQ_TEST_PG_USER || 'loop_owner'
const PG_PASSWORD = process.env.CODORQ_TEST_PG_PASSWORD || process.env.PGPASSWORD
if (!PG_PASSWORD) throw new Error('CODORQ_TEST_PG_PASSWORD (or PGPASSWORD) is required for the isolated test database.')
const PG_DB = process.env.CODORQ_TEST_PG_DB || 'codorq_memory_loop_7bc5ac1f_ac4'
const LIVE_PG_PORT = Number(process.env.CODORQ_PG_PORT || '5432')
const LIVE_PG_HOST = process.env.CODORQ_PG_HOST || '127.0.0.1'
if (PG_PORT === LIVE_PG_PORT && PG_HOST === LIVE_PG_HOST) throw new Error(`Safety guard: refusing live PostgreSQL endpoint ${PG_HOST}:${PG_PORT}`)
if (!PG_DB.startsWith('codorq_memory_loop_')) throw new Error(`Safety guard: database "${PG_DB}" must carry prefix "codorq_memory_loop_"`)
const PG_CONFIG = { host: PG_HOST, port: PG_PORT, user: PG_USER, password: PG_PASSWORD, database: PG_DB, ssl: false }

const dataDir = process.env.CODORQ_DIR ? resolve(process.env.CODORQ_DIR) : ''
if (!dataDir || dataDir === resolve(homedir(), '.codorq') || dataDir.startsWith(`${resolve(homedir(), '.codorq')}/`)) {
  throw new Error('Safety guard: CODORQ_DIR must name an owned directory outside ~/.codorq')
}
assert.equal(statSync(dataDir).mode & 0o077, 0, 'CODORQ_DIR must be private (0700)')
const workspacePath = process.env.CODORQ_AC4_WORKSPACE_PATH ? resolve(process.env.CODORQ_AC4_WORKSPACE_PATH) : ''
if (!workspacePath) throw new Error('CODORQ_AC4_WORKSPACE_PATH is required (the directory the fresh session starts in)')
const evidenceDir = process.env.CODORQ_EVIDENCE_DIR || process.argv[2]
if (!evidenceDir) throw new Error('Pass the evidence directory as CODORQ_EVIDENCE_DIR or the first argument.')

const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'
const CHAT_MODEL = 'qwen2.5:0.5b'
const WORKSPACE_ID = 'memory-loop-ac4'

async function main() {
  mkdirSync(evidenceDir, { recursive: true })
  mkdirSync(workspacePath, { recursive: true })
  const memoryDir = join(dataDir, 'memory')

  const reset = new pg.Client(PG_CONFIG)
  await reset.connect()
  await reset.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE EXTENSION IF NOT EXISTS vector;')
  await reset.end()

  const memoryDb = new MemoryDb({ dbEngine: 'postgres', dataDir, memoryDir, namespace: 'work', postgres: PG_CONFIG } as any)
  await memoryDb.init()
  const service = new MemoryService(memoryDb, {
    namespace: 'work', dataDir, memoryDir, longTermMemoryPath: join(dataDir, 'MEMORY.md'),
    schedulerDisabled: true, backgroundTimersDisabled: true
  } as any)

  const ws = await service.upsertWorkspaceAsync({ id: WORKSPACE_ID, title: 'Memory loop fresh consumer', paths: [workspacePath], namespace: 'work' })
  const register = (family: string, roles: string[], sessionId: string) =>
    service.registerAgentInstance({ workspaceId: ws.id, family, roles, sessionId, metadata: { nonTerminal: true } } as any)
  const author = await register('codex', ['dev'], 'ac4-seed-author')
  const reviewer = await register('antigravity', ['reviewer'], 'ac4-seed-reviewer')
  const sourceTask = await service.createTaskAsync({
    listId: `work::workspace-${ws.id}`, title: 'Capture and distill the memory-loop decision',
    metadata: { workspaceId: ws.id, assignedAgentId: author.id }
  })
  const common = { workspaceId: ws.id, taskId: sourceTask.id }

  const capture = await service.createMemoryCandidateAsync({
    source: 'operator', workspaceId: ws.id, scope: 'workspace', candidateType: 'decision',
    summary: 'Decision: Codorq 1.0 memory loop retrieval over MCP is lexical; vector and hybrid loop retrieval stay script-injected until a 1.1 configuration seam exists.',
    evidenceRefs: ['codorq-task://7bc5ac1f/lead-ruling-e1d00b55']
  })
  assert.deepEqual(capture.evidenceRefs, ['codorq-task://7bc5ac1f/lead-ruling-e1d00b55'])
  const asAuthor = service.withVerifiedActor(author.id)
  const prepared = await asAuthor.memoryLoopAsync({ ...common, action: 'prepare', sourceCandidateIds: [capture.id], provider: 'ollama', model: CHAT_MODEL }) as any
  const res = await fetch(`${OLLAMA_HOST}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_MODEL, stream: false, format: memoryLoopGenerationSchema,
      messages: [
        { role: 'system', content: `${MEMORY_LOOP_GENERATION_PROMPT} Each proposal summary must be a single concise line without newlines.` },
        { role: 'user', content: `Sources:\n[${capture.id}]: ${capture.summary}` }
      ]
    })
  })
  if (!res.ok) throw new Error(`OLLAMA_CHAT_HTTP_${res.status} ${await res.text()}`)
  const raw = JSON.parse(((await res.json()) as any).message.content)
  const first = Array.isArray(raw?.proposals) ? raw.proposals[0] : undefined
  assert.ok(first && typeof first.summary === 'string' && first.summary.trim(), `real generation returned no proposal: ${JSON.stringify(raw)}`)
  const proposal = { key: 'mcp-loop-retrieval-mode', summary: first.summary.replace(/\s+/g, ' ').trim(), sourceIds: [capture.id] }
  const submitted = await asAuthor.memoryLoopAsync({ ...common, action: 'submit', runId: prepared.runId, snapshotId: prepared.snapshotId, proposals: [proposal] }) as any
  const candidate = await service.getMemoryCandidateAsync(submitted.candidateIds[0])
  assert.ok(candidate)
  const digest = memoryLoopCandidateDigest(candidate)
  await service.withVerifiedActor(reviewer.id).memoryLoopAsync({ ...common, action: 'review', candidateId: candidate.id, expectedDigest: digest, decision: 'accept' })
  const applied = await asAuthor.memoryLoopAsync({ ...common, action: 'apply', candidateId: candidate.id, expectedDigest: digest }) as any

  const consumerTask = await service.createTaskAsync({
    listId: `work::workspace-${ws.id}`, title: 'Fresh consumer: retrieve and use the accepted memory-loop decision',
    status: 'ready',
    metadata: {
      workspaceId: ws.id,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['A new interactive session retrieves the accepted memory-loop item and records its use with feedback.'],
      testPlan: ['memory_loop retrieve (lexical) then use on this task; read back memory_loop_retrieved and memory_loop_used events.']
    }
  })
  assert.equal(consumerTask.status, 'ready', 'consumer task must be claimable')

  const receipt = {
    completedAt: new Date().toISOString(),
    task: '7bc5ac1f-749b-4346-a15c-1457ef4b2a9c',
    environment: { isolatedPostgresEndpoint: `${PG_HOST}:${PG_PORT}`, isolatedDatabase: PG_DB, dataDir, workspacePath, generationModel: CHAT_MODEL },
    workspaceId: ws.id,
    seedAgents: { author: author.id, reviewer: reviewer.id },
    capture: { id: capture.id, evidenceRefs: capture.evidenceRefs },
    generation: { prepared: { runId: prepared.runId, snapshotId: prepared.snapshotId }, raw, proposal },
    acceptedItem: { candidateId: candidate.id, digest, applied },
    consumerTaskId: consumerTask.id,
    status: 'SEEDED'
  }
  writeFileSync(join(evidenceDir, 'AC4_SEED_RECEIPT.json'), JSON.stringify(receipt, null, 2), 'utf-8')
  console.log(JSON.stringify({ workspaceId: ws.id, consumerTaskId: consumerTask.id, candidateId: candidate.id, digest }, null, 2))
  await memoryDb.close()
}

main().catch(error => {
  console.error('Seed failed:', error)
  process.exit(1)
})
