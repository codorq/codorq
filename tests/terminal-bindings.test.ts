import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService, type MemoryServiceOptions } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// The defaults MemoryService applies when constructed without options.
const SERVICE_DEFAULTS: MemoryServiceOptions = {
  redactSensitive: true,
  namespace: 'work',
  semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, vectorWeight: 0.7, ftsWeight: 0.3, commandTimeoutMs: 8000, httpTimeoutMs: 8000 },
  policy: 'default',
  sensitivity: 'private',
  agentWorktree: { enabled: true }
}

// Pane-evidence resolution cases declare their pane only for the proven session start, then retire
// it: resolution itself sees no tmux topology, so only runtime_session evidence can match.
type ProviderFixture = ReturnType<typeof providerProcessFixture>
const providerOptions = (provider: ProviderFixture) => ({
  tmuxRunner: (args: readonly string[]) => provider.evidence(args) ?? defaultTmuxRunner(args),
  processLister: provider.processLister,
  processStartTimeReader: provider.processStartTimeReader
})

test('createTerminalBinding inserts a row and rejects duplicates for (workspaceId, agentId)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev']
  })

  const b1 = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1,
    paneTitle: 'claude [dev]'
  })

  assert.ok(b1.id, 'created binding must have an id')
  assert.equal(b1.workspaceId, wsId)
  assert.equal(b1.agentId, agent.id)
  assert.equal(b1.tmuxSessionName, 'tns-codorq-ws-1')
  assert.equal(b1.tmuxWindowIndex, 0)
  assert.equal(b1.tmuxPaneIndex, 1)
  assert.equal(b1.paneTitle, 'claude [dev]')
  assert.equal(b1.status, 'live')

  await assert.rejects(
    service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id }),
    /UNIQUE constraint failed|duplicate key/i
  )

  await db.close()
})

test('getTerminalBinding returns null when no binding exists', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })

  const result = await service.getTerminalBinding('agent-missing', wsId)
  assert.equal(result, null)

  await db.close()
})

test('listTerminalBindings filters by workspaceId', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'WS A', paths: ['/a'] })
  await service.upsertWorkspaceAsync({ id: 'ws-b', title: 'WS B', paths: ['/b'] })

  const a1 = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'] })
  const a2 = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'] })
  const b1 = await service.registerAgentInstance({ workspaceId: 'ws-b', family: 'claude', roles: ['dev'] })

  await service.createTerminalBinding({ workspaceId: 'ws-a', agentId: a1.id })
  await service.createTerminalBinding({ workspaceId: 'ws-a', agentId: a2.id })
  await service.createTerminalBinding({ workspaceId: 'ws-b', agentId: b1.id })

  const listA = await service.listTerminalBindings('ws-a')
  assert.equal(listA.length, 2)
  assert.ok(listA.every(b => b.workspaceId === 'ws-a'))

  const listB = await service.listTerminalBindings('ws-b')
  assert.equal(listB.length, 1)
  assert.equal(listB[0].agentId, b1.id)

  await db.close()
})

test('createTerminalBinding marks the prior binding for a reused pane replaced once its agent is no longer live', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })
  const prior = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'] })
  const next = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'] })

  const priorBinding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: prior.id,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 3,
    paneTitle: 'cx-codorq-alpha reviewer gpt-5'
  })
  assert.equal(priorBinding.status, 'live')

  // The refused hijack (7d605c63) is the cross-workspace one, asserted in tests/hijack-pane.test.ts.
  // Retiring the prior holder keeps this test on the case its name describes — pane reuse after the
  // previous occupant is gone — rather than the live-holder displacement covered by
  // tests/pane-replacement-post-restart.test.ts.
  db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(prior.id)

  const nextBinding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: next.id,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 3,
    paneTitle: 'ag-codorq-alpha dev'
  })
  assert.equal(nextBinding.status, 'live')

  const allBindings = await service.listTerminalBindings(wsId)
  const supersededPrior = allBindings.find((binding) => binding.agentId === prior.id)
  assert.equal(supersededPrior?.status, 'replaced', 'prior binding to same pane must be marked replaced')

  const currentNext = await service.getTerminalBinding(next.id, wsId)
  assert.equal(currentNext?.status, 'live')

  await db.close()
})

test('createTerminalBinding leaves bindings for other panes untouched', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })
  const a1 = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const a2 = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })

  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: a1.id,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: a2.id,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 2
  })

  const a1Binding = await service.getTerminalBinding(a1.id, wsId)
  assert.equal(a1Binding?.status, 'live', 'pane-1 binding must remain live; pane-2 claim must not affect it')

  await db.close()
})

test('deleteTerminalBinding removes the row', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })

  const binding = await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id })
  assert.equal((await service.listTerminalBindings(wsId)).length, 1)

  await service.deleteTerminalBinding(binding.id)
  assert.equal((await service.listTerminalBindings(wsId)).length, 0)
  assert.equal(await service.getTerminalBinding(agent.id, wsId), null)

  await db.close()
})

test('touchLivenessAsync revives stale terminal binding for active session', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: namespacedPaneId(1), session: 'tns-codorq-ws-1', window: 0, index: 1, family: 'codex' }])
  const service = new MemoryService(db, { ...SERVICE_DEFAULTS, ...providerOptions(provider) })

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
  const session = service.startRuntimeSession({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'session-1'
  })
  const binding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session.sessionId,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })

  db.raw().prepare(`
    UPDATE terminal_bindings
    SET status = 'stale', last_heartbeat_at = NULL
    WHERE id = ?
  `).run(binding.id)

  await service.touchLivenessAsync(session.sessionId)

  const revived = await service.getTerminalBinding(agent.id, wsId)
  assert.equal(revived?.status, 'live')
  assert.ok(revived?.lastHeartbeatAt)

  await db.close()
})

test('touchLivenessAsync reattaches detached runtime session for present MCP agent', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const session = service.startRuntimeSession({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'session-1'
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session.sessionId,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })

  db.raw().prepare(`
    UPDATE sessions
    SET status = 'detached', agent_id = NULL
    WHERE id = ?
  `).run(session.sessionId)

  await service.touchLivenessAsync(session.sessionId)

  const revivedSession = await service.getRuntimeSessionByIdAsync(session.sessionId)
  assert.equal(revivedSession?.status, 'active')
  assert.equal(revivedSession?.agentId, agent.id)

  await db.close()
})

test('touchLivenessAsync revives stale agent binding when binding session id is missing', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: namespacedPaneId(1), session: 'tns-codorq-ws-1', window: 0, index: 1, family: 'codex' }])
  const service = new MemoryService(db, { ...SERVICE_DEFAULTS, ...providerOptions(provider) })

  const wsId = 'ws-1'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS 1', paths: ['/'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'] })
  const session = service.startRuntimeSession({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'session-1'
  })
  const binding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    tmuxSessionName: 'tns-codorq-ws-1',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })

  db.raw().prepare(`
    UPDATE terminal_bindings
    SET status = 'stale', last_heartbeat_at = NULL
    WHERE id = ?
  `).run(binding.id)

  await service.touchLivenessAsync(session.sessionId)

  const revived = await service.getTerminalBinding(agent.id, wsId)
  assert.equal(revived?.status, 'live')
  assert.equal(revived?.sessionId, session.sessionId)
  assert.ok(revived?.lastHeartbeatAt)

  await db.close()
})

test('resolveAgentForPaneEvidenceAsync resolves a known live runtime session by stable pane id', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: namespacedPaneId(3), session: 'tns-codorq-ws-runtime', window: 0, index: 3, family: 'claude' }])
  const service = new MemoryService(db, { ...SERVICE_DEFAULTS, ...providerOptions(provider) })

  const wsId = 'ws-runtime-pane'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Runtime Pane', paths: ['/runtime-pane'] })
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['reviewer'],
    metadata: { operatorCallsign: 'cl-codorq-gamma' }
  })
  const session = await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'runtime-pane-session',
    primaryPaneId: '%900003',
    tmuxSessionName: 'tns-codorq-ws-runtime',
    primaryWindowIndex: 0
  })
  provider.retire(namespacedPaneId(3))

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    workspaceId: wsId,
    family: 'claude',
    tmuxPane: '%900003'
  })

  assert.equal(resolved.ok, true)
  assert.equal(resolved.agentId, agent.id)
  assert.equal(resolved.sessionId, session.sessionId)
  assert.deepEqual(resolved.evidence, ['runtime_session.primaryPaneId'])

  await db.close()
})

test('resolveAgentForPaneEvidenceAsync resolves a known live runtime session by stable pane id without workspace hint', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: namespacedPaneId(2), session: 'tns-codorq', window: 1, index: 2, family: 'codex' }])
  const service = new MemoryService(db, { ...SERVICE_DEFAULTS, ...providerOptions(provider) })

  const wsId = 'ws-runtime-pane-any-workspace'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Runtime Pane Any Workspace', paths: ['/runtime-pane-any'] })
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'codex',
    roles: ['reviewer', 'qa'],
    metadata: { operatorCallsign: 'cx-codorq-beta' }
  })
  const session = await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'runtime-pane-any-session',
    primaryPaneId: '%900002',
    tmuxSessionName: 'tns-codorq',
    primaryWindowIndex: 1
  })
  provider.retire(namespacedPaneId(2))

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    family: 'codex',
    tmuxPane: '%900002'
  })

  assert.equal(resolved.ok, true)
  assert.equal(resolved.workspaceId, wsId)
  assert.equal(resolved.agentId, agent.id)
  assert.equal(resolved.sessionId, session.sessionId)
  assert.deepEqual(resolved.evidence, ['runtime_session.primaryPaneId'])

  await db.close()
})

test('resolveAgentForPaneEvidenceAsync refuses duplicate live runtime pane ambiguity', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: namespacedPaneId(9), session: 'tns-codorq', window: 0, index: 9, family: 'claude' }])
  const service = new MemoryService(db, { ...SERVICE_DEFAULTS, ...providerOptions(provider) })

  const wsId = 'ws-runtime-ambiguous'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Runtime Ambiguous', paths: ['/runtime-ambiguous'] })
  const first = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const second = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: first.id,
    sessionId: 'runtime-ambiguous-a',
    primaryPaneId: '%900009'
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: second.id,
    sessionId: 'runtime-ambiguous-b'
  })
  // Simulate historical corruption in the isolated fixture. New writes reject
  // this duplicate, but reads must still diagnose databases created before the guard.
  db.raw().prepare(`UPDATE sessions SET metadata_json = json_set(metadata_json, '$.primaryPaneId', ?) WHERE id = ?`)
    .run('%900009', 'runtime-ambiguous-b')

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    workspaceId: wsId,
    family: 'claude',
    tmuxPane: '%900009'
  })

  assert.equal(resolved.ok, false)
  assert.equal(resolved.reason, 'ambiguous_pane_evidence')
  assert.deepEqual(resolved.ambiguousAgentIds?.sort(), [first.id, second.id].sort())

  await db.close()
})

test('resolveAgentForPaneEvidenceAsync ignores agent rows that point at another agent runtime session', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: namespacedPaneId(526), session: 'tns-codorq', window: 1, index: 526, family: 'claude' }])
  const service = new MemoryService(db, { ...SERVICE_DEFAULTS, ...providerOptions(provider) })

  const wsId = 'ws-runtime-session-owner'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Runtime Session Owner', paths: ['/runtime-session-owner'] })
  const owner = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
  const staleAlias = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
  const session = await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: owner.id,
    sessionId: 'runtime-owner-session',
    primaryPaneId: '%900526',
    tmuxSessionName: 'tns-codorq',
    primaryWindowIndex: 1
  })
  provider.retire(namespacedPaneId(526))
  db.raw().prepare(`
    UPDATE agent_instances
    SET session_id = ?, status = 'active'
    WHERE id = ?
  `).run(session.sessionId, staleAlias.id)

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    workspaceId: wsId,
    family: 'claude',
    tmuxPane: '%900526'
  })

  assert.equal(resolved.ok, true)
  assert.equal(resolved.agentId, owner.id)
  assert.equal(resolved.sessionId, session.sessionId)
  assert.deepEqual(resolved.evidence, ['runtime_session.primaryPaneId'])

  await db.close()
})

test('resolveAgentForPaneEvidenceAsync prefers active runtime pane evidence over stale channel-state claim', async () => {
  const db = await createTestMemoryDb()
  const dataDir = join(tmpdir(), `codorq-pane-resolve-${Date.now()}`)
  const stateDir = join(dataDir, 'channel-state')
  mkdirSync(stateDir, { recursive: true })
  const priorStateDir = process.env.CODORQ_CHANNEL_STATE_DIR
  delete process.env.CODORQ_CHANNEL_STATE_DIR
  const provider = providerProcessFixture([{ id: namespacedPaneId(526), session: 'tns-codorq', window: 0, index: 526, family: 'claude' }])
  const service = new MemoryService(db, partialServiceOptions({
    ...providerOptions(provider),
    dataDir,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private'
  }))

  try {
    const wsId = 'ws-runtime-beats-stale-channel-state'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Runtime Beats Stale State', paths: ['/runtime-stale-state'] })
    const live = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['qa'],
      metadata: { operatorCallsign: 'cl-codorq-live' }
    })
    const expired = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['qa'],
      metadata: { operatorCallsign: 'cl-codorq-old' }
    })
    const session = await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: live.id,
      sessionId: 'live-runtime-session',
      primaryPaneId: '%900526',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 0
    })
    provider.retire(namespacedPaneId(526))
    writeFileSync(join(stateDir, 'claude-old.json'), JSON.stringify({
      agentId: expired.id,
      workspaceId: wsId,
      sessionId: 'expired-session',
      tmuxPane: '%900526',
      watchPid: 123
    }))

    const resolved = await service.resolveAgentForPaneEvidenceAsync({
      workspaceId: wsId,
      family: 'claude',
      tmuxPane: '%900526'
    })

    assert.equal(resolved.ok, true)
    assert.equal(resolved.agentId, live.id)
    assert.equal(resolved.sessionId, session.sessionId)
    assert.deepEqual(resolved.evidence, ['runtime_session.primaryPaneId'])
  } finally {
    if (priorStateDir === undefined) {
      delete process.env.CODORQ_CHANNEL_STATE_DIR
    } else {
      process.env.CODORQ_CHANNEL_STATE_DIR = priorStateDir
    }
    rmSync(dataDir, { recursive: true, force: true })
    await db.close()
  }
})

test('resolveAgentForPaneEvidenceAsync skips a heartbeat-stale ghost agent runtime_session for a live pane', async () => {
  const db = await createTestMemoryDb()
  // Small configured TTL: a heartbeat only ~1s old is stale under this 50ms TTL but would be fresh
  // under the 10-min default, proving the resolver honors the CONFIGURED agentHeartbeatTtlMs.
  const provider = providerProcessFixture([{ id: namespacedPaneId(527), session: 'tns-codorq', window: 0, index: 527, family: 'claude' }])
  const service = new MemoryService(db, partialServiceOptions({ ...providerOptions(provider), namespace: 'work', agentHeartbeatTtlMs: 50 }))

  const wsId = 'ws-stale-ghost-runtime-session'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Stale Ghost Runtime Session', paths: ['/stale-ghost-runtime'] })
  const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'] })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: ghost.id,
    sessionId: 'stale-ghost-session',
    primaryPaneId: '%900527',
    tmuxSessionName: 'tns-codorq',
    primaryWindowIndex: 0
  })
  provider.retire(namespacedPaneId(527))
  // Regression for 59745ef9 / pane %525: status stays 'active' but heartbeat lapsed past the
  // configured TTL -> heartbeat-stale ghost (the condition workspace_idle_report flags stale_identity).
  // agent.lastHeartbeatAt derives from sessionUpdatedAt || agentUpdatedAt, so age both ~1s (stale at
  // the 50ms configured TTL, fresh at the default). Its runtime_session.primaryPaneId must NOT win.
  const agedTs = new Date(Date.now() - 1000).toISOString()
  db.raw().prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(agedTs, 'stale-ghost-session')
  // A ghost has no live process either; the proven start recorded the fixture's live provider pid.
  db.raw().prepare(`UPDATE sessions SET pid = NULL WHERE id = ?`).run('stale-ghost-session')
  db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(agedTs, ghost.id)

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    workspaceId: wsId,
    family: 'claude',
    tmuxPane: '%900527'
  })

  assert.equal(resolved.ok, false)
  assert.equal(resolved.reason, 'no_matching_pane_evidence')
  await db.close()
})

test('resolveAgentForPaneEvidenceAsync keeps an agent whose heartbeat lapsed but whose session process is alive', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: namespacedPaneId(528), session: 'tns-codorq', window: 0, index: 528, family: 'claude' }])
  const service = new MemoryService(db, {
    ...providerOptions(provider),
    namespace: 'work',
    agentHeartbeatTtlMs: 50,
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'public',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  })

  const wsId = 'ws-live-pid-lapsed-heartbeat'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Live Pid Lapsed Heartbeat', paths: ['/live-pid-lapsed'] })
  const working = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'] })
  const session = await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: working.id,
    sessionId: 'live-pid-session',
    primaryPaneId: '%900528',
    tmuxSessionName: 'tns-codorq',
    primaryWindowIndex: 0,
    pid: process.pid
  })
  provider.retire(namespacedPaneId(528))
  // Same shape as the ghost case above — heartbeat aged past the configured TTL — but this identity's
  // own process is still running. Treating a lapsed heartbeat alone as proof of death is what left
  // working agents unbound with no_matching_pane_evidence (64b414b3); an alive session pid is
  // evidence a ghost cannot fake, so it must keep the candidate.
  const agedTs = new Date(Date.now() - 1000).toISOString()
  db.raw().prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(agedTs, 'live-pid-session')
  db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(agedTs, working.id)

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    workspaceId: wsId,
    family: 'claude',
    tmuxPane: '%900528'
  })

  assert.equal(resolved.ok, true)
  assert.equal(resolved.agentId, working.id)
  assert.equal(resolved.sessionId, session.sessionId)
  assert.deepEqual(resolved.evidence, ['runtime_session.primaryPaneId'])
  await db.close()
})

test('resolveAgentForPaneEvidenceAsync finds a live terminal binding from a bare pane id', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    // Bindings store coordinates, never a %paneId, so a caller that knows only $TMUX_PANE needs the
    // pane list to translate it before the binding scan can see its own live binding (64b414b3).
    redactSensitive: false,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'public',
    tmuxRunner: (args: readonly string[]) => args[0] === 'list-panes'
      ? { status: 0, stdout: '%900529\ttns-codorq-bare\t2\t4\tcl-codorq-beta dev\t/tmp\tnode\n', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }
  })

  const wsId = 'ws-binding-from-bare-pane-id'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Binding From Bare Pane Id', paths: ['/binding-bare-pane'] })
  const bound = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: bound.id,
    tmuxSessionName: 'tns-codorq-bare',
    tmuxWindowIndex: 2,
    tmuxPaneIndex: 4,
    paneTitle: 'cl-codorq-beta dev'
  })

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    workspaceId: wsId,
    family: 'claude',
    tmuxPane: '%900529'
  })

  assert.equal(resolved.ok, true)
  assert.equal(resolved.agentId, bound.id)
  assert.deepEqual(resolved.evidence, ['terminal_bindings.tmuxCoordinate'])
  await db.close()
})

test('resolveAgentForPaneEvidenceAsync resolves Antigravity replacement binding on reused pane', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)

  const wsId = 'ws-ag-replacement'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'AG Replacement', paths: ['/ag-replacement'] })
  const staleClaude = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
  const antigravity = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'] })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: staleClaude.id,
    tmuxSessionName: 'tns-codorq-ws-ag',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 17,
    paneTitle: 'cl-?-?-99 dev'
  })
  // Retiring the previous Claude occupant keeps this test on plain pane reuse; a cross-workspace
  // claimant is refused instead (tests/hijack-pane.test.ts).
  db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(staleClaude.id)
  const replacement = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: antigravity.id,
    tmuxSessionName: 'tns-codorq-ws-ag',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 17,
    paneTitle: 'ag-codorq-alpha dev'
  })

  const resolved = await service.resolveAgentForPaneEvidenceAsync({
    workspaceId: wsId,
    family: 'antigravity',
    tmuxSessionName: 'tns-codorq-ws-ag',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 17
  })

  assert.equal(replacement.status, 'live')
  assert.equal(resolved.ok, true)
  assert.equal(resolved.agentId, antigravity.id)
  assert.deepEqual(resolved.evidence, ['terminal_bindings.tmuxCoordinate'])

  await db.close()
})

// Task 07dd15d8: terminal_bindings.session_id was found holding 'codorq:1.7' -- a tmux pane
// TARGET -- on an agent whose binding pointed at a different pane. Session ids and pane
// coordinates were interchangeable plain strings, so nothing objected at any boundary.
test('createTerminalBinding refuses a tmux pane target or pane id as a sessionId', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  const wsId = 'ws-session-id-shape'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS', paths: ['/'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })

  for (const bad of ['codorq:1.7', 'codorq:1', '%679']) {
    await assert.rejects(
      () => service.createTerminalBinding({
        workspaceId: wsId,
        agentId: agent.id,
        sessionId: bad,
        tmuxSessionName: 'tns-codorq-ws',
        tmuxWindowIndex: 1,
        tmuxPaneIndex: 7
      }),
      /pane target or pane id/,
      `a pane-shaped sessionId (${bad}) must be refused, not persisted`
    )
  }
})

test('createTerminalBinding still accepts an ordinary opaque session id', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  const wsId = 'ws-session-id-ok'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS', paths: ['/'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })

  const sessionId = '95007c41-f885-4fe8-bad0-fa63d34cdd48'
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId })

  const binding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: 'tns-codorq-ws',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 7
  })

  assert.equal(binding.sessionId, sessionId)
  assert.equal(binding.status, 'live')
})
