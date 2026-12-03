import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCurrentTmuxPane, resolveCurrentTmuxPaneEvidence } from '../scripts/lib/current-tmux-pane.mjs'

test('current tmux pane resolver accepts TMUX_PANE after process-ancestry validation', () => {
  const calls: string[][] = []
  const pane = resolveCurrentTmuxPane({
    env: {
      TMUX: '/tmp/tmux.sock,123,0',
      TMUX_PANE: '%857'
    },
    pid: 300,
    ppid: 200,
    spawnSync: (command: string, args: string[]) => {
      calls.push([command, ...args])
      return command === 'tmux'
        ? { status: 0, stdout: '%1\t999999\ttns-codorq\t1\t1\n%857\t100\ttns-codorq\t1\t3\n' }
        : { status: 0, stdout: '300 200\n200 100\n100 1\n999999 1\n' }
    }
  })

  assert.equal(pane, '%857')
  assert.ok(calls.some((call) => call[0] === 'tmux'))
  assert.ok(calls.some((call) => call[0] === 'ps'))
})

test('restored stale TMUX_PANE is replaced by the pane that owns the process ancestry', () => {
  const evidence = resolveCurrentTmuxPaneEvidence({
    env: { TMUX: '/tmp/tmux.sock,123,0', TMUX_PANE: '%3' },
    pid: 606,
    ppid: 605,
    spawnSync: (command: string) => command === 'tmux'
      ? { status: 0, stdout: '%3\t300\tcodorq\t1\t2\n%6\t600\tcodorq\t1\t3\n' }
      : { status: 0, stdout: '606 605\n605 600\n600 1\n300 1\n' }
  })
  assert.deepEqual(evidence, { paneId: '%6', source: 'process-ancestry', reason: null })
})

test('restored TMUX_PANE absent after renumbering is replaced by the process-owned live pane', () => {
  const evidence = resolveCurrentTmuxPaneEvidence({
    env: { TMUX: '/tmp/tmux.sock,123,0', TMUX_PANE: '%99' },
    pid: 606,
    ppid: 605,
    spawnSync: (command: string) => command === 'tmux'
      ? { status: 0, stdout: '%6\t600\tcodorq\t1\t3\n' }
      : { status: 0, stdout: '606 605\n605 600\n600 1\n' }
  })
  assert.deepEqual(evidence, { paneId: '%6', source: 'process-ancestry', reason: null })
})

test('restored TMUX_PANE fails closed when process ancestry cannot validate it', () => {
  const evidence = resolveCurrentTmuxPaneEvidence({
    env: { TMUX: '/tmp/tmux.sock,123,0', TMUX_PANE: '%3' },
    pid: 606,
    ppid: 605,
    spawnSync: (command: string) => command === 'tmux'
      ? { status: 0, stdout: '%3\t300\tcodorq\t1\t2\n%6\t600\tcodorq\t1\t3\n' }
      : { status: 1, stdout: '' }
  })
  assert.deepEqual(evidence, { paneId: '', source: null, reason: 'process_table_unavailable' })
})

test('current tmux pane resolver uses process ancestry when TMUX_PANE is absent', () => {
  const pane = resolveCurrentTmuxPane({
    env: {
      TMUX: '/tmp/tmux.sock,123,0'
    },
    pid: 300,
    ppid: 200,
    spawnSync: (command: string, args: string[]) => {
      if (command === 'tmux') {
        assert.deepEqual(args, ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}\t#S\t#I\t#P'])
        return { status: 0, stdout: '%1\t999999\ttns-codorq\t1\t1\n%857\t100\ttns-codorq\t1\t3\n' }
      }
      if (command === 'ps') {
        assert.deepEqual(args, ['-axo', 'pid=,ppid='])
        return { status: 0, stdout: '300 200\n200 100\n100 1\n999999 1\n' }
      }
      throw new Error(`unexpected command ${command}`)
    }
  })

  assert.equal(pane, '%857')
})

test('%1693 manual c resolves the caller when TMUX_PANE, TMUX and all CODORQ variables are absent', () => {
  const pane = resolveCurrentTmuxPane({
    env: { CODEX_THREAD_ID: 'cli-319' }, pid: 900, ppid: 800, allowMissingTmuxEnv: true,
    spawnSync: (command: string) => command === 'tmux'
      ? { status: 0, stdout: '%1692\t36776\tcodorq\t1\t2\n%1693\t75913\tcodorq\t1\t3\n' }
      : { status: 0, stdout: '900 800\n800 75913\n75913 1\n36776 1\n' }
  })
  assert.equal(pane, '%1693', 'resolve process ownership, never the focused client pane')
})

test('missing environment and no matching process ancestry does not guess a pane', () => {
  assert.equal(resolveCurrentTmuxPane({ env: {}, pid: 900, ppid: 800, allowMissingTmuxEnv: true, spawnSync: (command: string) => command === 'tmux'
    ? { status: 0, stdout: '%1693\t75913\tcodorq\t1\t3\n' }
    : { status: 0, stdout: '900 800\n800 1\n75913 1\n' }
  }), '')
})

// Task a6487326: the resumed Codex lead cx-codorq-alpha in pane %22 got {primaryPaneId:null} because
// its sandbox refuses the whole-table `ps -axo` the ancestry walk relied on.
const ALPHA_PANES = '%10\t1000\tcodorq\t1\t0\n%22\t2200\tcodorq\t1\t1\n'

test('alpha %22: a sandbox that refuses ps -axo is walked one process at a time', () => {
  const calls: string[][] = []
  const evidence = resolveCurrentTmuxPaneEvidence({
    env: {}, pid: 2204, ppid: 2203, allowMissingTmuxEnv: true,
    spawnSync: (command: string, args: string[]) => {
      calls.push([command, ...args])
      if (command === 'tmux') return { status: 0, stdout: ALPHA_PANES }
      if (args[0] === '-axo') return { status: 1, stdout: '' }
      const parents: Record<string, string> = { 2204: '2203', 2203: '2201', 2201: '2200', 2200: '1' }
      return { status: 0, stdout: `${parents[args[3]] ?? ''}\n` }
    }
  })
  assert.deepEqual(evidence, { paneId: '%22', source: 'process-ancestry', reason: null })
  assert.ok(!calls.some((call) => call.includes('display-message')), 'never ask tmux for the focused client pane')
})

test('alpha %22: with ps fully denied the resolver reports why and guesses nothing', () => {
  const calls: string[][] = []
  const evidence = resolveCurrentTmuxPaneEvidence({
    env: {}, pid: 2204, ppid: 2203, allowMissingTmuxEnv: true,
    spawnSync: (command: string, args: string[]) => {
      calls.push([command, ...args])
      return command === 'tmux' ? { status: 0, stdout: ALPHA_PANES } : { status: 1, stdout: '' }
    }
  })
  assert.deepEqual(evidence, { paneId: '', source: null, reason: 'process_table_unavailable' })
  assert.ok(!calls.some((call) => call.includes('display-message')))
})

test('ps denied is still enough when the caller is a direct child of its pane shell', () => {
  const evidence = resolveCurrentTmuxPaneEvidence({
    env: {}, pid: 2201, ppid: 2200, allowMissingTmuxEnv: true,
    spawnSync: (command: string) => command === 'tmux' ? { status: 0, stdout: ALPHA_PANES } : { status: 1, stdout: '' }
  })
  assert.equal(evidence.paneId, '%22')
})

test('a complete chain that reaches no pane reports no_owned_pane, and tmux failure is named', () => {
  assert.deepEqual(resolveCurrentTmuxPaneEvidence({
    env: {}, pid: 900, ppid: 800, allowMissingTmuxEnv: true,
    spawnSync: (command: string) => command === 'tmux' ? { status: 0, stdout: ALPHA_PANES } : { status: 0, stdout: '900 800\n800 1\n' }
  }), { paneId: '', source: null, reason: 'no_owned_pane' })
  assert.equal(resolveCurrentTmuxPaneEvidence({
    env: {}, allowMissingTmuxEnv: true, spawnSync: () => ({ status: 1, stdout: '' })
  }).reason, 'tmux_unavailable')
})

test('a spoofed pane pid outside the caller chain is not adopted', () => {
  const evidence = resolveCurrentTmuxPaneEvidence({
    env: {}, pid: 2204, ppid: 2203, allowMissingTmuxEnv: true,
    spawnSync: (command: string, args: string[]) => {
      if (command === 'tmux') return { status: 0, stdout: ALPHA_PANES }
      if (args[0] === '-axo') return { status: 1, stdout: '' }
      const parents: Record<string, string> = { 2204: '2203', 2203: '1000', 1000: '1' }
      return { status: 0, stdout: `${parents[args[3]] ?? ''}\n` }
    }
  })
  assert.equal(evidence.paneId, '%10', 'the caller is proven in its own pane, never in %22')
})
