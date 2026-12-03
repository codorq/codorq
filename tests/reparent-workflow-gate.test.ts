process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import type { TaskRecord } from '../src/core/task-record-types.js'
import { writeWorkflowState } from '../src/shared-workflow-state.js'
import { upsertSummaryWorkflowStateAsync, type SummaryWorkflowDeps } from '../src/core/summary-workflow.js'
import { startSummaryWorkflowFromMcp, approveSummaryWorkflowFromMcp, releaseSummaryWorkflowFromMcp } from '../src/mcp/server.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'

const WS = 'ws-reparent-private'
const released = { workflow: 'delivery', phase: 'execution', planStatus: 'approved', executionReady: true }

async function fixture(ctx: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-398-reparent-'))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let service: MemoryService | undefined
  ctx.after(async () => {
    try { await service?.close() } finally {
      try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
  const events: unknown[] = []
  const config = buildTestMemoryConfig({ dataDir: root, memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  db = await createTestMemoryDb(config)
  service = new MemoryService(db, { ...config, dataDir: root, namespace: 'work', schedulerDisabled: true, backgroundTimersDisabled: true,
    eventLogger: { log: event => { events.push(structuredClone(event)) } },
    hostMachineIdReader: () => 'private-reparent-host', processLister: () => [], processStartTimeReader: () => null,
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) })
  service.upsertWorkspace({ id: WS, title: WS, paths: [root] })
  const ids = { dev: 'private-dev', reviewer: 'private-reviewer', qa: 'private-qa', lead: 'private-lead' }
  const now = new Date().toISOString()
  // Narrow in-memory identity seed only; task creation and every execution-stage transition below use supported APIs.
  for (const role of ['dev', 'reviewer', 'qa', 'lead'] as const) {
    db.raw().prepare(`INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, status, registered_at, updated_at)
      VALUES (?, ?, 'codex', ?, ?, 'active', ?, ?)`).run(ids[role], WS, ids[role], JSON.stringify([role]), now, now)
  }
  db.raw().prepare("UPDATE workspaces SET lead_agent_id = ?, lead_state = 'locked' WHERE id = ?").run(ids.lead, WS)
  const create = (id: string, metadata: Record<string, unknown> = {}, status: 'draft' | 'ready' = 'draft') => service!.createTask({
    id, listId: `work::workspace-${WS}`, title: id, status, actorAgentId: ids.lead,
    metadata: { workspaceId: WS, requiredRoles: ['dev'], completionPolicy: 'non_git', acceptanceCriteria: ['bounded fixture'], testPlan: ['source regression'], ...metadata }
  })
  // Preserve the real synchronous reader without widening the production API.
  const taskReader = service as unknown as { getTaskById(taskId: string): TaskRecord | null }
  const read = (id: string) => taskReader.getTaskById(id)!
  const seedMetadata = (id: string, patch: Record<string, unknown>) => db!.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...read(id).metadata, ...patch }), id)
  const rootTask = () => create('root-summary', { ...released, isSummaryTask: true, summaryTask: true })
  const ownedQa = () => {
    create('qa-leaf', { ...released, evidence: { reportPath: join(root, 'source-report.md') } }, 'ready')
    service!.updateTask({ id: 'qa-leaf', status: 'in_progress', actorAgentId: ids.dev })
    service!.updateTask({ id: 'qa-leaf', status: 'ready_for_review', actorAgentId: ids.dev })
    service!.updateTask({ id: 'qa-leaf', status: 'review_in_progress', actorAgentId: ids.reviewer })
    service!.updateTask({ id: 'qa-leaf', status: 'ready_for_qa', actorAgentId: ids.reviewer })
    service!.updateTask({ id: 'qa-leaf', status: 'qa_in_progress', actorAgentId: ids.qa })
    service!.updateTask({ id: 'qa-leaf', releaseExecution: 'hold', actorAgentId: ids.qa })
    assert.equal(read('qa-leaf').status, 'qa_in_progress')
    assert.equal(read('qa-leaf').metadata?.assignedAgentId, ids.qa)
    return read('qa-leaf')
  }
  return { db, service, root, ids, events, create, read, seedMetadata, rootTask, ownedQa }
}

test('standalone planning state is persisted and read consistently', async ctx => {
  const f = await fixture(ctx)
  f.create('standalone', { workflow: 'delivery', phase: 'planning', executionReady: false })
  const task = f.read('standalone')
  assert.equal(task.workflow?.summaryTaskId, task.id)
  assert.equal(task.workflow?.executionReady, false)
  assert.ok(f.db.raw().prepare('SELECT summary_task_id FROM summary_task_workflows WHERE summary_task_id = ?').get(task.id))
  assert.deepEqual(await f.service.getSummaryWorkflowStateAsync(task.id, task.metadata), task.workflow)
})

test('supported reparenting prunes only the obsolete standalone row and inherits its approved root', async ctx => {
  const f = await fixture(ctx)
  const root = f.rootTask()
  f.create('reparented', { workflow: 'delivery', phase: 'planning', executionReady: false })
  f.service.updateTask({ id: 'reparented', actorAgentId: f.ids.lead, metadata: { parentTaskId: root.id, summaryTaskId: root.id } })
  const task = f.read('reparented')
  assert.equal(task.workflow?.summaryTaskId, root.id)
  assert.equal(task.workflow?.executionReady, true)
  assert.deepEqual(f.service.getSummaryWorkflowState(task.id, task.metadata), task.workflow)
  assert.deepEqual((await f.service.getTaskByIdAsync(task.id))?.workflow, task.workflow)
  assert.equal(f.db.raw().prepare('SELECT summary_task_id FROM summary_task_workflows WHERE summary_task_id = ?').get(task.id), undefined)
  assert.ok(f.db.raw().prepare('SELECT summary_task_id FROM summary_task_workflows WHERE summary_task_id = ?').get(root.id))
})

for (const explicitSummary of [true, false]) {
  test(`nested leaf resolves the approved root through an intermediate parent, explicit summary ${explicitSummary}`, async ctx => {
    const f = await fixture(ctx)
    const root = f.rootTask()
    const middle = f.create('middle', { parentTaskId: root.id })
    f.create('nested', { parentTaskId: middle.id, ...(explicitSummary ? { summaryTaskId: root.id } : {}), workflow: 'delivery', phase: 'planning', executionReady: false })
    const task = f.read('nested')
    assert.equal(task.workflow?.summaryTaskId, root.id)
    assert.equal(task.workflow?.executionReady, true)
    assert.deepEqual(f.service.getSummaryWorkflowState(task.id, task.metadata), task.workflow)
    assert.deepEqual(await f.service.getSummaryWorkflowStateAsync(task.id, task.metadata), task.workflow)
    assert.deepEqual((await f.service.getTaskByIdAsync(task.id))?.workflow, task.workflow)
  })
}

for (const corruption of ['missing-parent', 'foreign-workspace', 'cycle', 'unrelated-summary', 'foreign-namespace'] as const) {
  test(`invalid stored ${corruption} ancestry cannot borrow an approved or stale standalone workflow`, async ctx => {
    const f = await fixture(ctx)
    const root = f.rootTask()
    f.create('bad-leaf', { workflow: 'delivery', phase: 'planning', executionReady: false })
    f.create('unrelated', released)
    // Deliberately corrupt owned fixture metadata, not an unsupported public create/transition.
    f.seedMetadata('bad-leaf', { parentTaskId: root.id, summaryTaskId: root.id })
    if (corruption === 'missing-parent') f.seedMetadata('bad-leaf', { parentTaskId: 'missing' })
    if (corruption === 'foreign-workspace') f.seedMetadata(root.id, { workspaceId: 'foreign-workspace' })
    if (corruption === 'foreign-namespace') f.seedMetadata(root.id, { namespace: 'foreign-namespace' })
    if (corruption === 'cycle') f.seedMetadata(root.id, { parentTaskId: 'bad-leaf' })
    if (corruption === 'unrelated-summary') f.seedMetadata('bad-leaf', { summaryTaskId: 'unrelated' })
    const task = f.read('bad-leaf')
    assert.equal(task.workflow, undefined)
    assert.equal(f.service.getSummaryWorkflowState(task.id, task.metadata), null)
    assert.equal(await f.service.getSummaryWorkflowStateAsync(task.id, task.metadata), null)
    assert.equal((await f.service.getTaskByIdAsync(task.id))?.workflow, undefined)
  })
}

for (const api of ['sync', 'async'] as const) {
  for (const command of ['start', 'approve', 'release'] as const) {
    test(`${api} lead admits the complete supported ${command} workflow metadata shape without taking the QA claim`, async ctx => {
      const f = await fixture(ctx)
      const before = f.ownedQa()
      // Exact server.ts command shape: full current task metadata plus command governance fields, then writeWorkflowState.
      const state = command === 'approve'
        ? { workflow: 'delivery' as const, phase: 'planning' as const, planStatus: 'approved' as const, executionReady: false }
        : { workflow: 'delivery' as const, phase: 'execution' as const, planStatus: 'approved' as const, executionReady: true }
      const commandFields = command === 'start' ? { workspaceId: WS, summaryTask: true, isSummaryTask: true }
        : command === 'approve' ? { workspaceId: WS, approvedAt: new Date().toISOString(), approvedBy: f.ids.lead }
        : { workspaceId: WS, releasedAt: new Date().toISOString(), releasedBy: f.ids.lead }
      const metadata = writeWorkflowState({ ...before.metadata, ...commandFields }, state)
      assert.ok(metadata.routing && metadata.execution && metadata.assignedAgentId && metadata.namespace)
      const input = { id: before.id, actorAgentId: f.ids.lead, metadata }
      if (api === 'sync') f.service.updateTask(input)
      else await f.service.updateTaskAsync(input)
      const after = f.read(before.id)
      assert.equal(after.status, 'qa_in_progress')
      assert.equal(after.metadata?.assignedAgentId, f.ids.qa)
      assert.equal(after.releaseExecution, 'hold')
      assert.deepEqual(after.metadata?.routing, before.metadata?.routing)
      assert.deepEqual(after.metadata?.evidence, before.metadata?.evidence)
      assert.deepEqual(after.metadata?.execution, before.metadata?.execution)
      assert.equal(after.metadata?.lastImplementerAgentId, before.metadata?.lastImplementerAgentId)
      assert.equal(after.metadata?.lastReviewerAgentId, before.metadata?.lastReviewerAgentId)
      assert.equal(after.workflow?.executionReady, state.executionReady)
    })
  }
}

test('lead can reparent a normally QA-owned task without changing its owner, evidence or hold', async ctx => {
  const f = await fixture(ctx)
  const root = f.rootTask()
  const before = f.ownedQa()
  f.service.updateTask({ id: before.id, actorAgentId: f.ids.lead, metadata: { parentTaskId: root.id, summaryTaskId: root.id, completionPolicy: 'non_git' } })
  const after = f.read(before.id)
  assert.equal(after.workflow?.summaryTaskId, root.id)
  assert.equal(after.status, 'qa_in_progress')
  assert.equal(after.metadata?.assignedAgentId, f.ids.qa)
  assert.equal(after.releaseExecution, 'hold')
  assert.deepEqual(after.metadata?.evidence, before.metadata?.evidence)
})

for (const tamper of ['non-lead', 'title', 'assignment', 'routing', 'evidence', 'execution', 'workspace'] as const) {
  test(`workflow governance cannot authorize ${tamper} changes to another agent's QA claim`, async ctx => {
    const f = await fixture(ctx)
    const before = f.ownedQa()
    const metadata = writeWorkflowState({ ...before.metadata }, { ...released, workflow: 'delivery', phase: 'execution', planStatus: 'approved' })
    if (tamper === 'routing') metadata.routing = { ...(metadata.routing as object), assignedAgentId: f.ids.lead }
    if (tamper === 'evidence') metadata.evidence = { reportPath: 'foreign-report.md' }
    if (tamper === 'execution') metadata.execution = { unexpected: true }
    if (tamper === 'workspace') metadata.workspaceId = 'foreign-workspace'
    assert.throws(() => f.service.updateTask({ id: before.id, actorAgentId: tamper === 'non-lead' ? f.ids.dev : f.ids.lead, metadata,
      ...(tamper === 'title' ? { title: 'changed' } : {}), ...(tamper === 'assignment' ? { assignedAgentId: f.ids.lead } : {}) }), /claim rejected|active QA|workspace|assigned/i)
    const after = f.read(before.id)
    assert.equal(after.status, before.status)
    assert.equal(after.metadata?.assignedAgentId, f.ids.qa)
    assert.equal(after.releaseExecution, 'hold')
    assert.deepEqual(after.metadata?.routing, before.metadata?.routing)
    assert.deepEqual(after.metadata?.evidence, before.metadata?.evidence)
  })
}

// These invoke the actual command implementations, including update + upsert and
// release-child handling. MCP transport/authentication remains a separate surface.
const workflowCommands = {
  start: startSummaryWorkflowFromMcp,
  approve: approveSummaryWorkflowFromMcp,
  release: releaseSummaryWorkflowFromMcp
}

for (const rootReady of [false, true]) {
  for (const command of ['start', 'approve', 'release'] as const) {
    test(`full ${command} refuses a parented QA task before writes, root gate ${rootReady}`, async ctx => {
      const f = await fixture(ctx)
      const root = f.create('command-root', { ...released, executionReady: rootReady, phase: rootReady ? 'execution' : 'planning' })
      const child = f.ownedQa()
      f.service.upsertSummaryWorkflowState({ summaryTaskId: child.id, workspaceId: WS,
        state: { ...released, workflow: 'delivery', phase: 'execution', planStatus: 'approved', livingBrief: 'Authored child brief' },
        metadata: { source: 'mcp', actorAgentId: f.ids.lead } })
      const authored = f.db.raw().prepare('SELECT * FROM summary_task_workflows WHERE summary_task_id = ?').get(child.id)
      f.service.updateTask({ id: child.id, actorAgentId: f.ids.lead, metadata: { parentTaskId: root.id, summaryTaskId: root.id } })
      assert.deepEqual(f.db.raw().prepare('SELECT * FROM summary_task_workflows WHERE summary_task_id = ?').get(child.id), authored)
      const snapshot = () => ({
        tasks: f.db.raw().prepare('SELECT * FROM tasks ORDER BY id').all(),
        workflows: f.db.raw().prepare('SELECT * FROM summary_task_workflows ORDER BY summary_task_id').all(),
        changes: f.db.raw().prepare('SELECT total_changes() AS changes').get(),
        events: structuredClone(f.events)
      })
      const before = snapshot()
      const input = { summaryTaskId: child.id, actorAgentId: f.ids.lead,
        executionReady: !rootReady, livingBrief: 'Must not overwrite' }
      await assert.rejects(workflowCommands[command](f.service, input), /inherits its workflow; address the root summary task explicitly/)
      assert.deepEqual(snapshot(), before)
      const after = f.read(child.id)
      assert.equal(after.workflow?.summaryTaskId, root.id)
      assert.equal(after.workflow?.executionReady, rootReady)
      assert.equal(after.metadata?.assignedAgentId, f.ids.qa)
      assert.equal(after.releaseExecution, 'hold')
      assert.deepEqual(after.metadata?.evidence, child.metadata?.evidence)
      assert.equal(f.service.getSummaryTaskBrief(child.id)?.livingBrief, 'Authored child brief')
    })
  }
}

test('full standalone commands return their own stored gate through approve and release in both directions', async ctx => {
  const f = await fixture(ctx)
  const before = f.ownedQa()
  const input = { summaryTaskId: before.id, actorAgentId: f.ids.lead }
  const started = await startSummaryWorkflowFromMcp(f.service, { ...input, workflow: 'delivery', phase: 'planning',
    planStatus: 'approved', executionReady: false, livingBrief: 'Standalone authored brief' })
  const verify = async (record: typeof started, ready: boolean) => {
    assert.equal(record.summaryTaskId, before.id)
    assert.equal(record.executionReady, ready)
    assert.deepEqual(await f.service.getSummaryWorkflowStateAsync(before.id), record)
    assert.equal(f.read(before.id).workflow?.executionReady, ready)
    const row = f.db.raw().prepare('SELECT execution_ready, living_brief, metadata_json FROM summary_task_workflows WHERE summary_task_id = ?').get(before.id) as
      { execution_ready: number; living_brief: string; metadata_json: string }
    assert.equal(row.execution_ready, ready ? 1 : 0)
    assert.equal(row.living_brief, 'Standalone authored brief')
    assert.equal(JSON.parse(row.metadata_json).source, 'mcp')
    const after = f.read(before.id)
    assert.equal(after.metadata?.assignedAgentId, f.ids.qa)
    assert.equal(after.releaseExecution, 'hold')
    assert.deepEqual(after.metadata?.evidence, before.metadata?.evidence)
  }
  await verify(started, false)
  await verify(await approveSummaryWorkflowFromMcp(f.service, input), false)
  const releasedRecord = await releaseSummaryWorkflowFromMcp(f.service, input)
  assert.deepEqual(releasedRecord.releasedChildTaskIds, [])
  assert.deepEqual(releasedRecord.refusedChildReleases, [])
  const { releasedChildTaskIds, refusedChildReleases, ...record } = releasedRecord
  await verify(record, true)
  await verify(await approveSummaryWorkflowFromMcp(f.service, input), false)
})

for (const api of ['sync', 'async'] as const) {
  test(`${api} direct upsert refuses inherited state before touching child or root`, async ctx => {
    const f = await fixture(ctx)
    const root = f.rootTask()
    const child = f.create('direct-child', { parentTaskId: root.id, summaryTaskId: root.id })
    const before = f.db.raw().prepare('SELECT total_changes() AS changes').get()
    const input = { summaryTaskId: child.id, workspaceId: WS,
      state: { workflow: 'delivery' as const, phase: 'planning' as const, planStatus: 'approved' as const, executionReady: false } }
    if (api === 'sync') assert.throws(() => f.service.upsertSummaryWorkflowState(input), /inherits its workflow/)
    else await assert.rejects(f.service.upsertSummaryWorkflowStateAsync(input), /inherits its workflow/)
    assert.deepEqual(f.db.raw().prepare('SELECT total_changes() AS changes').get(), before)
    assert.equal(f.read(root.id).workflow?.executionReady, true)
    assert.equal(f.db.raw().prepare('SELECT * FROM summary_task_workflows WHERE summary_task_id = ?').get(child.id), undefined)
  })
}

// PostgreSQL branch contract doubles exercise the production async branch only;
// they are not PostgreSQL driver, transaction, deployment or real-database proof.
for (const link of ['parentTaskId', 'summaryTaskId']) {
  for (const executionReady of [false, true]) {
    test(`PostgreSQL upsert refuses ${link} before adapter writes or promotion, requested gate ${executionReady}`, async () => {
      const effects: string[] = []
      const unexpected = () => { effects.push('unexpected effect'); throw new Error('Refusal must precede effects') }
      const deps = {
        getAdapter: () => ({ engine: 'postgres', requirePostgres: unexpected }),
        getTaskByIdAsync: async () => ({ id: 'pg-child', metadata: { workspaceId: WS, [link]: 'pg-root' } }),
        getWorkspaceByIdAsync: unexpected, writeTaskFileMirrorsForTaskAsync: unexpected,
        invalidateCaches: unexpected, logEvent: unexpected, promoteSummaryWorkflowGateHeldChildrenAsync: unexpected
      } as unknown as SummaryWorkflowDeps
      await assert.rejects(upsertSummaryWorkflowStateAsync(deps, { summaryTaskId: 'pg-child', workspaceId: WS,
        state: { workflow: 'delivery', phase: executionReady ? 'execution' : 'planning', planStatus: 'approved', executionReady } }), /inherits its workflow/)
      assert.deepEqual(effects, [])
    })
  }
}

test('PostgreSQL standalone upserts keep stored gates, events and promotions on the addressed root through both directions', async () => {
  const task = { id: 'pg-root', metadata: { workspaceId: WS, namespace: 'work' } }
  let stored: Record<string, unknown> | undefined
  const events: unknown[] = []
  const promotions: unknown[] = []
  const query = async (sql: string, values: unknown[]) => {
    if (sql.includes('INSERT INTO summary_task_workflows')) {
      const [summaryTaskId, workspaceId, workflow, phase, planStatus, reviewStatus, analysisStatus, executionReady,
        starterSpec, starterTitle, starterRosterJson, metadataJson, livingBrief, createdAt, updatedAt] = values
      stored = { summaryTaskId, workspaceId, workflow, phase, planStatus, reviewStatus, analysisStatus, executionReady,
        starterSpec, starterTitle, starterRosterJson, metadataJson, livingBrief, createdAt, updatedAt }
      return { rows: [] }
    }
    if (sql.includes('FROM tasks WHERE id = $1')) {
      assert.deepEqual(values, [task.id])
      return { rows: [{ id: task.id, metadataJson: JSON.stringify(task.metadata) }] }
    }
    if (sql.includes('FROM summary_task_workflows')) {
      assert.deepEqual(values, [task.id, WS])
      return { rows: stored ? [stored] : [] }
    }
    throw new Error(`Unexpected PostgreSQL contract query: ${sql}`)
  }
  const deps = {
    getAdapter: () => ({ engine: 'postgres', requirePostgres: () => ({ query }) }),
    getTaskByIdAsync: async () => task, getWorkspaceByIdAsync: async () => ({ id: WS }),
    writeTaskFileMirrorsForTaskAsync: async () => {}, invalidateCaches: () => {},
    logEvent: (event: unknown) => events.push(event),
    promoteSummaryWorkflowGateHeldChildrenAsync: async (input: unknown) => { promotions.push(input); return { promotedTaskIds: [] } }
  } as unknown as SummaryWorkflowDeps
  for (const executionReady of [false, true, false]) {
    events.length = 0
    promotions.length = 0
    const record = await upsertSummaryWorkflowStateAsync(deps, { summaryTaskId: task.id, workspaceId: WS,
      state: { workflow: 'delivery', phase: executionReady ? 'execution' : 'planning', planStatus: 'approved', executionReady,
        livingBrief: 'PG branch authored brief' }, metadata: { source: 'mcp' } })
    assert.equal(record.summaryTaskId, task.id)
    assert.equal(record.executionReady, executionReady)
    assert.equal(record.livingBrief, 'PG branch authored brief')
    assert.deepEqual(events, [{ action: 'write', entity: 'summary_workflow', entityId: task.id,
      metadata: { workspaceId: WS, workflow: 'delivery', phase: record.phase, executionReady } }])
    assert.deepEqual(promotions, executionReady ? [{ workspaceId: WS, summaryTaskId: task.id }] : [])
  }
})

for (const content of ['metadata', 'brief', 'spec', 'title', 'roster', 'approved', 'released'] as const) {
  test(`reparenting and subsequent metadata sync retain authored ${content} evidence`, async ctx => {
    const f = await fixture(ctx)
    const root = f.rootTask()
    const child = f.create('authored-child', { workflow: 'delivery', phase: 'planning', executionReady: false })
    f.service.upsertSummaryWorkflowState({ summaryTaskId: child.id, workspaceId: WS,
      state: { workflow: 'delivery', phase: content === 'released' ? 'execution' : 'planning',
        executionReady: content === 'released', planStatus: content === 'approved' || content === 'released' ? 'approved' : undefined,
        livingBrief: content === 'brief' ? 'Preserve brief' : undefined,
        starterSpec: content === 'spec' ? 'Preserve spec' : undefined,
        starterTitle: content === 'title' ? 'Preserve title' : undefined,
        starterRoster: content === 'roster' ? [] : undefined },
      metadata: content === 'metadata' ? { source: 'mcp' } : undefined })
    const row = () => f.db.raw().prepare('SELECT * FROM summary_task_workflows WHERE summary_task_id = ?').get(child.id)
    const authored = row()
    f.service.updateTask({ id: child.id, actorAgentId: f.ids.lead, metadata: { parentTaskId: root.id, summaryTaskId: root.id } })
    assert.deepEqual(row(), authored)
    await f.service.updateTaskAsync({ id: child.id, actorAgentId: f.ids.lead, metadata: { approvedBy: f.ids.lead } })
    assert.deepEqual(row(), authored)
    assert.equal(f.read(child.id).workflow?.summaryTaskId, root.id)
    assert.equal(f.read(child.id).workflow?.executionReady, true)
  })
}
