import { identityProcesses } from './support/identity-process-fixture.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootstrapCodexIdentity, type CodexBootstrapRuntime } from '../src/core/codex-bootstrap.js'
import { buildTerminalBindingWakeTarget } from '../src/core/scheduler-wake.js'
import { withHarness as withIdentityHarness, PANE, OTHER_PANE, openTransport, callTool, countAgents, registeredAgentId, runSql, makeBindingLegacyOnly } from './support/identity-adopt-harness.js'

// These fixtures represent a Codex client, including pane-bound registration.
const withHarness = (run: Parameters<typeof withIdentityHarness>[0], before?: Parameters<typeof withIdentityHarness>[1]) => withIdentityHarness(run, before, 'codex')

function runtime(thread = 'truly-fresh-codex'): CodexBootstrapRuntime {
  return {
    env: { CODEX_THREAD_ID: thread }, pid: identityProcesses.ids.caller, ppid: identityProcesses.ids.helper, cwd: '/tmp/ws-adopt',
    probe: (command) => command === 'tmux'
      ? { status: 0, stdout: `${PANE}\t${identityProcesses.ids.paneRoot}\ttns-adopt\t1\t0\n${OTHER_PANE}\t${identityProcesses.ids.otherPaneRoot}\ttns-adopt\t1\t1\n` }
      : { status: 0, stdout: `${identityProcesses.ids.caller} ${identityProcesses.ids.helper}\n${identityProcesses.ids.helper} ${identityProcesses.ids.paneRoot}\n${identityProcesses.ids.paneRoot} 1\n${identityProcesses.ids.otherPaneRoot} 1\n` }
  }
}

test('fresh unowned pane without tmux environment prepares registration, applies exact roles and authenticates its first MCP check-in', async () => {
  await withHarness(async (h) => {
    assert.equal(await countAgents(h), 0, 'no incumbent may be pre-created')
    const result = await bootstrapCodexIdentity(h.service, { roles: ['dev', 'reviewer', 'dev'] }, runtime())
    assert.equal(result.ok, true)
    if (!result.ok || result.mode !== 'fresh') throw new Error('fresh bootstrap refused')
    assert.equal('proof' in result, false)
    assert.equal(await countAgents(h), 0, 'preparation must not register locally')
    assert.deepEqual(result.nextCall.arguments, { workspaceId: h.workspaceId, family: 'codex', roles: ['dev', 'reviewer'], sessionId: 'truly-fresh-codex', projectPath: '/tmp/ws-adopt', primaryPaneId: PANE })
    const transport = await openTransport(h.base)
    const registered = await callTool(h.base, transport, result.nextCall.tool, result.nextCall.arguments)
    const identity = registered.data || registered
    assert.notEqual(identity.ok, false)
    assert.equal(identity.presenceRemediation, undefined)
    assert.equal(identity.paneBindingWarning, undefined)
    assert.ok(identity.boundPane, 'registration must confirm its terminal binding')
    const agentId = registeredAgentId(registered)
    assert.equal(await countAgents(h), 1)
    assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev', 'reviewer'])
    assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transport))?.agentId, agentId)
    const started = await callTool(h.base, transport, 'session_start', { workspaceId: h.workspaceId, agentId, sessionId: identity.sessionId, primaryPaneId: PANE })
    assert.notEqual(started.ok, false)
    const binding = await h.service.getTerminalBinding(agentId, h.workspaceId)
    assert.equal(binding?.tmuxPaneId, PANE)
    assert.equal(binding?.sessionId, identity.sessionId)
    assert.equal(binding?.status, 'live')
    assert.ok(binding)
    assert.equal(buildTerminalBindingWakeTarget(binding), 'tns-adopt:1.0', 'wake target comes from the owned terminal binding, without native input')
    const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, cursor: 'full', tmuxPaneId: PANE })
    assert.notEqual(work.ok, false)
    assert.equal(work.continuation.data.agentId, agentId)

    // Repeating startup changes to existing-identity recovery; it cannot prepare a sibling.
    const resumed = await bootstrapCodexIdentity(h.service, { roles: ['qa'] }, runtime())
    if (!resumed.ok || resumed.mode !== 'existing') throw new Error('resume refused')
    assert.equal(resumed.agentId, agentId)
    const reconnected = await openTransport(h.base)
    assert.notEqual((await callTool(h.base, reconnected, resumed.nextCall.tool, resumed.nextCall.arguments)).ok, false)
    assert.equal(await countAgents(h), 1)
    assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev', 'reviewer'])
  })
})

test('prepared fresh registration loses an ownership race without reclaiming or duplicating the incumbent', async () => {
  await withHarness(async (h) => {
    const prepared = await bootstrapCodexIdentity(h.service, {}, runtime())
    if (!prepared.ok || prepared.mode !== 'fresh') throw new Error('preparation refused')
    const winnerTransport = await openTransport(h.base)
    const winner = await callTool(h.base, winnerTransport, 'agent_register', { ...prepared.nextCall.arguments, sessionId: 'race-winner' })
    const winnerId = registeredAgentId(winner)
    const before = await h.service.getAgentInstanceByIdAsync(winnerId)
    const loserTransport = await openTransport(h.base)
    const loser = await callTool(h.base, loserTransport, prepared.nextCall.tool, prepared.nextCall.arguments)
    assert.equal(loser.ok, false)
    assert.equal(loser.error, 'agent_attach_refused')
    assert.equal(await countAgents(h), 1)
    assert.deepEqual(await h.service.getAgentInstanceByIdAsync(winnerId), before)
    assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(loserTransport), null)
  })
})

for (const shape of ['detached', 'denied', 'missing-thread', 'foreign-thread', 'launch-identity', 'invalid-roles', 'missing-coordinates'] as const) {
  test(`fresh ${shape} refuses before registration or proof`, async () => {
    await withHarness(async (h) => {
      const own = runtime()
      if (shape === 'detached') {
        own.env.TMUX_PANE = PANE // inherited live hint still proves nothing
        own.probe = (command) => command === 'tmux'
          ? { status: 0, stdout: `${PANE}\t${identityProcesses.ids.paneRoot}\ttns-adopt\t1\t0\n` }
          : { status: 0, stdout: `${identityProcesses.ids.caller} ${identityProcesses.ids.helper}\n${identityProcesses.ids.helper} 1\n${identityProcesses.ids.paneRoot} 1\n` }
      }
      if (shape === 'denied') own.probe = (command) => command === 'tmux'
        ? { status: 0, stdout: `${PANE}\t${identityProcesses.ids.paneRoot}\ttns-adopt\t1\t0\n` } : { status: 1, stdout: '' }
      if (shape === 'missing-thread') own.env = { CODORQ_SESSION_ID: 'stale-launch' }
      if (shape === 'missing-coordinates') own.probe = (command) => command === 'tmux'
        ? { status: 0, stdout: `${PANE}\t${identityProcesses.ids.paneRoot}\n` } : { status: 0, stdout: `${identityProcesses.ids.caller} ${identityProcesses.ids.helper}\n${identityProcesses.ids.helper} ${identityProcesses.ids.paneRoot}\n${identityProcesses.ids.paneRoot} 1\n` }
      if (shape === 'launch-identity') own.env.CODORQ_AGENT_ID = 'known-launch-identity'
      const input = shape === 'foreign-thread' ? { sessionId: 'borrowed-public-thread' }
        : shape === 'invalid-roles' ? { roles: ['invalid' as never] } : {}
      const result = await bootstrapCodexIdentity(h.service, input, own)
      assert.equal(result.ok, false)
      assert.equal('nextCall' in result, false)
      assert.equal('proof' in result, false)
      const expected = { detached: 'no_owned_pane', denied: 'process_table_unavailable', 'missing-thread': 'current_session_not_resolved', 'foreign-thread': 'fresh_thread_not_verified', 'launch-identity': 'launch_identity_not_bound', 'invalid-roles': 'invalid_roles', 'missing-coordinates': 'pane_coordinates_unverified' }
      assert.equal(result.reason, expected[shape])
      if (shape === 'detached') {
        assert.equal('recovery' in result && result.recovery?.action, 'inspect_detached_executor')
        assert.match('recovery' in result ? result.recovery!.message : '', /even an explicit --no-daemon launch/)
      }
      assert.equal(await countAgents(h), 0)
    })
  })
}

for (const shape of ['missing-binding', 'missing-binding-with-native-id', 'missing-session-and-binding', 'detached-session', 'foreign-workspace', 'legacy-coordinate-owner'] as const) {
  test(`fresh preparation preserves ${shape} continuity`, async () => {
    await withHarness(async (h) => {
      const thread = 'previous-conversation'
      const nativeThread = shape === 'missing-binding-with-native-id' ? 'previous-native-conversation' : thread
      const agent = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'codex', roles: ['dev'], sessionId: thread })
      await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: agent.id, sessionId: thread, nativeSessionId: nativeThread, primaryPaneId: PANE })
      if (shape === 'foreign-workspace') {
        await h.service.upsertWorkspaceAsync({ id: 'destination', title: 'destination', paths: ['/tmp/destination'] })
      } else if (shape === 'legacy-coordinate-owner') {
        await makeBindingLegacyOnly(h, agent.id)
      } else {
        await runSql(h, 'DELETE FROM terminal_bindings WHERE agent_id = ?', [agent.id])
        if (shape === 'missing-session-and-binding') await runSql(h, 'DELETE FROM sessions WHERE id = ?', [thread])
        if (shape === 'detached-session') {
          await runSql(h, 'DELETE FROM agent_instances WHERE id = ?', [agent.id])
          await runSql(h, "UPDATE sessions SET agent_id = NULL, status = 'detached' WHERE id = ?", [thread])
        }
      }
      const before = await countAgents(h)
      const result = await bootstrapCodexIdentity(h.service, { workspaceId: shape === 'foreign-workspace' ? 'destination' : h.workspaceId }, runtime(shape === 'foreign-workspace' ? 'new-destination-thread' : nativeThread))
      if (shape === 'legacy-coordinate-owner') {
        assert.equal(result.ok, true)
        if (!result.ok || result.mode !== 'existing') throw new Error('legacy owner ignored')
        assert.equal(result.agentId, agent.id)
      } else {
        assert.equal(result.ok, false)
        assert.equal(result.reason, shape === 'foreign-workspace' ? 'pane_workspace_mismatch' : 'session_identity_not_bound')
        assert.equal('nextCall' in result, false)
      }
      assert.equal(await countAgents(h), before)
    })
  })
}
