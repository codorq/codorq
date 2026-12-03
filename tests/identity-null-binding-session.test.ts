import test from 'node:test'
import assert from 'node:assert/strict'
import {
  withHarness, mint, runSql, reapBoundDeadSession, recordPreBootProcess,
  sharedSocketRunner, LOCAL_MACHINE, FOREIGN_MACHINE, PANE, OTHER_PANE,
  SHARED_SOCKET, IN_PANE_PID, type Harness
} from './support/identity-adopt-harness.js'

async function legacy(h: Harness, reason = 'dead-pane') {
  const runtimeId = 'canonical-null-binding'
  const id = await h.hookRegister(runtimeId, PANE, ['lead', 'dev'])
  const old = Date.now() - 180_000
  await recordPreBootProcess(h, id, runtimeId, old)
  await runSql(h, 'UPDATE sessions SET pid = ? WHERE id = ?', [2_147_483_000, runtimeId])
  await runSql(h, 'UPDATE terminal_bindings SET tmux_socket_path = ?, last_heartbeat_at = ? WHERE agent_id = ?', [SHARED_SOCKET, new Date(old).toISOString(), id])
  await reapBoundDeadSession(h, id, runtimeId, reason)
  await runSql(h, 'UPDATE terminal_bindings SET session_id = NULL WHERE agent_id = ?', [id])
  ;(h.service as any).options.hostBootTimeReader = () => null
  ;(h.service as any).options.tmuxRunner = sharedSocketRunner(Math.floor((Date.now() - 30_000) / 1000) * 1000)
  return { id, runtimeId }
}

for (const reason of ['dead-pane', 'bound-session-process-dead']) {
  test(`NULL binding session recovers a proven incumbent at mint and locked adoption: ${reason}`, async () => {
    await withHarness(async (h) => {
      const { id, runtimeId } = await legacy(h, reason)
      const proof = await mint(h, id, OTHER_PANE, runtimeId)
      assert.ok(proof.ok, proof.ok ? 'minted' : proof.reason)
      assert.equal((await h.service.getTerminalBinding(id, h.workspaceId))?.sessionId, undefined, 'mint does not repair a database row')
      const adopted = await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId: id, proof: proof.proof })
      assert.deepEqual(adopted, { ok: true, runtimeSessionId: runtimeId })
      const binding = await h.service.getTerminalBinding(id, h.workspaceId)
      assert.equal(binding?.sessionId, runtimeId)
      assert.equal(binding?.tmuxPaneId, OTHER_PANE)
      assert.equal((await h.service.getAgentInstanceByIdAsync(id))?.status, 'active')
      assert.ok((await h.service.getAgentInstanceByIdAsync(id))?.roles.includes('lead'))
    })
  })
}

for (const state of ['foreign-machine', 'unknown-machine', 'different-socket', 'unknown-socket', 'live-process', 'different-source-pane', 'different-runtime-session', 'different-binding-session', 'different-workspace', 'foreign-occupant', 'outside-caller', 'unknown-ancestry'] as const) {
  test(`NULL binding session does not waive incumbent proof: ${state}`, async () => {
    await withHarness(async (h) => {
      const { id, runtimeId } = await legacy(h)
      if (state === 'foreign-machine') await runSql(h, 'UPDATE sessions SET host_machine_id = ? WHERE id = ?', [FOREIGN_MACHINE, runtimeId])
      if (state === 'unknown-machine') await runSql(h, 'UPDATE sessions SET host_machine_id = NULL WHERE id = ?', [runtimeId])
      if (state === 'different-socket') await runSql(h, 'UPDATE terminal_bindings SET tmux_socket_path = ? WHERE agent_id = ?', ['/private/tmp/other-private-fixture.sock', id])
      if (state === 'unknown-socket') await runSql(h, 'UPDATE terminal_bindings SET tmux_socket_path = NULL WHERE agent_id = ?', [id])
      if (state === 'live-process') await runSql(h, 'UPDATE sessions SET pid = ? WHERE id = ?', [process.pid, runtimeId])
      if (state === 'different-source-pane') await runSql(h, 'UPDATE terminal_bindings SET tmux_pane_id = ? WHERE agent_id = ?', ['%7999', id])
      if (state === 'different-runtime-session') await runSql(h, 'UPDATE agent_instances SET session_id = ? WHERE id = ?', ['unrelated-runtime', id])
      if (state === 'different-binding-session') {
        await h.service.upsertSessionAsync({ id: 'unrelated-runtime', agent: 'claude' })
        await runSql(h, 'UPDATE terminal_bindings SET session_id = ? WHERE agent_id = ?', ['unrelated-runtime', id])
      }
      if (state === 'different-workspace') {
        await h.service.upsertWorkspaceAsync({ id: 'different-workspace', title: 'different', paths: ['/tmp/foreign-fixture'] })
        await runSql(h, 'UPDATE terminal_bindings SET workspace_id = ? WHERE agent_id = ?', ['different-workspace', id])
      }
      if (state === 'foreign-occupant') await h.hookRegister('foreign-destination-session', OTHER_PANE)
      if (state === 'unknown-ancestry') (h.service as any).options.processLister = () => []
      const before = await h.service.getTerminalBinding(id, h.workspaceId)
      const proof = await mint(h, id, OTHER_PANE, runtimeId, state === 'outside-caller' ? IN_PANE_PID[PANE] : IN_PANE_PID[OTHER_PANE])
      assert.equal(proof.ok, false, state)
      assert.deepEqual(await h.service.getTerminalBinding(id, h.workspaceId), before, 'refusal preserves historical binding')
    })
  })
}

test('locked adoption rechecks NULL-session binding lifetime evidence after mint', async () => {
  await withHarness(async (h) => {
    const { id, runtimeId } = await legacy(h)
    const proof = await mint(h, id, OTHER_PANE, runtimeId)
    assert.ok(proof.ok)
    await runSql(h, 'UPDATE sessions SET host_machine_id = ? WHERE id = ?', [FOREIGN_MACHINE, runtimeId])
    assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId: id, proof: proof.proof }), { ok: false, code: 'identity_proof_invalid' })
    assert.equal((await h.service.getTerminalBinding(id, h.workspaceId))?.sessionId, undefined)
    assert.equal((await h.service.getAgentInstanceByIdAsync(id))?.status, 'expired')
    await runSql(h, 'UPDATE sessions SET host_machine_id = ? WHERE id = ?', [LOCAL_MACHINE, runtimeId])
  })
})
