import test from 'node:test'
import assert from 'node:assert/strict'
import { WezTermAttachProvider, FOCUS_PANE_ID_PLACEHOLDER } from '../src/execution/terminal-provider.js'
import {
  ExecResult,
  ExecuteAttachInput,
  executeAttachPlan
} from '../src/execution/terminal-launcher.js'

const TMUX_SESSION = 'codorq-ws-abcd1234'

function planFor(preferExisting: boolean, alternateLabels?: string[]) {
  return new WezTermAttachProvider().planAttach({
    tmuxSessionName: TMUX_SESSION,
    host: { hostId: 'host-a', kind: 'local' },
    workspaceCwd: '/tmp/ws',
    windowLabel: 'codorq · ws · agent-1',
    alternateLabels,
    preferExisting
  })
}

interface ExecCall {
  command: string
  args: string[]
  options?: { cwd?: string; env?: Record<string, string> }
}

interface FakeExecOptions {
  results?: Map<string, ExecResult>
  default?: ExecResult
}

function makeExec(opts: FakeExecOptions = {}) {
  const calls: ExecCall[] = []
  const exec: ExecuteAttachInput['exec'] = (command, args, options) => {
    calls.push({ command, args, options })
    const key = `${command} ${args.join(' ')}`
    return opts.results?.get(key) ?? opts.default ?? { status: 0, stdout: '', stderr: '' }
  }
  return { exec, calls }
}

test('executeAttachPlan returns missing when tmux has-session fails', () => {
  const plan = planFor(true)
  const { exec, calls } = makeExec()
  const outcome = executeAttachPlan({
    plan,
    tmuxSessionName: TMUX_SESSION,
    exec,
    hasTmuxSession: () => false
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.state, 'missing')
  assert.match(outcome.message, /tmux session "codorq-ws-abcd1234" not found/)
  assert.equal(calls.length, 0, 'no provider commands should run when tmux is missing')
})

test('executeAttachPlan focuses an existing pane on a window-title match', () => {
  const plan = planFor(true)
  const discoveryStdout = JSON.stringify([
    { pane_id: 7, window_title: 'unrelated' },
    { pane_id: 42, window_title: 'codorq · ws · agent-1' }
  ])
  const { exec, calls } = makeExec({
    default: { status: 0, stdout: '', stderr: '' },
    results: new Map([['wezterm cli list --format json', { status: 0, stdout: discoveryStdout, stderr: '' }]])
  })
  const outcome = executeAttachPlan({
    plan,
    tmuxSessionName: TMUX_SESSION,
    exec,
    hasTmuxSession: () => true
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.state, 'focused')
  assert.equal(outcome.paneId, '42')
  assert.equal(calls.length, 2, 'discovery + focus, no spawn')
  const focusCall = calls[1]
  assert.equal(focusCall.command, 'wezterm')
  assert.deepEqual(focusCall.args, ['cli', 'activate-pane', '--pane-id', '42'])
  assert.ok(!focusCall.args.includes(FOCUS_PANE_ID_PLACEHOLDER), 'placeholder must be substituted')
})

test('executeAttachPlan falls back to spawn when discovery returns no matching label', () => {
  const plan = planFor(true)
  const discoveryStdout = JSON.stringify([
    { pane_id: 1, window_title: 'somethingelse' }
  ])
  const { exec, calls } = makeExec({
    default: { status: 0, stdout: '', stderr: '' },
    results: new Map([['wezterm cli list --format json', { status: 0, stdout: discoveryStdout, stderr: '' }]])
  })
  const outcome = executeAttachPlan({
    plan,
    tmuxSessionName: TMUX_SESSION,
    exec,
    hasTmuxSession: () => true
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.state, 'spawned')
  assert.equal(calls.length, 2, 'discovery then spawn, no focus')
  assert.equal(calls[0].args.includes('list'), true)
  assert.equal(calls[1].args.includes('spawn'), true)
})

test('executeAttachPlan falls back to spawn when discovery JSON is malformed', () => {
  const plan = planFor(true)
  const { exec, calls } = makeExec({
    default: { status: 0, stdout: '', stderr: '' },
    results: new Map([['wezterm cli list --format json', { status: 0, stdout: 'not-json', stderr: '' }]])
  })
  const outcome = executeAttachPlan({
    plan,
    tmuxSessionName: TMUX_SESSION,
    exec,
    hasTmuxSession: () => true
  })
  assert.equal(outcome.state, 'spawned')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].args.includes('spawn'), true)
})

test('executeAttachPlan falls back to spawn when discovery exits non-zero', () => {
  const plan = planFor(true)
  const { exec, calls } = makeExec({
    default: { status: 0, stdout: '', stderr: '' },
    results: new Map([['wezterm cli list --format json', { status: 1, stdout: '', stderr: 'wezterm not running' }]])
  })
  const outcome = executeAttachPlan({
    plan,
    tmuxSessionName: TMUX_SESSION,
    exec,
    hasTmuxSession: () => true
  })
  assert.equal(outcome.state, 'spawned')
  assert.equal(calls.length, 2)
})

test('executeAttachPlan returns launch_failed when spawn exits non-zero', () => {
  const plan = planFor(false)
  const { exec, calls } = makeExec({
    default: { status: 127, stdout: '', stderr: 'wezterm: command not found' }
  })
  const outcome = executeAttachPlan({
    plan,
    tmuxSessionName: TMUX_SESSION,
    exec,
    hasTmuxSession: () => true
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.state, 'launch_failed')
  assert.match(outcome.message, /Failed to launch terminal provider "wezterm"/)
  assert.match(outcome.message, /wezterm: command not found/)
  assert.equal(outcome.diagnostic, 'wezterm: command not found')
  assert.equal(calls.length, 1)
})

test('executeAttachPlan focuses a pane titled by agent-tab-title.mjs: tab_title with [tmux] suffix, empty window_title', () => {
  const plan = planFor(true, ['ws-slug'])
  const discoveryStdout = JSON.stringify([
    { pane_id: 0, window_title: '', tab_title: 'unrelated - [tmux]' },
    { pane_id: 9, window_title: '', tab_title: 'ws-slug - [tmux]' }
  ])
  const { exec, calls } = makeExec({
    default: { status: 0, stdout: '', stderr: '' },
    results: new Map([['wezterm cli list --format json', { status: 0, stdout: discoveryStdout, stderr: '' }]])
  })
  const outcome = executeAttachPlan({ plan, tmuxSessionName: TMUX_SESSION, exec, hasTmuxSession: () => true })
  assert.equal(outcome.state, 'focused')
  assert.equal(outcome.paneId, '9')
  assert.equal(calls.length, 2, 'discovery + focus, no spawn')
})

test('executeAttachPlan matches the tmux session name in a suffixed tab_title', () => {
  const plan = planFor(true)
  const discoveryStdout = JSON.stringify([
    { pane_id: 3, window_title: '', tab_title: `${TMUX_SESSION} - [tmux]` }
  ])
  const { exec } = makeExec({
    default: { status: 0, stdout: '', stderr: '' },
    results: new Map([['wezterm cli list --format json', { status: 0, stdout: discoveryStdout, stderr: '' }]])
  })
  const outcome = executeAttachPlan({ plan, tmuxSessionName: TMUX_SESSION, exec, hasTmuxSession: () => true })
  assert.equal(outcome.state, 'focused')
  assert.equal(outcome.paneId, '3')
})

test('the three focus-attempt failures are distinguishable on the outcome', () => {
  const noMatch = executeAttachPlan({
    plan: planFor(true),
    tmuxSessionName: TMUX_SESSION,
    exec: makeExec({
      default: { status: 0, stdout: '', stderr: '' },
      results: new Map([['wezterm cli list --format json', { status: 0, stdout: '[]', stderr: '' }]])
    }).exec,
    hasTmuxSession: () => true
  })
  assert.equal(noMatch.state, 'spawned')
  assert.equal(noMatch.focusAttempt?.state, 'no_match')

  const discoveryFailed = executeAttachPlan({
    plan: planFor(true),
    tmuxSessionName: TMUX_SESSION,
    exec: makeExec({
      default: { status: 0, stdout: '', stderr: '' },
      results: new Map([['wezterm cli list --format json', { status: 1, stdout: '', stderr: 'mux not running' }]])
    }).exec,
    hasTmuxSession: () => true
  })
  assert.equal(discoveryFailed.state, 'spawned')
  assert.equal(discoveryFailed.focusAttempt?.state, 'discovery_failed')
  assert.match(discoveryFailed.focusAttempt?.diagnostic ?? '', /mux not running/)

  const focusFailed = executeAttachPlan({
    plan: planFor(true),
    tmuxSessionName: TMUX_SESSION,
    exec: makeExec({
      default: { status: 0, stdout: '', stderr: '' },
      results: new Map([
        ['wezterm cli list --format json', {
          status: 0,
          stdout: JSON.stringify([{ pane_id: 5, window_title: 'codorq · ws · agent-1' }]),
          stderr: ''
        }],
        ['wezterm cli activate-pane --pane-id 5', { status: 1, stdout: '', stderr: 'pane 5 is gone' }]
      ])
    }).exec,
    hasTmuxSession: () => true
  })
  assert.equal(focusFailed.state, 'spawned')
  assert.equal(focusFailed.focusAttempt?.state, 'focus_failed')
  assert.match(focusFailed.focusAttempt?.diagnostic ?? '', /pane 5 is gone/)
})

test('a successful focus carries no focusAttempt failure', () => {
  const plan = planFor(true)
  const { exec } = makeExec({
    default: { status: 0, stdout: '', stderr: '' },
    results: new Map([['wezterm cli list --format json', {
      status: 0,
      stdout: JSON.stringify([{ pane_id: 42, window_title: 'codorq · ws · agent-1' }]),
      stderr: ''
    }]])
  })
  const outcome = executeAttachPlan({ plan, tmuxSessionName: TMUX_SESSION, exec, hasTmuxSession: () => true })
  assert.equal(outcome.state, 'focused')
  assert.equal(outcome.focusAttempt, undefined)
})

test('executeAttachPlan with preferExisting=false skips discovery entirely', () => {
  const plan = planFor(false)
  const { exec, calls } = makeExec()
  const outcome = executeAttachPlan({
    plan,
    tmuxSessionName: TMUX_SESSION,
    exec,
    hasTmuxSession: () => true
  })
  assert.equal(outcome.state, 'spawned')
  assert.equal(calls.length, 1, 'only spawn, no discovery')
  assert.equal(calls[0].args.includes('spawn'), true)
})
