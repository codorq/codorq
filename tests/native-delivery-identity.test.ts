process.env.NODE_ENV = 'test'
// Task eddf98ca: a directed Codex wake was pasted, then refused target_identity_changed before
// Enter. The native identity counted every descendant whose command contained "codex" anywhere,
// including helpers (the Computer Use MCP client under "Codex Computer Use.app", and
// codex-code-mode-host under @openai/codex/) that start and exit during a live session. The process
// shapes below are the ones read from the incident pane; PIDs are fixture values.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  readNativeDeliveryIdentity, sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type PaneProcessInfo, type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'fixture')

const VENDOR = `${macHome}/.nvm/versions/node/v22.21.1/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin`
const SHELL = { pid: 300, ppid: 1, command: '-zsh' }
const CLI = { pid: 301, ppid: 300, command: `${VENDOR}/codex --no-daemon` }
const CODE_MODE_HOST = { pid: 302, ppid: 301, command: `${VENDOR}/codex-code-mode-host` }
const COMPUTER_USE = { pid: 303, ppid: 301, command: `${macHome}/.codex/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient computer-history mcp` }
const TOOL_SHELL = { pid: 304, ppid: 301, command: '/bin/zsh -lc rg -n codex src' }

const runnerFor = (pane = '%3', pid = 300): TmuxRunner => args =>
  ({ status: 0, stdout: args.at(-1) === '#{pane_id}|#{pane_pid}' ? `${pane}|${pid}` : '', stderr: '' })

test('only the Codex CLI executable is native identity, not helpers whose paths mention codex', () => {
  const steady = [SHELL, CLI]
  const busy = [SHELL, CLI, CODE_MODE_HOST, COMPUTER_USE, TOOL_SHELL]
  assert.equal(readNativeDeliveryIdentity('%3', 'codex', runnerFor(), () => steady), '%3|300|301')
  assert.equal(readNativeDeliveryIdentity('%3', 'codex', runnerFor(), () => busy), '%3|300|301', 'helpers starting do not change identity')
  for (const command of ['codex', 'codex --no-daemon', 'node /provider/codex', '/usr/local/bin/node /provider/codex resume x', '/opt/vendor/codex', 'node /opt/lib/codex.js --no-daemon']) {
    assert.equal(readNativeDeliveryIdentity('%3', 'codex', runnerFor(), () => [SHELL, { pid: 310, ppid: 300, command }]), '%3|300|310', command)
  }
  for (const command of [CODE_MODE_HOST.command, COMPUTER_USE.command, TOOL_SHELL.command, 'node /opt/codex-tools/server.js']) {
    assert.equal(readNativeDeliveryIdentity('%3', 'codex', runnerFor(), () => [SHELL, { pid: 310, ppid: 300, command }]), null, command)
  }
  assert.equal(readNativeDeliveryIdentity('%3', 'codex', runnerFor(), () => [SHELL, CLI, { pid: 401, ppid: 1, command: 'codex' }]), '%3|300|301', 'outside the pane is ignored')
})

const prompt = 'codorq-wake: check-in'
const screen = (input = '') => `Worked for 12s • 19:22\n\n› ${input}\n\n  GPT-6-Luna medium · Context 64% used\n`

function delivery(afterPaste: (rows: PaneProcessInfo[]) => PaneProcessInfo[] | 'throw') {
  let content = ''
  let buffer = ''
  let pasted = false
  let turn = false
  const calls: string[][] = []
  const runner: TmuxRunner = args => {
    calls.push([...args])
    if (args[0] === 'capture-pane') return { status: 0, stdout: turn ? `› ${prompt}\n• Working (1s • esc to interrupt)\n\n› \n\n  GPT-6-Luna medium · Context 64% used\n` : screen(content), stderr: '' }
    if (args[0] === 'set-buffer') buffer = args.at(-1) || ''
    if (args[0] === 'paste-buffer') { content = buffer; pasted = true }
    if (args[0] === 'send-keys' && args.includes('C-m')) { content = ''; turn = true }
    const format = args.at(-1) || ''
    const stdout = format === '#{pane_width}:#{pane_height}' ? '120:40' : format === '#{pane_id}|#{pane_pid}' ? '%3|300'
      : format === '#{pane_current_command}' ? 'codex' : '0'
    return { status: 0, stdout, stderr: '' }
  }
  const before = [SHELL, CLI, CODE_MODE_HOST]
  const processLister = () => {
    if (!pasted) return before
    const rows = afterPaste(before)
    if (rows === 'throw') throw Object.assign(new Error('ps: Operation not permitted'), { code: 'EPERM' })
    return rows
  }
  const opts = { family: 'codex', refuseSubmitWhileBusy: true, settleMs: 0, processLister }
  const enters = () => calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length
  return { runner, opts, enters, pastes: () => calls.filter(c => c[0] === 'paste-buffer').length }
}

test('a helper starting between paste and Enter no longer refuses the wake', () => {
  // Before this change the computer-use client appearing here made the identity "change".
  const f = delivery(rows => [...rows, COMPUTER_USE])
  const verified = sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts)
  assert.equal(verified.status, 'delivered')
  assert.equal(f.pastes(), 1)
  assert.equal(f.enters(), 1)
})

test('a real Codex restart between paste and Enter still refuses, naming both fingerprints', () => {
  const f = delivery(() => [SHELL, { ...CLI, pid: 351 }])
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), (error: unknown) => {
    assert.ok(error instanceof TmuxDeliveryFailed)
    assert.equal(error.diagnostic.reason, 'target_identity_changed')
    assert.deepEqual(error.diagnostic.nativeIdentity, { expected: '%3|300|301', current: '%3|300|351' })
    assert.deepEqual(error.diagnostic.attempts, [{ action: 'paste', key: 'paste', pendingAfter: false }])
    return true
  })
  assert.equal(f.enters(), 0)
})

for (const [label, after] of [['an unreadable process table (EPERM)', () => 'throw' as const], ['a CLI no longer visible', () => [SHELL]]] as const) {
  test(`${label} between paste and Enter refuses as unavailable, not as a change`, () => {
    const f = delivery(after)
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), (error: unknown) => {
      assert.ok(error instanceof TmuxDeliveryFailed)
      assert.equal(error.diagnostic.reason, 'target_identity_unavailable')
      assert.deepEqual(error.diagnostic.nativeIdentity, { expected: '%3|300|301', current: null })
      return true
    })
    assert.equal(f.enters(), 0, 'unproven identity never authorizes Enter')
  })
}

// The recovery message must keep the refusal: no manual Enter, no retry around the identity check.
function assertSubmissionFenceKept(message: string) {
  assert.match(message, /Codorq will not submit it/)
  assert.match(message, /Do not send Enter or other raw keys/)
  assert.match(message, /only through the normal guarded path once the pane's current native identity, occupant and composer are verified/)
  assert.doesNotMatch(message, /submit or remove|yourself|press Enter/i)
}

for (const reason of ['inserted_identity_changed', 'inserted_identity_unavailable']) {
  test(`the ${reason} recovery message preserves the submission fence`, () => {
    const posted: Array<{ content: string; metadata: Record<string, unknown> }> = []
    const service = Object.create(MemoryService.prototype) as any
    service.ensureControlTopicAsync = async () => {}
    service.addMessageAsync = async (message: any) => { posted.push(message) }
    service.getWorkspaceByIdAsync = async () => null
    return service.escalateInsertedWakeAsync('ws', { id: 'agent-1', displayName: 'cx-reviewer' }, 'tns-s:0.1', reason).then(() => {
      assert.equal(posted.length, 1)
      assert.equal(posted[0].metadata.reason, reason)
      assertSubmissionFenceKept(posted[0].content)
    })
  })
}

test('a paste stranded by identity revalidation leaves durable lead attention and no auto-submit ownership', async (t: TestContext) => {
  const pane = namespacedPaneId(512)
  const session = 'tns-native-identity'
  let content = ''
  let buffer = ''
  let pasted = false
  const keys: string[][] = []
  const runner: TmuxRunner = args => {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
    if (args[0] === 'capture-pane') return ok(`${screen(content)}${'\n'.repeat(24)}`)
    if (args[0] === 'set-buffer') buffer = args.at(-1) || ''
    if (args[0] === 'paste-buffer') { content = buffer; pasted = true }
    if (args[0] === 'send-keys') keys.push([...args])
    if (args[0] === 'list-panes') return ok(`${pane}\t${session}\t0\t1\tfixture\t/tmp\tcodex\t300\t0`)
    if (args[0] === 'display-message') {
      const format = args.at(-1) || ''
      if (format === '#{pane_id}|#{pane_pid}') return ok(`${pane}|300`)
      if (format.includes('pane_current_command')) return ok('codex')
      if (format.includes('pane_pid')) return ok('300')
      if (format.includes('pane_id')) return ok(pane)
      if (format.includes('pane_width')) return ok('120:42')
      return ok('0')
    }
    return ok()
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), backgroundTimersDisabled: true,
    hostMachineIdReader: () => 'fixture-host-eddf98ca', tmuxRunner: runner, tmuxDeliverySleeper: () => {}, wakeInputRecheckDelayMs: 0,
    processLister: () => {
      if (pasted) throw Object.assign(new Error('ps: Operation not permitted'), { code: 'EPERM' })
      return [SHELL, { ...CLI, pid: process.pid }]
    },
    processStartTimeReader: () => '2020-01-01T00:00:00.000Z'
  })
  t.after(() => service.close())
  const ws = 'tns-ws-native-identity'
  await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
  const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['reviewer'], sessionId: 'session-identity' })
  await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId: 'session-identity', tmuxSessionName: session, primaryWindowIndex: 0, primaryPaneId: pane })
  const binding = await service.createTerminalBinding({ workspaceId: ws, agentId: agent.id, sessionId: 'session-identity',
    tmuxSessionName: session, tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: pane })
  const result = await (service as any).sendWakeToBindingAsync({ workspaceId: ws, agent, binding, target: `${session}:0.1`,
    taskId: `scheduler-${agent.id}`, title: 'Identity fixture', reason: 'channel_attention_direct_agent_audience', requireExecutableWork: false, prompt })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'target_identity_unavailable')
  assert.equal(content, prompt, 'the pasted wake is still in the composer')
  assert.deepEqual(keys.filter(k => k.includes('C-m') || k.includes('Enter')), [], 'no Enter')
  const lead = service.listChannelHistory(`workspace/${ws}/lead`, 20)
  const attention = lead.filter((message: any) => message.metadata?.kind === 'inserted_wake_recovery')
  assert.equal(attention.length, 1)
  assert.equal(attention[0].metadata?.reason, 'inserted_identity_unavailable')
  assertSubmissionFenceKept(attention[0].message)
  assert.notEqual(((await service.getAgentInstanceByIdAsync(agent.id))?.metadata?.wakeSubmission as any)?.state, 'inserted',
    'no owned pending record, so nothing auto-submits it later')
})
