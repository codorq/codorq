import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { upsertCodexNotifyToml } from '../src/hooks/wiring.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Task 7fa1c0fe, finding 82338e34. The installed Codex notify runs under the Codex app's notifier,
// so it has no TMUX_PANE, no tmux ancestry and none of the CODORQ_* identity variables: on the
// live runtime every post-turn measurement logged missing_identity. These run the real notify
// with exactly that environment and only the thread id to go on.

const THREAD = '01a0aaaa-bbbb-7ccc-8ddd-eeeeffff0001'

async function notifySandbox() {
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'codorq-notify-thread-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  const config = buildTestMemoryConfig({ dataDir, dbPath: join(dataDir, 'memory.db') })
  const db = await createTestMemoryDb(config)
  const provider = providerProcessFixture([{ id: '%900401', session: 'tns-notify-thread', window: 0, index: 1, family: 'codex' }])
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: config.semantic,
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' } })
  service.upsertWorkspace({ id: 'ws-notify-thread', title: 'Notify thread identity', paths: [root] })
  const agent = await service.registerAgentInstance({ workspaceId: 'ws-notify-thread', family: 'codex', roles: ['dev'], sessionId: THREAD })
  await service.startRuntimeSessionAsync({ workspaceId: 'ws-notify-thread', agentId: agent.id, sessionId: THREAD, primaryPaneId: '%900401', tmuxSessionName: 'tns-notify-thread', primaryWindowIndex: 0 })
  const binding = await service.createTerminalBinding({ workspaceId: 'ws-notify-thread', agentId: agent.id, sessionId: THREAD, tmuxSessionName: 'tns-notify-thread', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900401' })
  // The notify runs with no pane evidence; the pane only had to exist for the bound session start.
  provider.retire('%900401')

  for (const dir of ['scripts', 'logs', 'bin', 'codex/sessions/2026/10/01']) mkdirSync(join(root, dir), { recursive: true })
  for (const script of ['codex-notify.mjs', 'context-measurement-heartbeat.mjs']) copyFileSync(join(repo, 'scripts', script), join(root, 'scripts', script))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  mkdirSync(join(root, 'dist'))
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
  writeFileSync(join(root, 'dist/index.js'), `import('tsx/esm/api').then(({ register }) => { register(); return import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)}) })`)
  // No tmux server answers, so neither TMUX_PANE nor process ancestry can name a pane.
  writeFileSync(join(root, 'bin/tmux'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(root, 'bin/tmux'), 0o755)
  writeFileSync(join(root, `codex/sessions/2026/10/01/rollout-2026-10-01-${THREAD}.jsonl`), [
    JSON.stringify({ type: 'session_meta', payload: { id: THREAD } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 82000 }, total_token_usage: { total_tokens: 999999 }, model_context_window: 100000 } } })
  ].join('\n') + '\n')

  const { next } = upsertCodexNotifyToml('', [process.execPath, join(root, 'scripts/codex-notify.mjs')])
  const command = JSON.parse(next.match(/^notify = (.+)$/m)![1]) as string[]
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite', CODORQ_DIR: dataDir,
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false',
    CODORQ_NAMESPACE: 'work', CODEX_HOME: join(root, 'codex'), PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs') }
  for (const key of Object.keys(env)) {
    if (key === 'TMUX' || key === 'TMUX_PANE' || key === 'WEZTERM_PANE' || ['CODORQ_AGENT_ID', 'CODORQ_SESSION_ID', 'CODORQ_WORKSPACE_ID', 'CODORQ_AGENT_ROLES', 'CODORQ_AGENT_ROLE'].includes(key)) delete env[key]
  }
  const notify = () => spawnSync(command[0], [...command.slice(1), JSON.stringify({ type: 'agent-turn-complete', 'thread-id': THREAD, cwd: root })], { env, encoding: 'utf8', timeout: 30000 })
  const usageOnBinding = () => (db.raw().prepare('SELECT context_usage_json FROM terminal_bindings WHERE id = ?').get(binding.id) as { context_usage_json: string | null }).context_usage_json
  const captureLog = () => {
    const dir = join(root, 'logs')
    return readdirSync(dir).flatMap((file) => readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)))
      .filter((entry) => entry.trigger === 'context-measurement')
  }
  const cleanup = async () => {
    await service.close()
    rmSync(root, { recursive: true, force: true })
  }
  return { db, service, agent, binding, notify, usageOnBinding, captureLog, cleanup }
}

test('installed notify with no pane evidence measures onto the live binding through its thread id', async () => {
  const s = await notifySandbox()
  try {
    const result = s.notify()
    assert.equal(result.status, 0, result.stderr)
    const raw = s.usageOnBinding()
    assert.ok(raw, `notify must reach the binding without a pane: ${JSON.stringify(s.captureLog())}`)
    const usage = JSON.parse(raw!)
    assert.equal(usage.pct, 82)
    assert.equal(usage.source, 'codex-rollout')
    const entry = s.captureLog().at(-1)
    assert.equal(entry?.status, 'measured')
    assert.equal(entry?.evidence, 'thread')
    assert.equal(entry?.agentId, undefined, 'the agent id came from the runtime, not the notify environment')
  } finally {
    await s.cleanup()
  }
})

test('the thread fallback never measures onto a lapsed or transport-dead identity', async () => {
  for (const lapse of ['agent_expired', 'binding_transport_dead'] as const) {
    const s = await notifySandbox()
    try {
      if (lapse === 'agent_expired') s.db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(s.agent.id)
      else s.db.raw().prepare("UPDATE terminal_bindings SET status = 'transport_dead' WHERE id = ?").run(s.binding.id)
      const result = s.notify()
      assert.equal(result.status, 0, result.stderr)
      assert.equal(s.usageOnBinding(), null, `${lapse}: no sample, and no liveness refresh`)
      const entry = s.captureLog().at(-1)
      assert.equal(entry?.status, 'identity_mismatch', lapse)
      assert.match(String(entry?.reason), lapse === 'agent_expired' ? /thread_agent_not_live/ : /thread_binding_not_live/)
    } finally {
      await s.cleanup()
    }
  }
})

// Finding 9ff18976: a thread can keep running after its pane closed (01a0dc86 kept running in %6
// under a successor after its pane %4 was gone), so a pane-less measurement may record the sample
// but must not renew any liveness or heal the binding from the session's recorded pane.
const livenessSnapshot = (db: any, agentId: string, bindingId: string) => ({
  binding: db.raw().prepare('SELECT status, last_heartbeat_at AS lastHeartbeatAt, updated_at AS updatedAt, tmux_pane_id AS paneId FROM terminal_bindings WHERE id = ?').get(bindingId),
  session: db.raw().prepare('SELECT status, last_heartbeat_at AS lastHeartbeatAt, updated_at AS updatedAt FROM sessions WHERE id = ?').get(THREAD),
  agent: db.raw().prepare('SELECT status, expires_at AS expiresAt, updated_at AS updatedAt FROM agent_instances WHERE id = ?').get(agentId)
})

test('a thread measurement onto a stale binding whose pane is gone records the sample but renews no liveness', async () => {
  const s = await notifySandbox()
  try {
    const old = '2026-09-29T08:00:00.000Z'
    s.db.raw().prepare("UPDATE terminal_bindings SET status = 'stale', last_heartbeat_at = ?, updated_at = ? WHERE id = ?").run(old, old, s.binding.id)
    s.db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?').run(old, old, THREAD)
    s.db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(old, s.agent.id)
    const before = livenessSnapshot(s.db, s.agent.id, s.binding.id)

    const result = s.notify()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(s.usageOnBinding()!).pct, 82, `the sample is recorded: ${JSON.stringify(s.captureLog())}`)
    assert.deepEqual(livenessSnapshot(s.db, s.agent.id, s.binding.id), before, 'no heartbeat, revival or self-heal from a pane-less thread')
  } finally {
    await s.cleanup()
  }
})

test('when two agents claim the thread, only the session-row owner receives the sample and no one is kept alive', async () => {
  const s = await notifySandbox()
  try {
    const other = await s.service.registerAgentInstance({ workspaceId: 'ws-notify-thread', family: 'codex', roles: ['dev'], sessionId: 'thread-other-owner' })
    const otherBinding = await s.service.createTerminalBinding({ workspaceId: 'ws-notify-thread', agentId: other.id, sessionId: 'thread-other-owner', tmuxSessionName: 'tns-notify-thread', tmuxWindowIndex: 0, tmuxPaneIndex: 2, tmuxPaneId: '%900402' })
    s.db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run(THREAD, other.id)
    s.db.raw().prepare('UPDATE terminal_bindings SET session_id = ? WHERE id = ?').run(THREAD, otherBinding.id)
    const ownerBefore = livenessSnapshot(s.db, s.agent.id, s.binding.id)
    const otherBefore = livenessSnapshot(s.db, other.id, otherBinding.id)

    const result = s.notify()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(s.usageOnBinding()!).pct, 82)
    const otherUsage = (s.db.raw().prepare('SELECT context_usage_json FROM terminal_bindings WHERE id = ?').get(otherBinding.id) as { context_usage_json: string | null }).context_usage_json
    assert.equal(otherUsage, null, 'an agent that merely carries the same sessionId gets nothing')
    assert.deepEqual(livenessSnapshot(s.db, s.agent.id, s.binding.id), ownerBefore)
    assert.deepEqual(livenessSnapshot(s.db, other.id, otherBinding.id), otherBefore)
  } finally {
    await s.cleanup()
  }
})
