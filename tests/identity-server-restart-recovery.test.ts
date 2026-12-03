import test from 'node:test'
import assert from 'node:assert/strict'
import {
  withHarness, mint, runSql, countAgents, reapBoundDeadSession, recordPreBootProcess,
  seedForeignWorkspaceReservation, sharedSocketRunner, LOCAL_MACHINE, FOREIGN_MACHINE,
  PANE, OTHER_PANE, IN_PANE_PID, SHARED_SOCKET, openTransport, callTool, type Harness
} from './support/identity-adopt-harness.js'

async function endedSource(h: Harness, id: string, sessionId: string) {
  const old = Date.now() - 180_000
  await recordPreBootProcess(h, id, sessionId, old)
  await runSql(h, 'UPDATE sessions SET pid = ? WHERE id = ?', [2_147_483_000, sessionId])
  await runSql(h, 'UPDATE terminal_bindings SET tmux_socket_path = ?, last_heartbeat_at = ? WHERE agent_id = ?', [SHARED_SOCKET, new Date(old).toISOString(), id])
}

test('a dead-pane lead resumes the same native conversation on its canonical runtime session', async () => {
  await withHarness(async (h) => {
    const runtimeId = 'runtime-lead-record'
    const nativeId = 'native-claude-resume'
    const id = await h.hookRegister(runtimeId, PANE, ['lead', 'dev'])
    await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: id, sessionId: runtimeId, nativeSessionId: nativeId, primaryPaneId: PANE })
    await endedSource(h, id, runtimeId)
    await reapBoundDeadSession(h, id, runtimeId, 'dead-pane')
    ;(h.service as any).options.hostBootTimeReader = () => null
    ;(h.service as any).options.tmuxRunner = sharedSocketRunner(Math.floor((Date.now() - 30_000) / 1000) * 1000)
    const before = await countAgents(h)
    const proof = await mint(h, id, OTHER_PANE, nativeId)
    assert.ok(proof.ok, JSON.stringify(proof))
    assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId: id, proof: proof.proof }), { ok: true, runtimeSessionId: runtimeId })
    const recovered = await h.service.getAgentInstanceByIdAsync(id)
    assert.equal(recovered?.status, 'active')
    assert.ok(recovered?.roles.includes('lead'), 'recovery preserves authorized lead role')
    assert.equal(recovered?.sessionId, runtimeId)
    assert.equal((await h.service.getRuntimeSessionByIdAsync(runtimeId))?.nativeSessionId, nativeId)
    assert.equal((await h.service.getTerminalBinding(id, h.workspaceId))?.tmuxPaneId, OTHER_PANE)
    assert.equal(await countAgents(h), before, 'no replacement registration')
  })
})

test('recorded native and runtime session IDs identify the same live worker without rotating ownership', async () => {
  await withHarness(async (h) => {
    const id = await h.hookRegister('worker-runtime', PANE)
    await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: id, sessionId: 'worker-runtime', nativeSessionId: 'worker-native', primaryPaneId: PANE })
    assert.ok((await mint(h, id, PANE, 'worker-native')).ok)
    assert.ok((await mint(h, id, PANE, 'worker-runtime')).ok)
    const unrelated = await mint(h, id, PANE, 'unrelated-native')
    assert.equal(unrelated.ok, false)
    if (!unrelated.ok) assert.equal(unrelated.reason, 'hook_session_mismatch')
    const outsider = await mint(h, id, PANE, 'worker-native', IN_PANE_PID[OTHER_PANE])
    assert.equal(outsider.ok, false)
    if (!outsider.ok) assert.equal(outsider.reason, 'caller_not_in_pane')
  })
})

test('an authenticated MCP session records its native ID without replacing its canonical runtime ID', async () => {
  await withHarness(async (h) => {
    const id = await h.hookRegister('mcp-runtime', PANE)
    const proof = await mint(h, id, PANE, 'mcp-runtime')
    assert.ok(proof.ok)
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId: id, proof: proof.proof })
    assert.equal(adopted.ok, true)
    const started = await callTool(h.base, transport, 'session_start', { workspaceId: h.workspaceId, agentId: id, sessionId: 'mcp-runtime', nativeSessionId: 'mcp-native', primaryPaneId: PANE })
    assert.equal(started.ok, true)
    assert.equal((await h.service.getRuntimeSessionByIdAsync('mcp-runtime'))?.nativeSessionId, 'mcp-native')
    assert.ok((await mint(h, id, PANE, 'mcp-native')).ok)
  })
})

for (const state of ['old', 'current', 'foreign-machine', 'different-socket', 'legacy-machine', 'legacy-socket', 'live-process'] as const) {
  test(`destination reservation after server restart: ${state}`, async () => {
    await withHarness(async (h) => {
      const runtimeId = 'owner-' + state
      const id = await h.hookRegister(runtimeId, PANE)
      await endedSource(h, id, runtimeId)
      await reapBoundDeadSession(h, id, runtimeId, 'bound-session-process-dead')
      const start = Math.floor((Date.now() - 30_000) / 1000) * 1000
      await seedForeignWorkspaceReservation(h, state === 'foreign-machine' ? FOREIGN_MACHINE : LOCAL_MACHINE, start + (state === 'current' ? 5000 : -60_000))
      await runSql(h, 'UPDATE sessions SET pid = ? WHERE id = ?', [state === 'live-process' ? process.pid : 2_147_483_000, 'reservation-owner-session'])
      if (state === 'legacy-machine') await runSql(h, 'UPDATE sessions SET host_machine_id = NULL WHERE id = ?', ['reservation-owner-session'])
      if (state === 'legacy-socket') await runSql(h, 'UPDATE terminal_bindings SET tmux_socket_path = NULL WHERE session_id = ?', ['reservation-owner-session'])
      if (state === 'different-socket') await runSql(h, 'UPDATE terminal_bindings SET tmux_socket_path = ? WHERE agent_id = ?', ['/private/tmp/other-owned-fixture.sock', id])
      ;(h.service as any).options.hostBootTimeReader = () => null
      ;(h.service as any).options.tmuxRunner = sharedSocketRunner(start)
      const before = await h.service.getTerminalBinding(id, h.workspaceId)
      const proof = await mint(h, id, OTHER_PANE, runtimeId)
      if (state === 'old') {
        assert.ok(proof.ok, JSON.stringify(proof))
        assert.ok((await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId: id, proof: proof.proof })).ok)
        const reserved = (await h.service.listTerminalBindings('other-workspace'))[0]
        assert.equal(reserved.tmuxSocketPath, SHARED_SOCKET, 'historical reservation retained')
      } else {
        assert.equal(proof.ok, false, JSON.stringify(proof))
        if (state.startsWith('legacy-')) {
          assert.equal(proof.reason, 'pane_reservation_unverifiable')
          assert.equal(proof.recovery?.action, 'resolve_legacy_pane_reservation')
        }
        assert.deepEqual(await h.service.getTerminalBinding(id, h.workspaceId), before, 'refusal does not mutate binding')
      }
    })
  })
}

test('a reservation appearing after mint is rechecked before adoption', async () => {
  await withHarness(async (h) => {
    const runtimeId = 'adoption-race'
    const id = await h.hookRegister(runtimeId, PANE)
    await endedSource(h, id, runtimeId)
    await reapBoundDeadSession(h, id, runtimeId, 'dead-pane')
    const start = Math.floor((Date.now() - 30_000) / 1000) * 1000
    ;(h.service as any).options.hostBootTimeReader = () => null
    ;(h.service as any).options.tmuxRunner = sharedSocketRunner(start)
    const proof = await mint(h, id, OTHER_PANE, runtimeId)
    assert.ok(proof.ok, JSON.stringify(proof))
    await seedForeignWorkspaceReservation(h, LOCAL_MACHINE, start + 5000)
    assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId: id, proof: proof.proof }), { ok: false, code: 'identity_proof_invalid' })
    assert.equal((await h.service.getAgentInstanceByIdAsync(id))?.status, 'expired')
  })
})
