import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { sendTextToTargetWithEnterVerificationAsync, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const prompt = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const rule = '─'.repeat(60)
// Composer rows and Gemini footer follow the observed Gamma %28 rendering. The
// permission fixture is the sanitized current capture; idle/busy frames are controlled.
const screen = (content: string, above = '  Previous check-in completed.', footer = '') =>
  `${above}\n${rule}\n> ${content}\n${rule}\n${footer}                 accept-edits · Gemini 3.8 Flash · medium\n`
const submitted = screen('', `> ${prompt}\n⣷  Calling MCP tool...`, 'esc to cancel')
const dialog = readFileSync(new URL('./fixtures/antigravity-delayed-submit/permission.txt', import.meta.url), 'utf8')

function fixture(options: { afterDelay?: string; afterFirst?: string; busyAfterFirst?: boolean; acceptFirst?: boolean; ignoreRetry?: boolean; history?: string } = {}) {
  const calls: string[][] = []
  let capture = screen('', options.history)
  let submits = 0
  let cliPid = 301
  let panePid = 300
  let delayed = false
  let authorized = true
  let authorityReads = 0
  let readable = true
  const runner: TmuxRunner = args => {
    calls.push([...args])
    if (args[0] === 'paste-buffer') capture = screen(prompt, options.history)
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
      submits++
      if (options.acceptFirst || (delayed && submits === 2 && !options.ignoreRetry)) capture = submitted
      else if (options.afterFirst) capture = options.afterFirst
      else if (options.busyAfterFirst) capture = screen(prompt, '⣷  Calling MCP tool...', 'esc to cancel')
    }
    return { status: args[0] === 'capture-pane' && !readable ? 1 : 0, stderr: '', stdout:
      args[0] === 'capture-pane' ? capture
      : args.includes('#{pane_id}|#{pane_pid}') ? `%28|${panePid}`
      : args.includes('#{pane_current_command}') ? 'agy' : args.includes('#{pane_pid}') ? String(panePid) : '' }
  }
  const opts = { family: 'antigravity', refuseSubmitWhileBusy: true, settleMs: 1, delayedRetryMs: 1200,
    processLister: () => [{ pid: panePid, ppid: 1, command: 'zsh' }, { pid: cliPid, ppid: panePid, command: 'agy' }],
    verifyRetryState: async () => { authorityReads++; return authorized },
    sleeper: (ms: number) => {
      if (ms === 1200) { delayed = true; capture = options.afterDelay ?? screen(prompt) }
    }
  }
  return { runner, opts, calls, submits: () => submits, authorityReads: () => authorityReads,
    changeProcess: () => { cliPid++ }, changePane: () => { panePid++ }, changeSession: () => { authorized = false },
    unreadable: () => { readable = false }, restore: () => { capture = screen(prompt) }, edit: () => { capture = screen(`${prompt} wait for me`) } }
}

test('ignored Antigravity initial Enter gets one delayed verified Enter and no repaste', async () => {
  const f = fixture()
  const result = await sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts)
  assert.equal(result.status, 'delivered')
  assert.equal(f.submits(), 2)
  assert.equal(f.authorityReads(), 2)
  assert.deepEqual(result.attempts.map(a => a.action), ['paste', 'initial_enter', 'delayed_verify', 'delayed_enter_retry'])
  assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  assert.equal(f.calls.some(c => c.includes('C-u') || c.includes('-l')), false)
})

test('busy after initial Enter is observed until idle before the one owned retry', async () => {
  const f = fixture({ busyAfterFirst: true })
  assert.equal((await sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts)).status, 'delivered')
  assert.equal(f.submits(), 2)
})

test('successful first Antigravity submission does not authorize a second key', async () => {
  const f = fixture({ acceptFirst: true })
  assert.equal((await sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts)).status, 'delivered')
  assert.equal(f.submits(), 1)
  assert.equal(f.authorityReads(), 0)
})

test('the observed current Gamma permission dialog receives no paste or submit key', async () => {
  const f = fixture()
  const runner: TmuxRunner = args => args[0] === 'capture-pane'
    ? { status: 0, stdout: dialog, stderr: '' } : f.runner(args)
  await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, runner, f.opts), TmuxDeliveryFailed)
  assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
})

test('late submitted turn is verified after consumed input without a blank Enter', async () => {
  const f = fixture({ afterDelay: submitted })
  assert.equal((await sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts)).status, 'delivered')
  assert.equal(f.submits(), 1)
})

for (const [name, capture] of Object.entries({
  edited: screen(`${prompt} wait for me`), clipped: screen(prompt.slice(0, 45)), consumed: screen(''),
  busy: screen(prompt, '⣷  Calling MCP tool...', 'esc to cancel'), permission: dialog,
  oldEcho: screen('', `> ${prompt}\n  Previous check-in completed.`)
})) {
  test(`delayed ${name} frame receives no retry or second paste`, async () => {
    const f = fixture({ afterDelay: capture, history: name === 'oldEcho' ? `> ${prompt}\n  Previous check-in completed.` : undefined })
    await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts), TmuxDeliveryFailed)
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  })
}

for (const change of ['changeProcess', 'changePane', 'changeSession', 'unreadable'] as const) {
  test(`delayed ${change} cannot authorize another Enter`, async () => {
    const f = fixture()
    const sleep = f.opts.sleeper
    f.opts.sleeper = ms => { sleep(ms); if (ms === 1200) f[change]() }
    await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts))
    assert.equal(f.submits(), 1)
  })
}

test('an operator edit during asynchronous identity renewal is preserved', async () => {
  const f = fixture()
  f.opts.verifyRetryState = async () => { f.edit(); return true }
  await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts), TmuxDeliveryFailed)
  assert.equal(f.submits(), 1)
})

test('a native restart during the final Enter-only preflight is refused', async () => {
  const f = fixture()
  let identityReads = 0
  const runner: TmuxRunner = args => {
    if (args.includes('#{pane_id}|#{pane_pid}') && ++identityReads === 5) f.changeProcess()
    return f.runner(args)
  }
  await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, runner, f.opts), TmuxDeliveryFailed)
  assert.equal(f.submits(), 1)
})

test('typing during the final native process proof cannot receive a retry key', async () => {
  const f = fixture()
  let identityReads = 0
  const runner: TmuxRunner = args => {
    if (args.includes('#{pane_id}|#{pane_pid}') && ++identityReads === 6) f.edit()
    return f.runner(args)
  }
  await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, runner, f.opts), TmuxDeliveryFailed)
  assert.equal(f.submits(), 1)
})

test('an ignored delayed Enter remains failed with exactly two keys total', async () => {
  const f = fixture({ ignoreRetry: true })
  await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts), TmuxDeliveryFailed)
  assert.equal(f.submits(), 2)
})

for (const [name, firstFrame] of Object.entries({ consumed: screen(''), edited: screen(`${prompt} wait`) })) {
  test(`initially ${name} input restored to identical text does not restore paste ownership`, async () => {
    const f = fixture({ afterFirst: firstFrame })
    await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, f.opts), TmuxDeliveryFailed)
    assert.equal(f.submits(), 1)
  })
}


for (const change of ['none', 'session', 'binding', 'work'] as const) {
  test(`runtime delayed retry renews durable ${change} state before its only extra key`, async () => {
    const f = fixture()
    const db = await createTestMemoryDb()
    let mutate = () => {}
    const service = new MemoryService(db, { namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false,
      semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
      schedulerDisabled: true, tmuxRunner: f.runner, processLister: f.opts.processLister,
      tmuxDeliverySleeper: ms => { f.opts.sleeper(ms); if (ms === 1200) mutate() } })
    try {
      const wsId = `ws-agy-delayed-${change}`
      service.upsertWorkspace({ id: wsId, title: 'Delayed native delivery', paths: ['/tmp/ag-delayed'] })
      const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-agy-delayed' })
      await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-agy-delayed' })
      const task = service.createTask({ listId: `work::workspace-${wsId}`, title: 'Owned implementation', status: 'ready', actorAgent: 'human',
        metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'], executionReady: true, acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
      const binding = await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-agy-delayed', tmuxSessionName: 'tns-agy-delayed', tmuxWindowIndex: 0, tmuxPaneIndex: 0 })
      mutate = () => {
        if (change === 'session') db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('rotated', agent.id)
        if (change === 'binding') db.raw().prepare('UPDATE terminal_bindings SET session_id = ? WHERE id = ?').run('rotated', binding.id)
        if (change === 'work') db.raw().prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(task.id)
        const internals = service as any
        internals.invalidateCaches(wsId)
      }
      const result = await (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target: 'tns-agy-delayed:0.0',
        taskId: task.id, title: task.title, reason: 'assigned_claim', prompt })
      assert.equal(result.ok, change === 'none')
      assert.equal(f.submits(), change === 'none' ? 2 : 1)
      assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    } finally { await db.close() }
  })
}

for (const [name, observed] of Object.entries({
  edited: screen(`${prompt} wait for me`), consumed: screen(''), clipped: screen(prompt.slice(0, 45)), permission: dialog
})) {
  test(`observed delayed ${name} cannot regain retry ownership during recipient renewal`, async () => {
    const f = fixture({ afterDelay: observed })
    await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, f.runner, { ...f.opts,
      verifyRecipientState: async () => { f.restore(); return true } }), TmuxDeliveryFailed)
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  })
}

test('an unreadable delayed capture cannot regain ownership after recipient renewal', async () => {
  const f = fixture()
  let delayReached = false
  const runner: TmuxRunner = args => {
    if (delayReached && args[0] === 'capture-pane') {
      return { status: 0, stdout: '', stderr: '' }
    }
    return f.runner(args)
  }
  await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%28', prompt, runner, { ...f.opts,
    sleeper: ms => { f.opts.sleeper(ms); if (ms === 1200) delayReached = true },
    verifyRecipientState: async () => { delayReached = false; f.restore(); return true } }), TmuxDeliveryFailed)
  assert.equal(f.submits(), 1)
})

test('a consumed delayed frame can still gain a verified late ACK without another key', async () => {
  const f = fixture({ afterDelay: screen('') })
  let acknowledged = false
  const runner: TmuxRunner = args => acknowledged && args[0] === 'capture-pane'
    ? { status: 0, stdout: submitted, stderr: '' } : f.runner(args)
  const result = await sendTextToTargetWithEnterVerificationAsync('%28', prompt, runner, { ...f.opts,
    verifyRecipientState: async () => { acknowledged = true; return true } })
  assert.equal(result.status, 'delivered')
  assert.equal(f.submits(), 1)
})
