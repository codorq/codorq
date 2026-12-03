process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { compactTaskDetailForMcp, compactWorkspaceMyWorkForMcp } from '../src/mcp/server.js'
import { DEFAULT_RESPONSE_BUDGET, deliverLargePayload } from '../src/mcp/response-budget.js'
import { summarizeWorkspaceMyWorkForMcp } from '../src/mcp/payload-compaction.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null), 'utf-8')
const flag = (n: number) => `${n} B  [${n <= DEFAULT_RESPONSE_BUDGET ? 'inline' : 'file-ref'} @${DEFAULT_RESPONSE_BUDGET}]`

// P1.5 measurement: with the P1.1/P1.2/P1.6 diet in place, how big are the key MCP
// responses on a heavy workspace? Routine quiet check-ins and task reads stay inline;
// a complete bounded event page may need the existing lossless file-ref path.
test('MEASURE payload sizes for P1.5 budget decision', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%900001', session: 'tns-measure', window: 0, index: 1, family: 'claude' }])
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default',
    sensitivity: 'private', semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  const wsId = 'ws-measure'
  service.upsertWorkspace({ id: wsId, title: 'Measure', paths: ['/tmp/ws-measure'] })
  const listId = `work::workspace-${wsId}`

  const me = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev', 'reviewer', 'qa'], sessionId: 'sess-me' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: me.id, sessionId: 'sess-me', primaryPaneId: '%900001' })
  for (let i = 0; i < 15; i++) {
    await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: `sess-${i}` })
  }

  // heavy: 60 tasks (10 assigned to me, some ready), 30 findings, 30 QA results
  const taskIds: string[] = []
  for (let i = 0; i < 60; i++) {
    const t = service.createTask({
      listId, title: `Task number ${i} with a reasonably descriptive title`, status: 'ready',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'],
        assignedAgentId: i < 10 ? me.id : undefined,
        acceptanceCriteria: ['Criterion A for this task', 'Criterion B'], testPlan: ['Test the thing', 'Verify output']
      }
    })
    taskIds.push(t.id)
  }
  for (let i = 0; i < 30; i++) {
    service.createReviewFinding({ workspaceId: wsId, taskId: taskIds[i], authorAgentId: me.id, actorAgent: 'claude', severity: 'medium', category: 'bug', detail: 'A finding detail line explaining the issue at some length', title: `Finding ${i}` })
    service.addQaResult({ workspaceId: wsId, taskId: taskIds[i], agentId: me.id, outcome: i % 2 ? 'pass' : 'fail', executedChecks: ['ran suite', 'checked types'], notes: `QA result ${i} summary with detail` })
  }

  const myWorkFull = await service.workspaceMyWork(wsId, me.id, 10, { detail: 'full' })
  const myWorkCompact = await service.workspaceMyWork(wsId, me.id, 10, { detail: 'compact' })
  assert.ok(myWorkCompact.ok)
  const projected = compactWorkspaceMyWorkForMcp(myWorkCompact) as any
  const quiet = await service.workspaceMyWork(wsId, me.id, 10, { cursor: myWorkCompact.nextCursor })
  assert.ok(quiet.ok)
  const quietProjected = compactWorkspaceMyWorkForMcp(quiet) as any

  // a bookkeeping-heavy task (simulate the scheduler churn seen live)
  const churn = { at: '2026-07-11', outcome: 'held', notes: 'x'.repeat(400), reasonCode: 'lead_lane_decomposition_required' }
  service.updateTask({ id: taskIds[0], actorAgentId: me.id, metadata: {
    ...(service.getTaskDetail(taskIds[0]) as any)?.metadata,
    dispatchDecision: churn, backlogDecision: churn, assignedClaim: churn, assignedNotClaimed: churn,
    routing: churn, execution: churn, leadDecompositionAction: churn
  } } as any)
  const taskFull = await service.getTaskDetailAsync(taskIds[0])
  const taskCompact = compactTaskDetailForMcp(taskFull)

  console.log('\n===== P1.5 PAYLOAD SIZE MEASUREMENT (heavy ws: 60 tasks / 30 findings / 30 QA / 16 agents) =====')
  console.log('workspace_my_work full     :', flag(bytes(myWorkFull)))
  console.log('workspace_my_work compact (svc)  :', flag(bytes(myWorkCompact)))
  console.log('workspace_my_work compact (MCP)  :', flag(bytes(projected)))
  console.log('workspace_my_work quiet (MCP)    :', flag(bytes(quietProjected)))
  console.log('workspace event page contribution:', bytes(projected.changesSinceLastCheck), 'B /', projected.changesSinceLastCheck.length, 'events')
  console.log('task_get full (churn task) :', flag(bytes({ ok: true, task: taskFull })))
  console.log('task_get compact (same)    :', flag(bytes({ ok: true, task: taskCompact })))
  console.log('--- remaining tools (raw service output; MCP projection may shrink further) ---')
  const bootstrapLite = await service.workspaceBootstrap(wsId, me.id, { lite: true })
  const bootstrapFull = await service.workspaceBootstrap(wsId, me.id)
  const graphSummary = await service.getTaskGraphPortfolioSummaryAsync(listId, { workspaceId: wsId })
  const graphFull = await service.getTaskGraphAsync(listId)
  const idleReport = await service.workspaceIdleReport(wsId)
  const findingsRaw = await service.listReviewFindingsAsync(wsId, { scope: 'raw' })
  const qaAll = await service.listQaResultsAsync(wsId, { limit: 100 })
  console.log('workspace_bootstrap lite   :', flag(bytes(bootstrapLite)))
  console.log('workspace_bootstrap full   :', flag(bytes(bootstrapFull)))
  console.log('task_graph summary         :', flag(bytes(graphSummary)))
  console.log('task_graph full            :', flag(bytes(graphFull)))
  console.log('workspace_idle_report      :', flag(bytes(idleReport)))
  console.log('review_finding_list (raw)  :', flag(bytes(findingsRaw)))
  console.log('qa_result_list (limit 100) :', flag(bytes(qaAll)))
  console.log('================================================================================\n')

  // Complete heavy pages must preserve every event and their cursor, rather than meet an
  // inline target by dropping the tail. Quiet reads keep the useful ordinary budget guard.
  assert.equal(myWorkCompact.changesSinceLastCheck?.length, 100)
  assert.deepEqual(projected.changesSinceLastCheck.map((event: any) => event.sequence),
    (myWorkCompact.changesSinceLastCheck ?? []).map((event) => event.sequence))
  assert.equal(projected.nextCursor, myWorkCompact.nextCursor)
  assert.ok(bytes(projected) > DEFAULT_RESPONSE_BUDGET, 'the heavy complete page exercises overflow')
  const queueProjection = { ...projected }
  delete queueProjection.changesSinceLastCheck
  assert.ok(bytes(queueProjection) < DEFAULT_RESPONSE_BUDGET, 'queue projection alone does not require overflow')
  const cacheDir = mkdtempSync(join(tmpdir(), 'payload-measurement-'))
  try {
    const heavy = deliverLargePayload(summarizeWorkspaceMyWorkForMcp(myWorkCompact), projected, {
      toolName: 'workspace_my_work', cacheDir, budget: DEFAULT_RESPONSE_BUDGET
    })
    assert.equal(heavy.kind, 'file-ref', 'large complete pages use the existing delivery budget')
    if (heavy.kind === 'file-ref') {
      const recovered = JSON.parse(readFileSync(heavy.cachedPath, 'utf8'))
      assert.deepEqual(recovered, projected, 'cached payload is complete, not only its summary')
      assert.equal(recovered.changesSinceLastCheck.length, 100)
      assert.equal(recovered.nextCursor, myWorkCompact.nextCursor)
    }
    assert.equal(quiet.noChange, true)
    assert.equal(quiet.changesSinceLastCheck?.length, 0)
    assert.ok(bytes(quietProjected) < DEFAULT_RESPONSE_BUDGET, 'ordinary quiet check-in remains inline')
    const small = deliverLargePayload(summarizeWorkspaceMyWorkForMcp(quiet), quietProjected, {
      toolName: 'workspace_my_work', cacheDir, budget: DEFAULT_RESPONSE_BUDGET
    })
    assert.equal(small.kind, 'inline')
    if (small.kind === 'inline') assert.deepEqual(small.data, quietProjected)
  } finally { rmSync(cacheDir, { recursive: true, force: true }) }
  assert.ok(bytes({ ok: true, task: taskCompact }) < DEFAULT_RESPONSE_BUDGET,
    'task_get compact must stay inline at the response budget')
  assert.ok(bytes({ ok: true, task: taskFull }) < DEFAULT_RESPONSE_BUDGET,
    'task_get full (even bookkeeping-heavy) must stay inline at the response budget')

  await db.close()
})
