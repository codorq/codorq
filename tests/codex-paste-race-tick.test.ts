process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import { WAKE_ACK_WINDOW_MS } from '../src/core/wake-submission.js'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const id = namespacedPaneId(388)
const session = 'tns-codex-paste-race'
const screen = (text: string, busy = false) =>
  `Worked for 2m 45s • 21:08\n\n${busy ? '• Working (1s • esc to interrupt)\n\n' : ''}› ${text}\n\n  GPT-6-Luna high · Context 10% used\n${'\n'.repeat(24)}`

async function setup(t: TestContext, wrappedBusy = false) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let prompt = ''
  let content = ''
  let busy = false
  let race = true
  let submits = 0
  let onSubmit: (() => void) | undefined
  let cliPid = process.pid
  let cliCommand = 'codex --no-daemon'
  const calls: string[][] = []
  const runner: TmuxRunner = args => {
    calls.push([...args])
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
    if (args[0] === 'capture-pane') return ok(screen(content, busy).replace('• Working (1s • esc to interrupt)', wrappedBusy ? '• Working (21m 29s • esc to\n  interrupt)' : '• Working (1s • esc to interrupt)'))
    if (args[0] === 'set-buffer') prompt = args.at(-1) || ''
    if (args[0] === 'paste-buffer') { content = prompt; if (race) busy = true }
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) { onSubmit?.(); submits++; content = ''; busy = true }
    if (args[0] === 'list-panes') return ok(`${id}\t${session}\t0\t1\tfixture\t/tmp\tcodex\t300\t0`)
    if (args[0] === 'display-message') {
      const format = args.at(-1) || ''
      if (format === '#{pane_id}|#{pane_pid}') return ok(`${id}|300`)
      if (format.includes('pane_current_command')) return ok('codex')
      if (format.includes('pane_pid')) return ok('300')
      if (format.includes('pane_id')) return ok(id)
      if (format.includes('pane_width')) return ok('120:42')
      if (format.includes('cursor_y')) return ok(busy ? '4' : '2')
      return ok('0')
    }
    return ok()
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), backgroundTimersDisabled: true,
    hostMachineIdReader: () => 'fixture-host-588f69f4',
    tmuxRunner: runner, tmuxDeliverySleeper: () => {}, wakeInputRecheckDelayMs: 0,
    // Recovery runs after the ACK window, before the unrelated default 120s claim watchdog.
    wakeAssignedNotClaimedTimeoutMs: 120_000,
    processLister: () => [{ pid: 300, ppid: 1, command: 'zsh' }, { pid: cliPid, ppid: 300, command: cliCommand }],
    processStartTimeReader: () => '2020-01-01T00:00:00.000Z'
  })
  const deliveries: Array<{ reason: string; ok: boolean; refusal?: string }> = []
  const sendWake = (service as any).sendWakeToBindingAsync.bind(service)
  ;(service as any).sendWakeToBindingAsync = async (input: { reason: string }) => {
    const result = await sendWake(input)
    deliveries.push({ reason: input.reason, ok: result.ok, refusal: result.reason })
    return result
  }
  const ws = 'ws-codex-paste-race'
  await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
  const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['dev'], sessionId: 'session-race' })
  await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId: 'session-race',
    tmuxSessionName: session, primaryWindowIndex: 0, primaryPaneId: id })
  const binding = await service.createTerminalBinding({ workspaceId: ws, agentId: agent.id, sessionId: 'session-race',
    tmuxSessionName: session, tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: id })
  // Task is created before its ready transition; no asynchronous event dispatch is bypassed.
  const task = await service.createTaskAsync({ listId: `work::workspace-${ws}`, title: 'Owned wake work', status: 'draft', acceptanceCriteria: ['Deliver once at an idle composer'], testPlan: ['Exercise actual scheduler tick'],
    metadata: { workspaceId: ws, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['Deliver once at an idle composer'], testPlan: ['Exercise actual scheduler tick'] } })
  await service.updateTaskAsync({ id: task.id, status: 'ready' })
  await (service as any).awaitRoleReadyWakesForWorkspaceAsync(ws)
  calls.length = 0
  return { db, service, ws, agent, task, calls, deliveries, submits: () => submits,
    observeSubmit: (observer: () => void) => { onSubmit = observer },
    generic: (active = service, prompt = 'codorq-wake: check-in') => (active as any).sendWakeToBindingAsync({
      workspaceId: ws, agent, binding, target: `${session}:0.1`, taskId: `scheduler-${agent.id}`,
      title: 'Generic recovery fixture', reason: 'channel_attention_direct_agent_audience',
      requireExecutableWork: false, prompt
    }),
    idle: () => { busy = false; race = false; t.mock.timers.tick(WAKE_ACK_WINDOW_MS + 1) }, edit: () => { content += ' wait, not yet' },
    consume: () => { content = '' },
    rotate: async () => {
      cliPid++
      // Replace the durable binding, rather than merely changing a synthetic child PID.
      await service.deleteTerminalBinding(binding.id)
      const replacement = await service.createTerminalBinding({ workspaceId: ws, agentId: agent.id, sessionId: 'session-race',
        tmuxSessionName: session, tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: id })
      assert.notEqual(replacement.id, binding.id)
    },
    duplicate: () => { content += content },
    // A new Codex CLI process under the same pane, binding and session: a native generation change.
    replaceCli: () => { cliPid++ },
    // The pane's process list no longer shows a Codex CLI, so its identity is unavailable, not changed.
    hideCli: () => { cliCommand = 'zsh' },
    claimRetryDue: () => t.mock.timers.tick(120_000),
    tick: () => (service as any).runIdleWakeTick(),
    // Exercise task-owned recovery alone; a full tick can legitimately create a fresh idle wake.
    recover: async () => (service as any).foldWakeSubmissionEvidenceAsync(ws, await service.getTaskGraphAsync(`work::workspace-${ws}`)),
    receipt: async () => (await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as {state?: string; submissionAttemptId?: string; verification?: string; redriveRefusal?: string; redrivenAt?: string},
    pending: async () => ((await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as {state?: string} | undefined)?.state === 'inserted' ? 1 : 0 }
}

test('real generic delivery persists recovery before Enter and never pastes a second time', async t => {
  const f = await setup(t)
  try {
    assert.equal((await f.generic()).reason, 'target_busy_before_submit')
    const original = await f.service.getAgentInstanceByIdAsync(f.agent.id)
    assert.equal((original?.metadata?.wakeSubmission as any)?.state, 'inserted')
    f.idle()
    // ACK expiry also exceeds the binding's live window. Model its independent
    // liveness beat without replacing the binding or changing the inserted attempt.
    const staleBinding = await f.service.getTerminalBinding(f.agent.id, f.ws)
    assert.equal(staleBinding?.status, 'stale')
    await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
    const freshBinding = await f.service.getTerminalBinding(f.agent.id, f.ws)
    assert.equal(freshBinding?.status, 'live')
    assert.equal(freshBinding?.id, staleBinding?.id)
    assert.equal(freshBinding?.sessionId, staleBinding?.sessionId)
    assert.deepEqual((await f.service.getAgentInstanceByIdAsync(f.agent.id))?.metadata?.wakeSubmission,
      original?.metadata?.wakeSubmission, 'heartbeat cannot create or replace recovery ownership')
    f.calls.length = 0
    const service = f.service as any
    const update = service.updateWakeSubmissionStateAsync.bind(service)
    let recorded = false
    const redriveObservations: Array<{ persisted: boolean; state?: string }> = []
    let observerFailure: unknown
    service.updateWakeSubmissionStateAsync = async (input: any) => {
      const result = await update(input)
      if (input.state === 'redriven') {
        const current = await f.service.getAgentInstanceByIdAsync(f.agent.id)
        recorded = result && (current?.metadata?.wakeSubmission as any)?.state === 'redriven'
        redriveObservations.push({ persisted: result, state: (current?.metadata?.wakeSubmission as any)?.state })
      }
      return result
    }
    f.observeSubmit(() => {
      try {
        assert.equal(recorded, true, 'actual durable record precedes injected Enter')
      } catch (error) {
        // Production deliberately catches delivery errors. Preserve this fixture assertion
        // separately so it cannot become only an opaque recovery.ok=false in the raw TAP.
        observerFailure = error
        throw error
      }
    })
    const recovery = await f.generic()
    assert.ifError(observerFailure)
    const after = await f.service.getAgentInstanceByIdAsync(f.agent.id)
    const submission = after?.metadata?.wakeSubmission as { state?: string; bindingId?: string; sessionId?: string } | undefined
    assert.equal(recovery.ok, true, JSON.stringify({ recovery, recorded, redriveObservations,
      beforeState: (original?.metadata?.wakeSubmission as { state?: string } | undefined)?.state,
      state: submission?.state, bindingId: submission?.bindingId, sessionId: submission?.sessionId,
      submits: f.submits(), keys: f.calls.filter(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])).map(c => c[0]) }))
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
  } finally { await f.service.close(); await f.db.close() }
})

test('real generic delivery refuses an expired binding after the ACK window without keys', async t => {
  const f = await setup(t)
  try {
    assert.equal((await f.generic()).reason, 'target_busy_before_submit')
    const original = await f.service.getAgentInstanceByIdAsync(f.agent.id)
    assert.equal((original?.metadata?.wakeSubmission as any)?.state, 'inserted')
    assert.equal((await f.service.getTerminalBinding(f.agent.id, f.ws))?.status, 'live')
    f.idle(); f.calls.length = 0
    assert.equal((await f.service.getTerminalBinding(f.agent.id, f.ws))?.status, 'stale')
    const recovery = await f.generic()
    assert.equal(recovery.ok, false)
    assert.equal(recovery.reason, 'inserted_generic_wake_recovery_deferred')
    assert.equal(f.submits(), 0)
    assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
    assert.deepEqual((await f.service.getAgentInstanceByIdAsync(f.agent.id))?.metadata?.wakeSubmission,
      original?.metadata?.wakeSubmission, 'stale binding cannot consume or rearm the inserted attempt')
  } finally { await f.service.close(); await f.db.close() }
})

for (const recreate of [false, true]) {
  test(`real generic delivery refuses lost durable ownership after first paste, recreated=${recreate}`, async t => {
    const f = await setup(t)
    try {
      assert.equal((await f.generic()).reason, 'target_busy_before_submit')
      const agent = await f.service.getAgentInstanceByIdAsync(f.agent.id)
      const metadata = { ...agent?.metadata }
      delete metadata.wakeSubmission
      f.db.raw().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), f.agent.id)
      ;(f.service as any).invalidateCaches(f.ws)
      f.idle(); f.calls.length = 0
      const active = recreate ? f.service.withMcpSession('recreated-delivery') : f.service
      const result = await f.generic(active)
      assert.equal(result.ok, false, 'orphan syntax cannot recreate Enter authority')
      assert.equal(f.submits(), 0)
      assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
    } finally { await f.service.close(); await f.db.close() }
  })
}

// A routine task paste refused before Enter is owned by the pane (agent slot), not by the task
// row, so task progress or another recipient's wake cannot strand it (task d96ce9a3). These
// tick tests therefore read the agent slot; the task row only gains a monitoring reference
// after the single owned submit.
const paneAttempt = async (f: Awaited<ReturnType<typeof setup>>) =>
  (await f.service.getAgentInstanceByIdAsync(f.agent.id))?.metadata?.wakeSubmission as { state?: string; submissionAttemptId?: string; prompt?: string } | undefined
const idleLive = async (f: Awaited<ReturnType<typeof setup>>) => {
  f.idle()
  await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
  f.calls.length = 0
}

test('actual idle tick retains a wrapped busy paste and performs only one late owned Enter', async (t) => {
  const f = await setup(t, true)
  try {
    await f.tick()
    assert.equal((await paneAttempt(f))?.state, 'inserted')
    assert.equal(await f.pending(), 0, 'no actionable task-row authority for the busy paste')
    assert.equal(f.submits(), 0)
    await idleLive(f)
    await f.tick()
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
    await f.tick()
    assert.equal(f.submits(), 1)
  } finally { await f.service.close(); await f.db.close() }
})

test('actual idle tick escalates concatenated owned wakes once without keys', async (t) => {
  const f = await setup(t)
  try {
    await f.tick()
    await idleLive(f); f.duplicate()
    await f.tick()
    assert.equal(f.submits(), 0)
    assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
    const escalations = () => f.service.listChannelHistory(`workspace/${f.ws}/lead`, 100)
      .filter(row => row.metadata?.reason === 'concatenated_runtime_wake_prompts')
    assert.equal(escalations().length, 1)
    assert.equal((await paneAttempt(f))?.state, 'inserted', 'a concatenated composer neither consumes nor submits the attempt')
    await f.tick()
    assert.equal(f.submits(), 0)
    assert.equal(escalations().length, 1)
  } finally { await f.service.close(); await f.db.close() }
})

test('actual idle wake tick recovers an owned Codex paste after busy-to-idle and monitors the task claim', async (t) => {
  const f = await setup(t)
  try {
    await f.tick()
    const inserted = await paneAttempt(f)
    assert.equal(inserted?.state, 'inserted', 'busy-after-paste retains exact runtime ownership in the pane slot')
    assert.equal(f.submits(), 0)
    await idleLive(f)
    await f.tick()
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 0)
    f.calls.length = 0
    await f.tick()
    assert.equal(f.submits(), 1, 'verified recovery cannot repeat Enter')
    assert.equal((await paneAttempt(f))?.state, 'verified')
    // The current assignment gets initial-delivery parity (claim verification / AC6 release), born
    // verified so the task-owned redrive can never submit it a second time.
    const receipt = await f.receipt()
    assert.equal(receipt?.submissionAttemptId, inserted?.submissionAttemptId)
    assert.equal(receipt?.state, 'verified')
    assert.equal(receipt?.verification, 'delayed_enter_turn_onset')
    assert.ok(receipt?.redrivenAt)
  } finally { await f.service.close(); await f.db.close() }
})

for (const change of ['edit', 'consume', 'rotate'] as const) {
  test(`pane-owned recovery never resubmits ${change} Codex input after a paste race`, async (t) => {
    const f = await setup(t)
    try {
      await f.tick()
      assert.equal((await paneAttempt(f))?.state, 'inserted')
      await idleLive(f); await f[change](); f.calls.length = 0
      // Task-row recovery has no authority over this paste; the pane path applies its own refusals.
      await f.recover()
      await f.tick()
      assert.equal(f.submits(), 0)
      assert.equal(f.calls.some(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))), false)
      assert.notEqual((await f.receipt())?.state, 'verified', 'no task-row submit was recorded')
    } finally { await f.service.close(); await f.db.close() }
  })
}

test('a consumed pane-owned attempt can be followed by one distinct fresh idle delivery', async (t) => {
  const f = await setup(t)
  try {
    await f.tick()
    const inserted = await paneAttempt(f)
    assert.equal(inserted?.state, 'inserted')
    await idleLive(f); f.consume()
    await f.tick()
    const refused = await paneAttempt(f)
    assert.equal(refused?.submissionAttemptId, inserted?.submissionAttemptId)
    assert.equal(refused?.state, 'stale', 'consumed input retires the owned attempt without keys')
    assert.equal(f.submits(), 0)
    assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
    f.claimRetryDue()
    await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
    await f.tick()
    const fresh = await f.receipt()
    assert.notEqual(fresh?.submissionAttemptId, inserted?.submissionAttemptId)
    // Delivery receipt + actual submit/turn-onset stub establish delivery, not task consumption.
    assert.equal(fresh?.state, 'inserted')
    assert.ok(f.deliveries.some(receipt => receipt.reason === 'idle_tick' && receipt.ok))
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 1)
  } finally { await f.service.close(); await f.db.close() }
})

// A lead's workspace_agent_prompt `c` is pasted as the exact directed routine form. When the pane
// starts work between paste and Enter, that paste must keep the same owned recovery as a routine
// check-in instead of becoming an unowned pending prompt (task 370dbab6).
const DIRECTED_C = 'codorq-wake: directed runtime prompt (not operator-typed) — c'
const DIRECTED_CUSTOM = 'codorq-wake: directed runtime prompt (not operator-typed) — review task 8be6644f now'
const keyCalls = (calls: string[][]) => calls.filter(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0]))
const agentAttempt = async (f: Awaited<ReturnType<typeof setup>>) =>
  (await f.service.getAgentInstanceByIdAsync(f.agent.id))?.metadata?.wakeSubmission as { state?: string; prompt?: string; submissionAttemptId?: string } | undefined
const idleAndLive = async (f: Awaited<ReturnType<typeof setup>>) => {
  f.idle()
  // The ACK window outlives the binding's live window; renew liveness without touching ownership.
  await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
  f.calls.length = 0
}

for (const recoverWith of ['codorq-wake: check-in', DIRECTED_C] as const) {
  test(`a directed routine paste refused busy-before-submit is recovered once by ${recoverWith === DIRECTED_C ? 'the same directed retry' : 'a later routine check-in'}`, async t => {
    const f = await setup(t)
    try {
      assert.equal((await f.generic(f.service, DIRECTED_C)).reason, 'target_busy_before_submit')
      const inserted = await agentAttempt(f)
      assert.equal(inserted?.state, 'inserted', 'the exact directed routine paste keeps durable ownership')
      assert.equal(inserted?.prompt, DIRECTED_C)
      assert.ok(inserted?.submissionAttemptId)
      await idleAndLive(f)
      const recovery = await f.generic(f.service, recoverWith)
      assert.equal(recovery.ok, true, JSON.stringify(recovery))
      assert.equal(f.submits(), 1)
      assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'set-buffer'), false, 'recovery submits the owned paste; it never pastes again')
      const after = await agentAttempt(f)
      assert.equal(after?.submissionAttemptId, inserted?.submissionAttemptId)
      assert.notEqual(after?.state, 'inserted', 'the attempt is consumed by its single recovery')
      f.calls.length = 0
      await f.generic(f.service, recoverWith)
      assert.equal(f.submits(), 1, 'a recovered attempt cannot authorize a second Enter')
    } finally { await f.service.close(); await f.db.close() }
  })
}

test('a directed prompt with custom text refused busy-before-submit stays unowned and is never submitted', async t => {
  const f = await setup(t)
  try {
    assert.equal((await f.generic(f.service, DIRECTED_CUSTOM)).reason, 'target_busy_before_submit')
    assert.notEqual((await agentAttempt(f))?.state, 'inserted', 'custom directed text never gains recovery ownership')
    await idleAndLive(f)
    for (const prompt of ['codorq-wake: check-in', DIRECTED_C, DIRECTED_CUSTOM]) {
      const result = await f.generic(f.service, prompt)
      assert.equal(result.ok, false, `${prompt}: ${JSON.stringify(result)}`)
    }
    assert.equal(f.submits(), 0)
    assert.deepEqual(keyCalls(f.calls), [], 'no paste, no Enter onto unowned custom text')
  } finally { await f.service.close(); await f.db.close() }
})

for (const change of ['edit', 'consume', 'rotate'] as const) {
  test(`an owned directed routine paste is not submitted after ${change}`, async t => {
    const f = await setup(t)
    try {
      assert.equal((await f.generic(f.service, DIRECTED_C)).reason, 'target_busy_before_submit')
      assert.equal((await agentAttempt(f))?.state, 'inserted')
      await idleAndLive(f)
      await f[change]()
      f.calls.length = 0
      const result = await f.generic()
      assert.equal(result.ok, false, JSON.stringify(result))
      assert.equal(f.submits(), 0)
      assert.equal(f.calls.some(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))), false, `${change} input is never submitted`)
    } finally { await f.service.close(); await f.db.close() }
  })
}

test('a lead wake prompt does not adopt an owned directed routine paste', async t => {
  const f = await setup(t)
  try {
    assert.equal((await f.generic(f.service, DIRECTED_C)).reason, 'target_busy_before_submit')
    const inserted = await agentAttempt(f)
    await idleAndLive(f)
    const result = await f.generic(f.service, 'codorq-wake: lead')
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(f.submits(), 0)
    assert.deepEqual(keyCalls(f.calls), [])
    assert.deepEqual(await agentAttempt(f), inserted, 'a non-equivalent prompt leaves the owned attempt untouched')
  } finally { await f.service.close(); await f.db.close() }
})

// Task d96ce9a3: a task-bound routine paste refused before Enter keeps ONE pane-owned authority
// across task progress, reassignment and other recipients' wakes.
const taskWake = async (f: Awaited<ReturnType<typeof setup>>, prompt?: string) => (f.service as any).sendWakeToBindingAsync({
  workspaceId: f.ws, agent: f.agent, binding: await f.service.getTerminalBinding(f.agent.id, f.ws), target: `${session}:0.1`,
  taskId: f.task.id, title: 'Task wake fixture', reason: 'assigned_not_claimed_retry', requireExecutableWork: false,
  ...(prompt ? { prompt } : {})
})
const enters = (calls: string[][]) => calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length

test('a task-bound routine busy paste is pane-owned, refused while its agent is occupied, and recovered once when idle', async t => {
  const f = await setup(t)
  try {
    assert.equal((await taskWake(f)).reason, 'target_busy_before_submit')
    const inserted = await paneAttempt(f)
    assert.equal(inserted?.state, 'inserted')
    assert.equal(await f.pending(), 0, 'the task row holds no independently actionable submit claim')
    await f.service.updateTaskAsync({ id: f.task.id, status: 'in_progress', actorAgentId: f.agent.id })
    await idleLive(f)
    // Active work keeps the durable occupation gate authoritative: refuse, keep the attempt, press nothing.
    assert.equal((await taskWake(f)).ok, false)
    assert.equal(f.submits(), 0)
    assert.deepEqual(await paneAttempt(f), inserted, 'an occupied refusal neither consumes nor rewrites ownership')
    await f.service.updateTaskAsync({ id: f.task.id, status: 'blocked', actorAgentId: f.agent.id })
    await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
    f.calls.length = 0
    const recovery = await f.generic()
    assert.equal(recovery.ok, true, JSON.stringify(recovery))
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'set-buffer'), false)
    assert.equal((await paneAttempt(f))?.submissionAttemptId, inserted?.submissionAttemptId)
    f.calls.length = 0
    await f.recover()
    await f.generic()
    assert.equal(f.submits(), 1, 'neither the task fold nor a second wake can submit again')
  } finally { await f.service.close(); await f.db.close() }
})

test('a taskless check-in that submits a task-bound pane paste gives the origin task its monitoring reference', async t => {
  const f = await setup(t)
  try {
    assert.equal((await taskWake(f)).reason, 'target_busy_before_submit')
    const inserted = await paneAttempt(f) as { submissionAttemptId?: string; originTaskId?: string } | undefined
    assert.equal(inserted?.originTaskId, f.task.id, 'the pane record keeps correlation to the task it was pasted for')
    await idleLive(f)
    const recovery = await f.generic()
    assert.equal(recovery.ok, true, JSON.stringify(recovery))
    assert.equal(f.submits(), 1)
    const receipt = await f.receipt()
    assert.equal(receipt?.submissionAttemptId, inserted?.submissionAttemptId)
    assert.equal(receipt?.state, 'verified', 'the still-assigned origin task gets initial-delivery monitoring parity')
    assert.ok(receipt?.redrivenAt)
  } finally { await f.service.close(); await f.db.close() }
})

test('a cached pane attempt is never submitted by an incompatible custom or lead wake', async t => {
  const f = await setup(t)
  try {
    assert.equal((await taskWake(f)).reason, 'target_busy_before_submit')
    // A routine retry while the pane is still busy loads the attempt into the in-memory cache.
    await f.generic()
    assert.equal(f.submits(), 0)
    await idleLive(f)
    for (const prompt of ['codorq-wake: directed runtime prompt (not operator-typed) — review the new evidence first', 'codorq-wake: lead']) {
      const result = await taskWake(f, prompt)
      assert.equal(result.ok, false, `${prompt}: ${JSON.stringify(result)}`)
    }
    assert.equal(f.submits(), 0)
    assert.equal(enters(f.calls), 0, 'an incompatible wake cannot submit the cached routine paste')
    assert.equal((await paneAttempt(f))?.state, 'inserted')
    const recovery = await f.generic()
    assert.equal(recovery.ok, true, JSON.stringify(recovery))
    assert.equal(f.submits(), 1, 'the compatible routine wake still owns exactly one submit')
  } finally { await f.service.close(); await f.db.close() }
})

test('reassignment and another recipient\'s task wake neither erase nor claim the pane-owned paste', async t => {
  const f = await setup(t)
  try {
    assert.equal((await taskWake(f)).reason, 'target_busy_before_submit')
    const inserted = await paneAttempt(f)
    const other = await f.service.registerAgentInstance({ workspaceId: f.ws, family: 'codex', roles: ['dev'], sessionId: 'session-other' })
    await f.service.updateTaskAsync({ id: f.task.id, metadata: { assignedAgentId: other.id } })
    assert.deepEqual(await paneAttempt(f), inserted, 'task reassignment leaves the pane authority intact')
    await idleLive(f)
    // The original pane's routine scheduler check-in still owns exactly one submit.
    const recovery = await f.generic()
    assert.equal(recovery.ok, true, JSON.stringify(recovery))
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
    assert.notEqual((await f.receipt())?.state, 'verified', 'no monitoring reference for a task that is no longer this agent\'s')
  } finally { await f.service.close(); await f.db.close() }
})

test('concurrent routine wakes recover a pane-owned task paste at most once', async t => {
  const f = await setup(t)
  try {
    assert.equal((await taskWake(f)).reason, 'target_busy_before_submit')
    await idleLive(f)
    await Promise.all([taskWake(f), f.generic(), taskWake(f)])
    assert.equal(f.submits(), 1)
    assert.equal(enters(f.calls), 1)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
  } finally { await f.service.close(); await f.db.close() }
})

test('a custom task prompt refused busy-before-submit gains no owner anywhere and is never submitted', async t => {
  const f = await setup(t)
  try {
    const custom = 'codorq-wake: directed runtime prompt (not operator-typed) — review the new evidence first'
    assert.equal((await taskWake(f, custom)).reason, 'target_busy_before_submit')
    assert.notEqual((await paneAttempt(f))?.state, 'inserted')
    assert.equal(await f.pending(), 0)
    await idleLive(f)
    await taskWake(f)
    await f.generic()
    await f.recover()
    assert.equal(f.submits(), 0)
    assert.equal(enters(f.calls), 0)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
  } finally { await f.service.close(); await f.db.close() }
})

test('an unclaimed pane-owned redrive is released once with one lead attention and no further keys', async t => {
  const f = await setup(t)
  try {
    assert.equal((await taskWake(f)).reason, 'target_busy_before_submit')
    const inserted = await paneAttempt(f)
    await idleLive(f)
    // A taskless routine check-in performs the single owned submit for the task-bound paste.
    assert.equal((await f.generic()).ok, true)
    assert.equal(f.submits(), 1)
    assert.equal((await f.receipt())?.state, 'verified')
    const attention = () => f.service.listChannelHistory(`workspace/${f.ws}/lead`, 200)
      .filter(row => row.metadata?.kind === 'assigned_not_claimed' && row.metadata?.taskId === f.task.id &&
        row.metadata?.bindingResult === 'submitted_wake_unclaimed')
    // Before the claim deadline the existing fold only waits.
    f.calls.length = 0
    await f.recover()
    assert.equal(attention().length, 0)
    // The agent never claims. Past the existing timeout, AC6 releases exactly as for an initial delivery.
    f.claimRetryDue()
    await f.recover()
    const released = await f.service.getTaskByIdAsync(f.task.id)
    const submission = released?.metadata?.wakeSubmission as { state?: string; submissionAttemptId?: string; releasedAgentId?: string } | undefined
    assert.equal(submission?.state, 'abandoned')
    assert.equal(submission?.submissionAttemptId, inserted?.submissionAttemptId)
    assert.equal(submission?.releasedAgentId, f.agent.id)
    assert.equal(released?.metadata?.assignedAgentId, undefined, 'the unclaimed pin is released for role-pull')
    assert.equal((released?.metadata?.wakeSubmissionRecovery as { reason?: string } | undefined)?.reason, 'submitted_wake_unclaimed')
    assert.equal(attention().length, 1)
    // One-shot: a repeated fold neither re-alerts nor touches the pane.
    await f.recover()
    assert.equal(attention().length, 1)
    assert.equal(f.submits(), 1)
    assert.deepEqual(keyCalls(f.calls), [], 'release and attention press no keys')
    assert.equal((await paneAttempt(f))?.state, 'verified', 'the pane attempt stays consumed; nothing can submit it again')
  } finally { await f.service.close(); await f.db.close() }
})

test('the every-tick pane recovery refuses without executable work and keeps the attempt until work returns', async t => {
  const f = await setup(t)
  try {
    await f.tick()
    const inserted = await paneAttempt(f)
    assert.equal(inserted?.state, 'inserted')
    const other = await f.service.registerAgentInstance({ workspaceId: f.ws, family: 'codex', roles: ['dev'], sessionId: 'session-elsewhere' })
    // The origin task moves away and the original idle worker has no other eligible work.
    await f.service.updateTaskAsync({ id: f.task.id, metadata: { assignedAgentId: other.id } })
    await idleLive(f)
    await f.tick()
    await f.tick()
    assert.equal(f.submits(), 0, 'no executable work, no autonomous Enter')
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
    assert.equal((await paneAttempt(f))?.state, 'inserted', 'the refused attempt keeps its single pane authority')
    // Eligible work returns: the same retained attempt is submitted exactly once, with no repaste.
    await f.service.updateTaskAsync({ id: f.task.id, metadata: { assignedAgentId: f.agent.id } })
    await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
    f.calls.length = 0
    await f.tick()
    await f.tick()
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
    assert.equal((await paneAttempt(f))?.submissionAttemptId, inserted?.submissionAttemptId)
  } finally { await f.service.close(); await f.db.close() }
})

test('work removed during the redriven CAS is renewed before the submit-only write: no Enter, authority kept', async t => {
  const f = await setup(t)
  try {
    await f.tick()
    const inserted = await paneAttempt(f)
    assert.equal(inserted?.state, 'inserted')
    const other = await f.service.registerAgentInstance({ workspaceId: f.ws, family: 'codex', roles: ['dev'], sessionId: 'session-elsewhere' })
    const service = f.service as any
    const update = service.updateWakeSubmissionStateAsync.bind(service)
    let removed = false
    service.updateWakeSubmissionStateAsync = async (input: any) => {
      const result = await update(input)
      if (input.state === 'redriven' && result && !removed) {
        removed = true
        // Initial admission already passed; the eligible work disappears after the durable marker.
        await f.service.updateTaskAsync({ id: f.task.id, metadata: { assignedAgentId: other.id } })
      }
      return result
    }
    await idleLive(f)
    await f.tick()
    assert.equal(removed, true, 'the schedule reached the redriven marker after initial admission')
    assert.equal(f.submits(), 0, 'stale admission cannot reach the native submit')
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
    assert.equal((await paneAttempt(f))?.state, 'inserted', 'no key was sent, so the single pane authority is handed back')
    const lost = () => f.service.listChannelHistory(`workspace/${f.ws}/lead`, 200)
      .filter(row => row.metadata?.reason === 'redrive_authority_lost_before_submit')
    assert.equal(lost().length, 1)
    service.updateWakeSubmissionStateAsync = update
    await f.service.updateTaskAsync({ id: f.task.id, metadata: { assignedAgentId: f.agent.id } })
    await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
    f.calls.length = 0
    await f.tick()
    await f.tick()
    assert.equal(f.submits(), 1, 'eligible work recovers the same attempt exactly once')
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
    assert.equal((await paneAttempt(f))?.submissionAttemptId, inserted?.submissionAttemptId)
  } finally { await f.service.close(); await f.db.close() }
})

// Task 41574a55: 13 Nov logs show 1202 deferred lead wakes with processStillBound=false;
// the original failed identity subcondition is unknown. Native replacement below is a
// deterministic fixture mechanism for that refusal shape, not a proven incident cause.
const supervisionProbe = async (f: Awaited<ReturnType<typeof setup>>) => {
  const diagnostics: Array<Record<string, unknown>> = []
  const service = f.service as any
  const log = service.logSchedulerDiagnostic.bind(service)
  service.logSchedulerDiagnostic = (level: string, event: string, data: Record<string, unknown>) => {
    if (event === 'lead-supervision-inserted-recovery') diagnostics.push(data)
    return log(level, event, data)
  }
  const wake = async () => service.sendWakeToBindingAsync({
    workspaceId: f.ws, agent: f.agent, binding: await f.service.getTerminalBinding(f.agent.id, f.ws), target: `${session}:0.1`,
    taskId: `scheduler-${f.agent.id}`, title: 'Lead supervision fixture', reason: 'channel_attention_direct_agent_audience',
    requireExecutableWork: false, prompt: 'codorq-wake: check-in', routineLeadSupervisionPeriodAt: 1
  }) as Promise<{ ok: boolean; reason?: string }>
  return { diagnostics, wake }
}
const keys = (f: Awaited<ReturnType<typeof setup>>) => f.calls.filter(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0]))
const insertedThenIdleLive = async (f: Awaited<ReturnType<typeof setup>>) => {
  assert.equal((await f.generic()).reason, 'target_busy_before_submit')
  assert.equal((await paneAttempt(f))?.state, 'inserted')
  f.idle()
  await f.service.refreshTerminalBindingHeartbeatAsync(f.agent.id, f.ws)
  assert.equal((await f.service.getTerminalBinding(f.agent.id, f.ws))?.status, 'live')
}
const recoveryNotices = (f: Awaited<ReturnType<typeof setup>>, topic: string) =>
  f.service.listChannelHistory(`workspace/${f.ws}/${topic}`, 100)
    .filter(row => row.metadata?.kind === 'inserted_wake_recovery')
const noticeReasons = (f: Awaited<ReturnType<typeof setup>>, topic: string) => recoveryNotices(f, topic).map(row => row.metadata?.reason)

test('a proven Codex native generation change retires the obsolete inserted attempt instead of deferring every later wake', async t => {
  const f = await setup(t)
  try {
    await insertedThenIdleLive(f)
    f.replaceCli()
    f.calls.length = 0
    const probe = await supervisionProbe(f)
    const first = await probe.wake()
    assert.deepEqual({ identityUnchanged: probe.diagnostics[0]?.identityUnchanged, processStillBound: probe.diagnostics[0]?.processStillBound },
      { identityUnchanged: true, processStillBound: false }, 'the live-binding shape of the 13 Nov refusals')
    assert.equal(first.reason, 'inserted_generic_wake_obsolete')
    assert.equal((await paneAttempt(f))?.state, 'stale', 'the obsolete attempt is retired durably, so a restart cannot re-adopt it')
    assert.deepEqual(keys(f), [], 'retiring sends no keys')
    // Newest first: the paste itself already left inserted_waiting_for_native_idle; retiring adds one notice.
    assert.deepEqual(noticeReasons(f, 'lead'), ['native_generation_changed', 'inserted_waiting_for_native_idle'])

    const second = await probe.wake()
    assert.notEqual(second.reason, 'inserted_generic_wake_recovery_deferred', 'later wakes reach ordinary guarded delivery')
    assert.equal(keys(f).some(c => c[0] === 'paste-buffer'), false, 'ordinary delivery does not paste over the leftover prompt')
    assert.deepEqual(noticeReasons(f, 'lead'), ['native_generation_changed', 'inserted_waiting_for_native_idle'], 'the escalation is not repeated')

    f.consume()
    f.claimRetryDue()
    // Background timers are off here; run the scheduler's ack-timeout sweep that clears the
    // original paste's unanswered reservation in production.
    await (f.service as any).checkPendingAcksAsync()
    const delivered = await probe.wake()
    assert.equal(delivered.ok, true, JSON.stringify(delivered))
    assert.equal(f.submits(), 1)
  } finally { await f.service.close(); await f.db.close() }
})

test('failed durable retirement retains the attempt and gives the operator one truthful notice without keys', async t => {
  const f = await setup(t)
  const service = f.service as any
  const update = service.updateWakeSubmissionStateAsync.bind(service)
  try {
    await f.service.updateAgentInstanceAsync({ agentId: f.agent.id, roles: ['lead', 'dev'] })
    await f.service.setWorkspaceLeadAsync({ workspaceId: f.ws, agentId: f.agent.id, actorAgentId: f.agent.id, trigger: 'manual', leadState: 'locked' })
    await insertedThenIdleLive(f)
    const before = await paneAttempt(f)
    assert.ok(before?.submissionAttemptId)
    const binding = await f.service.getTerminalBinding(f.agent.id, f.ws)
    assert.ok(binding)
    let failedWrites = 0
    service.updateWakeSubmissionStateAsync = async (input: any) => {
      if (input.state === 'stale' && input.submissionAttemptId === before?.submissionAttemptId) {
        failedWrites++
        return false
      }
      return update(input)
    }
    f.replaceCli()
    f.calls.length = 0
    const probe = await supervisionProbe(f)
    // Recovery lazily adopts the persisted attempt; the initial paste does not populate the map.
    const first = await probe.wake()
    assert.equal(first.reason, 'inserted_generic_wake_recovery_deferred')
    const held = service.insertedUnsubmittedWakes.get(binding.id)
    assert.ok(held)
    for (let i = 0; i < 3; i++) {
      const result = i === 0 ? first : await probe.wake()
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'inserted_generic_wake_recovery_deferred')
      assert.deepEqual(await paneAttempt(f), before, 'failed retirement leaves the durable inserted attempt unchanged')
      assert.equal(service.insertedUnsubmittedWakes.get(binding.id), held, 'failed retirement keeps the same in-memory owner')
      assert.deepEqual(keys(f), [], 'neither retirement failure nor repeated ticks send keys')
      const notices = recoveryNotices(f, 'instructions')
      assert.deepEqual(noticeReasons(f, 'instructions'), ['native_generation_retirement_failed', 'inserted_waiting_for_native_idle'])
      assert.deepEqual(notices[0].metadata?.audience, [{ type: 'operator' }])
      assert.match(notices[0].message, /could not confirm durable retirement/)
      assert.match(notices[0].message, /recovery entry is retained and this wake remains deferred/)
      assert.match(notices[0].message, /No keys were sent/)
      assert.match(notices[0].message, /operator inspect runtime storage and the binding/)
      assert.doesNotMatch(notices[0].message, /Codorq retired that attempt|later wakes use the normal guarded path/)
      assert.equal(recoveryNotices(f, 'lead').length, 0)
    }
    assert.equal(failedWrites, 3, 'each tick reaches the injected false retirement, without repeating the notice')
    assert.equal(f.submits(), 0)
    service.updateWakeSubmissionStateAsync = update
    assert.equal((await probe.wake()).reason, 'inserted_generic_wake_obsolete', 'confirmed retirement can still recover the held attempt')
    assert.equal((await paneAttempt(f))?.state, 'stale')
    assert.equal(service.insertedUnsubmittedWakes.has(binding.id), false)
    assert.deepEqual(keys(f), [])
    assert.equal(recoveryNotices(f, 'instructions').length, 2, 'the attempt keeps its one-shot escalation')
  } finally {
    service.updateWakeSubmissionStateAsync = update
    await f.service.close()
    await f.db.close()
  }
})

test('an unavailable Codex identity keeps the inserted attempt deferred and owned', async t => {
  const f = await setup(t)
  try {
    await insertedThenIdleLive(f)
    const before = await paneAttempt(f)
    f.hideCli()
    f.calls.length = 0
    const probe = await supervisionProbe(f)
    for (let i = 0; i < 3; i++) assert.equal((await probe.wake()).reason, 'inserted_generic_wake_recovery_deferred')
    assert.deepEqual(await paneAttempt(f), before, 'unknown identity is not proof the attempt is obsolete')
    assert.deepEqual(keys(f), [])
  } finally { await f.service.close(); await f.db.close() }
})

test('a stuck lead wake is escalated to the operator, not to the lead itself', async t => {
  const f = await setup(t)
  try {
    await f.service.updateAgentInstanceAsync({ agentId: f.agent.id, roles: ['lead', 'dev'] })
    await f.service.setWorkspaceLeadAsync({ workspaceId: f.ws, agentId: f.agent.id, actorAgentId: f.agent.id, trigger: 'manual', leadState: 'locked' })
    await insertedThenIdleLive(f)
    f.replaceCli()
    const probe = await supervisionProbe(f)
    assert.equal((await probe.wake()).reason, 'inserted_generic_wake_obsolete')
    const notices = recoveryNotices(f, 'instructions')
    assert.deepEqual(noticeReasons(f, 'instructions'), ['native_generation_changed', 'inserted_waiting_for_native_idle'])
    assert.deepEqual(notices[0].metadata?.audience, [{ type: 'operator' }])
    assert.equal(recoveryNotices(f, 'lead').length, 0)
  } finally { await f.service.close(); await f.db.close() }
})
