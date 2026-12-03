import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

// Exercise the actual delivery entry fence without a database, process lookup or
// native terminal. The blocked inner delivery models its first asynchronous read.
function fixture() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const calls: unknown[] = []
  const audits: { kind: string; reason: string }[] = []
  const service = Object.create(MemoryService.prototype) as any
  service.activeWakeDeliveries = new Set<string>()
  // Audit persistence is outside this database-free fence fixture. Keep its observable event.
  service.recordSchedulerWakeAsync = async (input: { kind: string; reason: string }) => { audits.push(input) }
  service.sendWakeToBindingWithCadenceAsync = async (input: unknown) => {
    calls.push(input)
    await waiting
    return { ok: true }
  }
  const input = { workspaceId: 'fixture', agent: { family: 'codex' },
    binding: { id: 'binding', tmuxPaneId: '%fixture' }, target: 'session:0.1',
    taskId: 'task', reason: 'assigned', prompt: 'codorq-wake: check-in' }
  return { service, input, calls, audits, release }
}

for (const prompt of ['codorq-wake: check-in', 'codorq-wake: directed runtime prompt (not operator-typed) — c', 'c']) {
  test(`concurrent generic/task/direct delivery cannot enter twice: ${prompt}`, async () => {
    const f = fixture()
    const first = f.service.sendWakeToBindingAsync(f.input)
    try {
      const result = await f.service.sendWakeToBindingAsync({ ...f.input,
        taskId: 'operator-prompt', reason: 'directed', prompt,
        binding: { ...f.input.binding, id: 'replacement-address' }, target: '%fixture' })
      assert.deepEqual(result, { ok: false, reason: 'wake_delivery_in_progress' })
      assert.deepEqual(f.audits.map(({ kind, reason }) => ({ kind, reason })),
        [{ kind: 'deduped', reason: 'wake_delivery_in_progress' }])
      assert.equal(f.calls.length, 1, 'no second capture/paste/recovery path starts')
    } finally { f.release(); await first }
    assert.deepEqual(await f.service.sendWakeToBindingAsync(f.input), { ok: true })
    assert.equal(f.calls.length, 2, 'later ticks still run all existing composer guards')
  })
}

test('lifecycle override and another workspace cannot overlap the same stable pane', async () => {
  const f = fixture()
  const first = f.service.sendWakeToBindingAsync(f.input)
  try {
    assert.deepEqual(await f.service.sendWakeToBindingAsync({ ...f.input,
      workspaceId: 'other', prompt: 'codorq-compact: context at 90%',
      allowBusyPaneDelivery: true, overrideUnackableWake: true }),
    { ok: false, reason: 'wake_delivery_in_progress' })
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.audits.map(({ kind, reason }) => ({ kind, reason })),
      [{ kind: 'deduped', reason: 'wake_delivery_in_progress' }])
  } finally { f.release(); await first }
})

test('a failed delivery releases only its own fence', async () => {
  const f = fixture()
  f.service.sendWakeToBindingWithCadenceAsync = async () => { throw new Error('injected refusal') }
  await assert.rejects(f.service.sendWakeToBindingAsync(f.input), /injected refusal/)
  assert.equal(f.service.activeWakeDeliveries.size, 0)
  f.service.sendWakeToBindingWithCadenceAsync = async () => ({ ok: true })
  assert.deepEqual(await f.service.sendWakeToBindingAsync(f.input), { ok: true })
})

test('independent panes and durable-only attention do not share the fence', async () => {
  const f = fixture()
  const first = f.service.sendWakeToBindingAsync(f.input)
  const other = f.service.sendWakeToBindingAsync({ ...f.input,
    binding: { id: 'other', tmuxPaneId: '%other' }, target: '%other' })
  const attention = f.service.sendWakeToBindingAsync({ ...f.input, skipTerminalInjection: true })
  assert.equal(f.calls.length, 3)
  f.release()
  await Promise.all([first, other, attention])
  assert.equal(f.service.activeWakeDeliveries.size, 0)
})

for (const taskBound of [false, true]) {
  test(`a current inserted record grants one recorded recovery, taskBound=${taskBound}`, async () => {
    const service = Object.create(MemoryService.prototype) as any
    let writes = 0
    let record = { state: 'inserted', submissionAttemptId: 'attempt', bindingId: 'binding',
      sessionId: 'session', agentId: 'agent', retiredAt: undefined as string | undefined }
    service.getTaskByIdAsync = async () => taskBound ? { metadata: { wakeSubmission: record } } : null
    service.getAgentInstanceByIdAsync = async () => ({ id: 'agent', sessionId: 'session', metadata: { wakeSubmission: record } })
    service.writeSchedulerTaskStateAsync = async (_workspace: string, _task: unknown, update: any) => {
      writes++; record = update.metadata.wakeSubmission; return true
    }
    service.updateAgentInstanceAsync = async (update: any) => { writes++; record = update.metadata.wakeSubmission; return {} }
    const input = { workspaceId: 'fixture', agentId: 'agent', taskId: 'task',
      bindingId: 'binding', sessionId: 'session', submissionAttemptId: 'attempt', state: 'redriven' }
    assert.equal(await service.updateWakeSubmissionStateAsync(input), true)
    assert.equal(await service.updateWakeSubmissionStateAsync(input), false)
    record = { ...record, state: 'inserted', retiredAt: '2026-11-01T00:00:00Z' }
    assert.equal(await service.updateWakeSubmissionStateAsync(input), false)
    assert.equal(writes, 1)
  })
  for (const state of ['redriven', 'verified', 'stale', 'abandoned']) {
    test(`retained ownership cannot rearm ${state} recovery, taskBound=${taskBound}`, async () => {
      const service = Object.create(MemoryService.prototype) as any
      let writes = 0
      const record = { state, submissionAttemptId: 'attempt', bindingId: 'binding',
        sessionId: 'session', agentId: 'agent' }
      service.getTaskByIdAsync = async () => taskBound ? { metadata: { wakeSubmission: record } } : null
      service.getAgentInstanceByIdAsync = async () => ({ id: 'agent', sessionId: 'session', metadata: { wakeSubmission: record } })
      service.writeSchedulerTaskStateAsync = async () => { writes++; return true }
      service.updateAgentInstanceAsync = async () => { writes++; return {} }
      assert.equal(await service.updateWakeSubmissionStateAsync({ workspaceId: 'fixture',
        agentId: 'agent', taskId: 'task', bindingId: 'binding', sessionId: 'session',
        submissionAttemptId: 'attempt', state: 'redriven' }), false)
      assert.equal(writes, 0, 'matching attempt ID alone cannot authorize another Enter')
    })
  }
}

for (const content of ['codorq-wake: check-in', 'codorq-wake: check-in'.repeat(2),
  'codorq-wake: directed runtime prompt (not operator-typed) — c', 'c',
  'codorq-wake: check-in wait, do not submit', 'codorq-wake:\n  check-in',
  'check-in']) {
  test(`final paste fence preserves pending, edited, wrapped or clipped input: ${JSON.stringify(content)}`, () => {
    const calls: string[][] = []
    const runner: TmuxRunner = args => {
      calls.push([...args])
      return { status: 0, stderr: '', stdout: args[0] === 'capture-pane'
        ? `Worked for 12s\n\n› ${content}\n\n  GPT-6-Luna medium · Context 64% used\n`
        : args.at(-1) === '#{pane_width}:#{pane_height}' ? '40:20' : '' }
    }
    for (const prompt of ['codorq-wake: check-in', 'c']) {
      assert.throws(() => sendTextToTargetWithEnterVerification('%fixture', prompt, runner,
        { family: 'codex', refuseSubmitWhileBusy: true, settleMs: 0, delayedRetryMs: 0 }), TmuxDeliveryFailed)
    }
    assert.deepEqual(calls.filter(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), [])
  })
}
