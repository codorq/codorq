import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { MemoryService } from '../src/core/service.js'
import { selectPaneProcessPid } from '../src/core/sessions.js'
import { buildAgentLaunchCommand, codexIdentityConfigArgs } from '../src/terminal/command-builder.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'

// Incident pane numbers are mapped into the test namespace before any service call.
const TERRA_PANE = namespacedPaneId(1692)
const ASTRA_PANE = namespacedPaneId(1693)

test('%1692: caller PID 48330 cannot replace live pane root PID 36776', () => {
  assert.equal(selectPaneProcessPid(100, 300, [
    { pid: 300, ppid: 200, command: 'node /provider/codex' },
    { pid: 200, ppid: 100, command: 'node /provider/codex' },
    { pid: 100, ppid: 1, command: 'zsh' }
  ], { family: 'codex' }), 200, 'a transient hook below the CLI must never become its canonical PID')
  assert.equal(selectPaneProcessPid(36776, 48330, [
    { pid: 36776, ppid: 1, command: 'node /provider/codex' },
    { pid: 48330, ppid: 99, command: 'node /provider/codex' }
  ], { family: 'codex' }), 36776)
  assert.equal(selectPaneProcessPid(36776, 48330, [
    { pid: 36776, ppid: 1, command: 'zsh' },
    { pid: 36777, ppid: 36776, command: '/usr/local/bin/node /provider/codex' },
    { pid: 48330, ppid: 99, command: 'node /provider/codex' }
  ], { family: 'codex' }), 36777, 'a shell root must use its CLI child, not an unrelated live PID')
  assert.equal(selectPaneProcessPid(36776, 48330, [
    { pid: 36776, ppid: 1, command: 'zsh' },
    { pid: 48330, ppid: 99, command: 'node /provider/codex' }
  ], { family: 'codex' }), undefined, 'a surviving shell alone is not an agent')
})

async function fixture() {
  const db = await createTestMemoryDb()
  const config = buildTestMemoryConfig()
  const runner = (args: readonly string[]) => ({ status: 0, stderr: '', stdout: args[0] === 'list-panes'
    ? `${TERRA_PANE}\ttns-startup-regression\t0\t0\t\t/tmp\tnode\t${process.pid}\t0\n${ASTRA_PANE}\ttns-startup-regression\t0\t1\t\t/tmp\tnode\t${process.pid}\t0`
    : '' })
  const service = new MemoryService(db, { ...config, tmuxRunner: runner, processStartTimeReader: () => '2026-10-14T00:00:00.000Z', processLister: () => [{ pid: process.pid, ppid: 1, command: 'codex' }] })
  service.upsertWorkspace({ id: 'pane-startup', title: 'Pane startup', paths: ['/tmp/pane-startup'] })
  return { db, service }
}

test('%1692: session_start corrects a dead PID before the reaper observes it', async () => {
  const { db, service } = await fixture()
  try {
    const agent = await service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'codex', roles: ['dev'] })
    const session = await service.startRuntimeSessionAsync({ workspaceId: 'pane-startup', agentId: agent.id, sessionId: 'terra-live', primaryPaneId: TERRA_PANE, pid: 2147483647 })
    assert.equal(session.pid, process.pid)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.metadata?.sessionPid, process.pid)
    const heartbeat = await service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId: session.sessionId, pid: 2147483647 })
    assert.equal(heartbeat.pid, process.pid, 'a stale heartbeat must not corrupt the validated PID')
    await service.expireStaleAgents('pane-startup')
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('%1693: prebound 318 is recovered by c; no second 319 identity is minted', async () => {
  const { db, service } = await fixture()
  try {
    const first = await service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'codex', roles: ['dev'], sessionId: 'launcher-318' })
    await service.startRuntimeSessionAsync({ workspaceId: 'pane-startup', agentId: first.id, sessionId: 'launcher-318', primaryPaneId: ASTRA_PANE })
    const recovered = await service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'codex', roles: ['dev'], sessionId: 'cli-319', primaryPaneId: ASTRA_PANE })
    assert.equal(recovered.id, first.id)
    assert.equal(recovered.displayName, first.displayName)
    assert.equal(recovered.sessionId, 'launcher-318')
    assert.equal((await service.getRuntimeSessionByIdAsync('launcher-318'))?.primaryPaneId, ASTRA_PANE, 'registration must preserve canonical session pane metadata')
    assert.equal((db.raw().prepare('SELECT COUNT(*) AS n FROM agent_instances').get() as { n: number }).n, 1)
    await assert.rejects(service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'claude', roles: ['dev'], primaryPaneId: ASTRA_PANE }), /already bound|Provider family\/session/)
  } finally {
    await db.close()
  }
})

test('another live pane cannot take an identity even by supplying its exact session id', async () => {
  const { db, service } = await fixture()
  try {
    const first = await service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'codex', roles: ['dev'], sessionId: 'first' })
    await service.startRuntimeSessionAsync({ workspaceId: 'pane-startup', agentId: first.id, sessionId: 'first', primaryPaneId: ASTRA_PANE })
    await assert.rejects(service.startRuntimeSessionAsync({ workspaceId: 'pane-startup', agentId: first.id, sessionId: 'first', primaryPaneId: TERRA_PANE }), /different pane\/session is rejected/)
    await assert.rejects(service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'codex', roles: ['dev'], sessionId: 'first', primaryPaneId: TERRA_PANE }), /already live in pane/)
    const other = await service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'claude', roles: ['dev'], sessionId: 'other' })
    await assert.rejects(service.startRuntimeSessionAsync({ workspaceId: 'pane-startup', agentId: other.id, sessionId: 'other', primaryPaneId: ASTRA_PANE }), /already bound|Provider family\/session/)
    assert.equal((await service.getRuntimeSessionByIdAsync('first'))?.primaryPaneId, ASTRA_PANE)
  } finally {
    await db.close()
  }
})

test('%1693 launcher exports identity and explicitly preserves it in Codex tool shells', () => {
  const command = buildAgentLaunchCommand({ family: 'codex', workspaceId: 'codorq-runtime', agentId: 'codex-codorq-runtime-318', codorqSessionId: 'launcher-318' })
  // Execute the generated shell words through printf rather than launch a model.
  const words = execFileSync('/bin/sh', ['-c', command.replace('env ', 'printf "%s\\n" ')], { env: { PATH: process.env.PATH, TMUX_PANE: '%1693' }, encoding: 'utf8' })
  assert.match(words, /CODORQ_AGENT_ID=codex-codorq-runtime-318/)
  assert.match(words, /shell_environment_policy\.set\.CODORQ_SESSION_ID="launcher-318"/)
  assert.match(words, /shell_environment_policy\.set\.TMUX_PANE="%1693"/)
})

test('managed Codex exec preserves only the named identity fields in tool shells', () => {
  assert.deepEqual(codexIdentityConfigArgs({ CODORQ_AGENT_ID: 'prebound', TMUX_PANE: '%1693', UNRELATED: 'not-forwarded' }), [
    '-c', 'shell_environment_policy.set.CODORQ_AGENT_ID="prebound"',
    '-c', 'shell_environment_policy.set.TMUX_PANE="%1693"'
  ])
})

test('concurrent attempts cannot bind two agents to the same pane', async () => {
  const { db, service } = await fixture()
  try {
    const a = await service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'codex', roles: ['dev'], sessionId: 'a' })
    const b = await service.registerAgentInstance({ workspaceId: 'pane-startup', family: 'claude', roles: ['dev'], sessionId: 'b' })
    const results = await Promise.allSettled([a, b].map((agent) => service.startRuntimeSessionAsync({ workspaceId: 'pane-startup', agentId: agent.id, sessionId: agent.sessionId, primaryPaneId: ASTRA_PANE })))
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    assert.equal((await service.listTerminalBindings('pane-startup')).filter((binding) => binding.status === 'live').length, 1)
  } finally { await db.close() }
})
