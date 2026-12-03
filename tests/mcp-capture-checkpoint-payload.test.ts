process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { formatAgentCheckpointBlock, CHECKPOINT_REINJECT_BUDGETS } from '../scripts/lib/format-checkpoint.mjs'
import { createTestMemoryDb } from './support/memory-db.js'

// Task 9360bbad: capture_checkpoint is called immediately BEFORE a compact, and it echoed the
// whole persisted digest back, so the pre-compact checkpoint re-spent the context the caller
// was trying to reclaim. These tests drive the registered MCP handler over HTTP so the
// response shaping is proven where it actually runs, and assert that trimming the response
// changed nothing about what is stored.

const semanticDisabled = {
  enabled: false,
  provider: 'local-hash' as const,
  model: 'test',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'Connection': 'close',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

function toolText(response: { json: any }): string {
  assert.ok(!response.json.result.isError, `tool call failed: ${response.json.result.content[0].text}`)
  return response.json.result.content[0].text
}

interface Harness {
  service: MemoryService
  base: string
  transportId: string
  agentId: string
  workspaceId: string
}

async function withHarness<T>(fn: (h: Harness) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-cp-payload-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  const workspaceId = 'ws-cp-payload'
  try {
    const init = await mcpCall(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' }
    })
    const transportId = init.sessionId as string
    await mcpCall(base, transportId, 2, 'tools/call', {
      name: 'workspace_upsert',
      arguments: { workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] }
    })
    const reg = await mcpCall(base, transportId, 3, 'tools/call', {
      name: 'agent_register',
      arguments: {
        family: 'claude',
        workspaceId,
        roles: ['dev'],
        sessionId: 'runtime-sess-cp-payload',
        tmuxSessionName: 'tns-codorq',
        primaryWindowIndex: 0
      }
    })
    const regPayload = JSON.parse(toolText(reg))
    const agentId = regPayload.kind === 'file-ref'
      ? regPayload.summary.agentId
      : (regPayload.data?.agentId || regPayload.agentId || regPayload.data?.agent?.id || regPayload.agent?.id || regPayload.id)
    assert.ok(agentId, 'agent_register returned an agent id')
    return await fn({ service, base, transportId, agentId, workspaceId })
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

// A realistic pre-compact checkpoint from a long session: dozens of accumulated next steps,
// open questions and touched files, each a full sentence or path.
function oversizedCheckpointArgs(workspaceId: string, agentId: string) {
  return {
    workspaceId,
    trigger: 'pre_compact' as const,
    actorAgentId: agentId,
    activeTaskId: 'task-oversized-checkpoint',
    status: 'in_progress',
    recentChanges: Array.from({ length: 25 }, (_, i) => `Change ${i}: ${'reworked the handler and its regression coverage. '.repeat(4)}`),
    openBlockers: Array.from({ length: 10 }, (_, i) => `Blocker ${i}: ${'waiting on the rebuilt runtime before live validation. '.repeat(3)}`),
    handoffs: Array.from({ length: 10 }, (_, i) => `Handoff ${i}: ${'reviewer needs the branch and the focused gate output. '.repeat(3)}`),
    nextSteps: Array.from({ length: 30 }, (_, i) => `Step ${i}: ${'continue the implementation exactly where it stopped. '.repeat(4)}`),
    touchedFiles: Array.from({ length: 40 }, (_, i) => `src/deeply/nested/module/segment-${i}/implementation-file-${i}.ts`),
    openQuestions: Array.from({ length: 15 }, (_, i) => `Question ${i}: ${'does the guard also cover the recovery path? '.repeat(3)}`)
  }
}

test('capture_checkpoint returns a compact receipt by default and never echoes the persisted digest', async () => {
  await withHarness(async ({ base, transportId, agentId, workspaceId, service }) => {
    const args = oversizedCheckpointArgs(workspaceId, agentId)
    const res = await mcpCall(base, transportId, 4, 'tools/call', {
      name: 'capture_checkpoint',
      arguments: args
    })
    const serialized = toolText(res)
    const payload = JSON.parse(serialized)

    assert.equal(payload.ok, true)
    assert.equal(payload.detail, 'compact')
    assert.equal(payload.digest, undefined, 'compact mode must not echo the stored digest')
    // the resolution contract other agents and the compact directive read stays at top level
    assert.equal(payload.perAgentCheckpoint, 'written', serialized)
    assert.equal(payload.actorAgentId, agentId)

    const receipt = payload.receipt
    assert.equal(receipt.workspaceId, workspaceId)
    assert.equal(receipt.trigger, 'pre_compact')
    assert.equal(receipt.activeTaskId, 'task-oversized-checkpoint')
    assert.equal(receipt.status, 'in_progress')
    assert.equal(receipt.digestWritten, true)
    assert.ok(receipt.updatedAt, 'receipt carries the durable write timestamp')
    assert.deepEqual(receipt.persistedCounts, {
      recentChanges: 25,
      openBlockers: 10,
      handoffs: 10,
      nextSteps: 30,
      touchedFiles: 40,
      openQuestions: 15
    })
    assert.match(receipt.refs.full, /detail:"full"/)
    assert.ok(receipt.refs.agentCheckpoint, 'receipt points at the durable per-agent checkpoint')

    // not one item of the narrative may come back
    assert.doesNotMatch(serialized, /continue the implementation exactly where it stopped/)
    assert.doesNotMatch(serialized, /implementation-file-7\.ts/)
    assert.doesNotMatch(serialized, /does the guard also cover the recovery path/)

    const fullEcho = Buffer.byteLength(JSON.stringify({ ok: true, digest: args }), 'utf-8')
    assert.ok(fullEcho > 10_000, `fixture must be a realistically heavy checkpoint, got ${fullEcho}B`)
    assert.ok(serialized.length < 1_200, `receipt must stay tiny, got ${serialized.length}B`)
    assert.ok(serialized.length * 10 < fullEcho,
      `receipt (${serialized.length}B) must cost an order of magnitude less than the echo (${fullEcho}B)`)

    // durable completeness is untouched: the trim is response-only
    const digest = await service.getLastActivityDigest(workspaceId)
    assert.equal(digest!.recentChanges.length, 25)
    assert.equal(digest!.openBlockers.length, 10)
    assert.equal(digest!.handoffs.length, 10)
    assert.equal(digest!.nextSteps.length, 30)
    assert.equal(digest!.nextSteps[29], args.nextSteps[29])

    const checkpoint = await service.getLatestAgentCheckpoint({ workspaceId, agentId })
    assert.equal(checkpoint!.nextSteps.length, 30)
    assert.equal(checkpoint!.touchedFiles.length, 40)
    assert.equal(checkpoint!.openQuestions.length, 15)
    assert.equal(checkpoint!.activeTaskId, 'task-oversized-checkpoint')
  })
})

test('capture_checkpoint detail:"full" still echoes the stored digest for callers that need it', async () => {
  await withHarness(async ({ base, transportId, agentId, workspaceId }) => {
    const res = await mcpCall(base, transportId, 4, 'tools/call', {
      name: 'capture_checkpoint',
      arguments: { ...oversizedCheckpointArgs(workspaceId, agentId), detail: 'full' }
    })
    const payload = JSON.parse(toolText(res))

    assert.equal(payload.detail, 'full')
    assert.equal(payload.receipt, undefined)
    assert.equal(payload.digest.recentChanges.length, 25)
    assert.equal(payload.digest.nextSteps.length, 30)
    assert.equal(payload.perAgentCheckpoint, 'written')
  })
})

test('the SessionStart re-injection of that same oversized checkpoint stays bounded', async () => {
  await withHarness(async ({ base, transportId, agentId, workspaceId, service }) => {
    await mcpCall(base, transportId, 4, 'tools/call', {
      name: 'capture_checkpoint',
      arguments: oversizedCheckpointArgs(workspaceId, agentId)
    })
    const checkpoint = await service.getLatestAgentCheckpoint({ workspaceId, agentId })
    assert.equal(checkpoint!.nextSteps.length, 30, 'stored checkpoint stays complete')

    const block = formatAgentCheckpointBlock(checkpoint, { workspaceId, agentId }).join('\n')
    const unbounded = [...checkpoint!.nextSteps, ...checkpoint!.openQuestions, ...checkpoint!.touchedFiles].join('\n').length

    assert.ok(block.length < CHECKPOINT_REINJECT_BUDGETS.maxTotalChars + 600,
      `re-injected block must stay bounded, got ${block.length} chars`)
    assert.ok(block.length * 5 < unbounded,
      `bounded block (${block.length}) must cost far less than re-injecting everything (${unbounded})`)
    assert.match(block, /Active task: \[in_progress\] task title unavailable \(id: task-oversized-checkpoint\)/)
    assert.match(block, /\+25 more omitted/)
    assert.match(block, new RegExp(`Full checkpoint: agent-checkpoint-get --workspace ${workspaceId} --agent-id ${agentId}`))
  })
})
