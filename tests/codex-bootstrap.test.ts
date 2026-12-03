import { identityProcesses } from './support/identity-process-fixture.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { bootstrapCodexIdentity, type CodexBootstrapRuntime } from '../src/core/codex-bootstrap.js'
import {
  withHarness, PANE, OTHER_PANE, PANE_ROOT_PID, openTransport, callTool, countAgents, runSql,
  expireAgent, reapBoundDeadSession, sharedSocketRunner, SHARED_SOCKET, type Harness
} from './support/identity-adopt-harness.js'

function runtime(sessionId: string, denied = false): CodexBootstrapRuntime {
  return {
    env: { CODEX_THREAD_ID: sessionId, CODORQ_SESSION_ID: 'stale-launch-session', TMUX_PANE: OTHER_PANE },
    pid: identityProcesses.ids.caller, ppid: identityProcesses.ids.helper, cwd: '/tmp/ws-adopt',
    probe: (command, args) => {
      if (command === 'tmux') {
        assert.deepEqual(args, ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}\t#S\t#I\t#P'])
        return { status: 0, stdout: `${PANE}\t${PANE_ROOT_PID[PANE]}\ttns-adopt\t1\t0\n${OTHER_PANE}\t${PANE_ROOT_PID[OTHER_PANE]}\ttns-adopt\t1\t1\n` }
      }
      if (denied) return { status: 1, stdout: '' }
      return { status: 0, stdout: `${identityProcesses.ids.caller} ${identityProcesses.ids.helper}\n${identityProcesses.ids.helper} ${process.pid}\n${process.pid} ${PANE_ROOT_PID[PANE]}\n${PANE_ROOT_PID[PANE]} 1\n${PANE_ROOT_PID[OTHER_PANE]} 1\n` }
    }
  }
}

async function codexOwner(h: Parameters<Parameters<typeof withHarness>[0]>[0], sessionId: string) {
  h.setProcessFamily('codex')
  const agent = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'codex', roles: ['dev'], sessionId })
  await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: agent.id, sessionId, primaryPaneId: PANE, tmuxSessionName: 'tns-adopt', primaryWindowIndex: 1 })
  return agent.id
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  for (const mode of ['startup', 'resume', 'new'] as const) {
    test(`${dbEngine}: ${mode} binds the existing Codex identity on its first MCP check-in`, async () => {
      await withHarness(async (h) => {
        const sessionId = `codex-${mode}`
        const agentId = await codexOwner(h, sessionId)
        await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: agentId, trigger: 'manual_clear', nextSteps: ['restore exact own checkpoint before claiming work'] })
        const agentsBefore = await countAgents(h)
        const currentThread = mode === 'new' ? 'codex-new-current-thread' : sessionId
        const env = runtime(currentThread)
        // Stale launch identity and pane must not select a peer or replace the incumbent.
        env.env.CODORQ_AGENT_ID = 'codex-stale-launch-agent'
        const unboundTransport = await openTransport(h.base)
        const unbound = await callTool(h.base, unboundTransport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, tmuxPaneId: PANE })
        assert.equal(unbound.error, 'unbound_caller')
        assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(unboundTransport), null)
        const bootstrap = await bootstrapCodexIdentity(h.service, {}, env)
        assert.equal(bootstrap.ok, true)
        if (!bootstrap.ok || bootstrap.mode !== 'existing') throw new Error('bootstrap refused')
        assert.equal(bootstrap.agentId, agentId)
        assert.equal(bootstrap.tmuxPaneId, PANE)
        const transport = unboundTransport
        const work = await callTool(h.base, transport, bootstrap.nextCall.tool, bootstrap.nextCall.arguments)
        assert.notEqual(work.ok, false, 'first work call was refused')
        assert.equal(work.continuation.data.agentId, agentId)
        assert.deepEqual(work.continuation.data.checkpoint.nextSteps, ['restore exact own checkpoint before claiming work'])
        assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transport))?.agentId, agentId)
        assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, sessionId)
        assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev'])
        assert.equal(await countAgents(h), agentsBefore)
        const replayTransport = await openTransport(h.base)
        const replay = await callTool(h.base, replayTransport, bootstrap.nextCall.tool, bootstrap.nextCall.arguments)
        assert.equal(replay.ok, false)
        assert.equal(replay.code || replay.error, 'identity_proof_consumed')
      }, { dbEngine })
    })
  }
}

test('denied process evidence performs no owner lookup or mint; scoped retry preserves identity', async () => {
  await withHarness(async (h) => {
    const agentId = await codexOwner(h, 'codex-denied')
    const agentsBefore = await countAgents(h)
    let inspected = false
    const service = {
      listWorkspacesAsync: async () => { inspected = true; throw new Error('must not read workspaces') },
      hasRecordedConversationIdentityAsync: async () => { inspected = true; throw new Error('must not read sessions') },
      workspaceResolutionByPathAsync: async () => { inspected = true; throw new Error('must not resolve an unverified pane') },
      listTerminalBindings: async () => { inspected = true; throw new Error('must not select an unverified pane') },
      getAgentInstanceByIdAsync: async () => { inspected = true; throw new Error('must not read an unverified owner') },
      listCanonicalSessionIdsByNativeIdAsync: async () => { inspected = true; throw new Error('must not discover a native thread') },
      getRuntimeSessionByIdAsync: async () => { inspected = true; throw new Error('must not read an unverified session') },
      mintIdentityProofAsync: async () => { inspected = true; throw new Error('must not mint') }
    }
    const denied = await bootstrapCodexIdentity(service, { workspaceId: h.workspaceId }, runtime('codex-denied', true))
    assert.equal(denied.ok, false)
    assert.equal(denied.reason, 'process_table_unavailable')
    assert.equal('recovery' in denied && denied.recovery?.action, 'scoped_own_process_retry')
    assert.equal(inspected, false)
    const approved = await bootstrapCodexIdentity(h.service, { workspaceId: h.workspaceId }, runtime('codex-denied'))
    assert.equal(approved.ok, true)
    if (!approved.ok || approved.mode !== 'existing') throw new Error('approved probe refused')
    const transport = await openTransport(h.base)
    assert.notEqual((await callTool(h.base, transport, approved.nextCall.tool, approved.nextCall.arguments)).ok, false)
    assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transport))?.agentId, agentId)
    assert.equal(await countAgents(h), agentsBefore)
    assert.equal(approved.agentId, agentId)
  })
})

test('a lapsed same-pane session is recovered through proof, without registration', async () => {
  await withHarness(async (h) => {
    const agentId = await codexOwner(h, 'codex-lapsed')
    await expireAgent(h, agentId)
    const agentsBefore = await countAgents(h)
    const result = await bootstrapCodexIdentity(h.service, { workspaceId: h.workspaceId }, runtime('codex-lapsed'))
    assert.equal(result.ok, true)
    if (!result.ok || result.mode !== 'existing') throw new Error('lapsed bootstrap refused')
    const transport = await openTransport(h.base)
    assert.notEqual((await callTool(h.base, transport, result.nextCall.tool, result.nextCall.arguments)).ok, false)
    assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transport))?.agentId, agentId)
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'active')
    assert.equal(await countAgents(h), agentsBefore)
  })
})

async function recordEndedTmuxLifetime(h: Harness, agentId: string, sessionId: string, time: string) {
  await runSql(h, 'UPDATE sessions SET pid = ?, process_start_time = ?, started_at = ? WHERE id = ?',
    [2_147_483_000, time, time, sessionId])
  await runSql(h, 'UPDATE terminal_bindings SET tmux_socket_path = ?, created_at = ?, last_heartbeat_at = ? WHERE agent_id = ?',
    [SHARED_SOCKET, time, time, agentId])
  await reapBoundDeadSession(h, agentId, sessionId, 'dead-pane')
}

for (const [destination, distinctNativeThread] of [
  ['unreserved', false], ['recycled', false], ['live', false],
  ['unreserved', true], ['recycled', true], ['live', true]
] as const) {
  test(`resumed Codex bootstrap checks an exact thread after a tmux restart: ${destination}${distinctNativeThread ? ' with a distinct native thread' : ''}`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'resumed-codex-thread'
      const nativeThread = distinctNativeThread ? 'recorded-native-codex-thread' : sessionId
      const serverStart = Math.floor((Date.now() - 30_000) / 1000) * 1000
      const oldTime = new Date(serverStart - 60_000).toISOString()
      h.setProcessFamily('codex')
      const agent = await h.service.registerAgentInstance({
        workspaceId: h.workspaceId, family: 'codex', roles: ['lead', 'dev'], sessionId
      })
      await h.service.startRuntimeSessionAsync({
        workspaceId: h.workspaceId, agentId: agent.id, sessionId, nativeSessionId: nativeThread, primaryPaneId: OTHER_PANE
      })
      await recordEndedTmuxLifetime(h, agent.id, sessionId, oldTime)

      if (destination !== 'unreserved') {
        h.setProcessFamily('claude')
        const priorOwner = await h.hookRegister('other-native-thread', PANE)
        if (destination === 'recycled') await recordEndedTmuxLifetime(h, priorOwner, 'other-native-thread', oldTime)
      }
      if (destination !== 'live') h.setProcessFamily('codex')
      Object.assign((h.service as any).options, { tmuxRunner: sharedSocketRunner(serverStart), hostBootTimeReader: () => null })
      const before = await countAgents(h)

      if (destination === 'recycled') {
        const override = await bootstrapCodexIdentity(h.service, { sessionId: nativeThread }, runtime('unrelated-current-thread'))
        assert.equal(override.ok, false)
        assert.equal('nextCall' in override, false)
      }
      const result = await bootstrapCodexIdentity(h.service, { workspaceId: h.workspaceId }, runtime(nativeThread))
      if (destination === 'live') {
        assert.equal(result.ok, false)
        if (!result.ok) assert.equal(result.reason, 'current_pane_occupied')
        assert.equal('nextCall' in result, false)
        assert.equal((await h.service.getTerminalBinding(agent.id, h.workspaceId))?.tmuxPaneId, OTHER_PANE)
      } else {
        if (!result.ok) assert.fail(result.reason ?? 'identity recovery refused')
        if (result.mode !== 'existing') assert.fail('expected recovery of the recorded identity')
        assert.equal(result.agentId, agent.id)
        assert.equal((await h.service.getTerminalBinding(agent.id, h.workspaceId))?.tmuxPaneId, OTHER_PANE)
        const transport = await openTransport(h.base)
        const work = await callTool(h.base, transport, result.nextCall.tool, result.nextCall.arguments)
        assert.notEqual(work.ok, false, 'the original transport must be able to adopt')
        const adoptedSession = await h.service.getRuntimeSessionByMcpTransportIdAsync(transport)
        assert.equal(adoptedSession?.agentId, agent.id)
        assert.equal(adoptedSession?.sessionId, sessionId)
        assert.equal(adoptedSession?.nativeSessionId, nativeThread)
        assert.equal((await h.service.getTerminalBinding(agent.id, h.workspaceId))?.tmuxPaneId, PANE)
        assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agent.id))?.roles, ['lead', 'dev'])
      }
      assert.equal(await countAgents(h), before)
    }, { dbEngine: 'sqlite' })
  })
}

for (const destination of ['another former binding', 'recycled canonical match', 'recycled native match'] as const) {
  test(`resumed Codex bootstrap refuses ambiguous thread matches with ${destination}`, async () => {
    await withHarness(async (h) => {
      h.setProcessFamily('codex')
      const thread = 'resumed-codex-thread'
      const serverStart = Math.floor((Date.now() - 30_000) / 1000) * 1000
      const oldTime = new Date(serverStart - 60_000).toISOString()
      const formerSession = destination === 'another former binding' ? thread : 'canonical-former-session'
      const destinationSession = destination === 'recycled canonical match' ? thread : 'canonical-destination-session'
      for (const [sessionId, primaryPaneId] of [[formerSession, OTHER_PANE], [destinationSession, PANE]]) {
        const agent = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'codex', roles: ['dev'], sessionId })
        await h.service.startRuntimeSessionAsync({
          workspaceId: h.workspaceId, agentId: agent.id, sessionId, nativeSessionId: thread, primaryPaneId
        })
        await recordEndedTmuxLifetime(h, agent.id, sessionId, oldTime)
        if (primaryPaneId === PANE && destination === 'another former binding') {
          await runSql(h, 'UPDATE terminal_bindings SET tmux_pane_id = ? WHERE agent_id = ?', [OTHER_PANE, agent.id])
        }
      }
      Object.assign((h.service as any).options, { tmuxRunner: sharedSocketRunner(serverStart), hostBootTimeReader: () => null })
      const before = await countAgents(h)
      const result = await bootstrapCodexIdentity(h.service, { workspaceId: h.workspaceId }, runtime(thread))
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'ambiguous_session_evidence')
      assert.equal('proof' in result, false)
      assert.equal('nextCall' in result, false)
      assert.equal(await countAgents(h), before)
    }, { dbEngine: 'sqlite' })
  })
}

test('an equally claimed project path is refused before any nextCall, whatever the inherited workspace hint', async () => {
  // Task 86c67ae1: CODORQ_WORKSPACE_ID is a hint, not a selection, so it cannot settle equal claims.
  await withHarness(async (h) => {
    const agentId = await codexOwner(h, 'codex-amb')
    for (const id of ['tns-amb-a', 'tns-amb-b']) await h.service.upsertWorkspaceAsync({ id, title: id, paths: ['/tmp/tns-amb-shared'] })
    const agentsBefore = await countAgents(h)
    const hinted = runtime('codex-amb')
    hinted.env.CODORQ_WORKSPACE_ID = h.workspaceId
    const refused = await bootstrapCodexIdentity(h.service, { projectPath: '/tmp/tns-amb-shared/sub' }, hinted)
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'workspace_path_ambiguous')
    assert.deepEqual('ambiguousWorkspaceIds' in refused && refused.ambiguousWorkspaceIds, ['tns-amb-a', 'tns-amb-b'])
    assert.equal('nextCall' in refused, false)
    assert.equal(await countAgents(h), agentsBefore)

    const explicit = await bootstrapCodexIdentity(h.service, { workspaceId: h.workspaceId, projectPath: '/tmp/tns-amb-shared/sub' }, runtime('codex-amb'))
    assert.equal(explicit.ok, true, 'an explicit workspace still selects')
    if (!explicit.ok || explicit.mode !== 'existing') throw new Error('explicit bootstrap refused')
    assert.equal(explicit.agentId, agentId)
    assert.equal(await countAgents(h), agentsBefore)
  })
})

for (const shape of ['outside', 'stale-session', 'cross-family', 'missing-session', 'unowned', 'ambiguous', 'tmux-denied', 'tmux-thrown'] as const) {
  test(`bootstrap refuses ${shape} without a replacement or transport authority`, async () => {
    await withHarness(async (h) => {
      const agentId = shape === 'cross-family' ? await h.hookRegister('codex-negative', PANE) : await codexOwner(h, 'codex-negative')

      const agentsBefore = await countAgents(h)
      const own = runtime(shape === 'stale-session' ? 'codex-new-thread' : 'codex-negative')
      if (shape === 'stale-session') await runSql(h, 'UPDATE sessions SET pid = ? WHERE id = ?', [identityProcesses.ids.inPane, 'codex-negative'])
      if (shape === 'missing-session') own.env = { TMUX_PANE: OTHER_PANE, CODORQ_SESSION_ID: 'stale-launch-session' }
      if (shape === 'outside') own.probe = (command) => command === 'tmux'
        ? { status: 0, stdout: `${PANE}\t${identityProcesses.ids.paneRoot}\ttns-adopt\t1\t0\n` }
        : { status: 0, stdout: `${identityProcesses.ids.caller} ${identityProcesses.ids.helper}\n${identityProcesses.ids.helper} 1\n${identityProcesses.ids.paneRoot} 1\n` }
      if (shape === 'tmux-denied') own.probe = () => ({ status: 1, stdout: '' })
      if (shape === 'tmux-thrown') own.probe = () => { throw new Error('sensitive platform detail') }
      if (shape === 'unowned') await runSql(h, 'DELETE FROM terminal_bindings WHERE agent_id = ?', [agentId])
      if (shape === 'ambiguous') {
        const peer = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'codex', roles: ['dev'], sessionId: 'codex-peer' })
        await h.service.createTerminalBinding({ workspaceId: h.workspaceId, agentId: peer.id, sessionId: 'codex-peer', tmuxSessionName: 'tns-adopt', tmuxWindowIndex: 1, tmuxPaneIndex: 1, tmuxPaneId: OTHER_PANE })
        await runSql(h, 'UPDATE terminal_bindings SET tmux_pane_id = ? WHERE agent_id = ?', [PANE, peer.id])
      }
      const countBeforeCall = await countAgents(h)
      const before = await h.service.getAgentInstanceByIdAsync(agentId)
      const result = await bootstrapCodexIdentity(h.service, { workspaceId: h.workspaceId }, own)
      assert.equal(result.ok, false)
      assert.equal('proof' in result, false)
      const expected = { outside: 'no_owned_pane', 'stale-session': 'hook_session_mismatch', 'cross-family': 'pane_family_mismatch', 'missing-session': 'current_session_not_resolved', unowned: 'session_identity_not_bound', ambiguous: 'ambiguous_pane_evidence', 'tmux-denied': 'tmux_unavailable', 'tmux-thrown': 'tmux_unavailable' }
      assert.equal(result.reason, expected[shape])
      assert.equal(await countAgents(h), countBeforeCall)
      assert.deepEqual(await h.service.getAgentInstanceByIdAsync(agentId), before)
      if (shape !== 'ambiguous') assert.equal(countBeforeCall, agentsBefore)
    })
  })
}

test('CLI bootstrap exposes no pane, agent or caller PID override', () => {
  const cli = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const section = cli.slice(cli.indexOf(".command('codex-bootstrap')"), cli.indexOf(".command('identity-proof-mint')"))
  assert.match(section, /bootstrapCodexIdentity\(/)
  // The CLI supplies only the service source and the input; the runtime (pid, pane probe, env) is
  // always this process's own default, never an argument a caller can shape.
  assert.doesNotMatch(section, /\b(?:pid|ppid|probe|env|runtime)\s*:/)
  assert.doesNotMatch(section, /\.option\('--(?:agent-id|tmux-pane|caller-pid|pid)/)
  assert.match(section, /skipSync: true, skipInit: true/)
})
