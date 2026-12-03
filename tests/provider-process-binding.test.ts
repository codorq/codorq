import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'

const pane = '%970001'
const workspaceId = 'provider-process-fixture'
const native = 'native-current'

async function fixture(run: (h: any) => Promise<void>) {
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  let command = `claude --resume ${native}`
  let unavailable = false
  let started = '2026-10-14T00:00:00.000Z'
  const runner = (args: readonly string[]) => ({ status: 0, stderr: '', stdout: args[0] === 'list-panes'
    ? args.includes(IDENTITY_PANE_FORMAT) ? `${pane}|0|0|${process.pid}|0|tns-provider\n`
      : `${pane}\ttns-provider\t0\t0\tfixture\t/tmp\tclaude\t${process.pid}\t0\n`
    : args.includes('#{pane_pid}') ? String(process.pid) : args.includes('#{socket_path}') ? '/fixture-provider.sock' : '' })
  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(), tmuxRunner: runner, processStartTimeReader: () => started,
    processLister: () => {
      if (unavailable) throw Object.assign(new Error('unavailable'), { code: 'EPERM' })
      return [{ pid: process.pid, ppid: 1, command }]
    }
  })
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/provider-fixture'] })
  try { await run({ db, service, setCommand: (value: string) => { command = value }, deny: () => { unavailable = true }, changeLifetime: () => { started = '2026-10-14T01:00:00.000Z' } }) }
  finally { await db.close() }
}

function snapshot(db: any) {
  return ['agent_instances', 'sessions', 'terminal_bindings'].map(table => db.raw().prepare(`SELECT * FROM ${table} ORDER BY id`).all())
}

test('registration refuses the observed Claude claim of a Codex process before creating records', async () => fixture(async ({ db, service, setCommand }) => {
  setCommand('node /nvm/bin/codex --no-daemon resume native-codex')
  const before = snapshot(db)
  await assert.rejects(service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'stale-claude', primaryPaneId: pane }), /Provider family\/session/)
  assert.deepEqual(snapshot(db), before)
}))

test('session start refuses a wrong provider before persisting its PID or pane binding', async () => fixture(async ({ db, service, setCommand }) => {
  const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native })
  setCommand('node /nvm/bin/codex --no-daemon resume native-codex')
  const before = snapshot(db)
  await assert.rejects(service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, primaryPaneId: pane }), /Provider family\/session/)
  assert.deepEqual(snapshot(db), before)
}))

for (const command of ['codex resume other', 'claude --resume another-native', 'node /repo/build.js']) {
  test(`stale daemon cannot renew or rebind after process provenance changes: ${command}`, async () => fixture(async ({ db, service, setCommand }) => {
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, primaryPaneId: pane })
    setCommand(command)
    const before = snapshot(db)
    assert.deepEqual(await service.touchLivenessAsync(native), { sessionTouched: false })
    await assert.rejects(service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: native }), /Provider family\/session/)
    assert.deepEqual(snapshot(db), before, 'refusal must neither refresh nor expire or detach any identity')
  }))
}

test('unavailable inspection remains unknown without a dead-process or cleanup mutation', async () => fixture(async ({ db, service, deny }) => {
  const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, primaryPaneId: pane })
  deny()
  const before = snapshot(db)
  assert.deepEqual(await service.touchLivenessAsync(native), { sessionTouched: false })
  await assert.rejects(service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: native }), /unavailable/)
  assert.deepEqual(snapshot(db), before)
}))

test('unknown generic Node is not authority to register or reserve a pane', async () => fixture(async ({ db, service, setCommand }) => {
  setCommand('node')
  const before = snapshot(db)
  await assert.rejects(service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native, primaryPaneId: pane }), /Provider family\/session/)
  assert.deepEqual(snapshot(db), before)
}))

test('native/runtime alias remains canonical through registration and renewal', async () => fixture(async ({ service, setCommand }) => {
  setCommand('codex --no-daemon resume '+native)
  const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'runtime-alias' })
  const started = await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'runtime-alias', nativeSessionId: native, primaryPaneId: pane })
  assert.equal(started.nativeSessionId, native)
  assert.equal((await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'runtime-alias', primaryPaneId: pane })).id, agent.id)
  assert.equal((await service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: 'runtime-alias' })).pid, process.pid)
  assert.equal((await service.touchLivenessAsync('runtime-alias')).sessionTouched, true)
}))

test('a fresh canonical runtime ID is never compared as if it were the native CLI conversation', async () => fixture(async ({ service, setCommand }) => {
  setCommand('codex resume actual-native')
  const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'server-generated-runtime' })
  const started = await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'server-generated-runtime', primaryPaneId: pane })
  assert.equal(started.sessionId, 'server-generated-runtime')
  assert.equal(started.nativeSessionId, 'actual-native')
  assert.equal((await service.touchLivenessAsync(started.sessionId)).sessionTouched, true)
}))

for (const reserved of [false, true]) {
  test(`pane-bound registration keeps a ${reserved ? 'reserved' : 'fresh'} runtime ID distinct from the native CLI ID`, async () => fixture(async ({ db, service, setCommand }) => {
    const runtime = 'server-generated-runtime'
    setCommand('codex resume actual-native')
    const existing = reserved ? await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: runtime }) : null
    if (existing) assert.ok(!(await service.getRuntimeSessionByIdAsync(runtime))?.nativeSessionId)
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: runtime, primaryPaneId: pane })
    if (existing) assert.equal(agent.id, existing.id)
    assert.equal(agent.sessionId, runtime)
    const binding = db.raw().prepare('SELECT agent_id AS agentId, session_id AS sessionId, tmux_pane_id AS paneId FROM terminal_bindings').get()
    assert.equal(binding.agentId, agent.id)
    assert.equal(binding.sessionId, runtime)
    assert.equal(binding.paneId, pane)
    const session = await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: runtime, primaryPaneId: pane })
    assert.equal(session.nativeSessionId, 'actual-native')
    assert.equal(session.pid, process.pid)
    assert.equal((await service.touchLivenessAsync(runtime)).sessionTouched, true)
    assert.equal(db.raw().prepare('SELECT COUNT(*) AS n FROM agent_instances').get().n, 1)
    assert.equal(db.raw().prepare('SELECT COUNT(*) AS n FROM terminal_bindings').get().n, 1)
  }))
}

test('pane-bound registration still refuses a recorded native-session mismatch without mutation', async () => fixture(async ({ db, service, setCommand }) => {
  setCommand('codex resume actual-native')
  const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'runtime-alias' })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'runtime-alias', nativeSessionId: 'actual-native', primaryPaneId: pane })
  setCommand('codex resume another-native')
  const before = snapshot(db)
  await assert.rejects(service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'runtime-alias', primaryPaneId: pane }), /Provider family\/session/)
  assert.deepEqual(snapshot(db), before)
}))

test('clear retains a verified process startup alias only within the unchanged process lifetime', async () => fixture(async ({ db, service, changeLifetime }) => {
  const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native })
  const initial = await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, nativeSessionId: native, primaryPaneId: pane })
  assert.equal(initial.providerProcessSessionId, native)
  // A running CLI's argv does not change when /clear starts another native conversation.
  const cleared = await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, nativeSessionId: 'native-after-clear', primaryPaneId: pane })
  assert.equal(cleared.nativeSessionId, 'native-after-clear')
  assert.equal(cleared.providerProcessSessionId, native)
  assert.equal((await service.touchLivenessAsync(native)).sessionTouched, true)
  assert.equal((await service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: native })).pid, process.pid)
  changeLifetime()
  const before = snapshot(db)
  assert.equal((await service.touchLivenessAsync(native)).sessionTouched, false)
  await assert.rejects(service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: native }), /different process lifetime/)
  assert.deepEqual(snapshot(db), before)
}))

test('caller metadata cannot forge the runtime-derived process startup alias', async () => fixture(async ({ service }) => {
  const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native })
  const result = await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, primaryPaneId: pane, metadata: { providerProcessSessionId: 'forged' } })
  assert.equal(result.providerProcessSessionId, native)
}))

test('same numeric pane/PID and public native ID cannot reclaim a changed process lifetime', async () => fixture(async ({ db, service, changeLifetime }) => {
  const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, nativeSessionId: native, primaryPaneId: pane })
  changeLifetime()
  const before = snapshot(db)
  await assert.rejects(service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native, primaryPaneId: pane,
    metadata: { warmStartFrom: agent.id } }), /process lifetime/)
  assert.deepEqual(snapshot(db), before)
}))

test('legacy binding cannot become an unchecked headless renewal or rehydration', async () => fixture(async ({ db, service, setCommand }) => {
  const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: native })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, primaryPaneId: pane })
  const row = db.raw().prepare('SELECT metadata_json AS metadata FROM sessions WHERE id = ?').get(native)
  const metadata = JSON.parse(row.metadata)
  delete metadata.primaryPaneId
  db.raw().prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), native)
  setCommand('codex resume actual-codex')
  const before = snapshot(db)
  assert.equal((await service.touchLivenessAsync(native)).sessionTouched, false)
  await assert.rejects(service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native }), /Provider family\/session/)
  await assert.rejects(service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: native }), /Provider family\/session/)
  assert.deepEqual(snapshot(db), before)
}))

for (const [family, command] of [
  ['claude', 'claude --resume '+native], ['codex', 'node /nvm/bin/codex resume '+native],
  ['antigravity', 'agy --resume '+native], ['opencode', 'opencode --session '+native]
]) test(`correct ${family} process registers and renews without identity churn`, async () => fixture(async ({ db, service, setCommand }) => {
  setCommand(command)
  const agent = await service.registerAgentInstance({ workspaceId, family, roles: ['dev'], sessionId: native, primaryPaneId: pane })
  const started = await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: native, primaryPaneId: pane })
  assert.equal(started.pid, process.pid)
  assert.equal((await service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: native })).pid, process.pid)
  assert.equal((await service.touchLivenessAsync(native)).sessionTouched, true)
  assert.equal(db.raw().prepare('SELECT COUNT(*) AS n FROM agent_instances').get().n, 1)
}))
