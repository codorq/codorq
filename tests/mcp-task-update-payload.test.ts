process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { TaskUpdateConflictError } from '../src/core/task-update-conflict.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

// A task whose metadata has accumulated narrative history — the live ec729cd0 shape
// where three task_update transitions cost roughly 30k input tokens.
function narrativeMetadata(workspaceId: string, assignedAgentId: string): Record<string, unknown> {
  return {
    workspaceId,
    requiredRoles: ['dev'],
    assignedAgentId,
    acceptanceCriteria: Array.from({ length: 12 }, (_, i) => `Acceptance criterion ${i}. ${'spelled out at length. '.repeat(20)}`),
    testPlan: Array.from({ length: 10 }, (_, i) => `Test plan step ${i}. ${'spelled out at length. '.repeat(20)}`),
    // Bulk narrative must live under a CONTRACT key: the bounded task-metadata
    // contract archives unknown keys off the row (documented design, task 53b6d905),
    // so an out-of-contract fixture key cannot come back from any read - which is
    // what this suite accidentally asserted before (task 73315d0c).
    handoff: {
      narrative: Array.from({ length: 40 }, (_, i) => `Handover note ${i}: ${'accumulated narrative history '.repeat(30)}`)
    }
  }
}

interface Harness {
  call: (name: string, args: Record<string, unknown>, expectError?: boolean) => Promise<any>
  service: MemoryService
  workspaceId: string
  listId: string
  agentId: string
}

async function withRuntime<T>(fn: (h: Harness) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default',
    sensitivity: 'private', semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? defaultTmuxRunner(args)
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-task-update-payload-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`

  const init = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } }
    })
  })
  const sessionId = init.headers.get('mcp-session-id')
  assert.ok(sessionId, 'initialize must return an mcp-session-id')
  await init.text()

  let nextId = 2
  const call = async (name: string, args: Record<string, unknown>, expectError = false) => {
    const response = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } })
    })
    const text = await response.text()
    const line = text.split('\n').find((entry) => entry.startsWith('data: '))
    const body = JSON.parse(line ? line.slice('data: '.length) : text)
    assert.equal(body.error, undefined, JSON.stringify(body.error))
    const payload = body.result.content[0].text
    assert.equal(Boolean(body.result.isError), expectError, `${name}: ${payload}`)
    return JSON.parse(payload)
  }

  const workspaceId = 'ws-task-update-payload'
  service.upsertWorkspace({ id: workspaceId, title: 'Payload', paths: [join(tmpdir(), workspaceId)] })
  const agent = await service.registerAgentInstance({
    workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev'
  })
  provider.declare({ id: '%900001', session: 'tns-task-update-payload', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId, agentId: agent.id, sessionId: 'sess-dev', primaryPaneId: '%900001'
  })

  try {
    return await fn({ call, service, workspaceId, listId: `work::workspace-${workspaceId}`, agentId: agent.id })
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('task_update exposes a structured stale-snapshot conflict instead of a success receipt', async () => {
  await withRuntime(async ({ call, service, listId }) => {
    const task = service.createTask({ listId, title: 'Conflict response', status: 'draft' })
    const original = MemoryService.prototype.updateTaskAsync
    MemoryService.prototype.updateTaskAsync = async () => { throw new TaskUpdateConflictError(task.id) }
    try {
      const response = await call('task_update', { taskId: task.id, title: 'Rejected title' }, true)
      assert.equal(response.ok, false)
      assert.equal(response.error.code, 'TASK_UPDATE_CONFLICT')
      assert.equal(response.error.taskId, task.id)
      assert.match(response.error.message, /reload the task and reconcile/)
      assert.equal(response.receipt, undefined)
      assert.equal(service.getTaskDetail(task.id)?.title, task.title)
    } finally {
      MemoryService.prototype.updateTaskAsync = original
    }
  })
})

// AC1 + AC2: compact receipt is the default response shape.
test('task_update returns a compact mutation receipt by default', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Narrative task', status: 'ready', metadata: narrativeMetadata(workspaceId, agentId)
    })

    const response = await call('task_update', { taskId: task.id, status: 'in_progress', actorAgentId: agentId })

    assert.equal(response.ok, true)
    assert.equal(response.detail, 'compact')
    assert.equal(response.task, undefined, 'default task_update must not echo the full task record')
    assert.equal(response.receipt.taskId, task.id)
    assert.equal(response.receipt.status, 'in_progress')
    assert.equal(response.receipt.previousStatus, 'ready')
    assert.ok(Array.isArray(response.receipt.changed))
    assert.ok(response.receipt.changed.includes('status'))
    assert.ok(response.receipt.updatedAt, 'receipt carries the resulting update timestamp')
    assert.equal(response.receipt.refs.task, 'task_get')

    const serialized = JSON.stringify(response)
    assert.ok(!serialized.includes('accumulated narrative history'), 'receipt must not echo narrative metadata')
    assert.ok(!serialized.includes('Acceptance criterion'), 'receipt must not echo acceptanceCriteria')
    assert.ok(!serialized.includes('Test plan step'), 'receipt must not echo testPlan')
  })
})

// AC3: opt-in full fidelity for callers that genuinely need the record.
test('task_update detail:"full" still returns the whole updated task record', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Narrative task', status: 'ready', metadata: narrativeMetadata(workspaceId, agentId)
    })

    const response = await call('task_update', {
      taskId: task.id, status: 'in_progress', actorAgentId: agentId, detail: 'full'
    })

    assert.equal(response.ok, true)
    assert.equal(response.receipt, undefined)
    assert.equal(response.task.id, task.id)
    assert.equal(response.task.status, 'in_progress')
    assert.equal(response.task.metadata.handoff.narrative.length, 40, 'full opt-in keeps durable fidelity')
    assert.equal(response.task.metadata.acceptanceCriteria.length, 12)
  })
})

test('task_update warns and preserves unsupported metadata in task history', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Archived metadata warning', status: 'ready', metadata: narrativeMetadata(workspaceId, agentId)
    })

    const response = await call('task_update', {
      taskId: task.id,
      actorAgentId: agentId,
      metadata: { transientReassignmentNote: 'must not be stored on the bounded task row' }
    })

    assert.ok(response.receipt.warnings.some((warning: string) =>
      warning.includes('metadata.transientReassignmentNote') && warning.includes('archived')
    ))
    const stored = await service.getTaskDetailAsync(task.id) as any
    assert.equal(stored.metadata.transientReassignmentNote, undefined)
    assert.ok(stored.metadata.historyRef.archivedKeys.includes('transientReassignmentNote'))

    const history = await call('task_get', { taskId: task.id, includeHistory: true })
    assert.equal(history.metadataHistory[0].fields.transientReassignmentNote, 'must not be stored on the bounded task row')
  })
})

test('metadata-only task_update preserves the active status and assignment', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Active task', status: 'ready', metadata: {
        workspaceId, requiredRoles: ['dev'], assignedAgentId: agentId,
        acceptanceCriteria: ['keep the claim'], testPlan: ['run the regression']
      }
    })
    await call('task_update', { taskId: task.id, status: 'in_progress', actorAgentId: agentId })

    const before = await service.getTaskDetailAsync(task.id) as any
    const response = await call('task_update', {
      taskId: task.id,
      actorAgentId: agentId,
      metadata: { implementationNotes: 'still working' }
    })
    const after = await service.getTaskDetailAsync(task.id) as any

    assert.equal(after.status, before.status)
    assert.equal(after.metadata.assignedAgentId, before.metadata.assignedAgentId)
    assert.equal(after.metadata.implementationNotes, 'still working')
    assert.ok(response.receipt.changed.includes('metadata.implementationNotes'))
    assert.ok(!response.receipt.changed.includes('status'))
  })
})

test('task_update preserves external_key and reports an explicit top-level assignment', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Externally tracked task', status: 'ready', metadata: {
        workspaceId, requiredRoles: ['dev'],
        acceptanceCriteria: ['keep the reference'], testPlan: ['run the regression']
      }
    })

    const assigned = await call('task_update', {
      taskId: task.id,
      actorAgentId: agentId,
      assignedAgentId: agentId,
      external_key: 'EXT-123'
    })
    assert.equal(assigned.receipt.assignedAgentId, agentId)
    assert.ok(assigned.receipt.changed.includes('metadata.assignedAgentId'))
    assert.ok(assigned.receipt.changed.includes('metadata.external_key'))

    const later = await call('task_update', {
      taskId: task.id,
      actorAgentId: agentId,
      metadata: { implementationNotes: 'updated after external sync' }
    })
    assert.equal(later.ok, true)

    const stored = await service.getTaskDetailAsync(task.id) as any
    assert.equal(stored.metadata.external_key, 'EXT-123')
    assert.equal(stored.metadata.assignedAgentId, agentId)
  })
})

test('task_get defaults to compact semantic detail and requires an explicit full opt-in', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Narrative task', status: 'ready', metadata: narrativeMetadata(workspaceId, agentId)
    })

    const compact = await call('task_get', { taskId: task.id })
    assert.equal(compact.ok, true)
    assert.equal(compact.detail, 'compact')
    assert.equal(compact.task.id, task.id)
    assert.equal(compact.task.metadata.assignedAgentId, agentId)
    assert.equal(compact.task.metadata.dispatchDecision, undefined)

    const full = await call('task_get', { taskId: task.id, detail: 'full' })
    assert.equal(full.ok, true)
    assert.equal(full.detail, 'full')
    assert.equal(full.task.id, task.id)
    assert.equal(full.task.metadata.handoff.narrative.length, 40)
  })
})

// AC4: repeated transitions on a >=10k-token-equivalent record stay bounded.
test('repeated task_update transitions on a heavy task stay bounded and far below the full echo', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Narrative task', status: 'ready', metadata: narrativeMetadata(workspaceId, agentId)
    })

    const stored = await service.getTaskDetailAsync(task.id)
    const recordBytes = Buffer.byteLength(JSON.stringify({ ok: true, task: stored }), 'utf-8')
    // ~4 chars per token: assert the fixture really is at the >=10k-token scale the bug reported.
    assert.ok(recordBytes > 40_000, `fixture must be >=10k-token-equivalent, got ${recordBytes}B`)

    // the exact live shape from the bug report: three consecutive task_update calls
    const updates: Record<string, unknown>[] = [
      { status: 'in_progress' },
      { metadata: { progressNote: 'implementation underway' } },
      { status: 'ready_for_review' }
    ]
    let totalReceiptBytes = 0
    for (const update of updates) {
      const response = await call('task_update', { taskId: task.id, actorAgentId: agentId, ...update })
      assert.equal(response.ok, true)
      const size = Buffer.byteLength(JSON.stringify(response), 'utf-8')
      totalReceiptBytes += size
      assert.ok(size < 2_000, `each receipt must stay small, got ${size}B for ${JSON.stringify(update)}`)
    }

    assert.ok(totalReceiptBytes < recordBytes / 10,
      `three receipts (${totalReceiptBytes}B) must cost far less than one full record echo (${recordBytes}B)`)

    // durable fidelity is untouched by the response diet
    const after = await service.getTaskDetailAsync(task.id) as any
    assert.equal(after.metadata.handoff.narrative.length, 40)
    assert.equal(after.metadata.acceptanceCriteria.length, 12)
  })
})

test('task_update does not warn about an archived key that this write applied to the row', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    // A task that archived external_key before the key joined the contract.
    const task = service.createTask({
      listId, title: 'Previously archived contract key', status: 'ready', metadata: {
        ...narrativeMetadata(workspaceId, agentId),
        historyRef: { lastArchivedAt: '2026-09-01T00:00:00.000Z', archivedEvents: 1, archivedKeys: ['external_key'] }
      }
    })

    const response = await call('task_update', { taskId: task.id, actorAgentId: agentId, external_key: 'EXT-9' })

    assert.equal((response.receipt.warnings ?? []).some((warning: string) => warning.includes('metadata.external_key')), false)
    const stored = await service.getTaskDetailAsync(task.id) as any
    assert.equal(stored.metadata.external_key, 'EXT-9')
  })
})
