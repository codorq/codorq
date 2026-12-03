import { identityProcesses } from './support/identity-process-fixture.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { transportFingerprint } from '../src/mcp/transport-diagnostics.js'
import { join } from 'node:path'
import * as contextLifecycle from '../src/core/context-lifecycle.js'
import {
  countAgents,
  PANE,
  OTHER_PANE,
  PANE_ROOT_PID,
  IN_PANE_PID,
  paneRunner,
  mcpCall,
  toolPayload,
  openTransport,
  callTool,
  registeredAgentId,
  withHarness,
  structuredCheckpoint,
  seedVictim,
  mint,
  expireAgent,
  type Harness
} from './support/identity-adopt-harness.js'

test('an unbound transport naming another agent in actorAgentId cannot overwrite its checkpoint', async () => {
  await withHarness(async (h) => {
    const victimId = await seedVictim(h)
    const transport = await openTransport(h.base)
    const payload = await callTool(h.base, transport, 'capture_checkpoint', {
      ...structuredCheckpoint(h.workspaceId, 'attacker-task'),
      actorAgentId: victimId
    })
    assert.equal(payload.ok, true)
    assert.equal(payload.perAgentCheckpoint, 'skipped_unverified_transport', JSON.stringify(payload))
    assert.match(payload.hint, /identity_adopt/)
    assert.equal(payload.receipt.digestWritten, true)
    const checkpoint = await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victimId })
    assert.equal(checkpoint?.activeTaskId, 'victim-task')
  })
})

test('a transport bound to one agent cannot write another agent checkpoint through actorAgentId', async () => {
  await withHarness(async (h) => {
    const victimId = await seedVictim(h)
    const ownId = await h.hookRegister('own-hook-session', PANE)
    const minted = await mint(h, ownId, PANE, 'own-hook-session')
    assert.equal(minted.ok, true)
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId: ownId, proof: (minted as any).proof })
    assert.equal(adopted.ok, true)
    const payload = await callTool(h.base, transport, 'capture_checkpoint', {
      ...structuredCheckpoint(h.workspaceId, 'attacker-task'),
      actorAgentId: victimId
    })
    assert.equal(payload.perAgentCheckpoint, 'skipped_unverified_transport')
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victimId }))?.activeTaskId, 'victim-task')
  })
})

test('mint refuses without a live pane binding for that agent, for another pane, or another hook session', async () => {
  await withHarness(async (h) => {
    const bindingless = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'no-binding-session' })
    await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: bindingless.id, sessionId: 'no-binding-session' })
    assert.deepEqual(await mint(h, bindingless.id, PANE, 'no-binding-session'), { ok: false, reason: 'terminal_binding_not_live' })

    const agentId = await h.hookRegister('mint-hook-session', PANE)
    assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'mint-hook-session'), { ok: false, reason: 'previous_pane_still_live' })
    assert.deepEqual(await mint(h, agentId, PANE, 'someone-else-session'), { ok: false, reason: 'hook_session_mismatch' })
    assert.deepEqual(await mint(h, 'claude-nobody', PANE, 'mint-hook-session'), { ok: false, reason: 'agent_session_not_live' })
    assert.equal((await mint(h, agentId, PANE, 'mint-hook-session')).ok, true)
  })
})

test('a stranded hostless reclaim recovers only through its live process-backed binding', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'stranded-original-session'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    const adapter = h.service.getAdapter()
    assert.equal(adapter.engine, 'sqlite')
    const db = adapter.requireSqlite()
    const bindingBefore = await h.service.getTerminalBinding(agentId, h.workspaceId)
    const original = db.prepare('SELECT * FROM sessions WHERE id = ?').get(originalSessionId) as Record<string, unknown>
    assert.ok(original.host_id)
    assert.ok(original.host_machine_id)
    assert.ok(original.pid)
    assert.ok(original.process_start_time)

    const hostlessSessionId = 'stranded-hostless-session'
    const hostless: Record<string, unknown> = {
      ...original,
      id: hostlessSessionId,
      host_id: null,
      host_machine_id: null,
      pid: null,
      process_start_time: null
    }
    const columns = Object.keys(hostless)
    db.prepare(`INSERT INTO sessions (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...columns.map((column) => hostless[column]))
    db.prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run(hostlessSessionId, agentId)

    assert.equal(await h.service.getRuntimeSessionByIdAsync(hostlessSessionId), null)
    assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.sessionId, bindingBefore?.sessionId)
    assert.deepEqual(await mint(h, agentId, PANE, originalSessionId, IN_PANE_PID[OTHER_PANE]), {
      ok: false,
      reason: 'caller_not_in_pane'
    })

    const minted = await mint(h, agentId, PANE, originalSessionId)
    assert.equal(minted.ok, true, JSON.stringify(minted))
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', {
      workspaceId: h.workspaceId,
      agentId,
      proof: (minted as { proof: string }).proof
    })
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    const myWork = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId })
    assert.equal(myWork.data?.ok, true, JSON.stringify(myWork))
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, originalSessionId)
    assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.sessionId, originalSessionId)
  })
})

test('stranded reclaim recovery rejects foreign process provenance and replaced bindings', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'stranded-invalid-session'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    const adapter = h.service.getAdapter()
    assert.equal(adapter.engine, 'sqlite')
    const db = adapter.requireSqlite()
    const original = db.prepare('SELECT * FROM sessions WHERE id = ?').get(originalSessionId) as Record<string, unknown>
    const hostlessSessionId = 'stranded-invalid-hostless'
    const hostless: Record<string, unknown> = {
      ...original,
      id: hostlessSessionId,
      host_id: null,
      host_machine_id: null,
      pid: null,
      process_start_time: null
    }
    const columns = Object.keys(hostless)
    db.prepare(`INSERT INTO sessions (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...columns.map((column) => hostless[column]))
    db.prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run(hostlessSessionId, agentId)

    db.prepare('UPDATE sessions SET host_machine_id = ? WHERE id = ?').run('foreign-machine', originalSessionId)
    assert.deepEqual(await mint(h, agentId, PANE, originalSessionId), {
      ok: false,
      reason: 'agent_session_not_live'
    })
    db.prepare('UPDATE sessions SET host_machine_id = ? WHERE id = ?').run(original.host_machine_id, originalSessionId)
    db.prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE agent_id = ?").run(agentId)
    assert.notEqual((await mint(h, agentId, PANE, originalSessionId)).ok, true)
  })
})

async function setSessionPid(h: Harness, sessionId: string, pid: number): Promise<void> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(pid, sessionId)
  } else {
    await adapter.requirePostgres().query('UPDATE sessions SET pid = $1 WHERE id = $2', [pid, sessionId])
  }
}

test('a new conversation inside the same agent process in its own pane re-binds the same identity', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('ag-first-conversation', PANE)
    await setSessionPid(h, 'ag-first-conversation', identityProcesses.ids.helper)
    const agentsBefore = await countAgents(h)

    const minted = await mint(h, agentId, PANE, 'ag-second-conversation', identityProcesses.ids.caller)
    assert.equal(minted.ok, true, JSON.stringify(minted))
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (minted as any).proof })
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    assert.equal(adopted.sessionId, 'ag-first-conversation')
    assert.equal(await countAgents(h), agentsBefore, 'no sibling identity')
  })
})

test('a new hook session is not continuity unless the caller descends from the recorded session process in the bound pane', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('ag-first-conversation', PANE)
    await setSessionPid(h, 'ag-first-conversation', identityProcesses.ids.helper)
    // Another process in the same pane that the agent did not start.
    assert.deepEqual(await mint(h, agentId, PANE, 'ag-second-conversation', identityProcesses.ids.inPane), { ok: false, reason: 'hook_session_mismatch' })
    // A genuinely different pane still needs the operator takeover.
    assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'ag-second-conversation', IN_PANE_PID[OTHER_PANE]), { ok: false, reason: 'hook_session_mismatch' })
    // The pane's root shell is an ancestor of everything in the pane, so it proves nothing.
    await setSessionPid(h, 'ag-first-conversation', PANE_ROOT_PID[PANE])
    assert.deepEqual(await mint(h, agentId, PANE, 'ag-second-conversation', identityProcesses.ids.caller), { ok: false, reason: 'hook_session_mismatch' })
  })
})

test('mint refuses a pane that is gone from live tmux', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('gone-hook-session', PANE)
    ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
    assert.deepEqual(await mint(h, agentId, PANE, 'gone-hook-session'), { ok: false, reason: 'pane_not_live' })
  })
})

test('identity_adopt binds the transport and capture_checkpoint then writes the own checkpoint', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('adopt-hook-session', PANE)
    const minted = await mint(h, agentId, PANE, 'adopt-hook-session')
    assert.ok(minted.ok)
    assert.match(minted.proof, /^[A-Za-z0-9_-]{43}$/)
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: minted.proof })
    assert.equal(adopted.ok, true)
    assert.equal(adopted.sessionId, 'adopt-hook-session')

    const withActor = await callTool(h.base, transport, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'own-task'), actorAgentId: agentId })
    assert.equal(withActor.perAgentCheckpoint, 'written', JSON.stringify(withActor))
    const withoutActor = await callTool(h.base, transport, 'capture_checkpoint', structuredCheckpoint(h.workspaceId, 'own-task-2'))
    assert.equal(withoutActor.perAgentCheckpoint, 'written')
    assert.equal(withoutActor.actorAgentId, agentId)
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId }))?.activeTaskId, 'own-task-2')
  })
})

test('fresh Claude hook proof atomically binds workspace_my_work and permits the next role update', async () => {
  await withHarness(async (h) => {
    const hookSessionId = 'claude-fresh-hook-session'
    const agentId = await h.hookRegister(hookSessionId, PANE)
    const minted = await mint(h, agentId, PANE, hookSessionId)
    assert.equal(minted.ok, true)
    const transport = await openTransport(h.base)

    const work = await callTool(h.base, transport, 'workspace_my_work', {
      workspaceId: h.workspaceId,
      agentId,
      identityProof: (minted as { proof: string }).proof,
      cursor: 'full'
    })
    assert.notEqual(work.ok, false, JSON.stringify(work))
    assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transport))?.sessionId, hookSessionId)

    const updated = await callTool(h.base, transport, 'agent_update', {
      agentId,
      roles: ['dev', 'qa']
    })
    assert.notEqual(updated.ok, false, JSON.stringify(updated))
    assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev', 'qa'])

    const removed = await callTool(h.base, transport, 'agent_update', {
      agentId,
      roles: ['dev']
    })
    assert.notEqual(removed.ok, false, JSON.stringify(removed))
    assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev'])
    assert.equal((await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })).filter((agent) => agent.family === 'claude').length, 1)
  })
})

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`fresh Claude reconnect without hook proof recovers through trusted in-pane mint (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const hookSessionId = `claude-transport-reconnect-${dbEngine}`
      const transportA = await openTransport(h.base)
      const registered = await callTool(h.base, transportA, 'agent_register', {
        workspaceId: h.workspaceId,
        family: 'claude',
        roles: ['dev'],
        sessionId: hookSessionId,
        primaryPaneId: PANE,
        tmuxSessionName: 'tns-adopt',
        primaryWindowIndex: 1
      })
      const agentId = registeredAgentId(registered)
      assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transportA))?.agentId, agentId)

      // The hook emitted no Identity Proof. A freshly initialized MCP client reconnects as B and
      // must mint a new proof inside the same pane; public continuity ids are insufficient.
      const transportB = await openTransport(h.base)
      const unboundWork = await callTool(h.base, transportB, 'workspace_my_work', { workspaceId: h.workspaceId, agentId })
      assert.equal(unboundWork.error, 'unbound_caller')
      assert.match(unboundWork.message, /identity-proof-mint.*identity_adopt/)
      assert.doesNotMatch(unboundWork.message, /start a new Claude session/)
      const initiallyUnboundUpdate = await mcpCall(h.base, transportB, 3, 'tools/call', {
        name: 'agent_update',
        arguments: { agentId, roles: ['dev', 'qa'] }
      })
      assert.match(initiallyUnboundUpdate.json.result.content[0].text, /agent_update refused \(unbound_caller\)/)
      const refused = await callTool(h.base, transportB, 'session_start', {
        workspaceId: h.workspaceId,
        agentId,
        sessionId: hookSessionId,
        primaryPaneId: PANE,
        tmuxSessionName: 'tns-adopt',
        primaryWindowIndex: 1
      })
      assert.equal(refused.error, 'agent_attach_refused')
      assert.equal(refused.reason, 'pane_origin_proof_required')
      assert.match(refused.message, /identity-proof-mint/)
      assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(transportB), null)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(hookSessionId), transportA)
      const minted = await mint(h, agentId, PANE, hookSessionId)
      assert.equal(minted.ok, true)
      const adopted = await callTool(h.base, transportB, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (minted as { proof: string }).proof })
      assert.equal(adopted.ok, true)
      const rebound = await callTool(h.base, transportB, 'session_start', { workspaceId: h.workspaceId, agentId, sessionId: hookSessionId, primaryPaneId: PANE })
      assert.notEqual(rebound.ok, false)
      assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transportB))?.agentId, agentId)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(hookSessionId), transportB)

      const updated = await callTool(h.base, transportB, 'agent_update', {
        agentId,
        roles: ['dev', 'qa']
      })
      assert.notEqual(updated.ok, false, JSON.stringify(updated))
      assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev', 'qa'])

      // Moving authority to B revokes A in memory as well as on the durable session row.
      const oldTransportUpdate = await mcpCall(h.base, transportA, 3, 'tools/call', {
        name: 'agent_update',
        arguments: { agentId, roles: ['dev'] }
      })
      assert.match(oldTransportUpdate.json.result.content[0].text, /agent_update refused \(unbound_caller\)/)
      assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev', 'qa'])
      const claudeAgents = (await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true }))
        .filter((agent) => agent.family === 'claude')
      assert.equal(claudeAgents.length, 1)
      assert.equal(claudeAgents[0].id, agentId)
      // The harness supplies an isolated INFO log directory. Correlate real HTTP
      // initialization, verified replacement and refusal, never a raw bearer handle.
      const logDir = h.logDir
      const events = readdirSync(logDir).filter((file) => file.endsWith('.jsonl'))
        .flatMap((file) => readFileSync(join(logDir, file), 'utf8').trim().split('\n'))
        .filter(Boolean).map((line) => JSON.parse(line))
      const a = transportFingerprint(transportA)
      const b = transportFingerprint(transportB)
      const relevant = events.filter((event) => [a, b].includes(event.data?.transportFingerprint))
      assert.ok(relevant.some((event) => event.event === 'transport-initialized' && event.data.transportFingerprint === b))
      assert.ok(relevant.some((event) => event.event === 'transport-check-in-refused' && event.data.transportFingerprint === b && event.data.reason === 'unbound_caller'))
      assert.ok(relevant.some((event) => event.event === 'transport-identity-bound' && event.data.transportFingerprint === b))
      assert.ok(relevant.some((event) => event.event === 'transport-identity-replaced' && event.data.transportFingerprint === a && event.data.replacementFingerprint === b))
      const serialized = JSON.stringify(relevant)
      assert.ok(!serialized.includes(transportA) && !serialized.includes(transportB))
    }, { dbEngine })
  })
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`unrelated HTTP transport cannot steal Claude identity with all public ids matching (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'victim-public-session'
      const transportA = await openTransport(h.base)
      const agentId = registeredAgentId(await callTool(h.base, transportA, 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId,
        primaryPaneId: PANE, tmuxSessionName: 'tns-adopt', primaryWindowIndex: 1
      }))
      const transportB = await openTransport(h.base)
      ;(h.service as any).options.processLister = () => []
      const before = await h.service.getRuntimeSessionByIdAsync(sessionId)
      const refused = await callTool(h.base, transportB, 'session_start', { workspaceId: h.workspaceId, agentId, sessionId, primaryPaneId: PANE })
      assert.equal(refused.error, 'agent_attach_refused')
      assert.equal(refused.reason, 'pane_origin_proof_required')
      assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(transportB), null)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(sessionId), transportA)
      assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.updatedAt, before?.updatedAt, 'refusal must not touch victim liveness')
      const denied = await mcpCall(h.base, transportB, 3, 'tools/call', { name: 'agent_update', arguments: { agentId, roles: ['qa'] } })
      assert.match(denied.json.result.content[0].text, /unbound_caller/)
      assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev'])
      const own = await callTool(h.base, transportA, 'agent_update', { agentId, roles: ['dev', 'backend_dev'] })
      assert.notEqual(own.ok, false, 'victim A retains authority')
      assert.equal((await h.service.listActiveAgentInstancesAsync(h.workspaceId)).length, 1)
    }, { dbEngine })
  })
}

test('proofless reconnect refuses unresolved, mismatched, or non-live pane continuity with proof and takeover guidance', async () => {
  await withHarness(async (h) => {
    const hookSessionId = 'claude-continuity-negative'
    const transportA = await openTransport(h.base)
    const agentId = registeredAgentId(await callTool(h.base, transportA, 'agent_register', {
      workspaceId: h.workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: hookSessionId,
      primaryPaneId: PANE,
      tmuxSessionName: 'tns-adopt',
      primaryWindowIndex: 1
    }))

    const cases = [
      { sessionId: hookSessionId, primaryPaneId: '${TMUX_PANE}', reason: 'unresolved_tmux_pane' },
      { sessionId: 'different-runtime-session', primaryPaneId: PANE, reason: 'runtime_session_mismatch' },
      { sessionId: hookSessionId, primaryPaneId: OTHER_PANE, reason: 'terminal_binding_mismatch' }
    ]
    for (const candidate of cases) {
      const transportB = await openTransport(h.base)
      const refused = await callTool(h.base, transportB, 'session_start', {
        workspaceId: h.workspaceId,
        agentId,
        sessionId: candidate.sessionId,
        primaryPaneId: candidate.primaryPaneId
      })
      assert.equal(refused.ok, false)
      assert.equal(refused.error, 'agent_attach_refused')
      assert.equal(refused.reason, candidate.reason)
      assert.match(refused.message, /identity_adopt/)
      assert.match(refused.message, /operator.*takeover/i)
      assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(transportB), null)
    }

    ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
    const missingPaneTransport = await openTransport(h.base)
    const missingPane = await callTool(h.base, missingPaneTransport, 'session_start', {
      workspaceId: h.workspaceId,
      agentId,
      sessionId: hookSessionId,
      primaryPaneId: PANE
    })
    assert.equal(missingPane.ok, false)
    assert.equal(missingPane.error, 'agent_attach_refused')
    assert.equal(missingPane.reason, 'pane_not_live')
    assert.match(missingPane.message, /identity-proof-mint/)
    assert.match(missingPane.message, /session-takeover-request/)

    assert.equal((await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true }))
      .filter((agent) => agent.family === 'claude').length, 1)
    assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transportA))?.agentId, agentId)
  })
})

test('same session and live pane do not auto-rebind without a verified prior MCP transport', async () => {
  await withHarness(async (h) => {
    const hookSessionId = 'claude-no-prior-transport'
    const agentId = await h.hookRegister(hookSessionId, PANE)
    const transport = await openTransport(h.base)
    const refused = await callTool(h.base, transport, 'session_start', {
      workspaceId: h.workspaceId,
      agentId,
      sessionId: hookSessionId,
      primaryPaneId: PANE
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error, 'agent_attach_refused')
    assert.equal(refused.reason, 'prior_transport_unverified')
    assert.match(refused.message, /identity_adopt/)
    assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(transport), null)
  })
})

test('workspace_my_work refuses a fresh Claude hook identity when the proof is missing', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('claude-no-proof-session', PANE)
    const transport = await openTransport(h.base)

    const refused = await callTool(h.base, transport, 'workspace_my_work', {
      workspaceId: h.workspaceId,
      agentId,
      cursor: 'full'
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error, 'unbound_caller')
    assert.match(refused.message, /identity-proof-mint.*identity_adopt/)
    assert.match(refused.message, /actual current pane and runtime session/)
    assert.match(refused.message, /mint refuses.*stop/)
    assert.doesNotMatch(refused.message, /start a new Claude session/i)

    const updateEnvelope = await mcpCall(h.base, transport, 3, 'tools/call', {
      name: 'agent_update',
      arguments: { agentId, roles: ['dev', 'qa'] }
    })
    assert.match(updateEnvelope.json.result.content[0].text, /unbound_caller/)
    assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, ['dev'])
  })
})

test('workspace_my_work proof cannot displace a genuinely different transport occupant', async () => {
  await withHarness(async (h) => {
    const targetSessionId = 'claude-target-hook-session'
    const targetAgentId = await h.hookRegister(targetSessionId, PANE)
    const minted = await mint(h, targetAgentId, PANE, targetSessionId)
    assert.equal(minted.ok, true)

    const occupiedTransport = await openTransport(h.base)
    const otherSessionId = 'claude-other-live-session'
    const otherAgentId = await h.hookRegister(otherSessionId, OTHER_PANE)
    const otherProof = await mint(h, otherAgentId, OTHER_PANE, otherSessionId)
    assert.equal(otherProof.ok, true)
    const otherAdopt = await callTool(h.base, occupiedTransport, 'identity_adopt', {
      workspaceId: h.workspaceId,
      agentId: otherAgentId,
      proof: (otherProof as { proof: string }).proof
    })
    assert.equal(otherAdopt.ok, true)

    const refused = await callTool(h.base, occupiedTransport, 'workspace_my_work', {
      workspaceId: h.workspaceId,
      agentId: targetAgentId,
      identityProof: (minted as { proof: string }).proof,
      cursor: 'full'
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error, 'identity_conflict')
    assert.equal(refused.occupiedBy, otherAgentId)

    // Refusal did not consume the target pane's proof; its own fresh transport can still bind.
    const targetTransport = await openTransport(h.base)
    const targetWork = await callTool(h.base, targetTransport, 'workspace_my_work', {
      workspaceId: h.workspaceId,
      agentId: targetAgentId,
      identityProof: (minted as { proof: string }).proof,
      cursor: 'full'
    })
    assert.notEqual(targetWork.ok, false, JSON.stringify(targetWork))
    assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(targetTransport))?.agentId, targetAgentId)
  })
})

test('workspace_my_work explains a same-agent transport bound to an older runtime session', async () => {
  await withHarness(async (h) => {
    const hookSessionId = 'claude-transport-session'
    const agentId = await h.hookRegister(hookSessionId, PANE)
    const minted = await mint(h, agentId, PANE, hookSessionId)
    assert.equal(minted.ok, true)
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', {
      workspaceId: h.workspaceId, agentId, proof: (minted as { proof: string }).proof
    })
    assert.equal(adopted.ok, true)

    // Reproduce the historical stranded row while keeping the transport's verified
    // runtime binding intact. This is test-only fixture mutation, never a recovery path.
    const adapter = h.service.getAdapter()
    assert.equal(adapter.engine, 'sqlite')
    adapter.requireSqlite().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('stranded-hook-session', agentId)

    const refused = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, cursor: 'full' })
    assert.equal(refused.ok, false)
    assert.equal(refused.error, 'identity_conflict')
    assert.equal(refused.occupiedBy, agentId)
    assert.match(refused.message, new RegExp(`runtime session ${hookSessionId}`))
    assert.match(refused.message, new RegExp(`--workspace ${h.workspaceId} --agent-id ${agentId}`))
    assert.match(refused.message, new RegExp(`--session ${hookSessionId}`))
    assert.match(refused.message, /identity_adopt/)
    assert.match(refused.message, /Nothing was changed/)
  })
})

test('SessionStart clear reclaim keeps the proven runtime session and check-in identity', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'claude-clear-before'
    const hookSessionId = 'claude-clear-after'
    const agentId = await h.hookRegister(originalSessionId, PANE)

    const reclaimed = await h.service.registerAgentInstance({
      workspaceId: h.workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: hookSessionId,
      primaryPaneId: PANE,
      tmuxSessionName: 'tns-adopt',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 0,
      metadata: { warmStartFrom: agentId, sessionStartSource: 'clear' }
    })
    assert.equal(reclaimed.id, agentId)
    assert.equal(reclaimed.sessionId, originalSessionId)

    await h.service.startRuntimeSessionAsync({
      workspaceId: h.workspaceId,
      agentId,
      sessionId: reclaimed.sessionId,
      nativeSessionId: hookSessionId,
      primaryPaneId: PANE,
      tmuxSessionName: 'tns-adopt',
      primaryWindowIndex: 1
    })

    const proof = await mint(h, agentId, PANE, hookSessionId)
    assert.equal(proof.ok, true, JSON.stringify(proof))
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', {
      workspaceId: h.workspaceId, agentId, proof: (proof as { proof: string }).proof
    })
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, cursor: 'full' })
    assert.equal(work.data?.ok, true, JSON.stringify(work))
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, originalSessionId)
  })
})

// Task 3e962010, the installed /clear recurrence diagnosed in 8d3d884b: the agent points at a
// host-less row while its unreplaced binding stays on the original process-backed session in the
// same pane. Fixture mutation only; the recovery under test never writes these rows itself.
function strandOnHostlessRow(h: Harness, agentId: string, originalSessionId: string, hostlessSessionId: string) {
  const adapter = h.service.getAdapter()
  assert.equal(adapter.engine, 'sqlite')
  const db = adapter.requireSqlite()
  const original = db.prepare('SELECT * FROM sessions WHERE id = ?').get(originalSessionId) as Record<string, unknown>
  const hostless: Record<string, unknown> = { ...original, id: hostlessSessionId, host_id: null, host_machine_id: null, pid: null, process_start_time: null }
  const columns = Object.keys(hostless)
  db.prepare(`INSERT INTO sessions (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
    .run(...columns.map((column) => hostless[column]))
  db.prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run(hostlessSessionId, agentId)
  return { db, original }
}

// Older than the 10 s derived live window and the presence daemon's 30 s cadence.
const AGED_HEARTBEAT_MS = 45_000

async function ageBindingHeartbeat(h: Harness, agentId: string): Promise<void> {
  h.service.getAdapter().requireSqlite().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?')
    .run(new Date(Date.now() - AGED_HEARTBEAT_MS).toISOString(), agentId)
  assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.status, 'stale', 'the binding is outside the live window')
}

test('a stranded hostless split recovers through mint, adopt and check-in after the binding heartbeat aged past the live window', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'aged-stranded-original'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    strandOnHostlessRow(h, agentId, originalSessionId, 'aged-stranded-hostless')
    await ageBindingHeartbeat(h, agentId)

    const minted = await mint(h, agentId, PANE, originalSessionId)
    assert.equal(minted.ok, true, JSON.stringify(minted))
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', {
      workspaceId: h.workspaceId, agentId, proof: (minted as { proof: string }).proof
    })
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, cursor: 'full' })
    assert.equal(work.data?.ok, true, JSON.stringify(work))
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, originalSessionId)
  })
})

test('an aged stranded split fails closed on a changed, foreign or unreadable process lifetime and on a dead transport', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'aged-stranded-negative'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    const { db, original } = strandOnHostlessRow(h, agentId, originalSessionId, 'aged-stranded-negative-hostless')
    await ageBindingHeartbeat(h, agentId)
    const refused = { ok: false, reason: 'agent_session_not_live' }

    db.prepare('UPDATE sessions SET process_start_time = ? WHERE id = ?').run(new Date(1792000000000).toISOString(), originalSessionId)
    assert.deepEqual(await mint(h, agentId, PANE, originalSessionId), refused, 'a reused pid with another start time')
    db.prepare('UPDATE sessions SET process_start_time = ? WHERE id = ?').run(original.process_start_time, originalSessionId)

    db.prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(identityProcesses.ids.helper, originalSessionId)
    assert.deepEqual(await mint(h, agentId, PANE, originalSessionId), refused, 'a recorded pid that is not the pane provider process')
    db.prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(original.pid, originalSessionId)

    const reader = (h.service as any).options.processStartTimeReader
    ;(h.service as any).options.processStartTimeReader = () => null
    try {
      assert.deepEqual(await mint(h, agentId, PANE, originalSessionId), refused, 'an unreadable process start time')
    } finally {
      ;(h.service as any).options.processStartTimeReader = reader
    }

    db.prepare("UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?").run(agentId)
    assert.notEqual((await mint(h, agentId, PANE, originalSessionId)).ok, true, 'a transport_dead binding')
    db.prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(agentId)

    assert.equal((await mint(h, agentId, PANE, originalSessionId)).ok, true, 'control: the restored split still recovers')
  })
})

test('adopt rechecks the stranded process proof after mint and changes nothing when it fails', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'aged-stranded-adopt'
    const hostlessSessionId = 'aged-stranded-adopt-hostless'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    const { db } = strandOnHostlessRow(h, agentId, originalSessionId, hostlessSessionId)
    await ageBindingHeartbeat(h, agentId)
    const minted = await mint(h, agentId, PANE, originalSessionId)
    assert.equal(minted.ok, true, JSON.stringify(minted))

    db.prepare('UPDATE sessions SET process_start_time = ? WHERE id = ?').run(new Date(1792000000000).toISOString(), originalSessionId)
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', {
      workspaceId: h.workspaceId, agentId, proof: (minted as { proof: string }).proof
    })
    assert.notEqual(adopted.ok, true, JSON.stringify(adopted))
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, hostlessSessionId, 'the canonical pointer is unchanged')
  })
})

test('a /clear rotation over a stranded hostless split keeps the process-backed session instead of minting another hostless row', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'clear-stranded-before'
    const hostlessSessionId = 'clear-stranded-hostless'
    const hookSessionId = 'clear-stranded-after'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    const { db } = strandOnHostlessRow(h, agentId, originalSessionId, hostlessSessionId)
    await ageBindingHeartbeat(h, agentId)
    const agentsBefore = await countAgents(h)

    // The stale binding hides the agent from pane evidence and the host-less canonical hides its
    // session, so registration must recover the owner through the proven stranded predicate. The
    // rotation's pane-coordinate reclaim then reports the host-less row as the session it supersedes.
    const reclaimed = await h.service.registerAgentInstance({
      workspaceId: h.workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: hookSessionId,
      primaryPaneId: PANE,
      tmuxSessionName: 'tns-adopt',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 0,
      metadata: { warmStartFrom: agentId, sessionStartSource: 'clear' }
    })
    assert.equal(reclaimed.id, agentId)
    assert.equal(reclaimed.sessionId, originalSessionId, 'the canonical pointer returns to the process-backed session')
    assert.equal(await countAgents(h), agentsBefore, 'no sibling identity was minted')
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(hookSessionId) as { n: number }).n, 0, 'no new host-less row for the hook session')

    await h.service.startRuntimeSessionAsync({
      workspaceId: h.workspaceId,
      agentId,
      sessionId: reclaimed.sessionId,
      nativeSessionId: hookSessionId,
      primaryPaneId: PANE,
      tmuxSessionName: 'tns-adopt',
      primaryWindowIndex: 1
    })
    const proof = await mint(h, agentId, PANE, hookSessionId)
    assert.equal(proof.ok, true, JSON.stringify(proof))
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', {
      workspaceId: h.workspaceId, agentId, proof: (proof as { proof: string }).proof
    })
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, cursor: 'full' })
    assert.equal(work.data?.ok, true, JSON.stringify(work))
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, originalSessionId)
  })
})

// A /clear claim that names the identity and its process-backed session but carries no pane id or
// coordinates. The route that refuses it:
// - the warm-start probe sees the fresh host-less canonical and records a live collision;
// - no reclaim step applies: the agent's session_id is the host-less row, so the session match
//   misses, and without coordinates there is no pane reclaim;
// - the named-identity live-collision check throws before any identity, session or binding change.
// Its only write is the existing collision diagnostic on the agent row (metadata.lastIdentityCollision
// and updated_at), so the snapshot compares everything else.
async function assertNoPaneClearClaimRefused(h: Harness, agentId: string, originalSessionId: string, hostlessSessionId: string) {
  const db = h.service.getAdapter().requireSqlite()
  const hostlessUpdatedAt = (db.prepare('SELECT updated_at AS updatedAt FROM sessions WHERE id = ?').get(hostlessSessionId) as { updatedAt: string }).updatedAt
  assert.ok(Date.now() - Date.parse(hostlessUpdatedAt) < 30_000, 'the host-less canonical is fresh, so the guards see it as live')
  const agentRows = () => db.prepare('SELECT * FROM agent_instances WHERE workspace_id = ? ORDER BY id').all(h.workspaceId) as Record<string, unknown>[]
  const snapshot = () => JSON.stringify({
    agents: agentRows().map(({ updated_at: _updatedAt, metadata_json: metadataJson, ...row }) => {
      const metadata = metadataJson ? JSON.parse(String(metadataJson)) : null
      if (metadata) delete metadata.lastIdentityCollision
      return { ...row, metadata }
    }),
    sessions: db.prepare('SELECT * FROM sessions WHERE agent_id = ? ORDER BY id').all(agentId),
    bindings: db.prepare('SELECT * FROM terminal_bindings WHERE agent_id = ? ORDER BY id').all(agentId)
  })
  const before = snapshot()
  await assert.rejects(h.service.registerAgentInstance({
    workspaceId: h.workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: originalSessionId,
    metadata: { warmStartFrom: agentId, sessionStartSource: 'clear' }
  }), /is already live on session/)
  assert.equal(snapshot(), before, 'no identity, session or binding field changed')
  const agentRow = agentRows().find((row) => row.id === agentId)
  assert.ok(JSON.parse(String(agentRow?.metadata_json ?? '{}')).lastIdentityCollision, 'the refusal recorded its existing collision diagnostic')
  assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.sessionId, hostlessSessionId)
}

test('a /clear claim without request pane evidence is refused even when the stranded incumbent process is healthy', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'clear-stranded-no-pane-healthy'
    const hostlessSessionId = 'clear-stranded-no-pane-healthy-hostless'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    strandOnHostlessRow(h, agentId, originalSessionId, hostlessSessionId)
    await ageBindingHeartbeat(h, agentId)
    // Control: the same stranded split does pass the full process proof from its own pane.
    assert.equal((await mint(h, agentId, PANE, originalSessionId)).ok, true, 'the incumbent process proves healthy')
    await assertNoPaneClearClaimRefused(h, agentId, originalSessionId, hostlessSessionId)
  })
})

test('a /clear claim without request pane evidence is refused when the stranded process lifetime changed', async () => {
  await withHarness(async (h) => {
    const originalSessionId = 'clear-stranded-no-pane-changed'
    const hostlessSessionId = 'clear-stranded-no-pane-changed-hostless'
    const agentId = await h.hookRegister(originalSessionId, PANE)
    const { db } = strandOnHostlessRow(h, agentId, originalSessionId, hostlessSessionId)
    db.prepare('UPDATE sessions SET process_start_time = ? WHERE id = ?').run(new Date(1792000000000).toISOString(), originalSessionId)
    await assertNoPaneClearClaimRefused(h, agentId, originalSessionId, hostlessSessionId)
  })
})

// Task ecf52da7 on top of eb7980dc: the lifecycle acknowledgement rides on the per-agent checkpoint,
// so it must inherit the same authority. An unbound transport naming a victim neither writes the
// victim's checkpoint nor acknowledges the victim's cycle; an adopted pane does both for itself.
test('an unbound transport cannot acknowledge a victim cycle, and an adopted pane acknowledges its own', async () => {
  await withHarness(async (h) => {
    const deps = { adapter: h.service.getAdapter() }
    const issue = async (agentId: string, sessionId: string) => {
      const binding = await h.service.getTerminalBinding(agentId, h.workspaceId)
      assert.ok(binding, `binding for ${agentId}`)
      return contextLifecycle.createCycle(deps, {
        workspaceId: h.workspaceId, agentId, sessionId, bindingId: binding.id, tmuxPaneId: undefined,
        family: 'claude', action: 'compact', mode: 'advisory', threshold: 90, pct: 93
      })
    }
    const ack = (cycleId: string) => ({ contextLifecycleCycleId: cycleId, contextLifecycleAction: 'compact' })

    const victimId = await seedVictim(h)
    const victimCycle = await issue(victimId, 'victim-hook-session')
    const stranger = await openTransport(h.base)
    const spoof = await callTool(h.base, stranger, 'capture_checkpoint', {
      ...structuredCheckpoint(h.workspaceId, 'stranger-task'), actorAgentId: victimId, ...ack(victimCycle.id)
    })
    assert.equal(spoof.perAgentCheckpoint, 'skipped_unverified_transport')
    assert.equal(spoof.contextLifecycle.status, 'refused')
    assert.equal(spoof.contextLifecycle.reason, 'checkpoint_skipped_unverified_transport')
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victimId }))?.activeTaskId, 'victim-task')
    assert.equal((await contextLifecycle.getCycle(deps, victimCycle.id))?.status, 'pending', 'the victim cycle was not acknowledged')

    const ownId = await h.hookRegister('own-hook-session', PANE)
    const ownCycle = await issue(ownId, 'own-hook-session')
    const minted = await mint(h, ownId, PANE, 'own-hook-session')
    assert.ok(minted.ok)
    const transport = await openTransport(h.base)
    assert.equal((await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId: ownId, proof: minted.proof })).ok, true)
    const own = await callTool(h.base, transport, 'capture_checkpoint', {
      ...structuredCheckpoint(h.workspaceId, 'own-task'), actorAgentId: ownId, ...ack(ownCycle.id)
    })
    assert.equal(own.perAgentCheckpoint, 'written', JSON.stringify(own))
    assert.equal(own.contextLifecycle.status, 'ready', JSON.stringify(own))
    assert.equal((await contextLifecycle.getCycle(deps, ownCycle.id))?.status, 'ready')
    assert.equal((await contextLifecycle.getCycle(deps, victimCycle.id))?.status, 'pending')

    // The adopted pane still cannot reach the victim's cycle from its own verified transport.
    const cross = await callTool(h.base, transport, 'capture_checkpoint', {
      ...structuredCheckpoint(h.workspaceId, 'own-task-2'), actorAgentId: victimId, ...ack(victimCycle.id)
    })
    assert.equal(cross.perAgentCheckpoint, 'skipped_unverified_transport')
    assert.equal((await contextLifecycle.getCycle(deps, victimCycle.id))?.status, 'pending')
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victimId }))?.activeTaskId, 'victim-task')
  })
})

async function assertAdoptRejected(h: Harness, transport: string, args: Record<string, unknown>, code: string, agentId: string) {
  const before = await h.service.getAgentInstanceByIdAsync(agentId)
  const res = await mcpCall(h.base, transport, 2, 'tools/call', { name: 'identity_adopt', arguments: args })
  assert.equal(res.json.result.isError, true)
  assert.equal(toolPayload(res).error, code)
  const after = await h.service.getAgentInstanceByIdAsync(agentId)
  assert.equal(after?.lastHeartbeatAt, before?.lastHeartbeatAt, 'a rejected adopt must not touch liveness')
  const probe = await callTool(h.base, transport, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'probe'), actorAgentId: agentId })
  assert.equal(probe.perAgentCheckpoint, 'skipped_unverified_transport', 'a rejected adopt must leave the transport unbound')
}

test('identity_adopt fails closed on wrong agent, wrong workspace, unknown proof, replay and expiry', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('reject-hook-session', PANE)
    const otherId = await h.hookRegister('reject-other-session', OTHER_PANE)
    await h.service.upsertWorkspaceAsync({ id: 'ws-elsewhere', title: 'ws-elsewhere', paths: ['/tmp/ws-elsewhere'] })
    const minted = await mint(h, agentId, PANE, 'reject-hook-session')
    assert.ok(minted.ok)

    await assertAdoptRejected(h, await openTransport(h.base), { workspaceId: h.workspaceId, agentId: otherId, proof: minted.proof }, 'identity_proof_invalid', otherId)
    await assertAdoptRejected(h, await openTransport(h.base), { workspaceId: 'ws-elsewhere', agentId, proof: minted.proof }, 'identity_proof_invalid', agentId)
    await assertAdoptRejected(h, await openTransport(h.base), { workspaceId: h.workspaceId, agentId, proof: 'not-a-real-proof' }, 'identity_proof_invalid', agentId)

    // The mismatched attempts above did not burn the proof; the rightful owner still redeems it once.
    assert.equal((await callTool(h.base, await openTransport(h.base), 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: minted.proof })).ok, true)
    await assertAdoptRejected(h, await openTransport(h.base), { workspaceId: h.workspaceId, agentId, proof: minted.proof }, 'identity_proof_consumed', agentId)

    const expired = await h.service.mintIdentityProofAsync({
      workspaceId: h.workspaceId,
      agentId,
      tmuxPaneId: PANE,
      hookSessionId: 'reject-hook-session',
      callerPid: IN_PANE_PID[PANE],
      now: new Date(Date.now() - 16 * 60 * 1000)
    })
    assert.ok(expired.ok)
    await assertAdoptRejected(h, await openTransport(h.base), { workspaceId: h.workspaceId, agentId, proof: expired.proof }, 'identity_proof_expired', agentId)
  })
})

test('identity_adopt rejects a proof whose runtime session is no longer the agent live session', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('rotated-hook-session', PANE)
    const minted = await mint(h, agentId, PANE, 'rotated-hook-session')
    assert.ok(minted.ok)
    h.service.getAdapter().requireSqlite().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('rotated-new-session', agentId)
    const transport = await openTransport(h.base)
    const res = await mcpCall(h.base, transport, 2, 'tools/call', { name: 'identity_adopt', arguments: { workspaceId: h.workspaceId, agentId, proof: minted.proof } })
    assert.equal(toolPayload(res).error, 'identity_proof_invalid')
  })
})

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`parallel identity_adopt calls with one proof: exactly one wins (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister('race-hook-session', PANE)
      const minted = await mint(h, agentId, PANE, 'race-hook-session')
      assert.ok(minted.ok)
      const transports = [await openTransport(h.base), await openTransport(h.base)]
      const results = await Promise.all(transports.map((transport) =>
        mcpCall(h.base, transport, 2, 'tools/call', { name: 'identity_adopt', arguments: { workspaceId: h.workspaceId, agentId, proof: minted.proof } })
      ))
      const payloads = results.map(toolPayload)
      assert.equal(payloads.filter((p) => p.ok === true).length, 1, JSON.stringify(payloads))
      assert.deepEqual(payloads.filter((p) => p.ok !== true).map((p) => p.error), ['identity_proof_consumed'])
      const loser = transports[payloads.findIndex((p) => p.ok !== true)]
      const probe = await callTool(h.base, loser, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'probe'), actorAgentId: agentId })
      assert.equal(probe.perAgentCheckpoint, 'skipped_unverified_transport')
    }, { dbEngine })
  })

  test(`store: mint persists only a hash, consume is single-use and scoped (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister('store-hook-session', PANE)
      const minted = await mint(h, agentId, PANE, 'store-hook-session')
      assert.ok(minted.ok)
      const adapter = h.service.getAdapter()
      const rows = adapter.engine === 'sqlite'
        ? adapter.requireSqlite().prepare('SELECT * FROM identity_proofs').all() as any[]
        : (await adapter.requirePostgres().query('SELECT * FROM identity_proofs')).rows
      assert.equal(rows.length, 1)
      assert.ok(!JSON.stringify(rows).includes(minted.proof), 'the plaintext token is never stored')
      assert.equal(rows[0].agent_id, agentId)
      assert.equal(rows[0].runtime_session_id, 'store-hook-session')
      assert.equal(rows[0].tmux_pane_id, PANE)
      assert.equal(rows[0].consumed_at, null)
      const bootstrap = await h.service.workspaceBootstrap(h.workspaceId, agentId)
      assert.ok(bootstrap)
      assert.ok(!JSON.stringify(bootstrap).includes(minted.proof), 'the proof never reaches bootstrap output')

      const wrong = await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId: 'claude-other', proof: minted.proof })
      assert.deepEqual(wrong, { ok: false, code: 'identity_proof_invalid' })
      const late = await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: minted.proof, now: new Date(Date.now() + 16 * 60 * 1000) })
      assert.deepEqual(late, { ok: false, code: 'identity_proof_expired' })
      const first = await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: minted.proof })
      assert.deepEqual(first, { ok: true, runtimeSessionId: 'store-hook-session' })
      const again = await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: minted.proof })
      assert.deepEqual(again, { ok: false, code: 'identity_proof_consumed' })
    }, { dbEngine })
  })
}

test('hookless agent_register still binds and writes the own checkpoint', async () => {
  await withHarness(async (h) => {
    const transport = await openTransport(h.base)
    const registered = await callTool(h.base, transport, 'agent_register', {
      family: 'claude',
      workspaceId: h.workspaceId,
      roles: ['dev'],
      sessionId: 'hookless-session'
    })
    const agentId = registered.kind === 'file-ref'
      ? registered.summary.agentId
      : (registered.data?.agentId || registered.agentId || registered.agent?.id)
    assert.ok(agentId)
    const payload = await callTool(h.base, transport, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'hookless-task'), actorAgentId: agentId })
    assert.equal(payload.perAgentCheckpoint, 'written', JSON.stringify(payload))
  })
})

test('a caller in another pane cannot mint a proof with the victim pane\'s matching coordinates', async () => {
  await withHarness(async (h) => {
    const victimId = await seedVictim(h)
    for (const callerPid of [IN_PANE_PID[PANE], PANE_ROOT_PID[PANE], 1]) {
      const refused = await mint(h, victimId, OTHER_PANE, 'victim-hook-session', callerPid)
      assert.deepEqual(refused, { ok: false, reason: 'caller_not_in_pane' }, `caller ${callerPid} is outside the victim pane`)
    }
    const unobserved = await mint(h, victimId, OTHER_PANE, 'victim-hook-session', 999999)
    assert.equal(unobserved.ok, false)
    if (unobserved.ok) return
    assert.equal(unobserved.reason, 'caller_ancestry_unverifiable', 'an unobserved PID is missing evidence, not a proven outside chain')
    assert.deepEqual(unobserved.diagnostic, { source: 'process_table', failure: 'ancestry_incomplete' })
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victimId }))?.activeTaskId, 'victim-task')

    const own = await mint(h, victimId, OTHER_PANE, 'victim-hook-session')
    assert.equal(own.ok, true, 'a process inside the victim pane itself still mints')
    const rootItself = await mint(h, victimId, OTHER_PANE, 'victim-hook-session', PANE_ROOT_PID[OTHER_PANE])
    assert.equal(rootItself.ok, true, 'the pane root process is inside the pane')
  })
})

test('a lapsed identity cannot be re-attached by id from another transport', async () => {
  await withHarness(async (h) => {
    const victimId = await seedVictim(h)
    expireAgent(h, victimId)
    const attacker = await openTransport(h.base)
    for (const [tool, args] of [
      ['session_start', { workspaceId: h.workspaceId, agentId: victimId, sessionId: 'victim-hook-session' }],
      ['agent_register', { workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], priorAgentId: victimId }]
    ] as Array<[string, Record<string, unknown>]>) {
      const refused = await callTool(h.base, attacker, tool, args)
      assert.equal(refused.ok, false, `${tool} is refused`)
      assert.equal(refused.error, 'agent_attach_refused')
    }
    const probe = await callTool(h.base, attacker, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'attacker-task') })
    assert.notEqual(probe.perAgentCheckpoint, 'written')
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victimId }))?.activeTaskId, 'victim-task')
    assert.equal((await h.service.getAgentInstanceByIdAsync(victimId))?.status, 'expired', 'the refused attach did not revive the victim')
  })
})

test('a lapsed identity recovers inside its own pane through a proof and writes its own checkpoint', async () => {
  await withHarness(async (h) => {
    const ownId = await h.hookRegister('lapsed-hook-session', PANE)
    expireAgent(h, ownId)
    const minted = await mint(h, ownId, PANE, 'lapsed-hook-session')
    assert.equal(minted.ok, true, JSON.stringify(minted))
    assert.deepEqual(await mint(h, ownId, PANE, 'lapsed-hook-session', IN_PANE_PID[OTHER_PANE]), { ok: false, reason: 'caller_not_in_pane' })
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId: ownId, proof: (minted as { proof: string }).proof })
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    assert.equal((await h.service.getAgentInstanceByIdAsync(ownId))?.status, 'active', 'adopt revived the lapsed identity')
    const written = await callTool(h.base, transport, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'own-recovered-task') })
    assert.equal(written.perAgentCheckpoint, 'written')
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: ownId }))?.activeTaskId, 'own-recovered-task')
  })
})

function setBindingRow(h: Harness, agentId: string, fields: { status?: string; heartbeatAgeMs?: number }): void {
  const db = (h.service as any).db
  if (fields.heartbeatAgeMs !== undefined) {
    db.prepare('UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?').run(new Date(Date.now() - fields.heartbeatAgeMs).toISOString(), agentId)
  }
  if (fields.status) db.prepare('UPDATE terminal_bindings SET status = ? WHERE agent_id = ?').run(fields.status, agentId)
}

// SessionStart mints after a hook chain that routinely outlasts the 10 s 'live' heartbeat window, the
// presence hook can short-circuit without refreshing the binding at all, and a manual in-pane mint
// usually meets a binding tens of seconds old (QA 8a20d78d). Heartbeat age is freshness, not a
// transport verdict; the live pane and caller-in-pane checks carry the proof.
test('an in-pane mint accepts stale heartbeat or same-pane transport loss, but not replacement', async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('aged-hook-session', PANE)
    setBindingRow(h, agentId, { heartbeatAgeMs: 60_000 })
    assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.status, 'stale', 'precondition: heartbeat is outside the live window')
    const minted = await mint(h, agentId, PANE, 'aged-hook-session')
    assert.equal(minted.ok, true, JSON.stringify(minted))
    assert.deepEqual(await mint(h, agentId, PANE, 'aged-hook-session', IN_PANE_PID[OTHER_PANE]), { ok: false, reason: 'caller_not_in_pane' })
    const transport = await openTransport(h.base)
    const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (minted as { proof: string }).proof })
    assert.equal(adopted.ok, true, JSON.stringify(adopted))
    const written = await callTool(h.base, transport, 'capture_checkpoint', structuredCheckpoint(h.workspaceId, 'aged-own-task'))
    assert.equal(written.perAgentCheckpoint, 'written')

    setBindingRow(h, agentId, { status: 'transport_dead' })
    assert.equal((await mint(h, agentId, PANE, 'aged-hook-session')).ok, true)
    setBindingRow(h, agentId, { status: 'replaced' })
    assert.deepEqual(await mint(h, agentId, PANE, 'aged-hook-session'), { ok: false, reason: 'terminal_binding_not_live' })
  })
})

for (const dbEngine of ['sqlite', 'postgres'] as const) test(`only bound non-lifecycle MCP calls renew work activity (${dbEngine})`, async () => {
  await withHarness(async (h) => {
    const agentId = await h.hookRegister('work-evidence-session', PANE)
    const proof = await mint(h, agentId, PANE, 'work-evidence-session')
    assert.equal(proof.ok, true)
    const transport = await openTransport(h.base)
    assert.equal((await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (proof as any).proof })).ok, true)
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.metadata?.lastWorkActivityAt, undefined, 'identity adoption is not a work turn')
    await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId })
    const work = (await h.service.getAgentInstanceByIdAsync(agentId))?.metadata?.lastWorkActivityAt
    assert.equal(typeof work, 'string')
    await callTool(h.base, transport, 'session_heartbeat', { agentId, sessionId: 'work-evidence-session' })
    assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.metadata?.lastWorkActivityAt, work, 'MCP heartbeat cannot prolong the work window')
  }, { dbEngine })
})
