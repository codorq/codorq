import test from 'node:test'
import assert from 'node:assert/strict'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'
import { BOUND_SESSION_PROCESS_DEAD_EXIT_REASON } from '../src/core/agent-liveness-reaper.js'
import {
  countAgents,
  PANE,
  LOCAL_MACHINE,
  FOREIGN_MACHINE,
  OTHER_PANE,
  IN_PANE_PID,
  paneRunner,
  openTransport,
  callTool,
  registeredAgentId,
  withHarness,
  mint,
  setAgentStatus,
  removeIdentityBinding,
  removeRuntimeSession,
  setBindingStatus,
  makeBindingLegacyOnly,
  recordPreBootProcess,
  runSql,
  sharedSocketRunner,
  seedForeignWorkspaceReservation,
  reapBoundDeadSession
} from './support/identity-adopt-harness.js'

// Keep each identity fixture group under the unchanged 60s file deadline.
// Both SQLite and Postgres cases retain their original assertions and cleanup.

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`expired Codex identity recreates its missing same-pane session without a duplicate (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      h.setProcessFamily('codex')
      const runtimeSessionId = 'codex-resume-session'
      const agent = await h.service.registerAgentInstance({
        workspaceId: h.workspaceId,
        family: 'codex',
        roles: ['lead', 'dev'],
        sessionId: runtimeSessionId
      })
      await h.service.startRuntimeSessionAsync({
        workspaceId: h.workspaceId,
        agentId: agent.id,
        sessionId: runtimeSessionId,
        primaryPaneId: PANE,
        tmuxSessionName: 'tns-adopt',
        primaryWindowIndex: 1
      })
      await setAgentStatus(h, agent.id, 'expired')
      await removeRuntimeSession(h, runtimeSessionId)

      // This is the production deadlock: ordinary attach refuses the lapsed identity, and the
      // sessions row it previously required for proof minting no longer exists.
      const transport = await openTransport(h.base)
      const refused = await callTool(h.base, transport, 'session_start', {
        workspaceId: h.workspaceId,
        agentId: agent.id,
        sessionId: runtimeSessionId,
        primaryPaneId: PANE
      })
      assert.equal(refused.error, 'agent_attach_refused', JSON.stringify(refused))
      assert.equal(await h.service.getRuntimeSessionByIdAsync(runtimeSessionId), null)

      // Neither another session nor another pane/process can turn the repair into a takeover.
      const mismatch = await mint(h, agent.id, PANE, 'different-codex-session')
      assert.equal(mismatch.ok, false)
      assert.equal(mismatch.reason, 'hook_session_mismatch')
      assert.equal((mismatch as any).recovery.action, 'request_operator_takeover')
      assert.match((mismatch as any).recovery.requestCommand, /session-takeover-request.*different-codex-session/)
      assert.equal((mismatch as any).recovery.approvalPath, 'Cockpit')
      assert.match((mismatch as any).recovery.takeoverCommand, /session-takeover.*--approval-id APPROVAL_ID/)
      assert.deepEqual(await mint(h, agent.id, OTHER_PANE, runtimeSessionId), {
        ok: false,
        reason: 'previous_pane_still_live'
      })
      assert.deepEqual(await mint(h, agent.id, PANE, runtimeSessionId, IN_PANE_PID[OTHER_PANE]), {
        ok: false,
        reason: 'caller_not_in_pane'
      })

      const minted = await mint(h, agent.id, PANE, runtimeSessionId)
      assert.equal(minted.ok, true, JSON.stringify(minted))
      const adopted = await callTool(h.base, transport, 'identity_adopt', {
        workspaceId: h.workspaceId,
        agentId: agent.id,
        proof: (minted as { ok: true; proof: string }).proof
      })
      assert.deepEqual(adopted, {
        ok: true,
        agentId: agent.id,
        workspaceId: h.workspaceId,
        sessionId: runtimeSessionId
      })
      assert.equal((await h.service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')
      assert.equal((await h.service.getRuntimeSessionByIdAsync(runtimeSessionId))?.primaryPaneId, PANE)
      assert.equal((await h.service.getTerminalBinding(agent.id, h.workspaceId))?.sessionId, runtimeSessionId)

      const myWork = await callTool(h.base, transport, 'workspace_my_work', {
        workspaceId: h.workspaceId,
        agentId: agent.id,
        cursor: 'full'
      })
      assert.equal(myWork.data?.ok, true, JSON.stringify(myWork))
      const claimed = await h.service.setWorkspaceLeadAsync({
        workspaceId: h.workspaceId,
        agentId: agent.id,
        actorAgentId: agent.id,
        trigger: 'manual',
        leadState: 'locked'
      })
      assert.equal(claimed.leadAgentId, agent.id)
      assert.equal((await h.service.getWorkspaceByIdAsync(h.workspaceId))?.leadAgentId, agent.id)

      const roster = await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })
      assert.equal(roster.filter((candidate) => candidate.family === 'codex').length, 1)
      assert.equal(roster.find((candidate) => candidate.id === agent.id)?.id, agent.id)
    }, { dbEngine })
  })

  test(`proof recovery never displaces a different live destination occupant (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const recoveringId = await h.hookRegister('recovering-hook-session', PANE)
      const occupantId = await h.hookRegister('occupant-hook-session', OTHER_PANE)
      ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
      assert.deepEqual(await mint(h, recoveringId, OTHER_PANE, 'recovering-hook-session'), {
        ok: false,
        reason: 'current_pane_occupied'
      })
      assert.equal((await h.service.getRuntimeSessionByIdAsync('occupant-hook-session'))?.agentId, occupantId)
      assert.equal((await h.service.getTerminalBinding(occupantId, h.workspaceId))?.tmuxPaneId, OTHER_PANE)
    }, { dbEngine })
  })

  test(`expired identity with a missing session refuses replacement while its bound old pane is live (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'missing-session-live-binding'
      const agentId = await h.hookRegister(sessionId, PANE)
      await setAgentStatus(h, agentId, 'expired')
      await removeRuntimeSession(h, sessionId)

      assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'restored-new-hook-session'), {
        ok: false,
        reason: 'previous_pane_still_live'
      })
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.tmuxPaneId, PANE)
    }, { dbEngine })
  })

  test(`expired identity with a missing session fails closed on live legacy binding coordinates (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'missing-session-legacy-binding'
      const agentId = await h.hookRegister(sessionId, PANE)
      await setAgentStatus(h, agentId, 'expired')
      await makeBindingLegacyOnly(h, agentId)
      await removeRuntimeSession(h, sessionId)

      assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'restored-new-hook-session'), {
        ok: false,
        reason: 'previous_pane_still_live'
      })
    }, { dbEngine })
  })

  test(`expired identity without continuity returns one exact replacement path (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const agent = await h.service.registerAgentInstance({
        workspaceId: h.workspaceId,
        family: 'claude',
        roles: ['lead', 'dev'],
        sessionId: 'unrecoverable-hook-session'
      })
      await h.service.startRuntimeSessionAsync({
        workspaceId: h.workspaceId,
        agentId: agent.id,
        sessionId: 'unrecoverable-hook-session',
        primaryPaneId: PANE,
        tmuxSessionName: 'tns-adopt',
        primaryWindowIndex: 1
      })
      await setAgentStatus(h, agent.id, 'expired')
      await removeIdentityBinding(h, agent.id)
      await removeRuntimeSession(h, 'unrecoverable-hook-session')
      ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
      const result = await mint(h, agent.id, OTHER_PANE, 'restored-new-hook-session')
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'identity_continuity_unrecoverable')
      assert.deepEqual((result as any).recovery, {
        action: 'register_replacement_identity',
        registerExactlyOnce: true,
        replacementForAgentId: agent.id,
        claimLeadIfMissing: false,
        preserveAssignedTasks: true,
        message: (result as any).recovery.message
      })
      assert.match((result as any).recovery.message, /Register exactly one fresh identity/)
      assert.match((result as any).recovery.message, /reassign .*durable in-progress\/assigned tasks/)
      assert.match((result as any).recovery.message, /vacant lead does not authorize/)
    }, { dbEngine })
  })

  // Task c757598b: the expired identity still holds the resumed conversation's session id, so the
  // replacement cannot register from that conversation; it registers from a fresh one in the pane.
  test(`unrecoverable identity is replaced from a fresh conversation, never from the resumed one (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const resumed = 'replaced-resumed-conversation'
      const oldId = await h.hookRegister(resumed, PANE)
      await setAgentStatus(h, oldId, 'expired')
      await removeIdentityBinding(h, oldId)
      await removeRuntimeSession(h, resumed)
      const minted = await mint(h, oldId, PANE, resumed)
      assert.equal(minted.ok, false)
      assert.equal((minted as any).reason, 'identity_continuity_unrecoverable')
      assert.match((minted as any).recovery.message, /start a fresh conversation in this pane[\s\S]*SessionStart hook registers the replacement[\s\S]*identityProof on workspace_my_work or identity_adopt, and never call agent_register manually/)
      const agentsBefore = await countAgents(h)

      const sameConversation = await callTool(h.base, await openTransport(h.base), 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: resumed, primaryPaneId: PANE
      })
      assert.equal(sameConversation.error, 'agent_attach_refused', JSON.stringify(sameConversation))
      assert.equal(sameConversation.agentId, oldId)
      assert.match(sameConversation.message, /replacement comes from a fresh conversation in the pane, never from the resumed one[\s\S]*identityProof on workspace_my_work or identity_adopt instead of calling agent_register/)
      assert.equal(await countAgents(h), agentsBefore, 'the resumed conversation registers nothing')

      const fresh = await callTool(h.base, await openTransport(h.base), 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'replaced-fresh-conversation', primaryPaneId: PANE
      })
      const newId = registeredAgentId(fresh)
      assert.notEqual(newId, oldId)
      assert.equal(await countAgents(h), agentsBefore + 1, 'exactly one replacement')
      assert.equal((await h.service.getTerminalBinding(newId, h.workspaceId))?.tmuxPaneId, PANE)
      assert.equal(await h.service.getTerminalBinding(oldId, h.workspaceId), null)
      assert.equal((await h.service.getAgentInstanceByIdAsync(oldId))?.status, 'expired', 'the old identity is not reclaimed')
    }, { dbEngine })
  })

  // Task cf54f6a0: the bound-session-process-dead reaper expires the agent, detaches its session
  // row and leaves the binding transport_dead. After a host reboot the new tmux server reuses the
  // old pane id, so the resumed conversation was refused previous_pane_still_live while a
  // same-session takeover displaces nothing.
  test(`reaped identity resumes onto a new pane after reboot despite a reused source pane id (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'reaped-reboot-resume'
      const agentId = await h.hookRegister(sessionId, PANE, ['dev', 'reviewer'])
      const bootTime = Date.now() - 60_000
      await recordPreBootProcess(h, agentId, sessionId, bootTime)
      await reapBoundDeadSession(h, agentId, sessionId, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
      ;(h.service as any).options.hostBootTimeReader = () => bootTime
      ;(h.service as any).options.tmuxRunner = paneRunner([PANE, OTHER_PANE])
      const before = await h.service.getTerminalBinding(agentId, h.workspaceId)

      assert.equal((await mint(h, agentId, OTHER_PANE, 'another-conversation')).ok, false)
      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(proof.ok, JSON.stringify(proof))
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before, 'mint is non-mutating')
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }),
        { ok: true, runtimeSessionId: sessionId })
      const session = await h.service.getRuntimeSessionByIdAsync(sessionId)
      assert.equal(session?.agentId, agentId)
      assert.equal(session?.primaryPaneId, OTHER_PANE)
      const binding = await h.service.getTerminalBinding(agentId, h.workspaceId)
      assert.equal(binding?.status, 'live')
      assert.equal(binding?.tmuxPaneId, OTHER_PANE)
      const agent = await h.service.getAgentInstanceByIdAsync(agentId)
      assert.equal(agent?.status, 'active')
      assert.deepEqual(agent?.roles, ['dev', 'reviewer'])
      assert.equal((await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })).length, 1)
      assert.equal((await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof })).ok, false)
    }, { dbEngine })
  })

  test(`reaped identity resumes in its own pane without lifetime evidence (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'reaped-same-pane-resume'
      const agentId = await h.hookRegister(sessionId, PANE)
      await reapBoundDeadSession(h, agentId, sessionId, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
      ;(h.service as any).options.hostBootTimeReader = () => null
      const proof = await mint(h, agentId, PANE, sessionId)
      assert.ok(proof.ok, JSON.stringify(proof))
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }),
        { ok: true, runtimeSessionId: sessionId })
      assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.agentId, agentId)
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.status, 'live')
      assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'active')
    }, { dbEngine })
  })

  // Task 5ecd903c: a brand-new session id has no conversation identity, so the pane-ownership
  // conflict check used to pass it, and a lapsed owner whose session row is detached or dead-pid
  // fell through to a fresh registration. The pane decides: while its owner is still recoverable
  // from inside the pane, a fresh conversation gets pane_identity_conflict, not a sibling identity.
  test(`a fresh conversation cannot register over a pane whose owner is still recoverable (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'recoverable-owner-session'
      const ownerId = await h.hookRegister(sessionId, PANE)
      await reapBoundDeadSession(h, ownerId, sessionId, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
      ;(h.service as any).options.hostBootTimeReader = () => null
      assert.equal((await mint(h, ownerId, PANE, sessionId)).ok, true, 'precondition: the owner is recoverable in its pane')
      const agentsBefore = await countAgents(h)
      const bindingBefore = await h.service.getTerminalBinding(ownerId, h.workspaceId)

      const fresh = await callTool(h.base, await openTransport(h.base), 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'fresh-conversation-in-owned-pane', primaryPaneId: PANE
      })
      assert.equal(fresh.error, 'pane_identity_conflict', JSON.stringify(fresh))
      assert.equal(fresh.paneOwnerAgentId, ownerId)
      assert.equal(fresh.authoritativeAgentId, ownerId)
      assert.equal(fresh.conversationAgentId, null, 'a new session holds no identity yet')
      assert.match(fresh.message, new RegExp(`identity-proof-mint --workspace ${h.workspaceId} --agent-id ${ownerId} --tmux-pane ${PANE} --session ${sessionId}`))
      assert.equal(await countAgents(h), agentsBefore, 'nothing was created')
      assert.deepEqual(await h.service.getTerminalBinding(ownerId, h.workspaceId), bindingBefore, 'nothing was changed')

      // The agent-register CLI and the SessionStart presence hook reach the service directly.
      await assert.rejects(
        h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'fresh-conversation-in-owned-pane', primaryPaneId: PANE }),
        /pane_identity_conflict/
      )
      assert.equal(await countAgents(h), agentsBefore)

      const proof = await mint(h, ownerId, PANE, sessionId)
      assert.ok(proof.ok, JSON.stringify(proof))
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId: ownerId, proof: proof.proof }),
        { ok: true, runtimeSessionId: sessionId })
      assert.equal(await countAgents(h), agentsBefore, 'recovery reuses the owner identity')
    }, { dbEngine })
  })

  test(`a fresh conversation registers exactly one replacement once the pane owner is unrecoverable (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'unrecoverable-owner-session'
      const oldId = await h.hookRegister(sessionId, PANE)
      await setAgentStatus(h, oldId, 'expired')
      await setBindingStatus(h, oldId, 'replaced')
      await removeRuntimeSession(h, sessionId)
      const verdict = await mint(h, oldId, PANE, sessionId)
      assert.equal(verdict.ok, false)
      assert.equal((verdict as any).reason, 'identity_continuity_unrecoverable', JSON.stringify(verdict))
      const agentsBefore = await countAgents(h)

      const fresh = await callTool(h.base, await openTransport(h.base), 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'fresh-conversation-after-replacement', primaryPaneId: PANE
      })
      const newId = registeredAgentId(fresh)
      assert.notEqual(newId, oldId)
      assert.equal(await countAgents(h), agentsBefore + 1, 'exactly one replacement')
      assert.equal((await h.service.getTerminalBinding(newId, h.workspaceId))?.tmuxPaneId, PANE)
      assert.equal((await h.service.getAgentInstanceByIdAsync(oldId))?.status, 'expired', 'the old identity is not reclaimed')
    }, { dbEngine })
  })

  // Review finding 2f29c5cd: only a proven dead end (identity_continuity_unrecoverable) frees the
  // pane. A refusal that merely could not verify the owner, such as a failed tmux inspection or a
  // session that is neither live nor recoverable, keeps the pane held.
  test(`a failed tmux inspection keeps a recoverable owner's pane held instead of freeing it (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'unverifiable-owner-session'
      const ownerId = await h.hookRegister(sessionId, PANE)
      await reapBoundDeadSession(h, ownerId, sessionId, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
      ;(h.service as any).options.hostBootTimeReader = () => null
      assert.equal((await mint(h, ownerId, PANE, sessionId)).ok, true, 'precondition: recoverable while tmux answers')
      const agentsBefore = await countAgents(h)
      const healthy = paneRunner([PANE, OTHER_PANE])
      ;(h.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) =>
        args[0] === 'list-panes' && args.includes(IDENTITY_PANE_FORMAT)
          ? { status: 1, stdout: '', stderr: 'no server running' }
          : healthy(args)
      const refusedMint = await mint(h, ownerId, PANE, sessionId)
      assert.equal(refusedMint.ok, false, 'precondition: the inspection failure refuses mint')
      assert.equal((refusedMint as any).reason, 'previous_pane_unverifiable', JSON.stringify(refusedMint))

      const fresh = await callTool(h.base, await openTransport(h.base), 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'fresh-conversation-during-tmux-outage', primaryPaneId: PANE
      })
      assert.equal(fresh.error, 'pane_identity_conflict', JSON.stringify(fresh))
      assert.equal(fresh.authoritativeAgentId, ownerId)
      assert.match(fresh.message, /could not be verified \(previous_pane_unverifiable\)/)
      assert.equal(await countAgents(h), agentsBefore, 'an unproven state never frees the pane')
      ;(h.service as any).options.tmuxRunner = healthy
    }, { dbEngine })
  })

  test(`an owner that is neither live nor recoverable still holds its pane against a fresh conversation (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'closed-session-owner'
      const ownerId = await h.hookRegister(sessionId, PANE)
      await runSql(h, "UPDATE sessions SET status = 'closed' WHERE id = ?", [sessionId])
      const verdict = await mint(h, ownerId, PANE, sessionId)
      assert.equal(verdict.ok, false)
      assert.equal((verdict as any).reason, 'agent_session_not_live', JSON.stringify(verdict))
      const agentsBefore = await countAgents(h)

      const fresh = await callTool(h.base, await openTransport(h.base), 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'fresh-conversation-over-closed-session', primaryPaneId: PANE
      })
      assert.equal(fresh.error, 'pane_identity_conflict', JSON.stringify(fresh))
      assert.equal(fresh.authoritativeAgentId, ownerId)
      assert.match(fresh.message, /could not be verified \(agent_session_not_live\)/)
      assert.equal(await countAgents(h), agentsBefore, 'nothing was created')
    }, { dbEngine })
  })

  // Task 53780737, migration shape on a proven-same machine: macOS renamed the host across the
  // reboot, the old pane id is reused, and the destination still carries another workspace's
  // reservation from the previous tmux server lifetime that this machine recorded.
  test(`reaped identity on the same machine resumes after a host rename and pane id reuse (${dbEngine})`, async () => {
    for (const reservation of ['previous-server', 'current-server'] as const) await withHarness(async (h) => {
      const sessionId = `reaped-renamed-host-${reservation}`
      const agentId = await h.hookRegister(sessionId, PANE)
      const bootTime = Date.now() - 60_000
      await recordPreBootProcess(h, agentId, sessionId, bootTime)
      await runSql(h, "UPDATE sessions SET host_id = 'fixture-laptop-host3.local' WHERE id = ?", [sessionId])
      await reapBoundDeadSession(h, agentId, sessionId, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
      const serverStart = Math.floor((Date.now() - 30_000) / 1000) * 1000
      await seedForeignWorkspaceReservation(h, LOCAL_MACHINE, serverStart + (reservation === 'previous-server' ? -60_000 : 5_000))
      ;(h.service as any).options.hostBootTimeReader = () => bootTime
      ;(h.service as any).options.tmuxRunner = sharedSocketRunner(serverStart)

      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      if (reservation === 'current-server') {
        assert.deepEqual(proof, { ok: false, reason: 'current_pane_occupied' }, 'a reservation from this server lifetime still blocks')
        return
      }
      assert.ok(proof.ok, JSON.stringify(proof))
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }),
        { ok: true, runtimeSessionId: sessionId })
      assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.primaryPaneId, OTHER_PANE)
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.tmuxPaneId, OTHER_PANE)
      assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'active')
      assert.equal((await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })).length, 1)
    }, { dbEngine })
  })

  // Finding a37b39a9/ab59fbf1: a reaper verdict, hostname, local pid or shared socket path never
  // proves another machine's process or reservation dead.
  test(`reaped identity recovery refuses an unproven or foreign origin (${dbEngine})`, async () => {
    const cases = ['foreign-live-owner', 'legacy-renamed-host', 'foreign-previous-server-reservation',
      'foreign-current-server-reservation'] as const
    for (const state of cases) {
      await withHarness(async (h) => {
        const sessionId = `reaped-origin-${state}`
        const agentId = await h.hookRegister(sessionId, PANE)
        const bootTime = Date.now() - 60_000
        const serverStart = Math.floor((Date.now() - 30_000) / 1000) * 1000
        if (state === 'foreign-live-owner') {
          // Started 5 s ago on another machine, where it is still running; no boot evidence.
          await runSql(h, "UPDATE sessions SET host_id = 'other-machine', host_machine_id = ?, process_start_time = ? WHERE id = ?",
            [FOREIGN_MACHINE, new Date(Date.now() - 5_000).toISOString(), sessionId])
        } else if (state === 'legacy-renamed-host') {
          // A session written before machine identities existed, under a previous hostname.
          await recordPreBootProcess(h, agentId, sessionId, bootTime)
          await runSql(h, "UPDATE sessions SET host_id = 'fixture-laptop-host3.local', host_machine_id = NULL WHERE id = ?", [sessionId])
        } else {
          await recordPreBootProcess(h, agentId, sessionId, bootTime)
          await seedForeignWorkspaceReservation(h, FOREIGN_MACHINE,
            serverStart + (state === 'foreign-previous-server-reservation' ? -60_000 : 5_000))
        }
        await reapBoundDeadSession(h, agentId, sessionId, BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
        ;(h.service as any).options.hostBootTimeReader = () => state === 'foreign-live-owner' ? null : bootTime
        ;(h.service as any).options.tmuxRunner = sharedSocketRunner(serverStart)
        const before = await h.service.getTerminalBinding(agentId, h.workspaceId)
        const result = await mint(h, agentId, OTHER_PANE, sessionId)
        assert.equal(result.ok, false, `${state}: ${JSON.stringify(result)}`)
        if (state.endsWith('reservation')) assert.equal(result.reason, 'current_pane_occupied', state)
        assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before, state)
        assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'expired', state)
        assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.agentId ?? null, null, state)
      }, { dbEngine })
    }
  })

  // Boot evidence is withheld so each refusal tests the reaped-process proof and its guards alone.
  test(`reaped identity recovery fails closed outside the exact reaped shape (${dbEngine})`, async () => {
    for (const state of ['ttl-expired', 'heartbeat-after-reap', 'occupied-destination', 'other-workspace-owner'] as const) {
      await withHarness(async (h) => {
        const sessionId = `reaped-fail-closed-${state}`
        const agentId = await h.hookRegister(sessionId, PANE)
        await reapBoundDeadSession(h, agentId, sessionId,
          state === 'ttl-expired' ? 'heartbeat-ttl-expired' : BOUND_SESSION_PROCESS_DEAD_EXIT_REASON)
        ;(h.service as any).options.hostBootTimeReader = () => null
        if (state === 'heartbeat-after-reap') {
          await runSql(h, 'UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?', [new Date(Date.now() + 5_000).toISOString(), agentId])
        }
        if (state === 'occupied-destination') await h.hookRegister('destination-occupant-session', OTHER_PANE)
        if (state === 'other-workspace-owner') {
          await h.service.upsertWorkspaceAsync({ id: 'other-workspace', title: 'other', paths: ['/tmp/other'] })
          h.setProcessFamily('codex')
          const other = await h.service.registerAgentInstance({ workspaceId: 'other-workspace', family: 'codex', roles: ['dev'], sessionId: 'other-owner-session' })
          await h.service.startRuntimeSessionAsync({ workspaceId: 'other-workspace', agentId: other.id, sessionId: 'other-owner-session', primaryPaneId: OTHER_PANE })
        }
        const before = await h.service.getTerminalBinding(agentId, h.workspaceId)
        const result = await mint(h, agentId, OTHER_PANE, sessionId)
        assert.equal(result.ok, false, `${state}: ${JSON.stringify(result)}`)
        assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before, state)
        assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'expired', state)
        assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.agentId ?? null, null, state)
      }, { dbEngine })
    }
  })
}

