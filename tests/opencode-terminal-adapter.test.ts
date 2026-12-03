import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildBoundedGenericWakePrompt,
  buildOpenCodeAdapterState,
  buildOpenCodeRunArgs,
  buildOpenCodeServeArgs,
  classifyOpenCodePrompt,
  createOpenCodePromptQueue,
  createOpenCodeSession,
  parseOpenCodeAdapterArgs,
  readOpenCodeAdapterState,
  resolveOpenCodeStatePath,
  updateCodorqAdapterStatus,
  writeOpenCodeAdapterState
} from '../scripts/lib/opencode-terminal-adapter.mjs'

test('OpenCode adapter builds a loopback server and explicit attached session commands', () => {
  assert.deepEqual(buildOpenCodeServeArgs(), ['serve', '--hostname', '127.0.0.1', '--port', '0'])
  assert.deepEqual(buildOpenCodeRunArgs({
    serverUrl: 'http://127.0.0.1:43123',
    openCodeSessionId: 'ses_exact',
    cwd: '/tmp/worktree',
    model: 'provider/model',
    prompt: 'c'
  }), [
    'run', '--attach', 'http://127.0.0.1:43123',
    '--session', 'ses_exact',
    '--dir', '/tmp/worktree',
    '--model', 'provider/model',
    'c'
  ])
})

test('OpenCode adapter state separates identities and never persists credentials', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-state-'))
  try {
    const options = parseOpenCodeAdapterArgs([
      '--workspace', 'workspace-a',
      '--adapter-key', 'tier-a',
      '--agent-id', 'codorq-agent-7',
      '--codorq-session', 'codorq-runtime-session',
      '--session', 'ses_open_code',
      '--model', 'provider/model',
      '--cwd', '/tmp/worktree',
      '--state-dir', root
    ])
    const statePath = resolveOpenCodeStatePath(options)
    const state = buildOpenCodeAdapterState({ ...options, openCodeSessionId: 'ses_open_code' })
    writeOpenCodeAdapterState(statePath, state)

    const storedText = readFileSync(statePath, 'utf8')
    const stored = readOpenCodeAdapterState(statePath, options)
    assert.equal(stored?.workspaceId, 'workspace-a')
    assert.equal(stored?.adapterKey, 'tier-a')
    assert.equal(stored?.codorqAgentId, 'codorq-agent-7')
    assert.equal(stored?.codorqSessionId, 'codorq-runtime-session')
    assert.equal(stored?.openCodeSessionId, 'ses_open_code')
    assert.equal(stored?.model, 'provider/model')
    assert.equal(stored?.projectPath, '/tmp/worktree')
    assert.equal(stored?.contextManagementStatus, 'unmanaged')
    assert.match(stored?.contextManagementReason || '', /does not expose calibrated context usage/i)
    assert.doesNotMatch(storedText, /PASSWORD|TOKEN|SECRET|authorization/i)
    assert.equal(statSync(statePath).mode & 0o777, 0o600)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('OpenCode adapter state paths do not collide after sanitizing labels', () => {
  const stateDir = '/tmp/codorq-opencode-state'
  const first = resolveOpenCodeStatePath({ workspaceId: 'workspace/a', adapterKey: 'tier one', stateDir })
  const second = resolveOpenCodeStatePath({ workspaceId: 'workspace-a', adapterKey: 'tier-one', stateDir })
  assert.notEqual(first, second)
})

test('OpenCode adapter status exposes unmanaged context telemetry to Codorq', async () => {
  let body: Record<string, unknown> | undefined
  const result = await updateCodorqAdapterStatus({
    codorqAgentId: 'codorq-agent-7',
    statusUrl: 'http://127.0.0.1:4173/api/workspaces/agents/update',
    transportStatus: 'ready',
    activityState: 'idle',
    reason: 'ready',
    openCodeSessionId: 'ses_open_code',
    statePath: '/tmp/opencode-state.json',
    fetchImpl: async (_url: string | URL, init?: RequestInit) => {
      body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
      return { ok: true, status: 200 }
    }
  })

  assert.equal(result.ok, true)
  const metadata = body?.metadata as Record<string, unknown>
  assert.equal(metadata.contextManagementStatus, 'unmanaged')
  assert.match(String(metadata.contextManagementReason), /automatic compact and clear are disabled/i)
  assert.equal(metadata.openCodeTerminalMode, 'linear', 'every status publish must carry the durable linear-mode marker')
})

test('OpenCode adapter prioritizes specific instructions and bounds duplicate generic wakes', () => {
  const queue = createOpenCodePromptQueue()
  assert.equal(queue.enqueue('codorq-wake: automated runtime check-in').accepted, true)
  assert.equal(queue.shift()?.kind, 'generic_wake')
  assert.equal(queue.enqueue('c').coalesced, true)
  assert.equal(queue.enqueue('codorq-wake: another check-in').coalesced, true)
  assert.equal(queue.enqueue('Run workspace_my_work for task 123').accepted, true)
  queue.completeActive()

  assert.equal(queue.size, 1)
  assert.equal(queue.coalescedWakeCount, 2)
  assert.equal(queue.shift()?.prompt, 'Run workspace_my_work for task 123')
})

// Finding b57cdc41 (task 5c88dc64): forwarding raw "c"/"codorq-wake:" text left OpenCode standing
// in the interactive Presence Mode convention (stay idle after check-in), which only makes sense
// when the CLI process persists across turns -- for OpenCode's per-turn `opencode run` child, a
// model that "stays idle" instead of concluding never exits, so the adapter had to force-kill it
// at the turn timeout on every single generic wake.
test('the bounded generic-wake prompt is a distinct, self-terminating instruction, not the raw wake text', () => {
  const bounded = buildBoundedGenericWakePrompt()
  for (const raw of ['c', 'wake:auto', 'codorq-wake: automated runtime check-in']) {
    assert.equal(classifyOpenCodePrompt(raw), 'generic_wake')
    assert.notEqual(bounded, raw, `the bounded prompt must never equal the raw wake text ${JSON.stringify(raw)}`)
  }
  assert.match(bounded, /workspace_my_work/)
  assert.match(bounded, /stop|end your response/i)
})

test('OpenCode session creation uses server authorization only in memory', async () => {
  let request: { url?: string; init?: Record<string, unknown> } = {}
  const sessionId = await createOpenCodeSession({
    serverUrl: 'http://127.0.0.1:4096',
    title: 'Codorq test',
    env: {
      OPENCODE_SERVER_USERNAME: 'local-user',
      OPENCODE_SERVER_PASSWORD: 'local-password'
    },
    fetchImpl: async (url: string, init: Record<string, unknown>) => {
      request = { url, init }
      return { ok: true, status: 200, json: async () => ({ id: 'ses_authorized' }) }
    }
  })

  assert.equal(sessionId, 'ses_authorized')
  assert.equal(request.url, 'http://127.0.0.1:4096/session')
  assert.equal((request.init?.headers as Record<string, string>).authorization, 'Basic bG9jYWwtdXNlcjpsb2NhbC1wYXNzd29yZA==')
})

test('linear adapter reuses one OpenCode session across prompts and process restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-linear-'))
  const logPath = join(root, 'opencode.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)

  try {
    await runAdapter({ root, stateDir, stubPath, logPath, prompts: ['first prompt', 'c'] })
    await runAdapter({ root, stateDir, stubPath, logPath, prompts: ['workspace_my_work'] })

    const events = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(events.filter(event => event.kind === 'session-create').length, 1)
    const runs = events.filter(event => event.kind === 'run')
    assert.equal(runs.length, 3)
    for (const run of runs) {
      assert.equal(run.args[run.args.indexOf('--session') + 1], 'ses_persistent')
      assert.match(run.args[run.args.indexOf('--attach') + 1], /^http:\/\/127\.0\.0\.1:\d+$/)
    }
    assert.equal(runs[0].args.at(-1), 'first prompt')
    assert.equal(runs[1].args.at(-1), buildBoundedGenericWakePrompt(), 'the raw "c" wake must be translated to the bounded prompt, not forwarded verbatim')
    assert.equal(runs[2].args.at(-1), 'workspace_my_work')

    const stateFiles = (await import('node:fs')).readdirSync(stateDir)
    assert.equal(stateFiles.length, 1)
    const state = JSON.parse(readFileSync(join(stateDir, stateFiles[0]), 'utf8'))
    assert.equal(state.openCodeSessionId, 'ses_persistent')
    assert.equal(state.codorqAgentId, 'codorq-agent-7')
    assert.equal(state.codorqSessionId, 'codorq-session-9')
    assert.equal(state.model, 'provider/model')
    assert.equal(state.projectPath, root)
    assert.doesNotMatch(JSON.stringify(state), /server-password-value/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('tmux delivers two linear prompts to one OpenCode session', async t => {
  if (spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status !== 0) {
    t.skip('tmux is unavailable')
    return
  }

  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-tmux-'))
  const sessionName = `codorq-opencode-test-${randomUUID().slice(0, 8)}`
  const logPath = join(root, 'opencode.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)
  const adapterPath = join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs')
  const command = [
    'env',
    `CODORQ_OPENCODE_STATE_DIR=${shellQuote(stateDir)}`,
    `CODORQ_OPENCODE_BIN=${shellQuote(stubPath)}`,
    `OPENCODE_STUB_LOG=${shellQuote(logPath)}`,
    shellQuote(process.execPath),
    shellQuote(adapterPath),
    '--workspace workspace-a --adapter-key tmux-smoke',
    `--cwd ${shellQuote(root)}`
  ].join(' ')

  try {
    const started = spawnSync('tmux', [
      'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', sessionName, '-c', root, command
    ], { encoding: 'utf8' })
    assert.equal(started.status, 0, started.stderr)
    const paneId = started.stdout.trim()
    assert.match(paneId, /^%\d+$/)
    await waitUntil(() => {
      const capture = spawnSync('tmux', ['capture-pane', '-p', '-t', paneId], { encoding: 'utf8' })
      return capture.stdout.includes('OpenCode linear adapter ready')
    })

    for (const prompt of ['c', 'workspace_my_work']) {
      assert.equal(spawnSync('tmux', ['send-keys', '-t', paneId, '-l', prompt]).status, 0)
      assert.equal(spawnSync('tmux', ['send-keys', '-t', paneId, 'Enter']).status, 0)
    }

    await waitUntil(() => {
      if (!readable(logPath)) return false
      return readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('"kind":"run"')).length === 2
    })
    const runs = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(event => event.kind === 'run')
    assert.equal(runs[0].args.at(-1), buildBoundedGenericWakePrompt(), 'the tmux-typed "c" must be translated, not forwarded verbatim')
    assert.equal(runs[1].args.at(-1), 'workspace_my_work')
    assert.ok(runs.every(run => run.args[run.args.indexOf('--session') + 1] === 'ses_persistent'))
  } finally {
    spawnSync('tmux', ['send-keys', '-t', sessionName, 'C-c'], { stdio: 'ignore' })
    spawnSync('tmux', ['kill-session', '-t', sessionName], { stdio: 'ignore' })
    await reapStubPids(stubPath)
    rmSync(root, { recursive: true, force: true })
  }
})

test('linear adapter exits cleanly when its pane receives SIGTERM', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-signal-'))
  const stubPath = join(root, 'opencode-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)
  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'signal-test',
    '--cwd', root,
    '--state-dir', join(root, 'state'),
    '--opencode-bin', stubPath
  ], {
    cwd: root,
    env: { ...process.env, OPENCODE_STUB_LOG: join(root, 'opencode.log') },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))
    assert.equal(child.kill('SIGTERM'), true)
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', resolve)
    })
    assert.equal(exitCode, 143)
  } finally {
    await stopAdapter(child, stubPath)
    rmSync(root, { recursive: true, force: true })
  }
})

// Finding ec4a4559 on task 5c88dc64: Ctrl+C used to be forwarded straight to the process, which
// killed the adapter's own root process and took the tmux pane down with it -- destructive even
// though only the active OpenCode turn should have been cancelled.
test('SIGINT cancels only the active OpenCode turn and keeps the adapter pane alive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-sigint-cancel-'))
  const logPath = join(root, 'opencode.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)

  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'sigint-cancel-test',
    '--cwd', root,
    '--state-dir', stateDir,
    '--opencode-bin', stubPath,
    '--turn-timeout-ms', '60000',
    '--status-url', 'off'
  ], {
    cwd: root,
    env: { ...process.env, OPENCODE_STUB_LOG: logPath, OPENCODE_STUB_HANG_FIRST: '1' },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))
    child.stdin.write('Task instruction: run something slow\n')
    await waitUntil(() => readable(logPath) && readFileSync(logPath, 'utf8').includes('"kind":"run"'))

    assert.equal(child.kill('SIGINT'), true)
    await waitUntil(() => stdout.includes('cancelling the active OpenCode turn'))
    await waitUntil(() => readable(logPath) && readFileSync(logPath, 'utf8').includes('"kind":"run-sigint"'))
    await waitUntil(() => stdout.includes('cancelled by Ctrl+C'))

    // The pane's root process must still be alive and accepting the next prompt, not exited.
    assert.equal(child.exitCode, null)
    child.stdin.end('exit\n')
    const exitCode = await waitForExit(child)
    assert.equal(exitCode, 0)
    assert.match(stdout, /Exit command received/)
  } finally {
    await stopAdapter(child, stubPath)
    rmSync(root, { recursive: true, force: true })
  }
})

test('SIGINT at idle requires a second confirming SIGINT before the adapter pane closes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-sigint-idle-'))
  const stubPath = join(root, 'opencode-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)

  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'sigint-idle-test',
    '--cwd', root,
    '--state-dir', join(root, 'state'),
    '--opencode-bin', stubPath,
    '--status-url', 'off'
  ], {
    cwd: root,
    env: { ...process.env, OPENCODE_STUB_LOG: join(root, 'opencode.log') },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))

    assert.equal(child.kill('SIGINT'), true)
    await waitUntil(() => stdout.includes('Ctrl+C again within'))
    assert.equal(child.exitCode, null, 'a single idle Ctrl+C must not close the pane')

    assert.equal(child.kill('SIGINT'), true)
    // Attach the exit listener before anything else: the process can exit as soon as it
    // processes this signal, and a stdout poll first would race losing the 'exit' event.
    const exitCode = await waitForExit(child)
    assert.equal(exitCode, 130)
    assert.match(stdout, /Ctrl\+C confirmed/)
  } finally {
    await stopAdapter(child, stubPath)
    rmSync(root, { recursive: true, force: true })
  }
})

test('linear adapter times out a hung wake, force-kills it, and runs the specific instruction in the same session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-timeout-'))
  const logPath = join(root, 'opencode.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  const statusUpdates: Array<Record<string, any>> = []
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)

  const statusServer = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    statusUpdates.push(JSON.parse(body))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve, reject) => {
    statusServer.once('error', reject)
    statusServer.listen(0, '127.0.0.1', resolve)
  })
  const address = statusServer.address()
  assert.ok(address && typeof address !== 'string')

  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'timeout-test',
    '--agent-id', 'opencode-agent-1',
    '--codorq-session', 'codorq-session-1',
    '--cwd', root,
    '--state-dir', stateDir,
    '--opencode-bin', stubPath,
    '--turn-timeout-ms', '1000',
    '--kill-grace-ms', '80',
    '--status-timeout-ms', '500',
    '--status-url', `http://127.0.0.1:${address.port}/status`
  ], {
    cwd: root,
    env: {
      ...process.env,
      OPENCODE_STUB_LOG: logPath,
      OPENCODE_STUB_RUN_COUNT: join(root, 'run-count'),
      OPENCODE_STUB_HANG_FIRST: '1',
      OPENCODE_STUB_IGNORE_TERM: '1'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))
    child.stdin.write('codorq-wake: automated runtime check-in\n')
    await waitUntil(() => readable(logPath) && readFileSync(logPath, 'utf8').includes('"kind":"run"')).catch(error => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; stdout=${stdout}; stderr=${stderr}`)
    })
    child.stdin.end([
      'c',
      'codorq-wake: duplicate automated check-in',
      'Task instruction: call workspace_my_work now'
    ].join('\n') + '\n')

    const exitCode = await waitForExit(child)
    assert.equal(exitCode, 0, stderr)
    assert.match(stdout, /Coalescing duplicate generic wakes/)
    assert.match(stderr, /timed out after 1000ms/)
    assert.match(stderr, /SIGKILL/)

    const events = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(events.filter(event => event.kind === 'session-create').length, 1)
    assert.equal(events.filter(event => event.kind === 'run-sigterm').length, 1)
    const runs = events.filter(event => event.kind === 'run')
    assert.equal(runs[0].args.at(-1), buildBoundedGenericWakePrompt(), 'the hung generic wake must also have been translated, not forwarded verbatim')
    assert.equal(runs[1].args.at(-1), 'Task instruction: call workspace_my_work now')
    assert.ok(runs.every(run => run.args[run.args.indexOf('--session') + 1] === 'ses_persistent'))

    assert.deepEqual(
      statusUpdates.map(update => [update.metadata.adapterTransportStatus, update.metadata.activityState]),
      [['ready', 'idle'], ['timed_out', 'blocked'], ['ready', 'idle']]
    )
    assert.ok(statusUpdates.every(update => update.metadata.adapterOpenCodeSessionId === 'ses_persistent'))
    assert.ok(statusUpdates.every(update => update.metadata.contextManagementStatus === 'unmanaged'))

    const stateFiles = (await import('node:fs')).readdirSync(stateDir)
    assert.equal(stateFiles.length, 1)
    const state = JSON.parse(readFileSync(join(stateDir, stateFiles[0]), 'utf8'))
    assert.equal(state.openCodeSessionId, 'ses_persistent')
    assert.equal(state.transportStatus, 'ready')
    assert.equal(state.coalescedWakeCount, 2)
    assert.equal(state.lastFailure.outcome, 'timed_out')
    assert.equal(state.lastFailure.forceKillSent, true)
  } finally {
    await stopAdapter(child, stubPath)
    await new Promise<void>(resolve => statusServer.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})

// Task 5c88dc64: the adapter wrapper is the pane's only durable process -- each turn attaches
// through a short-lived `opencode run` child that exits when the turn does, so the liveness
// reaper's bounded-expiry path (boundSessionProcessIsProvenDead) reaped the identity the moment
// that child exited, well before the heartbeat TTL. The fix reports the wrapper's own durable pid
// as a channel-state watch-pid claim, exactly like scripts/hooks/*-session-start.sh already does
// for Claude/Codex/Antigravity. This must default OFF for every other test in this file (none of
// them pass --enable-presence-claim), since the real session-channel-presence.mjs would otherwise
// call the real `dist/index.js agent-register` against whatever database the ambient environment
// resolves to -- a stub script proves the wiring without touching real infrastructure.
test('linear adapter reports its own durable pid as a presence claim on start and end when enabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-presence-'))
  const logPath = join(root, 'opencode.log')
  const presenceLogPath = join(root, 'presence.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  const presenceStubPath = join(root, 'presence-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)
  writePresenceStub(presenceStubPath, presenceLogPath)
  chmodSync(presenceStubPath, 0o755)

  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'presence-test',
    '--agent-id', 'codorq-agent-presence',
    '--codorq-session', 'codorq-session-presence',
    '--cwd', root,
    '--state-dir', stateDir,
    '--opencode-bin', stubPath,
    '--status-url', 'off',
    '--enable-presence-claim', 'true',
    '--presence-script', presenceStubPath
  ], {
    cwd: root,
    env: { ...process.env, OPENCODE_STUB_LOG: logPath },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready')).catch(error => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; exitCode=${child.exitCode}; signal=${child.signalCode}; stdout=${JSON.stringify(stdout)}; stderr=${JSON.stringify(stderr)}`)
    })
    await waitUntil(() => readable(presenceLogPath) && readFileSync(presenceLogPath, 'utf8').includes('"start"')).catch(error => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; exitCode=${child.exitCode}; signal=${child.signalCode}; stdout=${JSON.stringify(stdout)}; stderr=${JSON.stringify(stderr)}; presenceLogExists=${readable(presenceLogPath)}`)
    })

    const startCall = JSON.parse(readFileSync(presenceLogPath, 'utf8').trim().split('\n')[0])
    assert.deepEqual(startCall.args.slice(0, 4), ['--agent', 'opencode', '--mode', 'start'])
    assert.deepEqual(startCall.args.slice(4), ['--watch-pid', String(child.pid)])
    assert.equal(startCall.payload.sessionId, 'codorq-session-presence')
    assert.equal(startCall.payload.workspaceId, 'workspace-a')
    assert.equal(startCall.payload.pid, child.pid)
    assert.equal(startCall.env.CODORQ_AGENT_ID, 'codorq-agent-presence')
    assert.equal(startCall.env.CODORQ_SESSION_ID, 'codorq-session-presence')
    assert.equal(startCall.env.CODORQ_WORKSPACE_ID, 'workspace-a')

    assert.equal(child.kill('SIGTERM'), true)
    await waitForExit(child)

    const calls = readFileSync(presenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(calls.length, 2, 'exactly one start call and one end call, never more')
    assert.deepEqual(calls[1].args, ['--agent', 'opencode', '--mode', 'end'])
    assert.equal(calls[1].payload.sessionId, 'codorq-session-presence')
  } finally {
    await stopAdapter(child, stubPath)
    rmSync(root, { recursive: true, force: true })
  }
})

test('linear adapter never reports a presence claim unless explicitly enabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-presence-off-'))
  const logPath = join(root, 'opencode.log')
  const presenceLogPath = join(root, 'presence.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  const presenceStubPath = join(root, 'presence-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)
  writePresenceStub(presenceStubPath, presenceLogPath)
  chmodSync(presenceStubPath, 0o755)

  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'presence-off-test',
    '--agent-id', 'codorq-agent-presence-off',
    '--codorq-session', 'codorq-session-presence-off',
    '--cwd', root,
    '--state-dir', stateDir,
    '--opencode-bin', stubPath,
    '--status-url', 'off',
    '--presence-script', presenceStubPath
  ], {
    cwd: root,
    env: { ...process.env, OPENCODE_STUB_LOG: logPath },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))
    assert.equal(child.kill('SIGTERM'), true)
    await waitForExit(child)
    assert.equal(readable(presenceLogPath), false, 'no presence claim without --enable-presence-claim true')
  } finally {
    await stopAdapter(child, stubPath)
    rmSync(root, { recursive: true, force: true })
  }
})

// Lead directive on task 5c88dc64: the linear adapter must remain usable with TMUX_PANE absent --
// tmux-only features (wake injection, pane-title sync) may be unavailable, but the adapter itself,
// and the presence claim that keeps a heartbeating session from expiring, must not depend on a pane
// existing at all.
test('linear adapter reports its presence claim and stays usable with TMUX_PANE unset', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-no-tmux-'))
  const logPath = join(root, 'opencode.log')
  const presenceLogPath = join(root, 'presence.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  const presenceStubPath = join(root, 'presence-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)
  writePresenceStub(presenceStubPath, presenceLogPath)
  chmodSync(presenceStubPath, 0o755)

  const childEnv: Record<string, string> = { ...process.env, OPENCODE_STUB_LOG: logPath }
  delete childEnv.TMUX_PANE
  delete childEnv.TMUX

  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'no-tmux-test',
    '--agent-id', 'codorq-agent-no-tmux',
    '--codorq-session', 'codorq-session-no-tmux',
    '--cwd', root,
    '--state-dir', stateDir,
    '--opencode-bin', stubPath,
    '--status-url', 'off',
    '--enable-presence-claim', 'true',
    '--presence-script', presenceStubPath
  ], {
    cwd: root,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))
    await waitUntil(() => readable(presenceLogPath) && readFileSync(presenceLogPath, 'utf8').includes('"start"'))
    const startCall = JSON.parse(readFileSync(presenceLogPath, 'utf8').trim().split('\n')[0])
    assert.deepEqual(startCall.args.slice(0, 4), ['--agent', 'opencode', '--mode', 'start'])
    assert.equal(startCall.payload.sessionId, 'codorq-session-no-tmux')

    // Keep stdin open so SIGTERM owns shutdown after the check-in.
    child.stdin.write('c\n')
    await waitUntil(() => readable(logPath) && readFileSync(logPath, 'utf8').includes('"kind":"run"'))
    assert.equal(stderr, '', 'the adapter itself must raise no error over the missing pane')

    assert.equal(child.kill('SIGTERM'), true)
    await waitForExit(child)
    const calls = readFileSync(presenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(calls.at(-1)?.args?.[3], 'end', 'the end-mode claim release must also fire without a pane')
  } finally {
    await stopAdapter(child, stubPath)
    rmSync(root, { recursive: true, force: true })
  }
})

// Finding e86b2612 (task f92bab70): a manual explicit-linear launch supplies no --agent-id, so the
// identity is minted by the presence report and must be resolved from the pane afterwards before the
// first status publish can carry the durable `openCodeTerminalMode: "linear"` marker. This walks
// that whole chain in order and asserts the status update targets the resolved identity.
test('explicit-linear adapter without --agent-id registers, resolves its identity from the pane, and publishes the linear marker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-resolve-'))
  const logPath = join(root, 'opencode.log')
  const presenceLogPath = join(root, 'presence.log')
  const resolveLogPath = join(root, 'resolve.log')
  const stateDir = join(root, 'state')
  const stubPath = join(root, 'opencode-stub.mjs')
  const presenceStubPath = join(root, 'presence-stub.mjs')
  const runtimeStubPath = join(root, 'runtime-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)
  writePresenceStub(presenceStubPath, presenceLogPath)
  chmodSync(presenceStubPath, 0o755)
  writeRuntimeEntryStub(runtimeStubPath, resolveLogPath, 'opencode-codorq-resolved-7')
  chmodSync(runtimeStubPath, 0o755)

  const statusUpdates: Array<Record<string, any>> = []
  const statusServer = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    statusUpdates.push(JSON.parse(body))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve, reject) => {
    statusServer.once('error', reject)
    statusServer.listen(0, '127.0.0.1', resolve)
  })
  const address = statusServer.address()
  assert.ok(address && typeof address !== 'string')

  const childEnv: Record<string, string> = { ...process.env, OPENCODE_STUB_LOG: logPath, TMUX_PANE: '%424242' }
  delete childEnv.CODORQ_AGENT_ID
  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'OpenCode Linear',
    '--cwd', root,
    '--state-dir', stateDir,
    '--opencode-bin', stubPath,
    '--status-timeout-ms', '500',
    '--status-url', `http://127.0.0.1:${address.port}/status`,
    '--enable-presence-claim', 'true',
    '--presence-script', presenceStubPath
  ], { cwd: root, env: { ...childEnv, CODORQ_OPENCODE_RUNTIME_ENTRY: runtimeStubPath }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })

  try {
    await waitUntil(() => statusUpdates.length >= 1).catch(error => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; stdout=${JSON.stringify(stdout)}; stderr=${JSON.stringify(stderr)}`)
    })

    const presenceCalls = readFileSync(presenceLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(presenceCalls[0].args[3], 'start')
    assert.equal(presenceCalls[0].env.CODORQ_AGENT_ID, undefined, 'no identity is known before registration')
    assert.deepEqual(
      JSON.parse(presenceCalls[0].env.CODORQ_AGENT_REGISTER_METADATA),
      { openCodeTerminalMode: 'linear' },
      'the adapter itself must supply the linear marker to the registration'
    )

    const resolveCalls = readFileSync(resolveLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(resolveCalls.length, 1, 'exactly one identity resolution')
    assert.deepEqual(resolveCalls[0].args, [
      'pane-agent-resolve', '--workspace', 'workspace-a', '--family', 'opencode', '--tmux-pane', '%424242'
    ])
    assert.ok(resolveCalls[0].at >= statSync(presenceLogPath).mtimeMs - 5, 'resolution runs after the presence report registered the identity')

    assert.equal(statusUpdates[0].agentId, 'opencode-codorq-resolved-7', 'the first status publish targets the resolved identity')
    assert.equal(statusUpdates[0].metadata.openCodeTerminalMode, 'linear')
    assert.equal(statusUpdates[0].metadata.adapterTransportStatus, 'ready')
    assert.equal(stderr, '', 'the resolved path must not report a skipped or failed status handoff')
  } finally {
    await stopAdapter(child, stubPath)
    await new Promise<void>(resolve => statusServer.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('the pane identity resolver is skipped when --agent-id is supplied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-resolve-skip-'))
  const logPath = join(root, 'opencode.log')
  const presenceLogPath = join(root, 'presence.log')
  const resolveLogPath = join(root, 'resolve.log')
  const stubPath = join(root, 'opencode-stub.mjs')
  const presenceStubPath = join(root, 'presence-stub.mjs')
  const runtimeStubPath = join(root, 'runtime-stub.mjs')
  writeOpenCodeStub(stubPath)
  chmodSync(stubPath, 0o755)
  writePresenceStub(presenceStubPath, presenceLogPath)
  chmodSync(presenceStubPath, 0o755)
  writeRuntimeEntryStub(runtimeStubPath, resolveLogPath, 'must-not-be-used')
  chmodSync(runtimeStubPath, 0o755)

  const statusUpdates: Array<Record<string, any>> = []
  const statusServer = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    statusUpdates.push(JSON.parse(body))
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve, reject) => {
    statusServer.once('error', reject)
    statusServer.listen(0, '127.0.0.1', resolve)
  })
  const address = statusServer.address()
  assert.ok(address && typeof address !== 'string')

  const child = spawn(process.execPath, [
    join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
    '--workspace', 'workspace-a',
    '--adapter-key', 'explicit-id',
    '--agent-id', 'codorq-agent-explicit',
    '--cwd', root,
    '--state-dir', join(root, 'state'),
    '--opencode-bin', stubPath,
    '--status-timeout-ms', '500',
    '--status-url', `http://127.0.0.1:${address.port}/status`,
    '--enable-presence-claim', 'true',
    '--presence-script', presenceStubPath
  ], { cwd: root, env: { ...process.env, OPENCODE_STUB_LOG: logPath, TMUX_PANE: '%424243', CODORQ_OPENCODE_RUNTIME_ENTRY: runtimeStubPath }, stdio: ['pipe', 'pipe', 'pipe'] })

  try {
    await waitUntil(() => statusUpdates.length >= 1)
    assert.equal(readable(resolveLogPath), false, 'a supplied --agent-id must never trigger pane resolution')
    assert.equal(statusUpdates[0].agentId, 'codorq-agent-explicit')
    assert.equal(statusUpdates[0].metadata.openCodeTerminalMode, 'linear')
  } finally {
    await stopAdapter(child, stubPath)
    await new Promise<void>(resolve => statusServer.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('the pane identity resolver degrades harmlessly without TMUX_PANE or without a runtime entry', async () => {
  for (const variant of ['no-tmux-pane', 'no-runtime-entry'] as const) {
    const root = mkdtempSync(join(tmpdir(), `codorq-opencode-resolve-${variant}-`))
    const logPath = join(root, 'opencode.log')
    const presenceLogPath = join(root, 'presence.log')
    const resolveLogPath = join(root, 'resolve.log')
    const stubPath = join(root, 'opencode-stub.mjs')
    const presenceStubPath = join(root, 'presence-stub.mjs')
    const runtimeStubPath = join(root, 'runtime-stub.mjs')
    writeOpenCodeStub(stubPath)
    chmodSync(stubPath, 0o755)
    writePresenceStub(presenceStubPath, presenceLogPath)
    chmodSync(presenceStubPath, 0o755)
    writeRuntimeEntryStub(runtimeStubPath, resolveLogPath, 'must-not-be-used')
    chmodSync(runtimeStubPath, 0o755)

    const childEnv: Record<string, string> = { ...process.env, OPENCODE_STUB_LOG: logPath }
    delete childEnv.CODORQ_AGENT_ID
    if (variant === 'no-tmux-pane') { delete childEnv.TMUX_PANE; delete childEnv.TMUX } else { childEnv.TMUX_PANE = '%424244' }
    childEnv.CODORQ_OPENCODE_RUNTIME_ENTRY = variant === 'no-runtime-entry' ? join(root, 'missing', 'index.js') : runtimeStubPath
    const child = spawn(process.execPath, [
      join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs'),
      '--workspace', 'workspace-a',
      '--adapter-key', variant,
      '--cwd', root,
      '--state-dir', join(root, 'state'),
      '--opencode-bin', stubPath,
      '--status-url', 'off',
      '--enable-presence-claim', 'true',
      '--presence-script', presenceStubPath
    ], { cwd: root, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })

    try {
      await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))
      child.stdin.end('c\n')
      await waitUntil(() => readable(logPath) && readFileSync(logPath, 'utf8').includes('"kind":"run"'))
      assert.equal(readable(resolveLogPath), false, `${variant}: the resolver must not be invoked`)
      assert.equal(stderr, '', `${variant}: degrading must be silent, exactly as before the resolver existed`)
    } finally {
      await stopAdapter(child, stubPath)
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('opencode-stub serve is stopped and its codorq-opencode-resolve-* directory is removed even when a runner subtest throws or times out (57c26619)', async () => {
  for (const mode of ['thrown-assertion', 'runner-timeout'] as const) {
    const root = mkdtempSync(join(tmpdir(), `codorq-opencode-resolve-${mode}-`))
    const logPath = join(root, 'opencode.log')
    const stubPath = join(root, 'opencode-stub.mjs')
    const runnerTestPath = join(root, 'runner-leak-check.test.ts')
    writeOpenCodeStub(stubPath)
    chmodSync(stubPath, 0o755)

    const adapterScript = join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs')
    const stateDir = join(root, 'state')
    const testOptions = mode === 'runner-timeout' ? '{ timeout: 250 }' : '{}'
    const testBody = mode === 'thrown-assertion'
      ? `throw new Error('simulated mid-test assertion failure')`
      : `await new Promise(() => {})`

    writeFileSync(runnerTestPath, `
import test from 'node:test'
import { spawn } from 'node:child_process'

test('${mode}', ${testOptions}, async (t) => {
  const child = spawn(process.execPath, [
    ${JSON.stringify(adapterScript)},
    '--workspace', 'workspace-a',
    '--adapter-key', ${JSON.stringify(`leak-${mode}`)},
    '--cwd', ${JSON.stringify(root)},
    '--state-dir', ${JSON.stringify(stateDir)},
    '--opencode-bin', ${JSON.stringify(stubPath)},
    '--status-url', 'off'
  ], {
    cwd: ${JSON.stringify(root)},
    env: { ...process.env, OPENCODE_STUB_LOG: ${JSON.stringify(logPath)} },
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: t.signal
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
    child.stdin?.destroy()
    child.stdout?.destroy()
    child.stderr?.destroy()
  })
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  const deadline = Date.now() + 5000
  while (!stdout.includes('OpenCode linear adapter ready')) {
    if (Date.now() > deadline) throw new Error('adapter did not become ready')
    await new Promise(r => setTimeout(r, 20))
  }
  ${testBody}
})
`)

    try {
      const runnerEnv = { ...process.env }
      delete runnerEnv.NODE_TEST_CONTEXT
      const result = await new Promise<{ status: number | null }>((resolve, reject) => {
        const runner = spawn(process.execPath, ['--import', 'tsx', '--test', runnerTestPath], {
          cwd: process.cwd(),
          env: runnerEnv,
          stdio: ['ignore', 'pipe', 'pipe']
        })
        const killTimer = setTimeout(() => {
          if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL')
          reject(new Error(`${mode}: inner runner timed out after 10000ms`))
        }, 10_000)
        runner.once('error', error => { clearTimeout(killTimer); reject(error) })
        runner.once('exit', status => { clearTimeout(killTimer); resolve({ status }) })
      })
      assert.notEqual(result.status, 0, `${mode}: inner runner test must fail`)

      const records = readStubServeRecords(stubPath)
      assert.equal(records.length, 1, `${mode}: expected exactly one opencode-stub serve record`)
      const servePid = records[0].pid
      await waitUntil(() => !isPidAlive(servePid), 2_000)
      assert.equal(isPidAlive(servePid), false, `${mode}: opencode-stub serve pid ${servePid} must not survive runner exit`)
    } finally {
      await reapStubPids(stubPath)
      rmSync(root, { recursive: true, force: true })
      assert.equal(existsSync(root), false, `${mode}: temporary codorq-opencode-resolve-* directory must be removed`)
    }
  }

  const aliveSuiteStubs = [...suiteServePids].filter(pid => isPidAlive(pid))
  assert.deepEqual(aliveSuiteStubs, [], 'no opencode-stub.mjs serve process spawned by this suite may remain alive')
  const remainingDirs = [...suiteTempRoots].filter(dir => existsSync(dir))
  assert.deepEqual(remainingDirs, [], 'no temporary directory created by this suite may remain after test cleanup')
})

test('reapStubPids refuses to signal an unverified or recycled pid (57c26619)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-opencode-reap-guard-'))
  const stubPath = join(root, 'opencode-stub.mjs')
  const innocent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'ignore', 'ignore']
  })
  try {
    assert.ok(innocent.pid && innocent.pid > 1)
    writeFileSync(
      `${stubPath}.serve-pids`,
      JSON.stringify({ pid: innocent.pid, port: 1, token: 'wrong-token' }) + '\n'
    )
    await reapStubPids(stubPath)
    assert.equal(isPidAlive(innocent.pid), true, 'innocent process must never be signalled when identity is unverified')
  } finally {
    if (innocent.exitCode === null && innocent.signalCode === null) {
      innocent.kill('SIGKILL')
      await waitForExit(innocent, 2_000).catch(() => {})
    }
    rmSync(root, { recursive: true, force: true })
  }
})

const suiteServePids = new Set<number>()
const suiteTempRoots = new Set<string>()

type StubServeRecord = {
  pid: number
  port?: number
  token?: string
}

function readStubServeRecords(stubPath: string): StubServeRecord[] {
  const pidFile = `${stubPath}.serve-pids`
  if (!readable(pidFile)) return []
  const records: StubServeRecord[] = []
  for (const line of readFileSync(pidFile, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as Partial<StubServeRecord>
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 1) {
        records.push({
          pid: parsed.pid,
          port: typeof parsed.port === 'number' ? parsed.port : undefined,
          token: typeof parsed.token === 'string' ? parsed.token : undefined
        })
      }
    } catch {
      const pid = Number(trimmed)
      if (Number.isInteger(pid) && pid > 1) records.push({ pid })
    }
  }
  return records
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function isVerifiedStubProcess(record: StubServeRecord, stubPath: string): Promise<boolean> {
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(record.pid)], { encoding: 'utf8' })
  if (ps.status === 0) {
    const command = String(ps.stdout || '').trim()
    return command.includes(stubPath) || command.includes('opencode-stub.mjs')
  }
  // Fail closed if ps answered that the pid is gone or another command; only when ps itself
  // cannot be invoked (e.g. sandbox EPERM) fall back to the stub's per-run HTTP identity endpoint.
  if (record.port && record.token) {
    try {
      const res = await fetch(`http://127.0.0.1:${record.port}/__codorq_stub_identity`, {
        signal: AbortSignal.timeout(300)
      })
      if (res.ok) {
        const body = await res.json() as { pid?: unknown; token?: unknown }
        return body.pid === record.pid && body.token === record.token
      }
    } catch {
      return false
    }
  }
  return false
}

async function reapStubPids(stubPath?: string) {
  if (!stubPath) return
  const records = readStubServeRecords(stubPath)
  for (const record of records) {
    const { pid } = record
    suiteServePids.add(pid)
    if (!isPidAlive(pid)) continue
    await waitUntil(() => !isPidAlive(pid), 1_000).catch(() => {})
    if (!isPidAlive(pid)) continue
    if (!(await isVerifiedStubProcess(record, stubPath))) continue
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGTERM') } catch {}
      await waitUntil(() => !isPidAlive(pid), 1_000).catch(() => {})
    }
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL') } catch {}
      await waitUntil(() => !isPidAlive(pid), 1_000).catch(() => {})
    }
  }
}

// The adapter forwards SIGTERM to its `opencode serve` child and exits; a bare SIGKILL orphans that
// server for good (61 of them were found after earlier runs). SIGKILL is the fallback only.
async function stopAdapter(child: ReturnType<typeof spawn>, stubPath?: string) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    await waitForExit(child, 2_000).catch(async () => {
      child.kill('SIGKILL')
      await waitForExit(child, 1_000).catch(() => {})
    })
  }
  await reapStubPids(stubPath)
}

// Stands in for dist/index.js: the adapter's identity resolver spawns `<runtime-entry>
// pane-agent-resolve ...`, and the real entry would consult whatever database the ambient
// environment resolves to. The stub logs every invocation and answers with a fixed identity.
function writeRuntimeEntryStub(stubPath: string, resolveLogPath: string, resolvedAgentId: string) {
  writeFileSync(stubPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(resolveLogPath)}, JSON.stringify({ args, at: Date.now() }) + '\\n')
if (args[0] === 'pane-agent-resolve') {
  process.stdout.write(JSON.stringify({ ok: true, agentId: ${JSON.stringify(resolvedAgentId)}, evidence: ['runtime_session.primaryPaneId'] }))
}
`)
}

function writePresenceStub(stubPath: string, presenceLogPath: string) {
  writeFileSync(stubPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
let raw = ''
lines.on('line', line => { raw += line })
lines.once('close', () => {
  let payload = null
  try { payload = JSON.parse(raw) } catch {}
  appendFileSync(${JSON.stringify(presenceLogPath)}, JSON.stringify({ args, payload, env: { CODORQ_AGENT_ID: process.env.CODORQ_AGENT_ID, CODORQ_SESSION_ID: process.env.CODORQ_SESSION_ID, CODORQ_WORKSPACE_ID: process.env.CODORQ_WORKSPACE_ID, CODORQ_AGENT_REGISTER_METADATA: process.env.CODORQ_AGENT_REGISTER_METADATA } }) + '\\n')
})
`)
}

function writeOpenCodeStub(stubPath: string) {
  suiteTempRoots.add(join(stubPath, '..'))
  const servePidPath = `${stubPath}.serve-pids`
  writeFileSync(stubPath, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const args = process.argv.slice(2)
const log = process.env.OPENCODE_STUB_LOG
if (args[0] === 'serve') {
  const stubToken = ${JSON.stringify(randomUUID())}
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/__codorq_stub_identity') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ pid: process.pid, token: stubToken }))
      return
    }
    if (req.method === 'POST' && req.url === '/session') {
      appendFileSync(log, JSON.stringify({ kind: 'session-create' }) + '\\n')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ses_persistent' }))
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    appendFileSync(${JSON.stringify(servePidPath)}, JSON.stringify({ pid: process.pid, port: address.port, token: stubToken }) + '\\n')
    process.stdout.write('opencode server listening on http://127.0.0.1:' + address.port + '\\n')
  })
  let closing = false
  const close = () => {
    if (closing) return
    closing = true
    server.close(() => process.exit(0))
  }
  process.on('SIGTERM', close)
  process.on('SIGINT', close)
  process.on('SIGHUP', close)
  process.stdin.resume()
  process.stdin.once('end', close)
  process.stdin.once('close', close)
} else if (args[0] === 'run') {
  const countPath = process.env.OPENCODE_STUB_RUN_COUNT
  let runNumber = 1
  if (countPath) {
    try { runNumber = Number(readFileSync(countPath, 'utf8')) + 1 } catch {}
    writeFileSync(countPath, String(runNumber))
  }
  const hangFirst = process.env.OPENCODE_STUB_HANG_FIRST === '1' && runNumber === 1
  // The tests signal this process as soon as they see the run line, so the handlers must exist
  // before it is written; otherwise a signal in the gap kills the stub with Node's default action.
  if (hangFirst) {
    process.on('SIGTERM', () => {
      appendFileSync(log, JSON.stringify({ kind: 'run-sigterm', runNumber }) + '\\n')
      if (process.env.OPENCODE_STUB_IGNORE_TERM !== '1') process.exit(0)
    })
    process.on('SIGINT', () => {
      appendFileSync(log, JSON.stringify({ kind: 'run-sigint', runNumber }) + '\\n')
      process.exit(0)
    })
  }
  appendFileSync(log, JSON.stringify({ kind: 'run', args, runNumber }) + '\\n')
  if (hangFirst) {
    setInterval(() => {}, 1000)
  } else {
    process.stdout.write('stub response\\n')
  }
} else {
  process.exitCode = 2
}
`)
}

function readable(path: string) {
  try {
    readFileSync(path)
    return true
  } catch {
    return false
  }
}

function shellQuote(value: string) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

async function runAdapter(input: {
  root: string
  stateDir: string
  stubPath: string
  logPath: string
  prompts: string[]
}) {
  const adapterPath = join(process.cwd(), 'scripts', 'opencode-terminal-adapter.mjs')
  const child = spawn(process.execPath, [
    adapterPath,
    '--workspace', 'workspace-a',
    '--adapter-key', 'tier-a',
    '--agent-id', 'codorq-agent-7',
    '--codorq-session', 'codorq-session-9',
    '--model', 'provider/model',
    '--cwd', input.root,
    '--state-dir', input.stateDir,
    '--opencode-bin', input.stubPath,
    '--status-url', 'off'
  ], {
    cwd: input.root,
    env: {
      ...process.env,
      OPENCODE_STUB_LOG: input.logPath,
      OPENCODE_SERVER_PASSWORD: 'server-password-value'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })

  try {
    await waitUntil(() => stdout.includes('OpenCode linear adapter ready'))
    child.stdin.end(`${input.prompts.join('\n')}\n`)
    const exitCode = await waitForExit(child)
    assert.equal(exitCode, 0, stderr)
    assert.match(stdout, /stub response/)
  } finally {
    await stopAdapter(child, input.stubPath)
  }
}

async function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 5_000) {
  return await Promise.race([
    new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', resolve)
    }),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`Timed out waiting ${timeoutMs}ms for child exit`)), timeoutMs)
    })
  ])
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
