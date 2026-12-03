import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applySessionDisplayOptions,
  CODORQ_PANE_BORDER_FORMAT,
  COMMON_TMUX_INSTALL_PATHS,
  createTmuxSessionForWorkspace,
  buildWorkspaceSessionName,
  formatPaneTitle,
  hasPendingAutomatedWakePromptInPane,
  hasPendingPaneInput,
  hasVisibleAgentWorkInPane,
  observeAgentWorkInPane,
  paneRunsBoundAgentFamilyCli,
  parseCursorOutput,
  inspectPaneInput,
  paneTitleFor,
  resolveTmuxBinaryPath,
  TmuxNotInstalled,
  TmuxCommandFailed,
  TmuxCommandTimedOut,
  TmuxDeliveryFailed,
  sendKeysToTarget,
  sendTextToTargetWithEnterVerification,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import type { AgentRoster } from '../src/terminal/layout.js'

interface RecordedCall {
  args: string[]
}

interface MockOptions {
  hasSession?: boolean
  binaryMissing?: boolean
  paneTitles?: string[]
  failOn?: (args: ReadonlyArray<string>) => boolean
}

function makeMockRunner(opts: MockOptions = {}): {
  runner: TmuxRunner
  calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  let paneCount = opts.paneTitles?.length ?? 1

  const runner: TmuxRunner = args => {
    calls.push({ args: [...args] })
    if (opts.binaryMissing) {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException
      return { status: null, stdout: '', stderr: '', error: err }
    }
    if (opts.failOn && opts.failOn(args)) {
      return { status: 1, stdout: '', stderr: 'mock-failure' }
    }
    const first = args[0]
    if (first === 'has-session') {
      return { status: opts.hasSession ? 0 : 1, stdout: '', stderr: '' }
    }
    if (first === 'new-session') {
      paneCount = 1
      return { status: 0, stdout: '', stderr: '' }
    }
    if (first === 'split-window') {
      paneCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    if (first === 'list-panes') {
      const formatIdx = args.indexOf('-F')
      const format = formatIdx !== -1 ? args[formatIdx + 1] : ''

      if (format === '#{pane_title}') {
        const titles = opts.paneTitles ?? []
        // Fill remaining with generic titles if needed
        while (titles.length < paneCount) {
          titles.push(`pane-${titles.length}`)
        }
        return { status: 0, stdout: titles.join('\n'), stderr: '' }
      }
      if (format === '#{pane_id}') {
        const ids = Array.from({ length: paneCount }, (_, i) => `%${i}`)
        return { status: 0, stdout: ids.join('\n'), stderr: '' }
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

const lead = { agentId: 'a1', displayName: 'claude-1', role: 'lead', family: 'claude' }
const dev1 = { agentId: 'a2', displayName: 'antigravity-1', role: 'dev', family: 'antigravity' }
const dev2 = { agentId: 'a3', displayName: 'codex-1', role: 'reviewer', family: 'codex' }

// Regression for finding dc28d76d: a background runtime process can have a restricted PATH
// that never resolves 'tmux' even though the operator's own interactive shell does.
test('resolveTmuxBinaryPath honors an explicit CODORQ_TMUX_BIN override', () => {
  const resolved = resolveTmuxBinaryPath({ CODORQ_TMUX_BIN: '/custom/path/tmux' }, () => false)
  assert.equal(resolved, '/custom/path/tmux')
})

test('resolveTmuxBinaryPath finds a discoverable install path under a restricted PATH', () => {
  const restrictedEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
  const resolved = resolveTmuxBinaryPath(restrictedEnv, (candidate) => candidate === '/opt/homebrew/bin/tmux')
  assert.equal(resolved, '/opt/homebrew/bin/tmux')
})

test('resolveTmuxBinaryPath checks common install paths in order and falls back to bare tmux', () => {
  const checked: string[] = []
  const resolved = resolveTmuxBinaryPath({}, (candidate) => { checked.push(candidate); return false })
  assert.deepEqual(checked, COMMON_TMUX_INSTALL_PATHS)
  assert.equal(resolved, 'tmux')
})

test('buildWorkspaceSessionName slugifies workspace id', () => {
  assert.equal(buildWorkspaceSessionName('codorq-runtime'), 'codorq-ws-codorq-runtime')
  assert.equal(buildWorkspaceSessionName('My Workspace 1'), 'codorq-ws-my-workspace-1')
})

test('paneTitleFor matches concise pane-border convention', () => {
  assert.equal(paneTitleFor('claude-1', 'lead'), 'claude-1 lead · idle')
  assert.equal(paneTitleFor('antigravity-1', 'dev'), 'antigravity-1 dev · idle')
})

test('formatPaneTitle includes concise model hints and caps long titles', () => {
  assert.equal(
    formatPaneTitle({ displayName: 'codex-codorq-2', role: 'dev', model: 'gpt-5.3-codex-spark' }),
    'codex-codorq-2 dev spark · idle'
  )
  assert.equal(
    formatPaneTitle({ displayName: 'cl-codorq-305', role: 'qa', model: 'claude-sonnet-4-6', effortLevel: 'high' }),
    'cl-codorq-305 qa s46-high · idle'
  )
  assert.equal(
    formatPaneTitle({ paneId: '%481', displayName: 'cl-codorq-305', role: 'qa', model: 'claude-sonnet-4-6' }),
    'cl-codorq-305 qa s46 · idle'
  )
  assert.equal(
    formatPaneTitle({ displayName: 'cx-codorq-zeta', roles: ['qa', 'dev', 'lead', 'reviewer'], model: 'gpt-5.5' }),
    'cx-codorq-zeta LDRQ gpt-5.5 · idle'
  )
  assert.equal(
    formatPaneTitle({
      displayName: 'cx-codorq-zeta',
      roles: ['lead', 'dev', 'reviewer', 'qa'],
      model: 'gpt-5.5-high',
      effortLevel: 'high'
    }),
    'cx-codorq-zeta LDRQ gpt-5.5-high · idle'
  )
  const long = formatPaneTitle({ displayName: 'codex-' + 'x'.repeat(80), role: 'frontend_dev', model: 'gpt-5.5' })
  assert.ok(long.length <= 60)
  assert.ok(long.endsWith('…'))
})

test('createTmuxSessionForWorkspace throws TmuxNotInstalled before any side effect when binary missing', () => {
  const { runner, calls } = makeMockRunner({ binaryMissing: true })
  const roster: AgentRoster = [lead, dev1, dev2]

  assert.throws(
    () =>
      createTmuxSessionForWorkspace(
        { workspaceId: 'ws-1', roster, command: 'claude' },
        runner
      ),
    (err: unknown) => err instanceof TmuxNotInstalled
  )

  assert.equal(calls.length, 1, 'only ensureTmuxInstalled probe should run')
  assert.deepEqual(calls[0].args, ['-V'])
})

test('createTmuxSessionForWorkspace fresh session: creates session, applies splits, spawns all panes', () => {
  const { runner, calls } = makeMockRunner({ hasSession: false })
  const roster: AgentRoster = [lead, dev1, dev2]

  const result = createTmuxSessionForWorkspace(
    {
      workspaceId: 'ws-fresh',
      roster,
      command: 'claude --resume',
      cwdByAgentId: { a1: '/tmp/wt-lead', a2: '/tmp/wt-dev1', a3: '/tmp/wt-dev2' }
    },
    runner
  )

  assert.equal(result.created, true)
  assert.equal(result.sessionName, 'codorq-ws-ws-fresh')
  assert.deepEqual(result.spawnedPaneIndices, [0, 1, 2])
  assert.deepEqual(result.reusedPaneIndices, [])

  const sequence = calls.map(c => c.args.join(' '))
  assert.equal(sequence[0], '-V')
  assert.equal(sequence[1], 'has-session -t codorq-ws-ws-fresh')
  assert.equal(sequence[2], 'new-session -d -s codorq-ws-ws-fresh')
  assert.ok(
    sequence.some(s => s === 'split-window -v -t %0 -l 70%'),
    'vertical split for lead/follower split'
  )
  assert.ok(
    sequence.some(s => s === 'split-window -h -t %1 -l 50%'),
    'horizontal split between followers'
  )
  assert.ok(
    sequence.some(s => s.startsWith('select-pane -t %0 -T claude-1 lead · idle')),
    'lead pane title set'
  )
  assert.ok(
    sequence.some(s => s.includes('send-keys -t %0')),
    'lead command dispatched'
  )
})

test('createTmuxSessionForWorkspace existing session: reuses panes with matching titles, spawns only missing', () => {
  const { runner, calls } = makeMockRunner({
    hasSession: true,
    paneTitles: ['claude-1 lead · idle', 'antigravity-1 dev · idle']
  })
  const roster: AgentRoster = [lead, dev1, dev2]

  const result = createTmuxSessionForWorkspace(
    { workspaceId: 'ws-reuse', roster, command: 'claude' },
    runner
  )

  assert.equal(result.created, false)
  assert.deepEqual(result.reusedPaneIndices.sort(), [0, 1])
  assert.deepEqual(result.spawnedPaneIndices, [2], 'only missing pane respawned')

  const sequence = calls.map(c => c.args.join(' '))
  assert.ok(sequence.includes('list-panes -t codorq-ws-ws-reuse -F #{pane_title}'))
  assert.ok(
    !sequence.some(s => s.startsWith('new-session')),
    'should not create a new session when one exists'
  )
})

test('createTmuxSessionForWorkspace single-agent roster: one pane, no splits', () => {
  const { runner, calls } = makeMockRunner({ hasSession: false })
  const roster: AgentRoster = [lead]

  const result = createTmuxSessionForWorkspace(
    { workspaceId: 'ws-single', roster, command: 'claude' },
    runner
  )

  assert.equal(result.created, true)
  assert.deepEqual(result.spawnedPaneIndices, [0])

  const sequence = calls.map(c => c.args.join(' '))
  assert.ok(
    !sequence.some(s => s.startsWith('split-window')),
    'no split-window calls for single-pane roster'
  )
})

test('reuse path: titles in wrong positions are treated as missing, not reused', () => {
  const { runner, calls } = makeMockRunner({
    hasSession: true,
    paneTitles: ['antigravity-1 dev · idle', 'claude-1 lead · idle']
  })
  const roster: AgentRoster = [lead, dev1, dev2]

  const result = createTmuxSessionForWorkspace(
    { workspaceId: 'ws-swapped', roster, command: 'claude' },
    runner
  )

  assert.equal(result.created, false)
  assert.deepEqual(result.reusedPaneIndices, [], 'swapped titles must not count as reused')
  assert.deepEqual(result.spawnedPaneIndices.sort(), [0, 1, 2], 'all panes treated as missing')

  const sequence = calls.map(c => c.args.join(' '))
  assert.ok(sequence.includes('list-panes -t codorq-ws-ws-swapped -F #{pane_title}'))
})

test('reuse path: resize-pane failure surfaces as TmuxCommandFailed (no silent failure)', () => {
  const { runner } = makeMockRunner({
    hasSession: true,
    paneTitles: ['claude-1 lead · idle', 'antigravity-1 dev · idle', 'codex-1 reviewer · idle'],
    failOn: args => args[0] === 'resize-pane'
  })
  const roster: AgentRoster = [lead, dev1, dev2]

  assert.throws(
    () =>
      createTmuxSessionForWorkspace(
        { workspaceId: 'ws-resize-fail', roster, command: 'claude' },
        runner
      ),
    (err: unknown) =>
      err instanceof TmuxCommandFailed &&
      err.args[0] === 'resize-pane' &&
      err.stderr.includes('mock-failure')
  )
})

test('TmuxCommandFailed thrown with stderr on non-zero exit', () => {
  const { runner } = makeMockRunner({
    hasSession: false,
    failOn: args => args[0] === 'new-session'
  })
  const roster: AgentRoster = [lead, dev1]

  assert.throws(
    () =>
      createTmuxSessionForWorkspace(
        { workspaceId: 'ws-fail', roster, command: 'claude' },
        runner
      ),
    (err: unknown) =>
      err instanceof TmuxCommandFailed &&
      err.args[0] === 'new-session' &&
      err.stderr.includes('mock-failure')
  )
})

test('applySessionDisplayOptions sets pane-border + rename options idempotently', () => {
  const { runner, calls } = makeMockRunner({ hasSession: true })
  applySessionDisplayOptions('tns-codorq-ws-x', runner)
  const sequence = calls.map(c => c.args.join(' '))
  assert.deepEqual(sequence, [
    'set-option -t tns-codorq-ws-x pane-border-status top',
    'set-option -t tns-codorq-ws-x pane-border-style fg=colour39',
    'set-option -t tns-codorq-ws-x pane-active-border-style fg=colour214,bold',
    'set-option -t tns-codorq-ws-x pane-border-format #{?pane_active,#[fg=colour214 bold],#[fg=colour39]} #{pane_index} #{pane_id}: #{pane_title} ',
    'set-window-option -t tns-codorq-ws-x allow-rename off',
    'set-window-option -t tns-codorq-ws-x allow-set-title off',
    'set-window-option -t tns-codorq-ws-x automatic-rename off'
  ])

  applySessionDisplayOptions('tns-codorq-ws-x', runner)
  assert.equal(calls.length, 14, 'second invocation issues the same 7 commands (idempotent at the tmux level)')
})

test('applySessionDisplayOptions tolerates tmux without allow-set-title', () => {
  const calls: RecordedCall[] = []
  const runner: TmuxRunner = args => {
    calls.push({ args: [...args] })
    if (args.includes('allow-set-title')) {
      return { status: 1, stdout: '', stderr: 'invalid option: allow-set-title' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  applySessionDisplayOptions('tns-codorq-ws-old-tmux', runner)

  const sequence = calls.map(c => c.args.join(' '))
  assert.ok(
    sequence.includes('set-window-option -t tns-codorq-ws-old-tmux automatic-rename off'),
    'later display options still run after unsupported allow-set-title'
  )
})

test('CODORQ_PANE_BORDER_FORMAT keeps pane identifiers independent of title binding', () => {
  assert.match(CODORQ_PANE_BORDER_FORMAT, /#\{pane_index\}/)
  assert.match(CODORQ_PANE_BORDER_FORMAT, /#\{pane_id\}/)
  assert.match(CODORQ_PANE_BORDER_FORMAT, /#\{pane_title\}/)
  assert.ok(
    CODORQ_PANE_BORDER_FORMAT.indexOf('#{pane_id}') < CODORQ_PANE_BORDER_FORMAT.indexOf('#{pane_title}'),
    'stable pane id stays visible before bound or unbound title text'
  )
})

test('createTmuxSessionForWorkspace fresh path applies display options after new-session', () => {
  const { runner, calls } = makeMockRunner({ hasSession: false })
  const roster: AgentRoster = [lead]

  createTmuxSessionForWorkspace(
    { workspaceId: 'ws-disp', roster, command: 'claude' },
    runner
  )

  const sequence = calls.map(c => c.args.join(' '))
  const newSessionIdx = sequence.indexOf('new-session -d -s codorq-ws-ws-disp')
  const borderStatusIdx = sequence.indexOf('set-option -t codorq-ws-ws-disp pane-border-status top')
  const allowRenameIdx = sequence.indexOf('set-window-option -t codorq-ws-ws-disp allow-rename off')
  const allowSetTitleIdx = sequence.indexOf('set-window-option -t codorq-ws-ws-disp allow-set-title off')
  assert.ok(newSessionIdx >= 0 && borderStatusIdx > newSessionIdx, 'pane-border-status applied after new-session')
  assert.ok(allowRenameIdx > newSessionIdx, 'allow-rename off applied after new-session')
  assert.ok(allowSetTitleIdx > newSessionIdx, 'allow-set-title off applied after new-session')
})

test('createTmuxSessionForWorkspace reuse path also applies display options', () => {
  const { runner, calls } = makeMockRunner({
    hasSession: true,
    paneTitles: ['claude-1 lead · idle']
  })
  const roster: AgentRoster = [lead]

  createTmuxSessionForWorkspace(
    { workspaceId: 'ws-disp-reuse', roster, command: 'claude' },
    runner
  )

  const sequence = calls.map(c => c.args.join(' '))
  assert.ok(
    sequence.includes('set-window-option -t codorq-ws-ws-disp-reuse automatic-rename off'),
    'automatic-rename off applied in reuse path'
  )
  assert.ok(
    sequence.includes('set-window-option -t codorq-ws-ws-disp-reuse allow-set-title off'),
    'allow-set-title off applied in reuse path'
  )
  assert.ok(
    sequence.includes('set-option -t codorq-ws-ws-disp-reuse pane-border-status top'),
    'pane-border-status applied in reuse path'
  )
})

test('createTmuxSessionForWorkspace handles bootstrap prompts', () => {
  const { runner, calls } = makeMockRunner({ hasSession: false })
  const roster: AgentRoster = [lead, dev1]

  createTmuxSessionForWorkspace(
    {
      workspaceId: 'ws-prompt',
      roster,
      commandsByAgentId: { a1: 'claude --resume', a2: 'gemini --resume' },
      promptsByAgentId: { a1: 'prompt for a1', a2: 'prompt for a2' }
    },
    runner
  )

  const sequence = calls.map(c => c.args.join(' '))

  // Verify a1 (lead, pane 0)
  assert.ok(
    sequence.some(s => s.includes('set-buffer') && s.includes('claude --resume')),
    'a1 command set-buffer'
  )
  assert.ok(
    sequence.some(s => s.includes('paste-buffer') && s.includes('-t %0')),
    'a1 command paste-buffer'
  )
  assert.ok(
    sequence.some(s => s.includes('set-buffer') && s.includes('prompt for a1')),
    'a1 prompt set-buffer'
  )

  // Verify a2 (dev, pane 1)
  assert.ok(
    sequence.some(s => s.includes('set-buffer') && s.includes('gemini --resume')),
    'a2 command set-buffer'
  )
  assert.ok(
    sequence.some(s => s.includes('paste-buffer') && s.includes('-t %1')),
    'a2 command paste-buffer'
  )
  assert.ok(
    sequence.some(s => s.includes('set-buffer') && s.includes('prompt for a2')),
    'a2 prompt set-buffer'
  )
})

const tmuxAvailable =
  spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0

test(
  'integration: real tmux session creation is idempotent (gated on tmux installed)',
  { skip: !tmuxAvailable },
  () => {
    const workspaceId = `test-${Date.now()}`
    const sessionName = buildWorkspaceSessionName(workspaceId)
    const roster: AgentRoster = [lead, dev1, dev2]

    try {
      const first = createTmuxSessionForWorkspace({
        workspaceId,
        roster,
        command: 'echo ready'
      })
      assert.equal(first.created, true)
      assert.equal(first.spawnedPaneIndices.length, 3)

      const second = createTmuxSessionForWorkspace({
        workspaceId,
        roster,
        command: 'echo ready'
      })
      assert.equal(second.created, false, 'second call must reuse the existing session')
    } finally {
      spawnSync('tmux', ['kill-session', '-t', sessionName], { stdio: 'ignore' })
    }
  }
)

test('Tmux command timeout throws TmuxCommandTimedOut with diagnostics', () => {
  const mockRunner: TmuxRunner = (args) => {
    return {
      status: null,
      stdout: '',
      stderr: '',
      signal: 'SIGTERM'
    }
  }

  assert.throws(
    () => sendKeysToTarget('%0', 'hello', { enter: true }, mockRunner),
    (err: unknown) => {
      return (
        err instanceof TmuxCommandTimedOut &&
        err.message.includes('timed out') &&
        err.timeoutMs === 10000 &&
        err.signal === 'SIGTERM' &&
        err.args.includes('set-buffer')
      )
    }
  )
})

test('sendKeysToTarget uses paste-buffer for safe text delivery', () => {
  const calls: string[][] = []
  const mockRunner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') {
      const captures = calls.filter(c => c[0] === 'capture-pane').length
      return { status: 0, stdout: captures === 1 ? TUI_IDLE_CAPTURE : CODEX_SUBMITTED_WORKING_CAPTURE, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  sendKeysToTarget('%0', 'my-command-text', { enter: true }, mockRunner)

  const hasSetBuffer = calls.some(c => c[0] === 'set-buffer' && c.includes('my-command-text'))
  const hasPasteBuffer = calls.some(c => c[0] === 'paste-buffer' && c.includes('%0'))
  const hasEnter = calls.some(c => c[0] === 'send-keys' && c.includes('%0') && c.includes('C-m'))

  assert.ok(hasSetBuffer, 'should set buffer with command text')
  assert.ok(hasPasteBuffer, 'should paste buffer to target pane')
  assert.equal(hasEnter, true, 'successful path should submit with a separate Enter keypress')
})

test('Claude version-title panes still count as bound Claude CLI evidence', () => {
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: '2.1.269\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.equal(paneRunsBoundAgentFamilyCli('%7', 'claude', runner), true)
  assert.equal(paneRunsBoundAgentFamilyCli('%7', 'codex', runner), false)
})

test('family evidence follows a temporary child to a Claude process in the pane tree', () => {
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'git\n', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: '101\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const processLister = (panePid: number) => panePid === 101
    ? [{ pid: 101, ppid: 1, command: 'zsh' }, { pid: 202, ppid: 101, command: 'git' }, { pid: 303, ppid: 202, command: '/usr/local/bin/claude --resume' }]
    : []
  assert.equal(paneRunsBoundAgentFamilyCli('%7', 'claude', runner, processLister), true)
})

test('family evidence rejects a temporary child tree with no bound provider', () => {
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'node\n', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: '101\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const processLister = () => [{ pid: 101, ppid: 1, command: 'zsh' }, { pid: 202, ppid: 101, command: 'node worker.js' }]
  assert.equal(paneRunsBoundAgentFamilyCli('%7', 'claude', runner, processLister), false)
})

test('enter verification refuses a dropped paste without sending a blank Enter', () => {
  const { runner, calls } = captureRunner(['\n\n', ''])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%0', 'codorq-wake: auto', runner, { settleMs: 0 }),
    (err: unknown) => err instanceof TmuxDeliveryFailed && err.diagnostic.reason === 'prompt_insertion_unverified'
  )
  assert.equal(
    calls.some(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))),
    false,
    'a newline-only/blank capture must never receive a submit keypress'
  )
})

test('enter verification does not accept an unchanged capture as submission acknowledgement', () => {
  // Insertion is visible, but every post-Enter capture is byte-for-byte identical.
  // This is the regression that the old "not pending" rule missed: it reported sent
  // even though Enter was swallowed and the prompt remained in the input box.
  const { runner, calls } = captureRunner([TUI_TYPED_CAPTURE, TUI_TYPED_CAPTURE, TUI_TYPED_CAPTURE, TUI_TYPED_CAPTURE, TUI_TYPED_CAPTURE, TUI_TYPED_CAPTURE])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%0', 'fix the dispatcher bug', runner, { settleMs: 0 }),
    (err: unknown) => err instanceof TmuxDeliveryFailed && err.diagnostic.reason === 'prompt_still_pending_after_enter_retry'
  )
  assert.ok(calls.some((call) => call[0] === 'send-keys' && call.includes('C-m')))
  assert.ok(calls.some((call) => call[0] === 'send-keys' && call.includes('Enter')))
})

test('enter verification refuses a blank post-submit capture with the injected text gone', () => {
  const blank = ' \n\n'
  const { runner, calls } = captureRunner([TUI_IDLE_CAPTURE, blank, blank, blank, blank, blank, blank])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%0', 'codorq-wake: auto', runner, { settleMs: 0 }),
    (err: unknown) => err instanceof TmuxDeliveryFailed && err.diagnostic.reason === 'prompt_still_pending_after_enter_retry'
  )
  assert.ok(calls.some((call) => call[0] === 'send-keys' && call.includes('C-m')))
})

function captureRunner(captures: string[]): { runner: TmuxRunner; calls: string[][] } {
  const calls: string[][] = []
  let captureIndex = 0
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') {
      const stdout = captures[Math.min(captureIndex, captures.length - 1)]
      captureIndex++
      return { status: 0, stdout, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

const TUI_TYPED_CAPTURE = [
  '✻ previous agent output',
  '╭──────────────────────────────────────╮',
  '│ > fix the dispatcher bug             │',
  '╰──────────────────────────────────────╯',
  '  ? for shortcuts',
  ''
].join('\n')

const TUI_IDLE_CAPTURE = [
  '✻ previous agent output',
  '╭──────────────────────────────────────╮',
  '│ >                                    │',
  '╰──────────────────────────────────────╯',
  '  ? for shortcuts',
  ''
].join('\n')

const CODEX_TYPED_CAPTURE = [
  '• Working',
  '',
  '› codorq-wake: auto',
  '',
  '  gpt-5.5 medium · ~/code/codorq',
  ''
].join('\n')

const CODEX_SUBMITTED_WORKING_CAPTURE = [
  '› c',
  '',
  '',
  '• Working (8s • esc to interrupt)',
  '',
  ' ',
  '› Implement {feature}',
  ' ',
  '  gpt-5.5 high · ~/code/codorq',
  ''
].join('\n')

const CODEX_PENDING_C_CAPTURE = [
  '─ Worked for 1m 19s ─────────────────────────────────────────────────────────',
  '',
  '',
  '› c',
  '',
  '  gpt-5.5 high · ~/code/codorq',
  ''
].join('\n')

const BARE_TUI_PENDING_C_CAPTURE = [
  'previous assistant output',
  '',
  '> c',
  '',
  '  ? for shortcuts',
  ''
].join('\n')

const BARE_TUI_IDLE_CAPTURE = [
  'previous assistant output',
  '',
  '> ',
  '',
  '  ? for shortcuts',
  ''
].join('\n')

const CLAUDE_PASTED_MARKER_PENDING_CAPTURE = [
  '✻ previous agent output',
  '╭──────────────────────────────────────╮',
  '│ > [Pasted text #1 +6 lines]          │',
  '╰──────────────────────────────────────╯',
  '  ? for shortcuts',
  ''
].join('\n')

const CLAUDE_SCROLLED_TAIL_PENDING_CAPTURE = [
  '✻ previous agent output',
  '╭──────────────────────────────────────────────────────────────╮',
  '│ > resume assigned work and report status to the lead channel │',
  '╰──────────────────────────────────────────────────────────────╯',
  '  ? for shortcuts',
  ''
].join('\n')

test('hasPendingPaneInput detects typed text inside a TUI input box above the footer', () => {
  const { runner } = captureRunner([TUI_TYPED_CAPTURE])
  assert.equal(hasPendingPaneInput('%1', runner), true)
})

test('hasPendingPaneInput detects typed text inside Codex unbordered input line', () => {
  const { runner } = captureRunner([CODEX_TYPED_CAPTURE])
  assert.equal(hasPendingPaneInput('%1', runner), true)
})

test('hasPendingPaneInput detects bare assistant input line only when a TUI footer anchors it', () => {
  {
    const { runner } = captureRunner([BARE_TUI_PENDING_C_CAPTURE])
    assert.equal(hasPendingPaneInput('%1', runner), true)
  }
  {
    const { runner } = captureRunner(['agent said:\n> quoted reply from history\nmore output\n'])
    assert.equal(hasPendingPaneInput('%1', runner), false)
  }
})

test('hasPendingPaneInput stays false for an idle TUI input box with footer rows', () => {
  const { runner } = captureRunner([TUI_IDLE_CAPTURE])
  assert.equal(hasPendingPaneInput('%1', runner), false)
})

test('hasPendingPaneInput ignores placeholder hints in the input box', () => {
  const { runner } = captureRunner([
    '╭──────────────╮\n│ > Try "fix a bug in tasks"  │\n╰──────────────╯\n  ? for shortcuts\n'
  ])
  assert.equal(hasPendingPaneInput('%1', runner), false)
})

test('hasPendingPaneInput ignores Codex unbordered placeholder hints', () => {
  const { runner } = captureRunner(['› Try "fix a bug in tasks"\n  gpt-5.5 medium · ~/code/codorq\n'])
  assert.equal(hasPendingPaneInput('%1', runner), false)
})

test('hasPendingPaneInput ignores Codex default Implement placeholder', () => {
  const { runner } = captureRunner(['› Implement {feature}\n  gpt-5.5 high · ~/code/codorq\n'])
  assert.equal(hasPendingPaneInput('%1', runner), false)
})

test('hasPendingPaneInput ignores Codex suggestion placeholders', () => {
  for (const suggestion of [
    'Implement {feature}',
    'Explain this codebase',
    'Find and fix a bug in @filename',
    'Run /review on my current changes',
    'Use /skills to list available skills',
    'take 38349498',
    'take 38349498-591a-4f72-972b-53561065fdd0'
  ]) {
    const { runner } = captureRunner([`› ${suggestion}\n  gpt-5.5 high · ~/code/codorq\n`])
    assert.equal(hasPendingPaneInput('%1', runner), false, suggestion)
  }
})

test('hasPendingPaneInput ignores bordered assistant suggestion placeholders', () => {
  for (const suggestion of [
    'Implement {feature}',
    'Explain this codebase',
    'Find and fix a bug in @filename',
    'Run /review on my current changes',
    'Use /skills to list available skills'
  ]) {
    const { runner } = captureRunner([
      `╭──────────────╮\n│ > ${suggestion}  │\n╰──────────────╯\n  ? for shortcuts\n`
    ])
    assert.equal(hasPendingPaneInput('%1', runner), false, suggestion)
  }
})

test('inspectPaneInput classifies placeholders separately from custom input', () => {
  {
    const { runner } = captureRunner(['› Run /review on my current changes\n  gpt-5.5 high · ~/code/codorq\n'])
    const inspection = inspectPaneInput('%1', runner)
    assert.equal(inspection.status, 'placeholder')
    assert.match(inspection.inputPreview || '', /Run \/review/)
  }
  {
    const { runner } = captureRunner(['› Run /review after checking this file\n  gpt-5.5 high · ~/code/codorq\n'])
    const inspection = inspectPaneInput('%1', runner)
    assert.equal(inspection.status, 'user_input')
    assert.match(inspection.inputPreview || '', /checking this file/)
  }
})

test('hasPendingPaneInput keeps guarding custom typed Codex text', () => {
  const { runner } = captureRunner(['› Explain why dispatch failed\n  gpt-5.5 high · ~/code/codorq\n'])
  assert.equal(hasPendingPaneInput('%1', runner), true)
})

test('hasPendingPaneInput ignores submitted Codex transcript when current input is a placeholder', () => {
  const { runner } = captureRunner([CODEX_SUBMITTED_WORKING_CAPTURE])
  assert.equal(hasPendingPaneInput('%1', runner), false)
})

test('hasPendingPaneInput ignores unbordered quote lines in scrollback', () => {
  const { runner } = captureRunner([
    'agent said:\n> quoted reply from history\nmore output\n  ? for shortcuts\n'
  ])
  assert.equal(hasPendingPaneInput('%1', runner), false)
})

test('hasPendingPaneInput still detects typed text at a shell prompt on the last line', () => {
  const { runner } = captureRunner(['agent idle\n$ rm -rf ./build'])
  assert.equal(hasPendingPaneInput('%1', runner), true)
})

test('enter verification reports delivery_failed when prompt stays pending in a TUI input box', () => {
  const stuck = [
    '╭──────────────────────────────────────╮',
    '│ > codorq-wake: auto                          │',
    '╰──────────────────────────────────────╯',
    '  ? for shortcuts',
    ''
  ].join('\n')
  const { runner, calls } = captureRunner([stuck, stuck])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'prompt_still_pending_after_enter_retry' &&
      err.diagnostic.target === '%1'
  )
  const initialSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const retrySubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(initialSubmits.length, 2, 'delivery sends initial C-m and a C-m fallback before reporting failure')
  assert.equal(retrySubmits.length, 2, 'delivery retries with tmux named Enter before and after the C-m fallback')
})

const DIM = '[2m'
const BOLD = '[1m'
const RESET = '[0m'

// A runner where the styling-aware `-e` capture is unavailable, so only the
// plain `-p` capture (and string-based placeholder detection) is reachable.
function plainOnlyCaptureRunner(plain: string): TmuxRunner {
  return (args) => {
    if (args[0] === 'capture-pane') {
      if (args.includes('-e')) return { status: 1, stdout: '', stderr: 'unsupported' }
      return { status: 0, stdout: plain, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

// A styled capture plus the tmux cursor ("x,y", or null when display-message fails).
function cursorCaptureRunner(capture: string, cursor: string | null): { runner: TmuxRunner; calls: string[][] } {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') return { status: 0, stdout: capture, stderr: '' }
    if (args[0] === 'display-message') {
      return cursor === null ? { status: 1, stdout: '', stderr: 'no pane' } : { status: 0, stdout: `${cursor}\n`, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

// Every dim composer hint seen on live Codex panes in the runtime logs (task e2582210), including
// the empty-composer hint with its braille spinner glyphs on the same row.
test('inspectPaneInput treats every known dim Codex hint as a placeholder', () => {
  for (const hint of [
    'Ask Codex to do anything',
    'Ask Codex to do anything\u2840        \u2808      \u2801',
    'Summarize recent commits',
    'Find and fix a bug in @filename',
    'Implement {feature}',
    'Improve documentation in @filename',
    'Write tests for @filename',
    'Run /review on my current changes',
    'Use /skills to list available skills',
    'Press up to edit queued messages'
  ]) {
    const { runner } = cursorCaptureRunner(`› ${DIM}${hint}${RESET}\n  gpt-5.5 high · ~/code/codorq\n`, null)
    assert.equal(inspectPaneInput('%1', runner).status, 'placeholder', hint)
  }
})

// Spinner glyphs are only stripped around a known hint (lead e695ed4e): a draft that is or contains
// literal braille is still the operator's, dim or bright, and never an empty composer.
test('inspectPaneInput keeps a literal braille draft as user_input', () => {
  // Including braille inside a known hint's words, or before it (QA 3972039d): only a trailing
  // spinner after the exact hint text is decoration.
  for (const draft of ['\u2840\u2808\u2801', '\u2840 \u2808', 'Ask \u2840 later', '\u2800', 'Ask Codex to do \u2801anything', '\u2801Ask Codex to do anything', 'Ask Codex to do anything \u2801 more', 'Summarize\u2801 recent commits']) {
    for (const styled of [`› ${DIM}${draft}${RESET}`, `› ${BOLD}${draft}${RESET}`]) {
      const { runner } = cursorCaptureRunner(`${styled}\n  gpt-5.5 high · ~/code/codorq\n`, null)
      assert.equal(inspectPaneInput('%1', runner).status, 'user_input', JSON.stringify(styled))
    }
  }
})

// An unknown dim line was far more often a draft, a single key or a stranded wake than a new hint,
// so the wake guard fails closed on it: the wake waits and is retried, never pasted after it.
test('inspectPaneInput fails closed on an unknown dim suggestion in the wake guard', () => {
  const { runner } = cursorCaptureRunner(
    `╭──────────────╮\n│ > ${DIM}Refactor the scheduler wake path${RESET}  │\n╰──────────────╯\n  ? for shortcuts\n`, '4,1')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

// Task e2582210, live 2026-10-09 on the lead's Codex pane: an unfocused composer renders the
// operator's unsent draft dim, and the guard read it as a ghost suggestion twice and pasted a wake
// after it. Dim text is the operator's unless it is a known hint or the cursor is at the input start.
test('inspectPaneInput keeps a dim unsent operator draft as user_input wherever the cursor is', () => {
  const draft = 'ko smo dodali tale tested - morali bi posrkbet za migracijo v bazi'
  const codexDraft = [
    `• Working (2m 41s • esc to interrupt)`,
    '',
    `${BOLD}›${RESET} ${DIM}${draft}${RESET}`,
    '',
    '  GPT-6.1-Sol medium · Context 90% used · weekly 80% left',
    '  ? for shortcuts',
    ''
  ].join('\n')
  const inspection = inspectPaneInput('%1', cursorCaptureRunner(codexDraft, `${2 + draft.length},2`).runner)
  assert.equal(inspection.status, 'user_input')
  assert.match(inspection.inputPreview || '', /ko smo dodali/)
  // A cursor the guard cannot read fails closed to the operator, never to a placeholder.
  assert.equal(inspectPaneInput('%1', cursorCaptureRunner(codexDraft, null).runner).status, 'user_input')
  // Wrapped (cursor on a lower row) or edited from the start with Home (cursor at the input start):
  // still the operator's draft, never a hint (lead 4bd2e012).
  assert.equal(inspectPaneInput('%1', cursorCaptureRunner(codexDraft, '5,3').runner).status, 'user_input')
  assert.equal(inspectPaneInput('%1', cursorCaptureRunner(codexDraft, '2,2').runner).status, 'user_input')
  // A single dim key is input too (the logs show 'c', '2' and '/').
  for (const key of ['c', '2', '/']) {
    assert.equal(inspectPaneInput('%1', cursorCaptureRunner(codexDraft.replace(draft, key), '2,2').runner).status, 'user_input', key)
  }
})

test('inspectPaneInput keeps a dim Claude composer draft as user_input and a known dim hint as placeholder', () => {
  const claudeDraft = [
    '────────────────────────────────────────',
    `❯ ${DIM}izberi modro obliko${RESET}`,
    '────────────────────────────────────────',
    '  ? for shortcuts',
    ''
  ].join('\n')
  assert.equal(inspectPaneInput('%1', cursorCaptureRunner(claudeDraft, '16,1').runner).status, 'user_input')
  const codexHint = `› ${DIM}Ask Codex to do anything${RESET}\n\n  GPT-6.1-Sol medium · Context 90% used\n`
  // A known hint stays a placeholder wherever the cursor is reported.
  assert.equal(inspectPaneInput('%1', cursorCaptureRunner(codexHint, null).runner).status, 'placeholder')
  assert.equal(inspectPaneInput('%1', cursorCaptureRunner(codexHint, '2,0').runner).status, 'placeholder')
})

test('inspectPaneInput keeps bright typed text as user_input under styling-aware capture', () => {
  const { runner } = captureRunner([
    `› ${BOLD}fix the login bug${RESET}\n  gpt-5.5 high · ~/code/codorq\n`
  ])
  const inspection = inspectPaneInput('%1', runner)
  assert.equal(inspection.status, 'user_input')
  assert.match(inspection.inputPreview || '', /fix the login bug/)
})

test('inspectPaneInput falls back to string placeholder detection when -e styling is unavailable', () => {
  const placeholderRunner = plainOnlyCaptureRunner('› Implement {feature}\n  gpt-5.5 high · ~/code/codorq\n')
  assert.equal(inspectPaneInput('%1', placeholderRunner).status, 'placeholder')

  const typedRunner = plainOnlyCaptureRunner('› fix the login bug\n  gpt-5.5 high · ~/code/codorq\n')
  assert.equal(inspectPaneInput('%1', typedRunner).status, 'user_input')
})

test('inspectPaneInput treats Antigravity\'s focused Accept-edits mode placeholder as empty, not user input (task 4389f6af)', () => {
  const { runner } = captureRunner([
    '╭──────────────────────────────────────╮\n│ > Accept-edits mode: file edits auto-approved  │\n╰──────────────────────────────────────╯\n  ? for shortcuts\n'
  ])
  assert.equal(inspectPaneInput('%1', runner).status, 'placeholder')
})

test('inspectPaneInput treats Antigravity\'s genuinely unfocused empty box as empty', () => {
  const { runner } = captureRunner([
    '╭──────────────────────────────────────╮\n│ >            │\n╰──────────────────────────────────────╯\n  ? for shortcuts\n'
  ])
  assert.equal(inspectPaneInput('%1', runner).status, 'empty')
})

test('inspectPaneInput still treats real typed text as user_input once it replaces the Accept-edits placeholder', () => {
  const { runner } = captureRunner([
    '╭──────────────────────────────────────╮\n│ > fix the dispatcher bug              │\n╰──────────────────────────────────────╯\n  ? for shortcuts\n'
  ])
  const inspection = inspectPaneInput('%1', runner)
  assert.equal(inspection.status, 'user_input')
  assert.match(inspection.inputPreview || '', /fix the dispatcher bug/)
})

// Antigravity renders no vertical borders at all: a horizontal rule, a bare ASCII
// '>' prompt line, another rule, then the footer -- unlike the bordered box every
// other test above assumes. Pinned from a verbatim read-only capture of the real
// pane in task 4389f6af's QA (result 43c31fb7). The rule between the input line
// and the footer switches hasTuiFooterAfter's bare-prompt gate off, so this line
// is never read as an input line at all and reads as 'empty' either way -- this
// pins that actual current shape so a future gating change cannot silently
// reintroduce the reported false positive without a test noticing.
test('inspectPaneInput on the real unbordered Antigravity capture (rule-separated footer) reads empty', () => {
  const { runner } = captureRunner([
    '───────────────────────────────────────────────────────────────────────────\n> Accept-edits mode: file edits auto-approved (shift+tab to cycle)\n───────────────────────────────────────────────────────────────────────────\n? for shortcuts\taccept-edits · Gemini 3.7 Flash · high\n'
  ])
  assert.equal(inspectPaneInput('%1', runner).status, 'empty')
})

// The fix IS load-bearing on the unbordered path when the footer sits immediately
// adjacent to the input line with no rule in between (proven in the QA's revert
// test): allowBarePrompt then turns on, and without the ANTIGRAVITY_MODE_STATUS_PLACEHOLDER_PATTERN
// fix this reads as user_input instead of placeholder.
test('inspectPaneInput treats the unbordered Accept-edits placeholder as a placeholder when the footer sits directly below it', () => {
  const { runner } = captureRunner([
    '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)\n? for shortcuts\taccept-edits · Gemini 3.7 Flash · high\n'
  ])
  assert.equal(inspectPaneInput('%1', runner).status, 'placeholder')
})

test('inspectPaneInput still protects real unbordered typed text with the footer directly below it', () => {
  const { runner } = captureRunner([
    '> fix the dispatcher bug\n? for shortcuts\taccept-edits · Gemini 3.7 Flash · high\n'
  ])
  const inspection = inspectPaneInput('%1', runner)
  assert.equal(inspection.status, 'user_input')
  assert.match(inspection.inputPreview || '', /fix the dispatcher bug/)
})

test('inspectPaneInput fails closed on Antigravity Auto mode text in bordered box to protect operator input (task 0421fee5)', () => {
  const styledBox = '╭────────────────────────────────────────────────────────╮\n│ > \x1b[90mAuto mode: edits & safe commands auto-approved\x1b[0m       │\n╰────────────────────────────────────────────────────────╯\n  ? for shortcuts\n'
  const { runner } = cursorCaptureRunner(styledBox, '4,1')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled bordered Auto mode placeholder when cursor query fails (task 0421fee5)', () => {
  const styledBox = '╭────────────────────────────────────────────────────────╮\n│ > \x1b[90mAuto mode: edits & safe commands auto-approved\x1b[0m       │\n╰────────────────────────────────────────────────────────╯\n  ? for shortcuts\n'
  const { runner } = cursorCaptureRunner(styledBox, null)
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled bordered Auto mode placeholder when cursor is on wrong row (task 0421fee5)', () => {
  const styledBox = '╭────────────────────────────────────────────────────────╮\n│ > \x1b[90mAuto mode: edits & safe commands auto-approved\x1b[0m       │\n╰────────────────────────────────────────────────────────╯\n  ? for shortcuts\n'
  const { runner } = cursorCaptureRunner(styledBox, '4,0')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on plain unstyled Auto mode placeholder in bordered box (task 0421fee5)', () => {
  const plainBox = '╭────────────────────────────────────────────────────────╮\n│ > Auto mode: edits & safe commands auto-approved       │\n╰────────────────────────────────────────────────────────╯\n  ? for shortcuts\n'
  const { runner } = cursorCaptureRunner(plainBox, '4,1')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on unbordered Auto mode text to protect operator input (task 0421fee5)', () => {
  const styledLine = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m\n? for shortcuts\tauto · Gemini 3.8 Flash · high\n'
  const { runner } = cursorCaptureRunner(styledLine, '2,0')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled unbordered Auto mode placeholder when cursor is on wrong row (task 0421fee5)', () => {
  const styledLine = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m\n? for shortcuts\tauto · Gemini 3.8 Flash · high\n'
  const { runner } = cursorCaptureRunner(styledLine, '2,1')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled unbordered Auto mode placeholder when cursor is malformed (task 0421fee5)', () => {
  const styledLine = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m\n? for shortcuts\tauto · Gemini 3.8 Flash · high\n'
  const { runner } = cursorCaptureRunner(styledLine, 'bad,bad')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on plain unstyled unbordered Auto mode placeholder (task 0421fee5)', () => {
  const plainLine = '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n? for shortcuts\tauto · Gemini 3.8 Flash · high\n'
  const { runner } = cursorCaptureRunner(plainLine, '2,0')
  assert.equal(inspectPaneInput('%1', runner).status, 'user_input')
})

test('inspectPaneInput protects typed Antigravity input when status rows sit between the bare prompt and footer', () => {
  const capture = [
    '  Tests still running. Will wait for notifications.',
    '',
    '──────────────────────────────────────────────',
    '> please fix the dispatcher bug',
    '──────────────────────────────────────────────',
    '  ● [22:02:13] cd /private/tmp/codo... running',
    '  ↓ 1 more',
    '──────────────────────────────────────────────',
    '? for shortcuts   Claude Sonnet 4.6 (Thinking)',
    ''
  ].join('\n')
  const inspection = inspectPaneInput('%545', paneRunnerWithCursor(capture.split('\n'), 3))
  assert.equal(inspection.status, 'user_input')
})

test('inspectPaneInput treats the current empty Antigravity bare prompt as wake-safe with status rows below it', () => {
  const capture = [
    '  Tests still running. Will wait for notifications.',
    '',
    '──────────────────────────────────────────────',
    '>',
    '──────────────────────────────────────────────',
    '  ● [22:02:13] cd /private/tmp/codo... running',
    '  ↓ 1 more',
    '──────────────────────────────────────────────',
    '? for shortcuts   Claude Sonnet 4.6 (Thinking)',
    ''
  ].join('\n')
  assert.equal(inspectPaneInput('%545', paneRunnerWithCursor(capture.split('\n'), 3)).status, 'empty')
})

test('hasPendingAutomatedWakePromptInPane ignores an answered codorq-wake: line once the input box is idle', () => {
  // The wake was answered and the agent went back to idle; only stale transcript still shows
  // "codorq-wake:". A bare scan of the last 80 lines used to treat this as pending forever.
  const { runner } = captureRunner([
    ['› codorq-wake: auto', '', '• Working (2m · esc to interrupt)', '', '› ', ''].join('\n')
  ])
  assert.equal(hasPendingAutomatedWakePromptInPane('%1', runner), false)
})

test('hasPendingAutomatedWakePromptInPane still reports pending when the wake text is unsubmitted in the input box', () => {
  const { runner } = captureRunner([
    ['• Working (2m · esc to interrupt)', '', '› codorq-wake: auto', ''].join('\n')
  ])
  assert.equal(hasPendingAutomatedWakePromptInPane('%1', runner), true)
})

test('hasPendingAutomatedWakePromptInPane recognises the Claude Code 2.1.263 queued-message marker (task 598a3e36)', () => {
  // 2.1.263 reworded the marker to "Press up to edit queued messages" for the same state. While
  // only the older wording was recognised, a queued wake was invisible and the scheduler queued a
  // second one behind it.
  const { runner } = captureRunner([
    [
      '✻ Puzzling… (12s · ↓ 1.2k tokens)',
      '',
      'Press up to edit queued messages',
      '  ↳ codorq-wake: automated runtime check-in (not operator-typed)',
      '',
      '───────────────────────────────────────────────────────────────────',
      '❯ ',
      '───────────────────────────────────────────────────────────────────',
      '  ⏵⏵ auto mode on (shift+tab to cycle)',
      ''
    ].join('\n')
  ])
  assert.equal(hasPendingAutomatedWakePromptInPane('%1695', runner), true)
})

test('a queued wake is still seen with no marker row at all, by position rather than by the CLI wording', () => {
  // The marker-independent fallback. It keys on Codorq's own `codorq-wake:` text and on the wake
  // being contiguous with the input box, so a third rewording of the marker cannot silently
  // reintroduce duplicate wakes.
  const { runner } = captureRunner([
    [
      '✻ Puzzling… (12s)',
      '',
      '  ↳ codorq-wake: automated runtime check-in (not operator-typed)',
      '───────────────────────────────────────────────────────────────────',
      '❯ ',
      '───────────────────────────────────────────────────────────────────',
      ''
    ].join('\n')
  ])
  assert.equal(hasPendingAutomatedWakePromptInPane('%1695', runner), true)
})

test('the fallback does not treat answered wake history as pending forever (task 598a3e36 AC3)', () => {
  // Structure taken from a real 2.1.263 capture: the wake was consumed, the agent responded, and
  // the echoed prompt row plus its tool output remain in the capture. A wake row separated from the
  // input box by real content is history, and suppressing on it would silence every later wake for
  // the life of the pane.
  const { runner } = captureRunner([
    [
      '❯ codorq-wake: automated runtime check-in (not operator-typed)',
      '  assigned work',
      '',
      '⏺ Resuming assigned work after workspace check-in · 3s',
      '  ⎿  $ tmux capture-pane -t %1695 -p',
      '',
      '✻ Puzzling… (1m 59s · ↓ 4.3k tokens)',
      '                                        ✘ Auto-update failed · Run claude doctor',
      '───────────────────────────────────────────────────────────────────',
      '❯ ',
      '───────────────────────────────────────────────────────────────────',
      ''
    ].join('\n')
  ])
  assert.equal(
    hasPendingAutomatedWakePromptInPane('%1695', runner),
    false,
    'an answered wake still visible in the capture is not a queued duplicate'
  )
})

test('hasPendingAutomatedWakePromptInPane still reports pending when the wake is queued behind the running tool call', () => {
  const { runner } = captureRunner([
    [
      '• Working (9s · esc to interrupt)',
      '',
      '• Messages to be submitted after next tool call (press esc to interrupt and send immediately)',
      '  ↳ codorq-wake: auto',
      '',
      '› ',
      ''
    ].join('\n')
  ])
  assert.equal(hasPendingAutomatedWakePromptInPane('%1', runner), true)
})

test('enter verification reports delivery_failed when prompt stays pending in Codex input line', () => {
  const { runner, calls } = captureRunner([CODEX_TYPED_CAPTURE, CODEX_TYPED_CAPTURE])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'prompt_still_pending_after_enter_retry' &&
      err.diagnostic.captureAfterFirstEnter.includes('› codorq-wake: auto')
  )
  const initialSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const retrySubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(initialSubmits.length, 2, 'Codex pending input uses initial C-m plus C-m fallback')
  assert.equal(retrySubmits.length, 2, 'Codex pending input retries with named Enter before and after the C-m fallback')
})

test('enter verification reports delivery_failed when prompt stays pending in bare assistant input line', () => {
  const { runner, calls } = captureRunner([BARE_TUI_PENDING_C_CAPTURE, BARE_TUI_PENDING_C_CAPTURE])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'prompt_still_pending_after_enter_retry' &&
      err.diagnostic.captureAfterFirstEnter.includes('> c') &&
      Array.isArray(err.diagnostic.attempts)
  )
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m')).length, 2)
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter')).length, 2)
})

test('enter verification reports delivery_failed when a multi-line paste stays pending as a [Pasted text] marker', () => {
  const multiLinePrompt = 'codorq-wake: refresh your queue\nthen resume assigned work\nand report status durably'
  const { runner, calls } = captureRunner([CLAUDE_PASTED_MARKER_PENDING_CAPTURE])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', multiLinePrompt, runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'prompt_still_pending_after_enter_retry' &&
      err.diagnostic.captureAfterRetry.includes('[Pasted text #1 +6 lines]')
  )
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m')).length, 2)
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter')).length, 2)
})

test('enter verification succeeds when an Enter retry submits a pending [Pasted text] marker', () => {
  const multiLinePrompt = 'codorq-wake: refresh your queue\nthen resume assigned work'
  const { runner } = captureRunner([CLAUDE_PASTED_MARKER_PENDING_CAPTURE, CLAUDE_PASTED_MARKER_PENDING_CAPTURE, TUI_IDLE_CAPTURE])

  const delivery = sendTextToTargetWithEnterVerification('%1', multiLinePrompt, runner, { settleMs: 0 })

  assert.equal(delivery.status, 'delivered')
  assert.deepEqual(delivery.attempts.at(-1), { action: 'enter_retry', key: 'Enter', pendingAfter: false })
})

test('enter verification reports delivery_failed when only the scrolled tail of a long prompt stays visible', () => {
  const longPrompt =
    'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work and report status to the lead channel'
  const { runner } = captureRunner([CLAUDE_SCROLLED_TAIL_PENDING_CAPTURE])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', longPrompt, runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'prompt_still_pending_after_enter_retry'
  )
})

test('enter verification stays delivered when the input box only shows a dim ghost suggestion after submit', () => {
  const dimGhostCapture = `✻ previous agent output\n╭──────────────╮\n│ > ${DIM}Refactor the scheduler wake path${RESET}  │\n╰──────────────╯\n  ? for shortcuts\n`
  const { runner, calls } = captureRunner([dimGhostCapture, TUI_IDLE_CAPTURE])

  const delivery = sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, { settleMs: 0 })

  assert.equal(delivery.status, 'delivered')
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m')).length, 1)
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter')).length, 0)
})

test('enter verification reports busy target when prompt stays pending during active TUI work', () => {
  const busy = [
    '● codorq/agent_register(agent_register mcp call)',
    '⡿  Loading...',
    '└ Tip: Press esc to interrupt generation.',
    '────────────────────────────────────────────────',
    '› c',
    'esc to cancel'
  ].join('\n')
  const { runner } = captureRunner([busy, busy, busy])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'target_busy_prompt_still_pending' &&
      err.diagnostic.captureAfterRetry.includes('Loading')
  )
})

test('enter verification succeeds after the Enter retry empties the input box', () => {
  const stuck = '╭──╮\n│ > codorq-wake: auto              │\n╰──╯\n  ? for shortcuts\n'
  const { runner, calls } = captureRunner([stuck, stuck, TUI_IDLE_CAPTURE])

  sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, { settleMs: 0 })

  const initialSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const retrySubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(initialSubmits.length, 1, 'delivery sends one explicit C-m after paste')
  assert.equal(retrySubmits.length, 1, 'delivery sends one named Enter retry')
})

test('enter verification treats submitted Codex transcript as delivered while the agent starts working', () => {
  const { runner, calls } = captureRunner([CODEX_TYPED_CAPTURE, CODEX_SUBMITTED_WORKING_CAPTURE])

  sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0 })

  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m')).length, 1)
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter')).length, 0)
  assert.equal(calls.filter((c) => c[0] === 'capture-pane').length, 2)
})

test('enter verification succeeds after C-m fallback clears a prompt still pending after named Enter', () => {
  const stuck = '╭──╮\n│ > codorq-wake: auto              │\n╰──╯\n  ? for shortcuts\n'
  const { runner, calls } = captureRunner([stuck, stuck, stuck, TUI_IDLE_CAPTURE])

  sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, { settleMs: 0 })

  const cMSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const namedEnterSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(cMSubmits.length, 2, 'delivery sends initial C-m and a C-m fallback')
  assert.equal(namedEnterSubmits.length, 1, 'delivery tries named Enter before C-m fallback')
  assert.equal(calls.filter((c) => c[0] === 'capture-pane').length, 4)
})

test('enter verification succeeds after final named Enter clears a Codex prompt still pending after C-m fallback', () => {
  const { runner, calls } = captureRunner([CODEX_TYPED_CAPTURE, CODEX_TYPED_CAPTURE, CODEX_TYPED_CAPTURE, CODEX_TYPED_CAPTURE, TUI_IDLE_CAPTURE])

  sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, { settleMs: 0 })

  const cMSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const namedEnterSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(cMSubmits.length, 2, 'delivery sends initial C-m and a C-m fallback')
  assert.equal(namedEnterSubmits.length, 2, 'delivery sends a final named Enter after C-m fallback')
  assert.equal(calls.filter((c) => c[0] === 'capture-pane').length, 5)
})

test('enter verification succeeds after delayed named Enter clears a prompt left pending by immediate retries', () => {
  const { runner, calls } = captureRunner([
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_SUBMITTED_WORKING_CAPTURE
  ])

  const delivery = sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0, delayedRetryMs: 1 })

  const cMSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const namedEnterSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(cMSubmits.length, 2, 'delivery sends initial C-m and the immediate C-m fallback')
  assert.equal(namedEnterSubmits.length, 3, 'delivery sends the delayed named Enter after immediate retries')
  assert.equal(calls.filter((c) => c[0] === 'capture-pane').length, 7)
  assert.deepEqual(delivery.attempts.at(-1), {
    action: 'delayed_enter_retry',
    key: 'Enter',
    pendingAfter: false
  })
})

test('enter verification succeeds after delayed named Enter clears a Claude-style bordered input box', () => {
  const claudePending = [
    '╭──────────────────────────────────────╮',
    '│ > c                                  │',
    '╰──────────────────────────────────────╯',
    '  ? for shortcuts',
    ''
  ].join('\n')
  const { runner, calls } = captureRunner([
    claudePending,
    claudePending,
    claudePending,
    claudePending,
    claudePending,
    claudePending,
    TUI_IDLE_CAPTURE
  ])

  const delivery = sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0, delayedRetryMs: 1 })

  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m')).length, 2)
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter')).length, 3)
  assert.equal(delivery.status, 'delivered')
  assert.equal(delivery.attempts.some((attempt) => attempt.action === 'delayed_enter_retry'), true)
})

test('enter verification succeeds after delayed named Enter clears a bare assistant input line', () => {
  const { runner, calls } = captureRunner([
    BARE_TUI_PENDING_C_CAPTURE,
    BARE_TUI_PENDING_C_CAPTURE,
    BARE_TUI_PENDING_C_CAPTURE,
    BARE_TUI_PENDING_C_CAPTURE,
    BARE_TUI_PENDING_C_CAPTURE,
    BARE_TUI_PENDING_C_CAPTURE,
    BARE_TUI_IDLE_CAPTURE
  ])

  const delivery = sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0, delayedRetryMs: 1 })

  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m')).length, 2)
  assert.equal(calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter')).length, 3)
  assert.equal(delivery.status, 'delivered')
  assert.equal(delivery.attempts.some((attempt) => attempt.action === 'delayed_enter_retry'), true)
})

test('enter verification skips delayed Enter when the prompt submits during delayed wait', () => {
  const { runner, calls } = captureRunner([
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_SUBMITTED_WORKING_CAPTURE
  ])

  sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0, delayedRetryMs: 1 })

  const cMSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const namedEnterSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(cMSubmits.length, 2, 'delivery sends initial C-m and the immediate C-m fallback')
  assert.equal(namedEnterSubmits.length, 2, 'delivery does not send an extra delayed Enter after the prompt is gone')
  assert.equal(calls.filter((c) => c[0] === 'capture-pane').length, 6)
})

test('enter verification falls back to clear and literal retype for live Codex pending input', () => {
  const { runner, calls } = captureRunner([
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    '› Explain this codebase\n  gpt-5.5 high · ~/code/codorq\n',
    CODEX_SUBMITTED_WORKING_CAPTURE
  ])

  sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0 })

  const clearCalls = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-u'))
  const literalTypeCalls = calls.filter((c) => c[0] === 'send-keys' && c.includes('-l') && c.includes('c'))
  const cMSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  const namedEnterSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('Enter'))
  assert.equal(clearCalls.length, 1, 'delivery clears only the prompt Codorq already injected')
  assert.equal(literalTypeCalls.length, 1, 'delivery retypes the short prompt literally after paste-buffer fails')
  assert.equal(cMSubmits.length, 3, 'delivery uses initial C-m, C-m fallback, and C-m for literal retype submit')
  assert.equal(namedEnterSubmits.length, 2, 'delivery uses named Enter retries before the clear/retype fallback')
  assert.equal(calls.filter((c) => c[0] === 'capture-pane').length, 7)
})

test('enter verification falls back to clear and literal retype for shell pending input', () => {
  const pendingShell = '$ c\n'
  const idleShell = '$ \n'
  const submitted = 'running command\n$ \n'
  const { runner, calls } = captureRunner([
    pendingShell,
    pendingShell,
    pendingShell,
    pendingShell,
    pendingShell,
    idleShell,
    submitted
  ])

  sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0 })

  const clearCalls = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-u'))
  const literalTypeCalls = calls.filter((c) => c[0] === 'send-keys' && c.includes('-l') && c.includes('c'))
  const cMSubmits = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  assert.equal(clearCalls.length, 1, 'delivery clears shell input only after recognizing Codorq-injected text')
  assert.equal(literalTypeCalls.length, 1, 'delivery retypes the short prompt literally')
  assert.equal(cMSubmits.length, 3, 'literal retype submits with explicit C-m')
})

test('enter verification refuses without retyping when injected text cannot be cleared', () => {
  const { runner, calls } = captureRunner([
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE,
    CODEX_PENDING_C_CAPTURE
  ])

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', 'c', runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'prompt_still_pending_after_enter_retry'
  )
  const clearCalls = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-u'))
  const literalTypeCalls = calls.filter((c) => c[0] === 'send-keys' && c.includes('-l') && c.includes('c'))
  assert.equal(clearCalls.length, 1, 'delivery attempts one bounded clear of its own pending prompt')
  assert.equal(literalTypeCalls.length, 0, 'delivery must not append a second prompt when clear verification fails')
})

test('enter verification pastes prompt text and submits it with an explicit Enter on the success path', () => {
  const { runner, calls } = captureRunner([TUI_IDLE_CAPTURE, CODEX_SUBMITTED_WORKING_CAPTURE])

  sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, { settleMs: 0 })

  const setBuffer = calls.find((c) => c[0] === 'set-buffer')
  assert.ok(setBuffer, 'prompt is delivered through a tmux buffer')
  assert.equal(setBuffer[4], 'codorq-wake: auto', 'the paste payload carries only prompt text')
  const enters = calls.filter((c) => c[0] === 'send-keys' && c.includes('C-m'))
  assert.equal(enters.length, 1, 'successful delivery submits with a separate C-m after paste')
})

test('Antigravity delivery submits with named Enter when C-m would leave the wake in its composer', () => {
  let pasted = false
  let submitted = false
  const pending = [
    '────────────────────────────────────────',
    '│ > codorq-wake: auto                    │',
    '? for shortcuts',
    ''
  ].join('\n')
  const delivered = [
    '⢿ Generating...',
    '────────────────────────────────────────',
    '│ >                                    │',
    '? for shortcuts',
    ''
  ].join('\n')
  const calls: string[][] = []
  const runner: TmuxRunner = args => {
    calls.push([...args])
    if (args[0] === 'paste-buffer') pasted = true
    if (args[0] === 'send-keys' && args.includes('Enter')) submitted = true
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: submitted ? delivered : pasted ? pending : '│ >                                    │\n? for shortcuts\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const delivery = sendTextToTargetWithEnterVerification('%agy', 'codorq-wake: auto', runner, {
    family: 'antigravity',
    settleMs: 0
  })

  assert.equal(delivery.status, 'delivered')
  const submitKeys = calls
    .filter(call => call[0] === 'send-keys')
    .flatMap(call => call.filter(value => value === 'C-m' || value === 'Enter'))
  assert.deepEqual(submitKeys, ['Enter'], 'Antigravity receives one submitted named Enter, not a stranded C-m')
})

test('enter verification gives Fable targets enough paste settle to submit on the first Enter', () => {
  const stuck = [
    '╭──────────────────────────────────────╮',
    '│ > codorq-wake: auto                          │',
    '╰──────────────────────────────────────╯',
    '  ? for shortcuts',
    ''
  ].join('\n')

  function runDebounced(model: string): { firstSubmitAt: number; attempts: number } {
    let elapsedMs = 0
    let pasteAtMs = 0
    let submitted = false
    let firstSubmitAt = -1
    const runner: TmuxRunner = args => {
      if (args[0] === 'paste-buffer') pasteAtMs = elapsedMs
      if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
        if (firstSubmitAt < 0) firstSubmitAt = elapsedMs - pasteAtMs
        if (elapsedMs - pasteAtMs >= 800) submitted = true
      }
      if (args[0] === 'capture-pane') {
        return { status: 0, stdout: submitted ? TUI_IDLE_CAPTURE : stuck, stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    const delivery = sendTextToTargetWithEnterVerification('%1', 'codorq-wake: auto', runner, {
      model,
      sleeper: ms => { elapsedMs += ms }
    })
    return { firstSubmitAt, attempts: delivery.attempts.length }
  }

  const defaultDelivery = runDebounced('claude-sonnet-4-6')
  assert.equal(defaultDelivery.firstSubmitAt, 200, 'non-Fable paste settle remains unchanged')
  assert.ok(defaultDelivery.attempts > 1, 'the simulated debounce swallows the default fast Enter')

  const fableDelivery = runDebounced('claude-fable-5')
  assert.equal(fableDelivery.firstSubmitAt, 800, 'Fable waits for its longer paste settle')
  assert.equal(fableDelivery.attempts, 2, 'the first Fable Enter submits after the longer settle')
})

test('createTmuxSessionForWorkspace surfaces startup prompt delivery failures per pane', () => {
  const stuckBox = '╭──╮\n│ > prompt for a1              │\n╰──╯\n  ? for shortcuts\n'
  const base = makeMockRunner({ hasSession: false })
  const captureCounts = new Map<string, number>()
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') {
      const target = args[args.indexOf('-t') + 1]
      if (target === '%0') return { status: 0, stdout: stuckBox, stderr: '' }
      const prior = captureCounts.get(target) ?? 0
      captureCounts.set(target, prior + 1)
      return { status: 0, stdout: prior === 0 ? TUI_IDLE_CAPTURE : CODEX_SUBMITTED_WORKING_CAPTURE, stderr: '' }
    }
    return base.runner(args)
  }

  const result = createTmuxSessionForWorkspace(
    {
      workspaceId: 'ws-prompt-fail',
      roster: [lead, dev1],
      commandsByAgentId: { a1: 'claude --resume', a2: 'gemini --resume' },
      promptsByAgentId: { a1: 'prompt for a1', a2: 'prompt for a2' }
    },
    runner
  )

  assert.equal(result.promptDeliveryFailures.length, 1, 'only the stuck pane reports failure')
  assert.equal(result.promptDeliveryFailures[0].paneIndex, 0)
  assert.equal(result.promptDeliveryFailures[0].target, '%0')
  assert.equal(result.promptDeliveryFailures[0].diagnostic.reason, 'prompt_still_pending_after_enter_retry')
})

// Transcribed from a live pane during a real incident (task 269fc171): the
// watchdog classified this pane as stalled and queued a redundant automated
// wake while it was actively mid-turn. The spinner glyph "✢" here is outside
// every bullet-glyph class this detector has ever enumerated, and the
// "Running 1 shell command…" status line carries no glyph at all — both are
// the two shapes the old regex could not see.
const CLAUDE_LIVE_TOOL_RUN_CAPTURE = [
  '⏺ Explore(Map busy-pane detection code and prior diagnosis)',
  '  ⎿  Done (35 tool uses · 107.5k tokens · 4m 39s)',
  '',
  '  ⎿  Allowed by auto mode classifier',
  '',
  '⏺ Let me capture my own live pane right now to get real ground-truth for the fixture shape,',
  '  since this bug literally happened in my own pane.',
  '',
  '  Running 1 shell command…',
  '  ⎿  $ tmux capture-pane -t %4 -p 2>&1 | tail -40',
  '',
  '✢ Undulating… (49m 23s · ↓ 194.5k tokens · thought for 24s)',
  '',
  '───────────────────────────────────────────────────────────────────',
  '❯ ',
  '───────────────────────────────────────────────────────────────────',
  ''
].join('\n')

// A settled Claude pane after the turn finishes: the same tool-invocation and
// "Done" summary lines remain visible in scrollback, but the spinner is gone
// and the footer shows a past-tense summary ("Cogitated for …"), not an
// "-ing" verb. This must NOT be classified as busy.
const CLAUDE_SETTLED_AFTER_TOOL_RUN_CAPTURE = [
  '⏺ Explore(Map busy-pane detection code and prior diagnosis)',
  '  ⎿  Done (35 tool uses · 107.5k tokens · 4m 39s)',
  '',
  '⏺ Task complete.',
  '',
  '✻ Cogitated for 13m 31s',
  '',
  '───────────────────────────────────────────────────────────────────',
  '❯ ',
  '───────────────────────────────────────────────────────────────────',
  ''
].join('\n')

test('hasVisibleAgentWorkInPane recognizes the real incident capture: an unenumerated spinner glyph and a glyph-less "Running…" line', () => {
  const { runner } = captureRunner([CLAUDE_LIVE_TOOL_RUN_CAPTURE])
  assert.equal(hasVisibleAgentWorkInPane('%4', runner), true)
})

test('hasVisibleAgentWorkInPane stays false once the same pane settles: Done/Cogitated summaries are not an active-work signal', () => {
  const { runner } = captureRunner([CLAUDE_SETTLED_AFTER_TOOL_RUN_CAPTURE])
  assert.equal(hasVisibleAgentWorkInPane('%4', runner), false)
})

// Captured live from a genuinely mid-turn Claude Code 2.1.263 pane on 2026-09-07 (task 598a3e36).
// The rows are verbatim in structure; only the working directory has been shortened. What matters
// is the notice row: Claude renders "Auto-update failed" between the spinner and the input box, and
// it is neither decoration nor a queued-message marker, so the upward walk stopped on it, found no
// busy indicator, and reported this actively working pane as idle. That is the mid-turn wake this
// task was filed for.
const CLAUDE_MID_TURN_WITH_SELF_NOTICE_CAPTURE = [
  '❯ codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work',
  '  assigned work',
  '',
  '⏺ Resuming assigned work after workspace check-in · 3s',
  '  ⎿  $ tmux capture-pane -t %1695 -p > ./live-busy-pane.txt',
  '',
  '✻ Puzzling… (1m 59s · ↓ 4.3k tokens)',
  '                                        ✘ Auto-update failed · Run claude doctor',
  '───────────────────────────────────────────────────────────────────',
  '❯ ',
  '───────────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq',
  '   █████░░░░░ 51% | 515K/1M',
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ''
].join('\n')

// Captured live from a settled pane in the same tmux session at the same moment, which is what
// makes it the negative control: it carries the identical notice row directly above its input box,
// and the only difference is that the line above the notice is prose rather than a spinner.
const CLAUDE_SETTLED_WITH_SELF_NOTICE_CAPTURE = [
  '  its finding with the full measurement.',
  '',
  "  Type /clear and I'll re-onboard with c.",
  '          ✘ Auto-update failed · Run claude doctor',
  '───────────────────────────────────────────────────────────────────',
  '❯ ',
  '───────────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq',
  '   ██████░░░░ 69% | 696K/1M',
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ''
].join('\n')

test('hasVisibleAgentWorkInPane sees the spinner past a CLI self-notice row wedged above the input box (task 598a3e36)', () => {
  const { runner } = captureRunner([CLAUDE_MID_TURN_WITH_SELF_NOTICE_CAPTURE])
  assert.equal(
    hasVisibleAgentWorkInPane('%1695', runner),
    true,
    'a notice the CLI prints about itself must not make a working pane look idle'
  )
})

test('a self-notice row does not resurrect a settled pane: the line above it is still what decides (task b8611307)', () => {
  const { runner } = captureRunner([CLAUDE_SETTLED_WITH_SELF_NOTICE_CAPTURE])
  assert.equal(
    hasVisibleAgentWorkInPane('%2326', runner),
    false,
    'stepping over the notice must reach the real content line, not scan for any busy row above it'
  )
})

test('hasVisibleAgentWorkInPane still recognizes the classic bullet-glyph spinner shape', () => {
  const { runner } = captureRunner(['• Working (3m 10s · esc to interrupt)\n\n› Use /skills to list available skills\n'])
  assert.equal(hasVisibleAgentWorkInPane('%1', runner), true)
})

test('a Claude UserPromptSubmit lease keeps a quiet tool phase busy until its matching Stop', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-claude-turn-'))
  try {
    const activityDir = join(dataDir, 'turn-activity')
    mkdirSync(activityDir, { recursive: true })
    writeFileSync(join(activityDir, 'pane-%4.json'), JSON.stringify({
      schemaVersion: 1,
      paneId: '%4',
      sessionId: 'claude-turn-1',
      state: 'active',
      startedAt: new Date().toISOString()
    }))

    // Claude may show only its empty composer while an MCP request is still in flight. The
    // lifecycle lease protects this quiet phase, including a lead with no active task row.
    const { runner } = captureRunner([TUI_IDLE_CAPTURE])
    assert.equal(hasVisibleAgentWorkInPane('%4', runner, {
      family: 'claude', tmuxPaneId: '%4', dataDir
    }), true)
    assert.equal(hasVisibleAgentWorkInPane('%4', runner, {
      family: 'codex', tmuxPaneId: '%4', dataDir
    }), false, 'the Claude lease never marks a different CLI family busy')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a Claude turn lease published during pane capture still marks the pane busy', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-claude-turn-capture-race-'))
  try {
    const activityDir = join(dataDir, 'turn-activity')
    mkdirSync(activityDir, { recursive: true })
    const calls: string[][] = []
    const runner: TmuxRunner = (args) => {
      calls.push([...args])
      if (args[0] === 'capture-pane') {
        writeFileSync(join(activityDir, 'pane-%4.json'), JSON.stringify({
          schemaVersion: 1,
          paneId: '%4',
          sessionId: 'claude-turn-race',
          state: 'active',
          startedAt: new Date().toISOString()
        }))
        return { status: 0, stdout: TUI_IDLE_CAPTURE, stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }

    assert.equal(hasVisibleAgentWorkInPane('%4', runner, {
      family: 'claude', tmuxPaneId: '%4', dataDir
    }), true)
    assert.equal(calls.filter((call) => call[0] === 'capture-pane').length, 1)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('hasVisibleAgentWorkInPane recognizes hyphenated-compound and alternate spinner glyphs', () => {
  for (const line of ['✳ Dilly-dallying…', '✻ Billowing…', '✽ Hyperspacing…', '⢿ Generating...']) {
    const { runner } = captureRunner([line])
    assert.equal(hasVisibleAgentWorkInPane('%1', runner), true, line)
  }
})

// Task 430a6add, captured from live pane %1062: inspectPaneInput on an EMPTY Opus prompt returned
// user_input with preview "| 463K/1M | ⏱️ 1225m 54s". The cursor walk looks upward for a shell
// prompt mark, and its character class includes "%", which matches the percent sign inside the
// status row "46% | 463K/1M". Everything after it reads as pending input, so a genuinely idle agent
// was permanently protected as user_input_present and could receive neither QA work nor an
// automatic clear/wake.
const OPUS_STATUS_BAR_IDLE_CAPTURE = [
  '⏺ Done.',
  '',
  '╭──────────────────────────────────────────────────────────╮',
  '│ >                                                        │',
  '╰──────────────────────────────────────────────────────────╯',
  '  [Opus 5] 46% | 463K/1M | ⏱️ 1225m 54s',
  ''
].join('\n')

// The status row sits BELOW the input box, so the cursor is on it in the live capture.
function cursorRunner(capture: string, cursorY: number): TmuxRunner {
  return (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: capture, stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: String(cursorY), stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
}

test('an empty Opus prompt with a status-bar percentage is not pending input (task 430a6add)', () => {
  const lines = OPUS_STATUS_BAR_IDLE_CAPTURE.split('\n')
  const statusRow = lines.findIndex((line) => line.includes('463K/1M'))
  const result = inspectPaneInput('%1062', cursorRunner(OPUS_STATUS_BAR_IDLE_CAPTURE, statusRow))
  assert.notEqual(
    result.status,
    'user_input',
    `a percentage in the status bar is not typed input (preview was ${JSON.stringify(result.inputPreview)})`
  )
})

test('a status row of percentages alone is not pending input', () => {
  // Isolates the percent-sign defect: no real prompt anywhere in the scan window, just readings.
  // The first version of this test also placed an executed `ls` above the status row, which the
  // cursor heuristic reads as input for a different and pre-existing reason - a fixture that fails
  // for the wrong cause proves nothing about this fix.
  const capture = ['  cpu 46% | mem 12%', ''].join('\n')
  const result = inspectPaneInput('%2', cursorRunner(capture, 0))
  assert.notEqual(result.status, 'user_input', 'a percentage is a reading, not a prompt')
})

test('real typed shell input after a genuine prompt is still protected (fence)', () => {
  const capture = ['dev@host ~/work % fix the login bug', ''].join('\n')
  const result = inspectPaneInput('%3', cursorRunner(capture, 0))
  assert.equal(result.status, 'user_input', 'a real prompt followed by typed text must stay protected')
  assert.match(String(result.inputPreview), /fix the login bug/)
})

test('typed input that wraps below a genuine prompt is still protected (fence)', () => {
  const capture = ['dev@host ~/work % please rerun the', 'failing integration test', ''].join('\n')
  const result = inspectPaneInput('%4', cursorRunner(capture, 1))
  assert.equal(result.status, 'user_input')
})

// Task b8611307, the reported false positive: workspace_idle_report called cl-codorq-eta idle and
// the pane showed an empty Claude presence prompt, but workspace_agent_prompt refused the wake as
// target_busy_agent_work_visible, so genuinely free capacity went unused and critical work stayed
// with the lead. The cause is visible here: a finished turn leaves its own status rows in the
// capture - "Running 1 shell command…" long outlives the command - and the tail regex cannot tell
// scrollback from current state. The empty input box below it is what settles the question.
const CLAUDE_IDLE_PROMPT_AFTER_TOOL_RUN_CAPTURE = [
  '⏺ Explore(Map busy-pane detection code and prior diagnosis)',
  '  ⎿  Done (35 tool uses · 107.5k tokens · 4m 39s)',
  '',
  '  Running 1 shell command…',
  '  ⎿  $ tmux capture-pane -t %4 -p 2>&1 | tail -40',
  '',
  '⏺ Finished; the pane has been sitting at its prompt since.',
  '',
  '╭──────────────────────────────────────╮',
  '│ >                                    │',
  '╰──────────────────────────────────────╯',
  '  ? for shortcuts',
  ''
].join('\n')

test('hasVisibleAgentWorkInPane stays false at an idle prompt whose scrollback still shows a finished tool run (task b8611307)', () => {
  const { runner } = captureRunner([CLAUDE_IDLE_PROMPT_AFTER_TOOL_RUN_CAPTURE])
  assert.equal(
    hasVisibleAgentWorkInPane('%1', runner),
    false,
    'a settled empty prompt means the agent is wakeable, whatever the finished turn left in the capture'
  )
})

test('hasVisibleAgentWorkInPane still reports busy when the spinner is live and no input box is rendered (fence)', () => {
  // The same scrollback, but mid-turn: the CLI shows its spinner where the box would be, so there
  // is no settled prompt to find and the pane must stay protected.
  const midTurn = [
    '⏺ Explore(Map busy-pane detection code and prior diagnosis)',
    '  ⎿  Done (35 tool uses · 107.5k tokens · 4m 39s)',
    '',
    '  Running 1 shell command…',
    '  ⎿  $ tmux capture-pane -t %4 -p 2>&1 | tail -40',
    '',
    '✢ Undulating… (49m 23s · ↓ 194.5k tokens · thought for 24s)',
    ''
  ].join('\n')
  const { runner } = captureRunner([midTurn])
  assert.equal(hasVisibleAgentWorkInPane('%1', runner), true)
})

// QA c1581052 found the hole a fixed window leaves, using a layout this repository already
// captures for hasPendingAutomatedWakePromptInPane: while a turn runs with a message queued behind
// the tool call, Claude renders the spinner, then the queued-messages marker, then its "↳"
// continuation, then the input line. The spinner is three content rows up, so a two-line window
// read the pane as idle and would have woken it mid-turn - the exact failure the positional
// approach exists to prevent. Widening the window is not the answer either: at three, the stale
// "Running 1 shell command…" row of a FINISHED turn comes back into range. The scan therefore skips
// the runtime's own meta rows and stops at the first real content line.
const CLAUDE_QUEUED_MESSAGE_MID_TURN = [
  '• Working (9s · esc to interrupt)',
  '',
  '• Messages to be submitted after next tool call (press esc to interrupt and send immediately)',
  '  ↳ codorq-wake: auto',
  '',
  '› ',
  ''
].join('\n')

test('a live turn with a queued message is busy, though its spinner is three content rows up (QA c1581052)', () => {
  const { runner } = captureRunner([CLAUDE_QUEUED_MESSAGE_MID_TURN])
  assert.equal(
    hasVisibleAgentWorkInPane('%1', runner),
    true,
    'the queued-messages block is the runtime talking about itself, not the end of the live region'
  )
})

test('the same queued-message layout is idle once the turn finishes (fence)', () => {
  // Meta rows are stepped over, not treated as evidence of work: with the spinner replaced by a
  // past-tense summary the pane must read as settled, or skipping them would just widen the window.
  const settled = [
    '✻ Cogitated for 13m 31s',
    '',
    '• Messages to be submitted after next tool call (press esc to interrupt and send immediately)',
    '  ↳ codorq-wake: auto',
    '',
    '› ',
    ''
  ].join('\n')
  const { runner } = captureRunner([settled])
  assert.equal(hasVisibleAgentWorkInPane('%1', runner), false)
})

test('a settled prose line stops the scan, so older status rows stay history (lower-bound fence)', () => {
  // Pins what a shrinking window would break: the stale row is two content rows up and must stay
  // out of reach, while the prose line directly above the input ends the scan.
  const capture = [
    '  Running 1 shell command…',
    '⏺ Finished; the pane has been at its prompt since.',
    '',
    '› ',
    ''
  ].join('\n')
  const { runner } = captureRunner([capture])
  assert.equal(hasVisibleAgentWorkInPane('%1', runner), false)
})

test('hasVisibleAgentWorkInPane keeps a typed-into box subject to the busy check, since typed input is a different gate', () => {
  const typedMidRun = [
    '  Running 1 shell command…',
    '',
    '╭──────────────────────────────────────╮',
    '│ > wait, stop                         │',
    '╰──────────────────────────────────────╯',
    '  ? for shortcuts',
    ''
  ].join('\n')
  const { runner } = captureRunner([typedMidRun])
  assert.equal(
    hasVisibleAgentWorkInPane('%1', runner),
    true,
    'operator input is protected by the user-input gate; this predicate must not start answering that question too'
  )
})

test('hasVisibleAgentWorkInPane stays false for an idle Claude prompt', () => {
  const { runner } = captureRunner([TUI_IDLE_CAPTURE])
  assert.equal(hasVisibleAgentWorkInPane('%1', runner), false)
  assert.equal(observeAgentWorkInPane('%1', runner), 'idle')
})

test('agent pane activity is unknown when capture fails or has no recognizable prompt', () => {
  const failed: TmuxRunner = () => ({ status: 1, stdout: '', stderr: 'pane unavailable' })
  const blank = captureRunner(['\n']).runner
  assert.equal(observeAgentWorkInPane('%1', failed), 'unknown')
  assert.equal(observeAgentWorkInPane('%1', blank), 'unknown')
})

test('hasVisibleAgentWorkInPane stays false for an idle Codex prompt and a plain shell prompt', () => {
  const idleCodex = captureRunner([BARE_TUI_IDLE_CAPTURE])
  assert.equal(hasVisibleAgentWorkInPane('%1', idleCodex.runner), false)

  const plainShell = captureRunner(['dev@host ~/code/codorq % \n'])
  assert.equal(hasVisibleAgentWorkInPane('%1', plainShell.runner), false)
})

test('hasVisibleAgentWorkInPane does not mistake settled present-participle prose for a live spinner', () => {
  for (const line of [
    'Working through the implications...',
    'Investigating this later would be useful.',
    'Processing the result is the next implementation step.'
  ]) {
    const { runner } = captureRunner([`${line}\n\n❯ \n`])
    assert.equal(hasVisibleAgentWorkInPane('%1', runner), false, line)
  }
})

// Task b811c304, captured verbatim from live pane %30 immediately before the post-deploy wake that
// was refused user_input_present. The geometry is the point: a horizontal rule sits between the
// input line and the footer, so currentTuiInputLineInspection declines the pane and inspectPaneInput
// falls through to the cursor heuristic. That heuristic's prompt mark matches the placeholder's own
// "> " and reads the hint text as pending input, which the placeholder allowlist never saw because
// it is only consulted on the input-box path this shape never reaches.
const ANTIGRAVITY_LIVE_RULE = '─'.repeat(120)
const ANTIGRAVITY_LIVE_PANE = [
  '  Assessing Current State',
  '',
  '● Bash(echo "End turn") (ctrl+o to expand)',
  '',
  '  I checked workspace_my_work and currently have no assigned tasks or generic ready work available for my roles.',
  '',
  '  I see the recent channel announcements about the final candidate, but none of the',
  "  related tasks are currently routed to me. I'll remain on standby for the next assignment!",
  '',
  ANTIGRAVITY_LIVE_RULE,
  '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
  ANTIGRAVITY_LIVE_RULE,
  '? for shortcuts                                                              accept-edits · Gemini 3.1 Pro · high',
  ''
]
const ANTIGRAVITY_LIVE_CURSOR_ROW = 10

// Unlike captureRunner, this answers the cursor query too. That difference is why the defect
// survived a full round of fixtures: with no cursor row the heuristic short-circuits, so every
// existing test skipped the branch that actually refused the live wake.
function paneRunnerWithCursor(lines: string[], cursorY: number, cursorX?: number): TmuxRunner {
  return (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: lines.join('\n'), stderr: '' }
    if (args[0] === 'display-message') {
      const output = cursorX !== undefined ? `${cursorX},${cursorY}` : String(cursorY)
      return { status: 0, stdout: output, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

test('inspectPaneInput reads the live Antigravity pane shape as wake-safe, not as pending input (task b811c304)', () => {
  const runner = paneRunnerWithCursor(ANTIGRAVITY_LIVE_PANE, ANTIGRAVITY_LIVE_CURSOR_ROW)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'empty',
    'the rule-separated placeholder is the shape that refused every live wake'
  )
})

test('a genuinely typed line at the same live geometry is still refused (task b811c304)', () => {
  const typed = [...ANTIGRAVITY_LIVE_PANE]
  typed[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> please fix the dispatcher bug'
  const inspection = inspectPaneInput('%30', paneRunnerWithCursor(typed, ANTIGRAVITY_LIVE_CURSOR_ROW))
  assert.equal(inspection.status, 'user_input', 'protection for real operator input must survive the fix')
})

test('a shell prompt with a half-typed command is still refused at the cursor (task b811c304)', () => {
  const shell = ['$ ls -la', 'total 8', '$ git comm']
  const inspection = inspectPaneInput('%1', paneRunnerWithCursor(shell, 2))
  assert.equal(inspection.status, 'user_input', 'the cursor heuristic must keep working for real shells')
})

test('the live placeholder stays wake-safe at a different pane height (task b811c304)', () => {
  const shorter = ANTIGRAVITY_LIVE_PANE.slice(8)
  assert.equal(inspectPaneInput('%30', paneRunnerWithCursor(shorter, 2)).status, 'empty')
})

// Finding f5cc261b: the first fix reused isTuiPlaceholderHint here, which also allowlists 'Try ',
// '? ' and the `take <task-id>` suggestion. Inside a rendered input box the TUI draws those; at the
// cursor they are the operator's own typing, and `take 1324b469` is a literal Codorq idiom. One
// control ('please fix the dispatcher bug') could not see it, because a control only covers the
// shapes it enumerates - so each prefix family gets its own.
for (const typed of [
  'Try the other branch',
  '? what does this do',
  'take 1324b469',
  'please fix the dispatcher bug'
]) {
  test(`a typed "${typed}" at the live Antigravity geometry is still refused (finding f5cc261b)`, () => {
    const pane = [...ANTIGRAVITY_LIVE_PANE]
    pane[ANTIGRAVITY_LIVE_CURSOR_ROW] = `> ${typed}`
    assert.equal(
      inspectPaneInput('%30', paneRunnerWithCursor(pane, ANTIGRAVITY_LIVE_CURSOR_ROW)).status,
      'user_input',
      'a wake must never be delivered over half-typed operator input'
    )
  })
}

// The narrowing must not cost the fix its purpose, so pin the placeholder that motivated it and the
// Codex exact-match suggestions that stay safe outside a box because nobody types them verbatim.
test('the Antigravity mode placeholder is still wake-safe after narrowing the predicate (finding f5cc261b)', () => {
  assert.equal(
    inspectPaneInput('%30', paneRunnerWithCursor(ANTIGRAVITY_LIVE_PANE, ANTIGRAVITY_LIVE_CURSOR_ROW)).status,
    'empty'
  )
})

const ANTIGRAVITY_AUTO_MODE_LIVE_PANE = [...ANTIGRAVITY_LIVE_PANE]
ANTIGRAVITY_AUTO_MODE_LIVE_PANE[ANTIGRAVITY_LIVE_CURSOR_ROW] =
  '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
ANTIGRAVITY_AUTO_MODE_LIVE_PANE[12] =
  '? for shortcuts                                                              auto · Gemini 3.8 Flash · high'

test('inspectPaneInput fails closed on plain unstyled live Auto mode pane shape (task 0421fee5)', () => {
  const runner = paneRunnerWithCursor(ANTIGRAVITY_AUTO_MODE_LIVE_PANE, ANTIGRAVITY_LIVE_CURSOR_ROW, 2)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'plain capture without styling must fail closed to protect operator input'
  )
})

test('inspectPaneInput fails closed on live styled ANSI90 Auto mode pane shape to preserve operator input (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW, 2)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'per Lead decision, ambiguous styled hint must fail closed to protect operator input'
  )
})

test('inspectPaneInput fails closed on live styled dim SGR 2 Auto mode pane shape to preserve operator input (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[2mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW, 2)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'per Lead decision, ambiguous dim hint must fail closed to protect operator input'
  )
})

test('exact typed full Auto mode hint with cursor at end is protected as user_input (task 0421fee5)', () => {
  const fullHint = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = `> \x1b[90m${fullHint}\x1b[0m`
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW, 2 + fullHint.length)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'typed full hint with cursor at end must be protected as user_input'
  )
})

test('exact typed short Auto mode hint with cursor at end is protected as user_input (task 0421fee5)', () => {
  const shortHint = 'Auto mode: edits & safe commands auto-approved'
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = `> \x1b[90m${shortHint}\x1b[0m`
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW, 2 + shortHint.length)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'typed short hint with cursor at end must be protected as user_input'
  )
})

test('exact typed full Auto mode hint on plain capture is protected as user_input (task 0421fee5)', () => {
  const fullHint = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
  const plain = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  plain[ANTIGRAVITY_LIVE_CURSOR_ROW] = `> ${fullHint}`
  const runner = paneRunnerWithCursor(plain, ANTIGRAVITY_LIVE_CURSOR_ROW, 2 + fullHint.length)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'plain typed full hint with cursor at end must be protected as user_input'
  )
})

test('exact typed short Auto mode hint on plain capture is protected as user_input (task 0421fee5)', () => {
  const shortHint = 'Auto mode: edits & safe commands auto-approved'
  const plain = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  plain[ANTIGRAVITY_LIVE_CURSOR_ROW] = `> ${shortHint}`
  const runner = paneRunnerWithCursor(plain, ANTIGRAVITY_LIVE_CURSOR_ROW, 2 + shortHint.length)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'plain typed short hint with cursor at end must be protected as user_input'
  )
})

test('inspectPaneInput fails closed on styled live Auto mode hint when cursor query returns malformed x coordinate (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: styled.join('\n'), stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: `bad,${ANTIGRAVITY_LIVE_CURSOR_ROW}\n`, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.equal(inspectPaneInput('%30', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled live Auto mode hint when cursor query fails (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: styled.join('\n'), stderr: '' }
    if (args[0] === 'display-message') return { status: 1, stdout: '', stderr: 'tmux error' }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.equal(inspectPaneInput('%30', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled live Auto mode hint when cursor query returns malformed comma coordinate like ,10 (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: styled.join('\n'), stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: `,${ANTIGRAVITY_LIVE_CURSOR_ROW}\n`, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.equal(inspectPaneInput('%30', runner).status, 'user_input')
})

test('parseCursorOutput rejects malformed comma-separated coordinates without numeric conversion (task 0421fee5)', () => {
  assert.deepEqual(parseCursorOutput(',10'), { x: null, y: -1 })
  assert.deepEqual(parseCursorOutput('10,'), { x: null, y: -1 })
  assert.deepEqual(parseCursorOutput(','), { x: null, y: -1 })
  assert.deepEqual(parseCursorOutput(' , '), { x: null, y: -1 })
  assert.deepEqual(parseCursorOutput('bad,10'), { x: null, y: 10 })
  assert.deepEqual(parseCursorOutput('2,10'), { x: 2, y: 10 })
})

test('exact typed hint with styled ANSI90 and cursor at start fails closed as user_input (task 0421fee5)', () => {
  // Per Lead decision: protecting operator text takes priority. Because native tmux capture and cursor
  // coordinates cannot distinguish the native Auto mode placeholder from an identical typed draft
  // with cursor at start (cursor.x <= promptEnd), the system strictly fails closed and treats this
  // geometry as user_input. Automatic acceptance of the ambiguous hint is explicitly not required.
  const fullHint = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = `> \x1b[90m${fullHint}\x1b[0m`
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW, 2)
  assert.equal(
    inspectPaneInput('%30', runner).status,
    'user_input',
    'identical styled draft with cursor at start must fail closed to protect operator input'
  )
})

test('inspectPaneInput fails closed on styled live Auto mode hint when cursor query lacks x coordinate (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  // Single number return without comma parses to x=null
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW)
  assert.equal(inspectPaneInput('%30', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled live Auto mode hint when cursor sits on wrong row below prompt (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  // Cursor row is ANTIGRAVITY_LIVE_CURSOR_ROW + 1 (row 11, closing rule)
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW + 1, 2)
  assert.equal(inspectPaneInput('%30', runner).status, 'user_input')
})

test('inspectPaneInput fails closed on styled Auto mode hint when cursor is moved past prompt (task 0421fee5)', () => {
  const styled = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  styled[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m'
  // Cursor moved past prompt: column 3 (on the first character 'A')
  const runner = paneRunnerWithCursor(styled, ANTIGRAVITY_LIVE_CURSOR_ROW, 3)
  assert.equal(inspectPaneInput('%30', runner).status, 'user_input')
})

test('a genuinely typed line at the live Auto mode geometry is still refused (task 0421fee5)', () => {
  const typed = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
  typed[ANTIGRAVITY_LIVE_CURSOR_ROW] = '> please fix the dispatcher bug'
  const inspection = inspectPaneInput('%30', paneRunnerWithCursor(typed, ANTIGRAVITY_LIVE_CURSOR_ROW))
  assert.equal(inspection.status, 'user_input', 'protection for real operator input must survive the Auto mode fix')
})

for (const typed of [
  'Auto mode: edits & safe commands are broken',
  'Auto mode: please test this',
  'fix Auto mode: edits & safe commands auto-approved',
  'Auto mode: edits & safe commands'
]) {
  test(`typed text resembling Auto mode hint "${typed}" is protected as user_input (task 0421fee5)`, () => {
    const pane = [...ANTIGRAVITY_AUTO_MODE_LIVE_PANE]
    pane[ANTIGRAVITY_LIVE_CURSOR_ROW] = `> ${typed}`
    assert.equal(
      inspectPaneInput('%30', paneRunnerWithCursor(pane, ANTIGRAVITY_LIVE_CURSOR_ROW)).status,
      'user_input',
      'resembling or modified Auto mode text must never be treated as placeholder'
    )
  })
}

// Task b31d5553. Antigravity draws its composer as a bare ASCII '>' between two horizontal rules,
// with only a status row below. That matches no input-line pattern: the bordered one needs a '│',
// the Codex one needs '›'/'❯', and the bare one is gated on a footer that the rule line blocks. So
// insertion verification found no input line, declared the paste unverified and threw BEFORE any
// submit key — leaving the wake text stranded in the composer, where the input guard then read it
// as operator input and deferred every later wake. Captures below are verbatim from a live
// `agy` 1.2.4 pane; the fix was confirmed against that pane before these fixtures were written.
const ANTIGRAVITY_COMPOSER_RULE = '─'.repeat(56)
const ANTIGRAVITY_PENDING_CAPTURE = [
  '  • Ready for Roles: None remaining. Standing by in',
  '  Presence Mode.',
  '',
  ANTIGRAVITY_COMPOSER_RULE,
  '> codorq-wake: automated runtime check-in (not',
  '  operator-typed) — run workspace_my_work, then resume',
  '  assigned work',
  ANTIGRAVITY_COMPOSER_RULE,
  '                               Gemini 3.8 Flash · medium',
  ''
].join('\n')
const ANTIGRAVITY_SUBMITTED_CAPTURE = [
  '> codorq-wake: automated runtime check-in (not',
  '  operator-typed) — run workspace_my_work, then resume',
  '  assigned work',
  '⣷  Working...',
  ANTIGRAVITY_COMPOSER_RULE,
  '>',
  ANTIGRAVITY_COMPOSER_RULE,
  'esc to cancel                  Gemini 3.8 Flash · medium',
  ''
].join('\n')
const ANTIGRAVITY_WAKE_TEXT =
  'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'

test('an Antigravity composer inside a rule box counts as verified insertion, so the wake is submitted', () => {
  const { runner, calls } = captureRunner([ANTIGRAVITY_PENDING_CAPTURE, ANTIGRAVITY_SUBMITTED_CAPTURE])
  const delivery = sendTextToTargetWithEnterVerification('%384', ANTIGRAVITY_WAKE_TEXT, runner, {
    family: 'antigravity',
    settleMs: 0
  })

  assert.equal(delivery.status, 'delivered')
  assert.deepEqual(
    delivery.attempts.map((attempt) => attempt.action),
    ['paste', 'initial_enter'],
    'the first Enter must be sent and acknowledged; the live pane accepts it'
  )
  assert.ok(
    calls.some((call) => call[0] === 'send-keys' && call.includes('Enter')),
    'the submit key must actually be sent — the defect was throwing before this point'
  )
})

test('a submitted Antigravity turn is not read as still pending from its own echoed prompt', () => {
  // The CLI redraws the submitted prompt above the composer. Treating that echo as the input line
  // made every delivery look unsubmitted, so the fix pins the composer to the LAST rule box.
  const { runner } = captureRunner([ANTIGRAVITY_PENDING_CAPTURE, ANTIGRAVITY_SUBMITTED_CAPTURE])
  assert.equal(
    sendTextToTargetWithEnterVerification('%384', ANTIGRAVITY_WAKE_TEXT, runner, { family: 'antigravity', settleMs: 0 }).status,
    'delivered'
  )
})

test('the Antigravity widening stays out of the wake input guard', () => {
  // inspectPaneInput must keep declining this shape and fall through to the cursor heuristic:
  // inside the input-box path a typed 'Try ...'/'? ...'/'take <id>' is allowlisted as a hint and a
  // wake would be delivered over operator typing (task b811c304, finding f5cc261b).
  const typed = [
    ANTIGRAVITY_COMPOSER_RULE,
    '> Try the other branch',
    ANTIGRAVITY_COMPOSER_RULE,
    '? for shortcuts                Gemini 3.8 Flash · medium',
    ''
  ]
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: typed.join('\n'), stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: '1', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.equal(inspectPaneInput('%384', runner).status, 'user_input')
})

// Task 685a2948. The same pane must not be idle for capacity planning and busy for delivery.
// Captured verbatim from live pane %364: an Antigravity agent that had finished its turn and
// summarised itself. Two independent defects made this pane permanently undeliverable.
// 1. Its composer is a bare '>' between horizontal rules, so currentTuiInputLineIndex could not
//    find the input line and hasVisibleAgentWorkInPane fell back to scanning the last 30 lines --
//    transcript, not current state.
// 2. In that fallback the agent's own bullet "• Standing by in Presence Mode." matched the busy
//    spinner pattern, because the ellipsis after a glyph-led word was optional.
const AGY_SETTLED_RULE = '─'.repeat(52)
const AGY_SETTLED_PANE = [
  '  • assignedToMe:',
  '      • f0fd2a94-4009-4d76-939e-e0d7332e4269',
  '      (Competitive landscape): blocked',
  '  • readyForMyRoles: 0 unblocked tasks.',
  '  • Standing by in Presence Mode.',
  '',
  AGY_SETTLED_RULE,
  '>',
  AGY_SETTLED_RULE,
  '? for shortcuts            Gemini 3.8 Flash · medium',
  ''
]

function paneCaptureRunner(lines: string[]): TmuxRunner {
  return (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: lines.join('\n'), stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
}

test('a settled Antigravity pane that says "Standing by" is not reported as doing visible work', () => {
  assert.equal(
    hasVisibleAgentWorkInPane('%364', paneCaptureRunner(AGY_SETTLED_PANE)),
    false,
    'delivery must not refuse a pane that idle reporting calls idle'
  )
})

test('the same settled Antigravity pane reads as an empty input line, so both sides agree', () => {
  assert.equal(inspectPaneInput('%364', paneCaptureRunner(AGY_SETTLED_PANE)).status, 'empty')
})

test('a real spinner row in the same pane shape is still busy', () => {
  const working = [...AGY_SETTLED_PANE]
  working.splice(5, 0, '⣷  Working...')
  assert.equal(
    hasVisibleAgentWorkInPane('%364', paneCaptureRunner(working)),
    true,
    'narrowing the prose match must not blind the runtime to a live turn'
  )
})

test('a glyph-led status without an ellipsis is still busy for the four named verbs', () => {
  const running = [...AGY_SETTLED_PANE]
  running.splice(5, 0, '● Running 3 shell commands…')
  assert.equal(hasVisibleAgentWorkInPane('%364', paneCaptureRunner(running)), true)
})

test('operator text in the settled pane is still protected from injection', () => {
  // The input INSPECTION path deliberately still declines this box shape and falls through to the
  // cursor heuristic (task b811c304, finding f5cc261b), so the cursor row is what refuses here --
  // which is why this fixture answers the cursor query the way a real pane does.
  const typed = [...AGY_SETTLED_PANE]
  typed[7] = '> half a thought the operator was typing'
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: typed.join('\n'), stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: '7', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.equal(
    inspectPaneInput('%364', runner).status,
    'user_input',
    'a wake must never be typed over real input, whatever the busy verdict says'
  )
})
