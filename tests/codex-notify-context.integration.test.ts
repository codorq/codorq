import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { upsertCodexNotifyToml } from '../src/hooks/wiring.js'

test('installed post-turn notify + real CLI persists calibrated usage on the same runtime binding', async () => {
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'codorq-notify-binding-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  // The notify child runs the real CLI, which checks the pane's provider process against the real
  // process table and its own tmux. Injected evidence in this process cannot reach it, so the pane
  // is owned by a real codex-named process and answered by a tmux shim handed to the child.
  mkdirSync(join(root, 'bin'))
  symlinkSync(process.execPath, join(root, 'bin/codex'))
  writeFileSync(join(root, 'provider.mjs'), 'setInterval(() => {}, 1000)\n')
  const fixtureTmux = join(root, 'bin/fixture-tmux')
  const config = buildTestMemoryConfig({ dataDir, dbPath: join(dataDir, 'memory.db') })
  const db = await createTestMemoryDb(config)
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: config.semantic,
    tmuxRunner: (args) => {
      const result = spawnSync(fixtureTmux, args, { encoding: 'utf8' })
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    } })
  let providerProcess: ChildProcess | undefined
  let providerExited: Promise<void> | undefined
  try {
    providerProcess = spawn(join(root, 'bin/codex'), [join(root, 'provider.mjs')], { stdio: 'ignore' })
    const child = providerProcess
    providerExited = new Promise<void>(resolve => { child.once('exit', () => resolve()) })
    await new Promise<void>((resolve, reject) => { child.once('spawn', () => resolve()); child.once('error', reject) })
    writeFileSync(fixtureTmux, `#!/bin/sh
case "$1" in
  list-panes) case "$*" in
    *pane_title*) printf '%%900001\\ttns-notify-test\\t0\\t1\\tfixture\\t/tmp\\tcodex\\t${child.pid}\\t0\\n' ;;
    *) printf '%%900001\\t0\\t1\\t${child.pid}\\t0\\ttns-notify-test\\n' ;;
  esac ;;
  display-message) echo ${child.pid} ;;
  *) exit 1 ;;
esac
`)
    chmodSync(fixtureTmux, 0o755)
    service.upsertWorkspace({ id: 'ws-notify-real', title: 'Notify telemetry', paths: [root] })
    const agent = await service.registerAgentInstance({ workspaceId: 'ws-notify-real', family: 'codex', roles: ['dev'], sessionId: 'runtime-real' })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-notify-real', agentId: agent.id, sessionId: 'runtime-real', primaryPaneId: '%900001', tmuxSessionName: 'tns-notify-test', primaryWindowIndex: 0 })
    const binding = await service.createTerminalBinding({ workspaceId: 'ws-notify-real', agentId: agent.id, sessionId: 'runtime-real', tmuxSessionName: 'tns-notify-test', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900001' })
    for (const dir of ['scripts', 'logs', 'codex/sessions/2026/09/30']) mkdirSync(join(root, dir), { recursive: true })
    for (const script of ['codex-notify.mjs', 'context-measurement-heartbeat.mjs']) copyFileSync(join(repo, 'scripts', script), join(root, 'scripts', script))
    cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
    // Run the real source CLI through tsx, so a clean checkout does not need dist.
    mkdirSync(join(root, 'dist'))
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
    writeFileSync(join(root, 'dist/index.js'), `import('tsx/esm/api').then(({ register }) => { register(); return import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)}) })`)
    writeFileSync(join(root, 'bin/tmux'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(root, 'bin/tmux'), 0o755)
    writeFileSync(join(root, 'codex/sessions/2026/09/30/rollout-2026-09-30-thread-real.jsonl'), [
      JSON.stringify({ type: 'session_meta', payload: { id: 'thread-real' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 82000 }, total_token_usage: { total_tokens: 999999 }, model_context_window: 100000 } } })
    ].join('\n') + '\n')
    const { next } = upsertCodexNotifyToml('', [process.execPath, join(root, 'scripts/codex-notify.mjs')])
    const command = JSON.parse(next.match(/^notify = (.+)$/m)![1]) as string[]
    const env = { ...process.env, NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite', CODORQ_DIR: dataDir,
      CODORQ_LOGGING_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false',
      CODORQ_NAMESPACE: 'work', CODEX_HOME: join(root, 'codex'), CODORQ_WORKSPACE_ID: 'ws-notify-real',
      CODORQ_AGENT_ID: agent.id, CODORQ_SESSION_ID: 'runtime-real', TMUX_PANE: '%900001', TMUX: '/missing-notify-test,0,0', CODORQ_TMUX_BIN: fixtureTmux,
      PATH: `${join(root, 'bin')}:${process.env.PATH}`, CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs') }
    const result = spawnSync(command[0], [...command.slice(1), JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'thread-real', cwd: root })], { env, encoding: 'utf8', timeout: 20000 })
    assert.equal(result.status, 0, result.stderr)
    const row = db.raw().prepare('SELECT context_usage_json FROM terminal_bindings WHERE id = ?').get(binding.id) as { context_usage_json: string }
    assert.ok(row.context_usage_json, 'notify must populate the real policy binding without manual measurement')
    const usage = JSON.parse(row.context_usage_json)
    assert.equal(usage.pct, 82)
    assert.equal(usage.usedTokens, 82000)
    assert.equal(usage.windowTokens, 100000)
    assert.equal(usage.source, 'codex-rollout')
    assert.notEqual(usage.calibrated, false)
    // A stale caller cannot overwrite the same binding, even when supplying that pane.
    const denied = spawnSync(process.execPath, [join(root, 'dist/index.js'), 'measure-context', '--family', 'codex', '--agent-id', 'wrong-agent', '--session-id', 'runtime-real', '--tmux-pane', '%900001'], { env, encoding: 'utf8' })
    assert.equal(JSON.parse(denied.stdout).status, 'identity_mismatch')
    const after = db.raw().prepare('SELECT context_usage_json FROM terminal_bindings WHERE id = ?').get(binding.id) as { context_usage_json: string }
    assert.equal(after.context_usage_json, row.context_usage_json)
  } finally {
    const stub = providerProcess
    let stubStopped = true
    if (stub?.pid) {
      stub.kill('SIGKILL')
      let timer: NodeJS.Timeout | undefined
      await Promise.race([providerExited, new Promise<void>(resolve => { timer = setTimeout(resolve, 5000) })])
      clearTimeout(timer)
      stubStopped = stub.exitCode !== null || stub.signalCode !== null
    }
    await service.close()
    if (stubStopped) rmSync(root, { recursive: true, force: true })
    assert.ok(stubStopped, `provider stub pid ${stub?.pid} was not confirmed exited within 5s of SIGKILL (exitCode ${stub?.exitCode}, signalCode ${stub?.signalCode}); fixture root kept at ${root}`)
  }
})
