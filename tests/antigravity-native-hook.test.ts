import test from 'node:test'
import assert from 'node:assert/strict'
import { nativeAntigravityOwner, runNativeAntigravityHook, normalizeNativeAntigravityPayload } from '../scripts/antigravity-native-hook.mjs'

test('native hook verifies own agy process below the live pane even without inherited env', () => {
  const probe = (command: string, args: string[]) => {
    if (command === 'tmux') return { status: 0, stdout: args[0] === 'list-panes' ? '%900042\t100\towned\t0\t0\n%900043\t200\tpeer\t0\t0\n' : '100' }
    return { status: 0, stdout: args.includes('pid=,ppid=,comm=')
      ? '103 102 node\n102 101 bash\n101 100 /local/agy\n100 1 zsh\n200 1 zsh\n'
      : '103 102\n102 101\n101 100\n100 1\n200 1\n' }
  }
  assert.deepEqual(nativeAntigravityOwner({ pid: 103, ppid: 102, probe }), { ok: true, primaryPaneId: '%900042', clientPid: 101 })
  const direct = (command: string, args: string[]) => {
    if (command === 'tmux') return { status: 0, stdout: args[0] === 'list-panes' ? '%900042\t101\towned\t0\t0\n' : '101' }
    return { status: 0, stdout: args.includes('pid=,ppid=,comm=') ? '103 101 node\n101 1 /local/agy\n' : '103 101\n101 1\n' }
  }
  assert.deepEqual(nativeAntigravityOwner({ pid: 103, ppid: 101, probe: direct }), { ok: true, primaryPaneId: '%900042', clientPid: 101 })
  assert.equal(nativeAntigravityOwner({ pid: 103, ppid: 102, probe: () => ({ status: 1, stdout: '' }) }).ok, false)
  const shared = (command: string, args: string[]) => command === 'ps'
    ? { status: 0, stdout: '103 102 node\n102 1 shared-daemon\n100 1 zsh\n' } : probe(command, args)
  assert.equal(nativeAntigravityOwner({ pid: 103, ppid: 102, probe: shared }).ok, false)
})

test('native stdin fields and JSON startup proof handoff preserve conversation/model and watch actual client PID', () => {
  const payload = { invocationNum: 0, conversationId: 'conversation', modelName: 'Claude Sonnet 5.5', workspacePaths: ['/work'] }
  assert.deepEqual(normalizeNativeAntigravityPayload(payload, '/work'), { conversationId: 'conversation', sessionId: 'conversation', invocationNum: 0, projectPath: '/work', cwd: '/work', model: 'Claude Sonnet 5.5' })
  const calls: any[] = []
  const runtime = {
    owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 }, resolveProject: () => ({ ok: true, projectPath: '/work', source: 'client_cwd' }), diagnostic: () => {}, cwd: '/work', rootDir: '/fixture', env: { CODORQ_AGENT_ID: 'foreign', CODORQ_AGENT_WARM_START_FROM: 'foreign' },
    probe: (_command: string, args: string[], options: any) => {
      if (args.includes('workspace-resolve')) return { status: 0, stdout: JSON.stringify({ ok: true, workspace: { id: 'fixture' } }) }
      calls.push({ args, options })
      return { status: 0, stdout: args[0].endsWith('session-start-summary.mjs') ? 'Bound Identity fixture\nIdentity Proof: pass identityProof=fixture-token to your first workspace_my_work call with workspaceId=fixture' : '' }
    }
  }
  const output = runNativeAntigravityHook(payload, 'start', runtime)
  assert.match(JSON.stringify(output), /injectSteps.*ephemeralMessage.*Bound Identity/)
  assert.deepEqual(calls[0].args.slice(-2), ['--watch-pid', '101'])
  assert.equal(calls[0].options.env.TMUX_PANE, '%900042')
  assert.equal(calls[0].options.env.CODORQ_AGENT_ID, undefined)
  assert.equal(calls[0].options.env.CODORQ_AGENT_WARM_START_FROM, undefined)
  assert.equal(JSON.parse(calls[0].options.input).model, 'Claude Sonnet 5.5')
  calls.length = 0
  assert.deepEqual(runNativeAntigravityHook(payload, 'stop', runtime), { decision: 'stop' })
  assert.ok(calls.every((call) => !call.args.includes('end') && !call.args[0].endsWith('session-end-capture.mjs')))
  calls.length = 0
  runNativeAntigravityHook(payload, 'start', { ...runtime, owner: { ok: false, reason: 'no_owned_pane' } })
  assert.equal(calls.length, 0, 'refused shared process cannot register or mint')
})


test('successive PreInvocation calls emit startup context and proof only for invocation zero', () => {
  const calls: string[] = []
  const runtime = {
    owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 }, resolveProject: () => ({ ok: true, projectPath: '/work', source: 'client_cwd' }), diagnostic: () => {}, cwd: '/work', rootDir: '/fixture', env: {},
    probe: (_command: string, args: string[]) => {
      if (args.includes('workspace-resolve')) return { status: 0, stdout: JSON.stringify({ ok: true, workspace: { id: 'fixture' } }) }
      calls.push(args[0])
      return { status: 0, stdout: args[0].endsWith('session-start-summary.mjs')
        ? 'Bound Identity fixture\nIdentity Proof: pass identityProof=fixture-token to your first workspace_my_work call with workspaceId=fixture'
        : args[0].endsWith('channel-inbox-check.mjs') ? 'Turn inbox fixture' : '' }
    }
  }
  const outputs = [0, 1, 2].map((invocationNum) => runNativeAntigravityHook({ conversationId: 'conversation', invocationNum }, 'start', runtime))
  assert.match(JSON.stringify(outputs[0]), /Bound Identity.*Identity Proof/)
  for (const output of outputs.slice(1)) {
    assert.deepEqual(output, { injectSteps: [{ ephemeralMessage: 'Turn inbox fixture' }] })
    assert.doesNotMatch(JSON.stringify(output), /Bound Identity|Identity Proof/)
  }
  assert.equal(calls.filter((path) => path.endsWith('session-start-summary.mjs')).length, 1)
  for (const script of ['session-channel-presence.mjs', 'context-measurement-heartbeat.mjs', 'conversation-capture-hook.mjs', 'channel-inbox-check.mjs']) {
    assert.equal(calls.filter((path) => path.endsWith(script)).length, script === 'session-channel-presence.mjs' ? 3 : 2)
  }
})

test('missing or malformed invocation counters cannot replay startup proof', () => {
  for (const invocationNum of [undefined, null, '0', false, -1, 0.5, NaN, Infinity]) {
    const calls: string[] = []
    const output = runNativeAntigravityHook({ conversationId: 'conversation', invocationNum }, 'start', {
      owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 }, resolveProject: () => ({ ok: true, projectPath: '/work', source: 'client_cwd' }), diagnostic: () => {}, cwd: '/work', rootDir: '/fixture', env: {},
      probe: (_command: string, args: string[]) => { if (args.includes('workspace-resolve')) return { status: 0, stdout: JSON.stringify({ ok: true, workspace: { id: 'fixture' } }) }; calls.push(args[0]); return { status: 0, stdout: '' } }
    })
    assert.deepEqual(output, {})
    assert.ok(!calls.some((path) => path.endsWith('session-start-summary.mjs')))
    assert.ok(calls.some((path) => path.endsWith('context-measurement-heartbeat.mjs')))
  }
})

test('timed-out startup summary reports timeout and provides verified local CLI recovery path', () => {
  const receipts: any[] = []
  const runtime = {
    owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 },
    resolveProject: () => ({ ok: true, projectPath: '/work', source: 'client_cwd' }),
    diagnostic: (receipt: any) => receipts.push(receipt),
    cwd: '/work',
    rootDir: '/fixture',
    env: {},
    exists: (path: string) => path === '/fixture/dist/index.js',
    probe: (_command: string, args: string[]) => {
      if (args.includes('workspace-resolve')) return { status: 0, stdout: JSON.stringify({ ok: true, workspace: { id: 'fixture' } }) }
      if (args[0].endsWith('session-start-summary.mjs')) {
        return { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' }
      }
      return { status: 0, stdout: '' }
    }
  }
  const output = runNativeAntigravityHook({ invocationNum: 0, conversationId: 'conv-timeout' }, 'start', runtime) as any
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].outcome, 'startup_summary_timed_out')
  assert.equal(receipts[0].stages.at(-1).timeout, true)
  const message = output.injectSteps[0].ephemeralMessage
  assert.match(message, /startup_summary_timed_out/)
  assert.match(message, /node \/fixture\/dist\/index\.js pane-agent-resolve --workspace fixture --family antigravity --tmux-pane '%900042'/)
  assert.match(message, /node \/fixture\/dist\/index\.js identity-proof-mint --workspace fixture --agent-id <agentId> --tmux-pane '%900042' --session conv-timeout/)
  assert.ok(message.indexOf('pane-agent-resolve') < message.indexOf('identity-proof-mint'))
  assert.match(message, /does not disable Codorq MCP/)
  assert.doesNotMatch(JSON.stringify(receipts), /\/fixture\/dist\/index\.js|conv-timeout/)
})

test('timeout recovery hint quotes paths and identifiers with spaces and quotes as literal shell args', () => {
  const trickyRoot = `/tmp/co'dorq "1.0" build`
  const trickyDist = `${trickyRoot}/dist/index.js`
  const runtime = {
    owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 },
    resolveProject: () => ({ ok: true, projectPath: '/work', source: 'client_cwd' }),
    diagnostic: () => {},
    cwd: '/work',
    rootDir: trickyRoot,
    env: {},
    exists: (path: string) => path === trickyDist,
    probe: (_command: string, args: string[]) => {
      if (args.includes('workspace-resolve')) return { status: 0, stdout: JSON.stringify({ ok: true, workspace: { id: `ws' "1"` } }) }
      if (args[0].endsWith('session-start-summary.mjs')) {
        return { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' }
      }
      return { status: 0, stdout: '' }
    }
  }
  const output = runNativeAntigravityHook({ invocationNum: 0, conversationId: `sess' "a"` }, 'start', runtime) as any
  const message = output.injectSteps[0].ephemeralMessage
  assert.ok(message.includes(`'/tmp/co'\\''dorq "1.0" build/dist/index.js'`))
  assert.ok(message.includes(`--workspace 'ws'\\'' "1"'`))
  assert.ok(message.includes(`--session 'sess'\\'' "a"'`))
})
