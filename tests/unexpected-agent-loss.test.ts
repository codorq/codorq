import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StorageAdapter } from '../src/db/adapter.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import { MemoryService } from '../src/core/service.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { defaultGlobalAgentFamilyPolicy, evaluateEffectiveAgentFamilyPolicy } from '../src/core/agent-family-policy.js'
import {
  agentLossGeneration, planAgentLoss, readAgentLossState, openAgentLossIncidents,
  storeAgentLossState, shouldObserveAgentLoss, AGENT_LOSS_REMINDER_MS, type AgentLossObservation
} from '../src/core/unexpected-agent-loss.js'

const now = Date.parse('2026-10-31T15:00:00Z')
const generation = agentLossGeneration({ sessionId: 's1', registeredAt: 'r1' }, { processStartTime: 'p1' })
const observation = (overrides: Partial<AgentLossObservation> = {}): AgentLossObservation => ({
  agentId: 'agent', displayName: 'Agent', sessionId: 's1', generation,
  verifiedUsable: false, hasPastUsability: true, reason: 'stale_identity', ownerLeadAgentId: 'lead', now, ...overrides
})

test('loss is independent of tasks; stale identity reports unavailable capacity, never process death', () => {
  const plan = planAgentLoss(readAgentLossState(), observation())
  assert.equal(plan.state.incidents.length, 1)
  assert.equal(plan.state.incidents[0].reason, 'stale_identity')
  assert.equal(plan.state.incidents[0].ownerLeadAgentId, 'lead')
  assert.ok(plan.recoverId)
  assert.ok(plan.noticeId)
  assert.equal(plan.state.incidents[0].status, 'open')
  const heartbeatOnly = planAgentLoss(readAgentLossState(), observation({ reason: undefined }))
  assert.equal(heartbeatOnly.state.incidents.length, 0)
})

test('restart and read/acknowledgement do not replay recovery or resolve an incident', () => {
  const first = planAgentLoss(readAgentLossState(), observation())
  const retained = readAgentLossState({ unexpectedAgentLoss: first.state })
  retained.incidents[0].recovery = { state: 'refused', reason: 'target_has_user_input', at: new Date(now).toISOString() }
  retained.incidents[0].noticeState = 'persisted'
  const next = planAgentLoss(retained, observation({ now: now + 1 }))
  assert.equal(next.recoverId, undefined)
  assert.equal(next.noticeId, undefined)
  assert.equal(next.state.incidents[0].status, 'open')
  assert.equal(next.state.incidents[0].recovery.reason, 'target_has_user_input')
  assert.equal(openAgentLossIncidents([{ metadata: { unexpectedAgentLoss: next.state } }]).length, 1)
})

test('same-cause reminders stop after three attempts while unresolved loss stays visible', () => {
  let state = planAgentLoss(readAgentLossState(), observation()).state
  for (let i = 1; i <= 5; i += 1) {
    const plan = planAgentLoss(state, observation({ now: now + i * AGENT_LOSS_REMINDER_MS }))
    assert.equal(Boolean(plan.noticeId), i < 3)
    assert.equal(plan.recoverId, undefined)
    state = plan.state
  }
  assert.equal(state.incidents[0].noticeAttempts, 3)
  assert.equal(state.incidents[0].status, 'open')
  assert.match(state.incidents[0].nextAction, /Lead\/operator/)
})

test('material refusal or lead-owner change requests bounded immediate attention', () => {
  const first = planAgentLoss(readAgentLossState(), observation()).state
  const changed = planAgentLoss(first, observation({ reason: 'missing_binding', ownerLeadAgentId: 'new-lead', now: now + 1 }))
  assert.ok(changed.noticeId)
  assert.equal(changed.recoverId, undefined)
  assert.equal(changed.state.incidents[0].ownerLeadAgentId, 'new-lead')
  assert.equal(changed.state.incidents[0].noticeAttempts, 2)
})

test('operator pause/quota/planned-offline distinctions and current-generation exit are preserved', () => {
  for (const suspended of ['agent_paused', 'quota_blocked', 'paused', 'agent_family_disabled']) {
    assert.equal(planAgentLoss(readAgentLossState(), observation({ suspended })).state.incidents.length, 0)
    const state = planAgentLoss(readAgentLossState(), observation()).state
    const held = planAgentLoss(state, observation({ suspended, now: now + AGENT_LOSS_REMINDER_MS }))
    assert.equal(held.state.incidents[0].status, 'open')
    assert.equal(held.noticeId, undefined)
    assert.equal(held.recoverId, undefined)
  }
  const state = planAgentLoss(readAgentLossState(), observation()).state
  const closed = planAgentLoss(state, observation({ disposition: 'current_generation_planned_offline' })).state
  assert.equal(closed.incidents[0].status, 'resolved')
})

test('old clean exit cannot clear a new process generation; verified same identity can restore capacity', () => {
  const old = planAgentLoss(readAgentLossState(), observation()).state
  const newGeneration = agentLossGeneration({ sessionId: 's1', registeredAt: 'r1' }, { processStartTime: 'p2' })
  assert.notEqual(newGeneration, generation)
  assert.equal(agentLossGeneration({ sessionId: 's1', registeredAt: 'r1' }, null, generation), generation,
    'unreadable process evidence is not a fresh process generation')
  const next = planAgentLoss(old, observation({ generation: newGeneration, now: now + 1 })).state
  assert.equal(next.incidents.filter(row => row.status === 'open').length, 2)
  const oldExit = planAgentLoss(next, observation({ disposition: 'current_generation_explicit_exit:exit', now: now + 2 })).state
  assert.equal(oldExit.incidents.find(row => row.generation === newGeneration)?.status, 'open')
  const restored = planAgentLoss(oldExit, observation({ generation: newGeneration, verifiedUsable: true, reason: undefined, now: now + 3 })).state
  assert.equal(restored.incidents.filter(row => row.status === 'open').length, 0)
})

test('same-generation recurrence creates a fresh episode only after verified recovery', () => {
  const first = planAgentLoss(readAgentLossState(), observation()).state
  const recovered = planAgentLoss(first, observation({ verifiedUsable: true, reason: undefined, now: now + 1 })).state
  const recurrence = planAgentLoss(recovered, observation({ now: now + 2 }))
  assert.ok(recurrence.recoverId)
  assert.notEqual(recurrence.recoverId, first.incidents[0].id)
  assert.equal(recurrence.state.incidents.find(row => row.status === 'open')?.episode, 2)
  assert.throws(() => readAgentLossState({ unexpectedAgentLoss: { version: 999, incidents: [] } }))
})

test('SQLite incident CAS preserves heartbeat/status/session and refuses stale metadata or generation', async () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE agent_instances (id TEXT PRIMARY KEY, session_id TEXT, status TEXT, metadata_json TEXT, updated_at TEXT)')
    db.prepare('INSERT INTO agent_instances VALUES (?, ?, ?, ?, ?)').run('agent', 's1', 'active', '{"custom":"keep"}', 'old-heartbeat')
    const adapter = { engine: 'sqlite', requireSqlite: () => db } as unknown as StorageAdapter
    const agent = { id: 'agent', sessionId: 's1', status: 'active', metadata: { custom: 'keep' } } as unknown as AgentInstanceRecord
    const state = planAgentLoss(readAgentLossState(), observation()).state
    assert.equal(await storeAgentLossState(adapter, agent, state), true)
    const row = db.prepare('SELECT * FROM agent_instances').get() as any
    assert.equal(row.updated_at, 'old-heartbeat')
    assert.equal(row.status, 'active')
    assert.equal(row.session_id, 's1')
    assert.equal(JSON.parse(row.metadata_json).custom, 'keep')
    assert.equal(await storeAgentLossState(adapter, agent, state), false, 'stale metadata cannot reserve a second recovery')
    const latest = { ...agent, metadata: JSON.parse(row.metadata_json) }
    db.prepare('UPDATE agent_instances SET session_id = ?').run('s2')
    assert.equal(await storeAgentLossState(adapter, latest, state), false)
  } finally { db.close() }
})

test('existing guarded recovery refuses expired identities, unverified lifetimes and protected input', async () => {
  const recover = (MemoryService.prototype as any).tryAgentLossRecoveryAsync
  let deliveries = 0
  const agent = { id: 'agent', sessionId: 's1', registeredAt: 'r1', status: 'expired', family: 'codex', metadata: {} }
  const session = { processStartTime: 'p1' }
  const ports: any = {
    getAgentInstanceByIdAsync: async () => agent,
    getRuntimeSessionByIdAsync: async () => session,
    getWorkspaceByIdAsync: async () => ({ id: 'w', status: 'active', metadata: {} }),
    getEffectiveAgentFamilyPolicyAsync: async () => evaluateEffectiveAgentFamilyPolicy(defaultGlobalAgentFamilyPolicy()),
    resolveAgentTerminalWakeabilityAsync: async () => ({ terminalWakeable: true, binding: {}, target: '%1' }),
    getUndeliverableWakeTargetDiagnosticsAsync: async () => new Map(),
    verifyAgentLossLifetimeAsync: async () => false,
    sendWakeToBindingAsync: async () => { deliveries += 1; return { ok: false, reason: 'target_has_user_input' } }
  }
  // No native process or tmux is invoked; refusal propagation uses the existing guarded boundary.
  assert.equal((await recover.call(ports, 'w', 'agent', generation)).reason, 'agent_status_expired')
  agent.status = 'active'
  assert.equal((await recover.call(ports, 'w', 'agent', generation)).reason, 'exact_session_process_lifetime_unverified')
  assert.equal(deliveries, 0)
  ports.verifyAgentLossLifetimeAsync = async () => true
  assert.equal((await recover.call(ports, 'w', 'agent', generation)).reason, 'target_has_user_input')
  assert.equal(deliveries, 1)
})

test('no-backlog lifecycle retains refused loss through acknowledgement and repeated sweeps', async () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE agent_instances (id TEXT PRIMARY KEY, session_id TEXT, status TEXT, metadata_json TEXT, updated_at TEXT)')
    db.prepare('INSERT INTO agent_instances VALUES (?, ?, ?, ?, ?)').run('agent', 's1', 'expired', '{}', 'unchanged')
    const adapter = { engine: 'sqlite', requireSqlite: () => db } as unknown as StorageAdapter
    let recoveries = 0
    const messages: any[] = []
    const notices: any[] = []
    const ports: any = {
      getWorkspaceByIdAsync: async () => ({ id: 'w', status: 'active', leadAgentId: 'agent', metadata: {} }),
      listAgentInstancesAsync: async () => [{ id: 'agent', sessionId: 's1', status: 'expired', expiresAt: new Date().toISOString() }],
      getAgentInstanceByIdAsync: async () => {
        const row = db.prepare('SELECT * FROM agent_instances').get() as any
        return { id: 'agent', sessionId: row.session_id, status: row.status, workspaceId: 'w', displayName: 'Agent',
          family: 'codex', registeredAt: 'r1', exitReason: 'bound-session-process-dead', metadata: JSON.parse(row.metadata_json) }
      },
      getDispatchableAgentsAsync: async () => ({ dispatchable: [], diagnostics: [] }),
      listTerminalBindings: async () => [],
      isNonTerminalAgent: () => false,
      getRuntimeSessionByIdAsync: async () => null,
      verifyAgentLossLifetimeAsync: async () => false,
      getAdapter: () => adapter,
      tryAgentLossRecoveryAsync: async () => {
        recoveries += 1
        return { state: 'refused', reason: 'agent_status_expired', at: new Date().toISOString() }
      },
      ensureControlTopicAsync: async () => undefined,
      addMessageAsync: async (input: any) => { messages.push(input) },
      maybeWakeLeadForEventAsync: (...args: any[]) => { notices.push(args) },
      logSchedulerDiagnostic: (...args: any[]) => { throw new Error(JSON.stringify(args)) }
    }
    ports.updateAgentLossIncidentAsync = (MemoryService.prototype as any).updateAgentLossIncidentAsync.bind(ports)
    const sweep = (MemoryService.prototype as any).runUnexpectedAgentLossForWorkspaceAsync.bind(ports)
    await sweep()
    await sweep() // A read/ACK does not alter incident state or manufacture availability.
    assert.equal(recoveries, 1)
    assert.equal(messages.length, 1)
    assert.equal(notices.length, 1)
    const agent = await ports.getAgentInstanceByIdAsync()
    const incident = readAgentLossState(agent.metadata).incidents[0]
    assert.equal(incident.status, 'open')
    assert.equal(incident.noticeState, 'persisted')
    assert.equal(incident.recovery.reason, 'agent_status_expired')
    assert.equal(incident.ownerLeadAgentId, null, 'an unavailable lead is not its own accountable owner')
    assert.match(incident.nextAction, /^Operator:/)
    assert.equal((db.prepare('SELECT updated_at FROM agent_instances').get() as any).updated_at, 'unchanged')
  } finally { db.close() }
})

test('compact no-change lead receipt keeps unresolved capacity visible', async () => {
  const { describeWorkspaceMyWorkReceipt } = await import('../src/mcp/payload-compaction.js')
  const state = planAgentLoss(readAgentLossState(), observation()).state
  const receipt = describeWorkspaceMyWorkReceipt({
    assignedToMe: [], myInProgress: [], readyForMyRoles: {}, noChange: true,
    leadView: { unexpectedAgentLoss: { unresolvedCount: 1, incidents: state.incidents } }
  })
  assert.equal(receipt.noChange, true)
  assert.equal(receipt.outstanding.unexpectedAgentLossCount, 1)
  assert.match(receipt.headline, /1 unresolved agent loss/)
  assert.equal((receipt.outstanding.unexpectedAgentLoss as any[])[0].ownerLeadAgentId, 'lead')
})

test('never-usable registration and dispatch-only guards create no loss or recovery', () => {
  const empty = readAgentLossState()
  assert.equal(planAgentLoss(empty, observation({ hasPastUsability: false })).recoverId, undefined)
  assert.equal(planAgentLoss(empty, observation({ hasPastUsability: false })).state.incidents.length, 0)
  for (const reason of ['no_work_evidence_after_assignment', 'duplicate_identity', 'agent_status_idle']) {
    const plan = planAgentLoss(empty, observation({ reason }))
    assert.equal(plan.state.incidents.length, 0)
    assert.equal(plan.noticeId, undefined)
  }
  const previous = { ...empty, lastUsableGeneration: generation }
  assert.ok(planAgentLoss(previous, observation({ hasPastUsability: false })).recoverId)
  assert.equal(planAgentLoss(previous, observation({
    hasPastUsability: false, generation: 'different-generation'
  })).state.incidents.length, 0)
})

test('healthy and resolved expired actors reuse the pass snapshot without row reads or writes', async () => {
  const closed = planAgentLoss(planAgentLoss(readAgentLossState(), observation()).state,
    observation({ verifiedUsable: true, now: now + 1 })).state
  const healthy = { id: 'healthy', status: 'active', metadata: {} }
  const resolved = { id: 'resolved', status: 'expired', expiresAt: new Date(now).toISOString(),
    metadata: { unexpectedAgentLoss: closed } }
  const current = now + 1000
  assert.equal(shouldObserveAgentLoss(healthy as any, new Set(['healthy']), current), false)
  assert.equal(shouldObserveAgentLoss(resolved as any, new Set(), current), false)
  assert.equal(shouldObserveAgentLoss({ ...resolved, expiresAt: new Date(now + 2).toISOString() } as any,
    new Set(), current), true, 'later expiry remains eligible for recurrence')
  const forbidden = async () => { throw new Error('redundant scan, row read or write') }
  const ports = {
    getWorkspaceByIdAsync: forbidden, listAgentInstancesAsync: forbidden,
    getDispatchableAgentsAsync: forbidden, listTerminalBindings: forbidden,
    getAgentInstanceByIdAsync: forbidden, getRuntimeSessionByIdAsync: forbidden, getAdapter: forbidden
  }
  await (MemoryService.prototype as any).runUnexpectedAgentLossForWorkspaceAsync.call(ports, 'w', {
    workspace: { id: 'w', status: 'active' }, roster: [healthy, resolved], bindings: [],
    dispatch: { dispatchable: [healthy], diagnostics: [] }
  })
})

test('clean-exit sweep closes the retained same-generation incident without a recovery or notice', async () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE agent_instances (id TEXT PRIMARY KEY, session_id TEXT, status TEXT, metadata_json TEXT, updated_at TEXT)')
    const state = planAgentLoss(readAgentLossState(), observation()).state
    db.prepare('INSERT INTO agent_instances VALUES (?, ?, ?, ?, ?)').run('agent', 's1', 'expired',
      JSON.stringify({ unexpectedAgentLoss: state }), 'original-heartbeat')
    const adapter = { engine: 'sqlite', requireSqlite: () => db } as unknown as StorageAdapter
    const ports: any = {
      getWorkspaceByIdAsync: async () => ({ id: 'w', status: 'active', leadAgentId: 'lead', metadata: {} }),
      listAgentInstancesAsync: async () => [{ id: 'agent', status: 'expired', metadata: { unexpectedAgentLoss: state } }],
      getAgentInstanceByIdAsync: async () => ({
        id: 'agent', status: 'expired', sessionId: 's1', displayName: 'Agent', family: 'codex',
        registeredAt: 'r1', exitReason: 'exit',
        metadata: JSON.parse((db.prepare('SELECT metadata_json FROM agent_instances').get() as any).metadata_json)
      }),
      getDispatchableAgentsAsync: async () => ({ dispatchable: [], diagnostics: [] }),
      listTerminalBindings: async () => [],
      isNonTerminalAgent: () => false,
      getRuntimeSessionByIdAsync: async () => ({ sessionId: 's1', agentId: 'agent', workspaceId: 'w',
        status: 'detached', processStartTime: 'p1' }),
      verifyAgentLossLifetimeAsync: async () => false,
      getAdapter: () => adapter,
      tryAgentLossRecoveryAsync: async () => { throw new Error('clean exit must not recover') },
      addMessageAsync: async () => { throw new Error('clean exit must not notify') },
      logSchedulerDiagnostic: (...args: any[]) => { throw new Error(JSON.stringify(args)) }
    }
    await (MemoryService.prototype as any).runUnexpectedAgentLossForWorkspaceAsync.call(ports, 'w')
    const retained = readAgentLossState((await ports.getAgentInstanceByIdAsync()).metadata)
    assert.equal(retained.incidents[0].status, 'resolved')
    assert.equal(retained.incidents[0].resolution, 'current_generation_explicit_exit:exit')
    assert.equal((db.prepare('SELECT updated_at FROM agent_instances').get() as any).updated_at, 'original-heartbeat')
  } finally { db.close() }
})

test('lifetime verification accepts exact injected provider evidence and refuses replacement or idle status', async () => {
  const pane = namespacedPaneId(1)
  const provider = providerProcessFixture([{ id: pane, session: 'fixture', family: 'codex', index: 0 }])
  const start = '2020-01-01T00:00:00.000Z'
  let observedStart = start
  const agent = { id: 'agent', status: 'active', sessionId: 's1', family: 'codex' }
  const session = { sessionId: 's1', agentId: 'agent', workspaceId: 'w', status: 'active',
    primaryPaneId: pane, hostMachineId: 'fixture', pid: process.pid, processStartTime: start }
  const ports = {
    sessionRanOnThisMachine: () => true,
    getTerminalBinding: async () => ({ status: 'live', sessionId: 's1', tmuxPaneId: pane }),
    sessionsDeps: () => ({ options: {
      tmuxRunner: (args: string[]) => {
        const answer = provider.evidence(args)
        if (!answer) throw new Error('unexpected fixture tmux operation')
        return answer
      },
      processLister: provider.processLister,
      processStartTimeReader: () => observedStart
    } })
  }
  const verify = (MemoryService.prototype as any).verifyAgentLossLifetimeAsync
  assert.equal(await verify.call(ports, 'w', agent, session), true)
  observedStart = '2021-01-01T00:00:00.000Z'
  assert.equal(await verify.call(ports, 'w', agent, session), false)
  observedStart = start
  agent.status = 'idle'
  assert.equal(await verify.call(ports, 'w', agent, session), false)
})

test('unreadable retention stays visible and cannot reset or recover', async () => {
  const rows = openAgentLossIncidents([
    { id: 'future', displayName: 'Future', metadata: { unexpectedAgentLoss: { version: 999 } } },
    { id: 'null', metadata: { unexpectedAgentLoss: null } },
    { id: 'valid', metadata: { unexpectedAgentLoss: planAgentLoss(readAgentLossState(), observation()).state } }
  ])
  assert.equal(rows.length, 3)
  assert.equal(rows.filter(row => row.metadataUnreadable).length, 2)
  assert.equal(rows[0].reason, 'unexpectedAgentLoss_metadata_unreadable')
  assert.equal(rows[0].recovery.state, 'not_attempted')
  assert.match(rows[0].nextAction, /Operator/)
  assert.throws(() => readAgentLossState({ unexpectedAgentLoss: { version: 999 } }))
  const { describeWorkspaceMyWorkReceipt } = await import('../src/mcp/payload-compaction.js')
  const receipt = describeWorkspaceMyWorkReceipt({
    leadView: { unexpectedAgentLoss: { unresolvedCount: 3, incidents: rows } }, noChange: true
  })
  assert.equal((receipt.outstanding.unexpectedAgentLoss as any[])[0].metadataUnreadable, true)
  const lostLead = planAgentLoss(readAgentLossState(), observation({ ownerLeadAgentId: undefined })).state.incidents[0]
  assert.equal(lostLead.ownerLeadAgentId, null)
  assert.match(lostLead.nextAction, /^Operator:/)
})

test('one corrupt retention record does not break actual lead check-in or idle-report readers', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-agent-loss-view-'))
  const db = await createTestMemoryDb({ dbEngine: 'sqlite', dataDir })
  const service = new MemoryService(db, {
    namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', dataDir,
    schedulerDisabled: true, backgroundTimersDisabled: true, startupSweepsDisabled: true,
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
      minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    processLister: () => [], processStartTimeReader: () => null
  })
  try {
    const workspaceId = 'agent-loss-reader-fixture'
    service.upsertWorkspace({ id: workspaceId, title: 'Loss reader fixture', paths: [dataDir] })
    const lead = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['lead'],
      claimLeadIfMissing: true, metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: 'loss-reader-lead' })
    const actor = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'],
      metadata: { nonTerminal: true, unexpectedAgentLoss: { version: 999 } } })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: actor.id, sessionId: 'loss-reader-actor' })
    const work = await service.workspaceMyWork(workspaceId, lead.id, 10, { observeCurrentModel: false })
    assert.equal(work.ok, true)
    if (!work.ok) throw new Error('lead check-in unavailable')
    assert.equal(work.leadView?.unexpectedAgentLoss?.unresolvedCount, 1)
    assert.equal(work.leadView?.unexpectedAgentLoss?.incidents[0].metadataUnreadable, true)
    const idle = await service.workspaceIdleReport(workspaceId)
    assert.equal(idle.unexpectedAgentLoss?.unresolvedCount, 1)
    assert.equal(idle.unexpectedAgentLoss?.incidents[0].agentId, actor.id)
    assert.equal(idle.unexpectedAgentLoss?.incidents[0].metadataUnreadable, true)
  } finally {
    await service.close()
    await db.close()
  }
})

test('cold-start loss requires a matching-session owned binding and excludes the reachable ghost guard', async () => {
  const agent = { id: 'agent', sessionId: 's1', registeredAt: 'r1', status: 'active', family: 'codex',
    workspaceId: 'w', displayName: 'Agent', metadata: {} }
  let writes = 0
  const ports: any = {
    getAgentInstanceByIdAsync: async () => agent,
    getRuntimeSessionByIdAsync: async () => null,
    isNonTerminalAgent: () => false,
    getAdapter: () => ({ engine: 'sqlite', requireSqlite: () => ({ prepare: () => ({
      run: (metadata: string) => {
        writes += 1
        assert.equal(JSON.parse(metadata).unexpectedAgentLoss.incidents[0].reason, 'stale_identity')
        return { changes: 0 } // Refuse reservation; no recovery/message is admitted by this fixture.
      }
    }) }) }),
    logSchedulerDiagnostic: (...args: any[]) => { throw new Error(JSON.stringify(args)) }
  }
  const snapshot: any = {
    workspace: { id: 'w', status: 'active', leadAgentId: 'lead' }, roster: [agent], bindings: [],
    dispatch: { dispatchable: [], diagnostics: [{ agentId: 'agent', reason: 'stale_identity' }] }
  }
  const sweep = (MemoryService.prototype as any).runUnexpectedAgentLossForWorkspaceAsync.bind(ports)
  await sweep('w', snapshot)
  assert.equal(writes, 0, 'fresh registration is not prior usable capacity')
  snapshot.bindings = [{ agentId: 'agent', sessionId: 'old-session', status: 'live' }]
  await sweep('w', snapshot)
  assert.equal(writes, 0, 'a binding from another session is not prior usability for this generation')
  snapshot.bindings[0].sessionId = 's1'
  snapshot.dispatch.diagnostics[0].reason = 'no_work_evidence_after_assignment'
  await sweep('w', snapshot)
  assert.equal(writes, 0, 'reachable ghost-window guard must not create an extra wake path')
  snapshot.dispatch.diagnostics[0].reason = 'stale_identity'
  await sweep('w', snapshot)
  assert.equal(writes, 1, 'matching durable binding permits cold-start loss detection')
})
