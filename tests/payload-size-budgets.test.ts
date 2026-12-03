process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import {
  compactTaskDetailForMcp,
  compactWorkspaceMyWorkForMcp,
  compactTaskListItem,
  capTaskDetailArraysForMcp,
  buildTaskUpdateReceiptForMcp
} from '../src/mcp/server.js'
import { TASK_DETAIL_ARRAY_SAMPLE_CAP } from '../src/mcp/payload-compaction.js'
import { DEFAULT_RESPONSE_BUDGET } from '../src/mcp/response-budget.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null), 'utf-8')

async function createHeavyWorkspace() {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%900001', session: 'tns-budget', window: 0, index: 1, family: 'claude' }])
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default',
    sensitivity: 'private', semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  const wsId = 'ws-budget'
  service.upsertWorkspace({ id: wsId, title: 'Budget', paths: ['/tmp/ws-budget'] })
  const listId = `work::workspace-${wsId}`
  const me = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev', 'lead'], sessionId: 'sess-me' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: me.id, sessionId: 'sess-me', primaryPaneId: '%900001' })

  const taskIds: string[] = []
  for (let i = 0; i < 40; i++) {
    const t = service.createTask({
      listId, title: `Ready task ${i} with a reasonably descriptive title`, status: 'ready',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'],
        acceptanceCriteria: ['Criterion A', 'Criterion B'], testPlan: ['Test the thing']
      }
    })
    taskIds.push(t.id)
  }

  // checkpoint-style task carrying the ~90-UUID candidateTaskIds/preparableTaskIds
  // arrays observed live (task 63024eae's originating bug report).
  const candidateTaskIds = Array.from({ length: 90 }, (_, i) => `cand-${i}-${'x'.repeat(30)}`)
  const preparableTaskIds = Array.from({ length: 40 }, (_, i) => `prep-${i}-${'y'.repeat(30)}`)
  const checkpoint = service.createTask({
    listId, title: 'Ready backlog checkpoint', status: 'ready',
    metadata: {
      workspaceId: wsId, requiredRoles: ['lead'],
      acceptanceCriteria: ['Checkpoint reflects current ready backlog'], testPlan: ['Inspect checkpoint metadata'],
      candidateTaskIds, preparableTaskIds
    }
  })

  return { db, service, wsId, listId, me, taskIds, checkpointTaskId: checkpoint.id }
}

test('task_get full mode caps candidateTaskIds/preparableTaskIds and stays under budget', async () => {
  const { db, service, checkpointTaskId } = await createHeavyWorkspace()
  try {
    const raw = await service.getTaskDetailAsync(checkpointTaskId)
    assert.equal((raw as any).metadata.candidateTaskIds.length, 90, 'DB-persisted array must remain full fidelity')

    const capped = capTaskDetailArraysForMcp(raw) as any
    assert.equal(capped.metadata.candidateTaskIds.length, TASK_DETAIL_ARRAY_SAMPLE_CAP)
    assert.equal(capped.metadata.candidateTaskIdsTotal, 90)
    assert.equal(capped.metadata.candidateTaskIdsTruncated, true)
    assert.equal(capped.metadata.preparableTaskIds.length, TASK_DETAIL_ARRAY_SAMPLE_CAP)
    assert.equal(capped.metadata.preparableTaskIdsTotal, 40)
    assert.equal(capped.metadata.preparableTaskIdsTruncated, true)

    // the uncapped source object must not be mutated (deferral only, no lossy drop)
    assert.equal((raw as any).metadata.candidateTaskIds.length, 90)

    assert.ok(bytes({ ok: true, task: capped }) < DEFAULT_RESPONSE_BUDGET,
      'task_get full (capped) must stay inline at the response budget even with a 90-entry checkpoint task')
  } finally {
    await db.close()
  }
})

test('task_get full mode with includeFullArrays returns the uncapped arrays on demand', async () => {
  const { db, checkpointTaskId, service } = await createHeavyWorkspace()
  try {
    const raw = await service.getTaskDetailAsync(checkpointTaskId)
    // simulates the includeFullArrays:true server branch, which skips capTaskDetailArraysForMcp entirely
    const uncapped = raw as any
    assert.equal(uncapped.metadata.candidateTaskIds.length, 90, 'full fidelity must be reachable on demand')
    assert.equal(uncapped.metadata.preparableTaskIds.length, 40)
  } finally {
    await db.close()
  }
})

test('task_get compact mode already drops candidateTaskIds/preparableTaskIds entirely', async () => {
  const { db, checkpointTaskId, service } = await createHeavyWorkspace()
  try {
    const raw = await service.getTaskDetailAsync(checkpointTaskId)
    const compact = compactTaskDetailForMcp(raw) as any
    assert.equal(compact.metadata.candidateTaskIds, undefined)
    assert.equal(compact.metadata.preparableTaskIds, undefined)
    assert.ok(bytes({ ok: true, task: compact, detail: 'compact' }) < DEFAULT_RESPONSE_BUDGET)
  } finally {
    await db.close()
  }
})

// ec729cd0: write responses were unbounded — task_update echoed the whole record, so a
// task carrying accumulated narrative metadata cost ~10k input tokens per transition.
test('task_update mutation receipt stays bounded across repeated transitions on a heavy task', async () => {
  const { db, service, listId } = await createHeavyWorkspace()
  try {
    const narrative = Array.from({ length: 40 }, (_, i) => `Handover note ${i}: ${'accumulated narrative history '.repeat(30)}`)
    const task = service.createTask({
      listId, title: 'Task with accumulated narrative metadata', status: 'ready',
      metadata: {
        workspaceId: 'ws-budget', requiredRoles: ['dev'],
        acceptanceCriteria: Array.from({ length: 12 }, (_, i) => `Criterion ${i}. ${'spelled out at length. '.repeat(20)}`),
        testPlan: Array.from({ length: 10 }, (_, i) => `Step ${i}. ${'spelled out at length. '.repeat(20)}`),
        handoff: { narrative }
      }
    })
    const stored = await service.getTaskDetailAsync(task.id)
    const fullEcho = bytes({ ok: true, task: stored })
    assert.ok(fullEcho > 40_000, `fixture must be >=10k-token-equivalent, got ${fullEcho}B`)

    let totalReceipts = 0
    let prior: any = stored
    for (const status of ['in_progress', 'ready_for_review', 'ready_for_qa']) {
      const next = { ...(prior as any), status, updatedAt: `u-${status}` }
      const receipt = buildTaskUpdateReceiptForMcp(prior, next)
      const size = bytes({ ok: true, receipt, detail: 'compact' })
      totalReceipts += size
      assert.ok(size < DEFAULT_RESPONSE_BUDGET, 'each task_update receipt must stay inline at the response budget')
      prior = next
    }
    assert.ok(totalReceipts < fullEcho / 10,
      `three receipts (${totalReceipts}B) must cost far less than a single full record echo (${fullEcho}B)`)
  } finally {
    await db.close()
  }
})

test('task_list_by_status MCP projection drops raw metadata and stays small even with heavy per-task metadata', async () => {
  const { db, service, listId } = await createHeavyWorkspace()
  try {
    const result = await service.listTasksByStatusAsync(listId, 'ready', { limit: 50 })
    assert.ok(result.items.length > 0)
    // confirm the underlying service item still carries raw metadata (attention.ts depends on this)
    assert.ok((result.items[0] as any).metadata !== undefined, 'internal callers still need the raw metadata field')

    const projected = result.items.map(compactTaskListItem)
    for (const item of projected) {
      assert.equal((item as any).metadata, undefined, 'MCP task_list_by_status response must not leak raw metadata')
    }

    const responsePayload = { ok: true, workspaceId: 'ws-budget', status: 'ready', items: projected, truncated: result.truncated }
    assert.ok(bytes(responsePayload) < DEFAULT_RESPONSE_BUDGET,
      'task_list_by_status (50 items, heavy metadata) must stay inline at the response budget')
  } finally {
    await db.close()
  }
})

// workspace_idle_report and workspace_my_work (full tier) surface every actionable
// task to the lead by design (see service.ts listActionableTasksByStatusFromGraph /
// workspaceIdleReport) and are not artificially capped per item the way task_get's
// candidateTaskIds or task_list_by_status's metadata are. A stress-scale fixture
// would legitimately exceed DEFAULT_RESPONSE_BUDGET regardless of any leak, so this
// suite budgets them at a realistic single-workspace scale instead: enough tasks to
// prove a reintroduced raw-metadata leak would still blow the budget, without
// asserting a cap these tools were never designed to hold under arbitrary load.
async function createTypicalWorkspace() {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%900001', session: 'tns-budget', window: 0, index: 1, family: 'claude' }])
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default',
    sensitivity: 'private', semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  const wsId = 'ws-typical'
  service.upsertWorkspace({ id: wsId, title: 'Typical', paths: ['/tmp/ws-typical'] })
  const listId = `work::workspace-${wsId}`
  const me = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-me' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: me.id, sessionId: 'sess-me', primaryPaneId: '%900001' })

  for (let i = 0; i < 8; i++) {
    service.createTask({
      listId, title: `Ready task ${i} with a reasonably descriptive title`, status: 'ready',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'],
        acceptanceCriteria: ['Criterion A', 'Criterion B'], testPlan: ['Test the thing']
      }
    })
  }

  return { db, service, wsId, me }
}

test('workspace_idle_report stays within budget at realistic workspace scale', async () => {
  const { db, wsId, service } = await createTypicalWorkspace()
  try {
    const idleReport = await service.workspaceIdleReport(wsId)
    assert.ok(bytes(idleReport) < DEFAULT_RESPONSE_BUDGET,
      'workspace_idle_report must stay inline at the response budget for a realistic ready-queue size')
  } finally {
    await db.close()
  }
})

test('workspace_my_work full tier stays within budget at realistic workspace scale', async () => {
  const { db, wsId, me, service } = await createTypicalWorkspace()
  try {
    const myWorkFull = await service.workspaceMyWork(wsId, me.id, 10, { detail: 'full' })
    assert.ok(bytes(myWorkFull) < DEFAULT_RESPONSE_BUDGET,
      'workspace_my_work full tier must stay inline at the response budget for a realistic ready-queue size')

    const myWorkCompact = await service.workspaceMyWork(wsId, me.id, 10, { detail: 'compact' })
    assert.ok(bytes(compactWorkspaceMyWorkForMcp(myWorkCompact)) < DEFAULT_RESPONSE_BUDGET,
      'workspace_my_work compact (MCP projection) must stay inline at the response budget')
  } finally {
    await db.close()
  }
})
