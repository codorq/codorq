process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { TaskStatus } from '../src/tasks/status.js'

async function fixture(suffix: string) {
  const db = await createTestMemoryDb()
  const calls: string[][] = []
  const capture = createPaneCaptureStub()
  let pane: string | undefined
  let acknowledgeEnter: (() => void) | undefined
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(), schedulerDisabled: true, wakeInputRecheckDelayMs: 0,
    wakeAssignedNotClaimedTimeoutMs: 5,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, ((args) => {
      calls.push([...args])
      if (args[0] === 'send-keys' && args.includes('C-m') && acknowledgeEnter) {
        const acknowledge = acknowledgeEnter
        acknowledgeEnter = undefined
        acknowledge()
      }
      if (args[0] === 'capture-pane' && pane !== undefined) return { status: 0, stdout: pane, stderr: '' }
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      return capture(args) ?? { status: 0, stdout: '', stderr: '' }
    })(args))
  })
  const workspaceId = `ws-auto-hold-${suffix}`
  await service.upsertWorkspaceAsync({ id: workspaceId, title: suffix, paths: [`/tmp/${workspaceId}`] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev', 'reviewer', 'qa'], sessionId: `session-${suffix}` })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
  return { db, service, workspaceId, dev, reviewer, calls, provider, setPane: (value: string) => { pane = value }, onFirstEnter: (acknowledge: () => void) => { acknowledgeEnter = acknowledge } }
}

async function taskInStatus(f: Awaited<ReturnType<typeof fixture>>, status: TaskStatus, hold: boolean, extra: Record<string, unknown> = {}) {
  const task = await f.service.createTaskAsync({
    listId: `work::workspace-${f.workspaceId}`, title: 'Automatic policy fixture', status: 'draft',
    metadata: {
      workspaceId: f.workspaceId, requiredRoles: [status === 'ready_for_review' ? 'reviewer' : status === 'ready_for_qa' ? 'qa' : 'dev'],
      assignedAgentId: f.dev.id, lastImplementerAgentId: f.dev.id,
      acceptanceCriteria: ['AC'], testPlan: ['TP'], historicalEvidence: { retained: 'unchanged' }, ...extra
    }
  })
  f.db.raw().prepare('UPDATE tasks SET status = ?, release_execution = ? WHERE id = ?').run(status, hold ? 'hold' : null, task.id)
  return (await f.service.getTaskByIdAsync(task.id))!
}

for (const status of ['ready', 'changes_required', 'ready_for_review', 'ready_for_qa', 'qa_failed'] as const) {
  test(`held ${status} finding never changes status, assignment or historical evidence`, async () => {
    const f = await fixture(`finding-${status}`)
    try {
      const task = await taskInStatus(f, status, true)
      await f.service.createReviewFindingAsync({ workspaceId: f.workspaceId, taskId: task.id, authorAgentId: f.reviewer.id, severity: 'high', category: 'bug', title: 'Existing blocker', detail: 'Do not bypass the release hold.' })
      const before = await f.service.getTaskByIdAsync(task.id)
      ;(f.service as any).options.schedulerDisabled = false
      await (f.service as any).routeActionableOpenFindingsForWorkspaceAsync(f.workspaceId, task.listId)
      assert.deepEqual(await f.service.getTaskByIdAsync(task.id), before)
      assert.equal(f.calls.filter((args) => args[0] === 'paste-buffer').length, 0)
    } finally { await f.db.close() }
  })

  for (const episode of ['new', 'retry', 'redrive'] as const) {
    test(`held ${status} assignment watchdog leaves ${episode} episode untouched`, async () => {
      const f = await fixture(`watchdog-${status}-${episode}`)
      try {
        const past = new Date(Date.now() - 120_000).toISOString()
        const task = await taskInStatus(f, status, true, episode === 'new' ? {} : {
          assignedClaim: { agentId: f.dev.id, observedAt: past, deadlineAt: past, retries: episode === 'retry' ? 0 : 1, lastActionAt: past, state: 'tracking' },
          directedWakeRedelivery: { state: 'pending', agentId: f.dev.id, reason: 'prior refusal', createdAt: past }
        })
        const before = await f.service.getTaskByIdAsync(task.id)
        let attempts = 0
        ;(f.service as any).resolveRuntimeSessionWakeTargetAsync = async () => 'tns-hold:0.2'
        ;(f.service as any).sendWakeToBindingAsync = async () => { attempts++; return { ok: false, reason: 'target_busy_agent_work_visible' } }
        ;(f.service as any).options.schedulerDisabled = false
        await (f.service as any).evaluateAssignedNotClaimedForWorkspaceAsync(f.workspaceId)
        assert.deepEqual(await f.service.getTaskByIdAsync(task.id), before)
        assert.equal(attempts, 0)
      } finally { await f.db.close() }
    })
  }
}

test('non-held finding routing and assignment watchdog still progress', async () => {
  const f = await fixture('positive')
  try {
    const task = await taskInStatus(f, 'ready_for_review', false)
    const dev = await f.service.registerAgentInstance({ workspaceId: f.workspaceId, family: 'human', roles: ['dev'] })
    f.db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...task.metadata, lastImplementerAgentId: dev.id }), task.id)
    await f.service.createReviewFindingAsync({ workspaceId: f.workspaceId, taskId: task.id, authorAgentId: f.reviewer.id, severity: 'high', category: 'bug', title: 'Runnable blocker', detail: 'Ordinary work should route.' })
    ;(f.service as any).options.schedulerDisabled = false
    await (f.service as any).routeActionableOpenFindingsForWorkspaceAsync(f.workspaceId, task.listId)
    const routed = await f.service.getTaskByIdAsync(task.id)
    assert.equal(routed?.status, 'changes_required')
    assert.equal(routed?.metadata?.assignedAgentId, dev.id)
    await (f.service as any).evaluateAssignedNotClaimedForWorkspaceAsync(f.workspaceId)
    assert.equal((await f.service.getTaskByIdAsync(task.id))?.metadata?.assignedClaim !== undefined, true)
  } finally { await f.db.close() }
})

test('a held named task cannot wake through unrelated runnable work, including a late hold', async (t) => {
  for (const lateHold of [false, true]) await t.test(`lateHold=${lateHold}`, async () => {
    const f = await fixture(`send-${lateHold}`)
    try {
      f.provider.declare({ id: namespacedPaneId(2), session: 'tns-hold-send', window: 0, index: 2, family: 'claude' })
      await f.service.startRuntimeSessionAsync({ workspaceId: f.workspaceId, agentId: f.dev.id, sessionId: `session-send-${lateHold}`, tmuxSessionName: 'tns-hold-send', primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(2) })
      // SessionStart already created a stable-pane binding; name that same pane when updating it.
      const binding = await f.service.createTerminalBinding({ workspaceId: f.workspaceId, agentId: f.dev.id, sessionId: `session-send-${lateHold}`, tmuxSessionName: 'tns-hold-send', tmuxWindowIndex: 0, tmuxPaneIndex: 2, tmuxPaneId: namespacedPaneId(2) })
      const task = await taskInStatus(f, 'ready', !lateHold)
      await taskInStatus(f, 'ready', false)
      if (lateHold) {
        const original = (f.service as any).workerWakeHasExecutableWorkAsync.bind(f.service)
        ;(f.service as any).workerWakeHasExecutableWorkAsync = async (...args: unknown[]) => {
          const eligible = await original(...args)
          f.db.raw().prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', task.id)
          return eligible
        }
      }
      f.calls.length = 0
      const result = await (f.service as any).sendWakeToBindingAsync({ workspaceId: f.workspaceId, agent: f.dev, binding, target: 'tns-hold-send:0.2', taskId: task.id, title: task.title, reason: 'assigned_not_claimed_retry' })
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'release_task_held')
      assert.equal(f.calls.filter((args) => args[0] === 'paste-buffer').length, 0)
    } finally { await f.db.close() }
  })
})

test('a hold arriving at the finding write boundary refuses assignment atomically', async () => {
  const f = await fixture('finding-race')
  const sqlite = f.db.raw()
  const originalPrepare = sqlite.prepare
  const prepare = originalPrepare.bind(sqlite)
  const writeChanges: number[] = []
  try {
    const task = await taskInStatus(f, 'ready_for_review', false)
    await f.service.createReviewFindingAsync({ workspaceId: f.workspaceId, taskId: task.id, authorAgentId: f.reviewer.id, severity: 'high', category: 'bug', title: 'Racing hold', detail: 'Policy changes after initial selection.' })
    // Finding routing now writes inside its finding-state transaction, rather than through
    // writeSchedulerTaskStateAsync. Inject the late hold at the actual guarded SQL boundary.
    ;(sqlite as any).prepare = (sql: string) => {
      const statement = prepare(sql)
      if (!sql.startsWith('UPDATE tasks SET status = ?, metadata_json = ?') || !sql.includes('LEFT JOIN releases')) return statement
      return { run: (...args: any[]) => {
        prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', task.id)
        const result = statement.run(...args)
        writeChanges.push(result.changes)
        return result
      } }
    }
    ;(f.service as any).options.schedulerDisabled = false
    await (f.service as any).routeActionableOpenFindingsForWorkspaceAsync(f.workspaceId, task.listId)
    assert.deepEqual(writeChanges, [0], 'the real finding write ran and its release predicate refused it')
    const after = await f.service.getTaskByIdAsync(task.id)
    assert.equal(after?.releaseExecution, 'hold')
    assert.equal(after?.status, task.status)
    assert.deepEqual(after?.metadata, task.metadata)
    assert.equal(after?.updatedAt, task.updatedAt)
    assert.equal(after?.lastMcpSessionId, task.lastMcpSessionId)
  } finally { sqlite.prepare = originalPrepare; await f.db.close() }
})

test('a post-attempt hold preserves redelivery markers and claim history', async () => {
  const f = await fixture('retry-race')
  try {
    const past = new Date(Date.now() - 120_000).toISOString()
    const task = await taskInStatus(f, 'ready', false, {
      assignedClaim: { agentId: f.dev.id, observedAt: past, deadlineAt: past, retries: 0, state: 'tracking' }
    })
    ;(f.service as any).resolveRuntimeSessionWakeTargetAsync = async () => 'tns-hold:0.2'
    ;(f.service as any).sendWakeToBindingAsync = async () => {
      f.db.raw().prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', task.id)
      return { ok: false, reason: 'target_busy_agent_work_visible' }
    }
    ;(f.service as any).options.schedulerDisabled = false
    await (f.service as any).evaluateAssignedNotClaimedForWorkspaceAsync(f.workspaceId)
    const after = await f.service.getTaskByIdAsync(task.id)
    assert.deepEqual(after?.metadata, task.metadata)
    assert.equal(after?.updatedAt, task.updatedAt)
  } finally { await f.db.close() }
})

test('held pending wake submissions remain untouched, including a hold during binding lookup', async (t) => {
  for (const mode of ['held', 'late', 'runnable']) await t.test(mode, async () => {
    const f = await fixture(`enter-${mode}`)
    try {
      f.provider.declare({ id: namespacedPaneId(2), session: 'tns-hold', window: 0, index: 2, family: 'claude' })
      await f.service.startRuntimeSessionAsync({ workspaceId: f.workspaceId, agentId: f.dev.id, sessionId: `session-enter-${mode}`, tmuxSessionName: 'tns-hold', primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(2) })
      const binding = await f.service.createTerminalBinding({ workspaceId: f.workspaceId, agentId: f.dev.id, sessionId: `session-enter-${mode}`, tmuxSessionName: 'tns-hold', tmuxWindowIndex: 0, tmuxPaneIndex: 2, tmuxPaneId: namespacedPaneId(2) })
      const prompt = 'codorq-wake: c'
      f.setPane(['✻ previous agent output', `╭${'─'.repeat(78)}╮`, `│ > ${prompt}${' '.repeat(75 - prompt.length)}│`, `╰${'─'.repeat(78)}╯`, '  ? for shortcuts', ''].join('\n'))
      if (mode === 'runnable') {
        // Model the client consuming this prompt only after its first submit key.
        f.onFirstEnter(() => f.setPane(['✻ Working…', `╭${'─'.repeat(78)}╮`, `│ > ${' '.repeat(75)}│`, `╰${'─'.repeat(78)}╯`, '  ? for shortcuts', ''].join('\n')))
      }
      const past = new Date(Date.now() - 120_000).toISOString()
      const task = await taskInStatus(f, 'ready', mode === 'held', {
        wakeSubmission: { state: 'inserted', agentId: f.dev.id, bindingId: binding.id, target: 'tns-hold:0.2', prompt, fingerprint: `${binding.id.length}:${binding.id}::${prompt.length}:${prompt}`, insertedAt: past },
        directedWakeRedelivery: { state: 'pending', agentId: f.dev.id, reason: 'retained prior refusal', createdAt: past }
      })
      if (mode === 'late') {
        const original = (f.service as any).getTerminalBinding.bind(f.service)
        ;(f.service as any).getTerminalBinding = async (...args: unknown[]) => {
          const binding = await original(...args)
          f.db.raw().prepare('UPDATE tasks SET release_execution = ? WHERE id = ?').run('hold', task.id)
          return binding
        }
      }
      f.calls.length = 0
      await (f.service as any).maybeRedriveWakeSubmissionAsync(f.workspaceId, task, task.metadata?.wakeSubmission)
      const after = await f.service.getTaskByIdAsync(task.id)
      const enters = f.calls.filter((args) => args[0] === 'send-keys' && args.includes('C-m')).length
      assert.equal(f.calls.filter((args) => args[0] === 'paste-buffer').length, 0)
      if (mode === 'runnable') {
        assert.equal(enters, 1)
        assert.equal((after?.metadata?.wakeSubmission as any)?.state, 'verified')
        assert.ok((after?.metadata?.wakeSubmission as any)?.redrivenAt)
      } else {
        assert.deepEqual(after?.metadata, task.metadata)
        assert.equal(enters, 0)
        await (f.service as any).consumeDirectedWakeRedeliveryMarkersAsync(f.workspaceId, f.dev.id, 'workspace_my_work')
        assert.deepEqual((await f.service.getTaskByIdAsync(task.id))?.metadata, task.metadata)
      }
    } finally { await f.db.close() }
  })
})

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: automatic write cannot race current task hold or release-mode changes`, async (t) => {
    const db = await createTestMemoryDb({ dbEngine })
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
    const workspaceId = `ws-auto-hold-sql-${dbEngine}`
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Atomic policy', paths: [`/tmp/${workspaceId}`] })
    async function execute(sql: string, values: unknown[]) {
      const adapter = db.getAdapter()
      if (adapter.engine === 'sqlite') adapter.requireSqlite().prepare(sql.replace(/\$\d+/g, '?')).run(...values)
      else await adapter.requirePostgres().query(sql, values)
    }
    try {
      for (const mutation of ['hold', 'planning_only', 'selective'] as const) await t.test(mutation, async () => {
        const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: mutation, status: 'ready', metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], retained: 'history' } })
        const release = await service.createReleaseAsync({ workspaceId, name: mutation, executionMode: 'open' })
        await service.moveTasksToReleaseAsync({ workspaceId, targetReleaseId: release.id, items: [{ taskId: task.id, expectedUpdatedAt: task.updatedAt }] })
        const snapshot = (await service.getTaskByIdAsync(task.id))!
        if (mutation === 'hold') await execute('UPDATE tasks SET release_execution = $1 WHERE id = $2', ['hold', task.id])
        else await execute('UPDATE releases SET execution_mode = $1 WHERE id = $2', [mutation, release.id])
        const result = await (service as any).writeSchedulerTaskStateAsync(workspaceId, snapshot, { requireReleaseEligibility: true, metadata: { ...snapshot.metadata, assignedClaim: { state: 'waking' } }, eventReason: 'assigned_not_claimed_wake_retry' })
        assert.equal(result, false)
        const after = (await service.getTaskByIdAsync(task.id))!
        assert.deepEqual(after.metadata, snapshot.metadata)
        assert.equal(after.updatedAt, snapshot.updatedAt)
        assert.equal(after.lastMcpSessionId, snapshot.lastMcpSessionId)
        await execute('UPDATE releases SET execution_mode = $1 WHERE id = $2', ['open', release.id])
        await execute('UPDATE tasks SET release_execution = $1 WHERE id = $2', [null, task.id])
        assert.equal(await (service as any).writeSchedulerTaskStateAsync(workspaceId, snapshot, { requireReleaseEligibility: true, metadata: { ...snapshot.metadata, verifiedPositive: true }, eventReason: 'assigned_claim_deadline_recorded' }), true)
      })
      for (const status of ['changes_required', 'qa_failed', 'ready_for_review', 'ready_for_qa', 'tested', 'in_progress', 'review_in_progress', 'qa_in_progress'] as const) await t.test(status, async () => {
        const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: status, status: 'draft', metadata: { workspaceId, acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
        await execute('UPDATE tasks SET status = $1, release_execution = $2 WHERE id = $3', [status, 'hold', task.id])
        const snapshot = (await service.getTaskByIdAsync(task.id))!
        const written = await (service as any).writeSchedulerTaskStateAsync(workspaceId, snapshot, { requireReleaseEligibility: true, metadata: { ...snapshot.metadata, guardProbe: true }, eventReason: 'guarded_automatic_fixture' })
        const active = ['in_progress', 'review_in_progress', 'qa_in_progress'].includes(status)
        assert.equal(written, active, 'hold gates a new waiting-stage claim without pulling back already claimed work')
        if (!active) assert.deepEqual((await service.getTaskByIdAsync(task.id))?.metadata, snapshot.metadata)
      })
    } finally { await db.close() }
  })
}
