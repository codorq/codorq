import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

const TTL = 30 * 60 * 1000
const TEST_DATA_DIR = testFixturePath('binding-materialize')

// Mock tmux `list-panes -a` so resolveTmuxPaneByIdAsync can map a primaryPaneId to coords
// without a live tmux server. Format mirrors listAllPaneSnapshots:
// #{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_title}\t#{pane_current_path}
function paneRunner(panes: Array<{ paneId: string; session: string; window: number; pane: number; title?: string }>, family = 'claude') {
  const runner = (args: string[]) => {
    if (args[0] === 'list-panes') {
      const stdout = panes
        .map((p) => `${p.paneId}\t${p.session}\t${p.window}\t${p.pane}\t${p.title || ''}\t/tmp/ws\t${family}\t${process.pid}\t0`)
        .join('\n')
      return { status: 0, stdout, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return Object.assign(runner, { family })
}

async function newService(
  tmuxRunner: (args: string[]) => { status: number; stdout: string; stderr: string },
  dataDir = TEST_DATA_DIR,
  runtimeLogger?: unknown
) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir,
    agentHeartbeatTtlMs: TTL,
    tmuxRunner,
    processLister: () => [{ pid: process.pid, ppid: 1, command: (tmuxRunner as any).family }],
    processStartTimeReader: () => '2020-01-01T00:00:00.000Z',
    runtimeLogger
  } as any)
  return { db, service }
}

function warnCapturingLogger() {
  const warnings: Array<{ event: string; data: Record<string, unknown> }> = []
  const logger = {
    debug: () => {},
    info: () => {},
    warn: (_component: string, event: string, data?: Record<string, unknown>) => {
      warnings.push({ event, data: data || {} })
    },
    error: () => {}
  }
  return { logger, warnings }
}

test('session_start binding materialize: agent with only a runtime session gets a live terminal binding from pane evidence', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900525', session: 'tns-codorq-ws', window: 0, pane: 1, title: 'cl-codorq-zeta dev' }
  ]))
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })

    // session_start with primaryPaneId must materialize the binding centrally. The observed
    // post-restart gap was callers succeeding at session_start while forgetting the follow-up
    // binding repair, leaving the wake/dispatch path with missing_binding.
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'sess-zeta',
      primaryPaneId: '%900525',
      tmuxSessionName: 'tns-codorq-ws'
    })

    const autoBinding = await service.getTerminalBinding(agent.id, workspaceId)
    assert.ok(autoBinding, 'session_start must materialize a binding from pane evidence')
    assert.equal(autoBinding!.status, 'live')
    assert.equal(autoBinding!.tmuxSessionName, 'tns-codorq-ws')
    assert.equal(autoBinding!.tmuxPaneIndex, 1)

    const binding = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'sess-zeta',
      primaryPaneId: '%900525',
      tmuxSessionName: 'tns-codorq-ws'
    })

    assert.ok(binding, 'a binding must be materialized from pane evidence')
    assert.equal(binding!.status, 'live')
    assert.equal(binding!.tmuxSessionName, 'tns-codorq-ws')
    assert.equal(binding!.tmuxPaneIndex, 1)

    const stored = await service.getTerminalBinding(agent.id, workspaceId)
    assert.ok(stored && stored.status === 'live', 'the wake path (getTerminalBinding) now finds a live binding')
    assert.equal(stored!.tmuxPaneIndex, 1)

    // AC1/AC3: workspace_idle_report (getDispatchableAgentsAsync) must report the agent
    // dispatchable from the fresh session pane evidence, not no_current_channel_state.
    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(workspaceId)
    assert.ok(dispatchable.some((a) => a.id === agent.id), 'agent must be dispatchable after session_start + binding')
    const noChannelState = diagnostics.find((d) => d.agentId === agent.id && d.reason === 'no_current_channel_state')
    assert.equal(noChannelState, undefined, 'must not be flagged no_current_channel_state when its session is fresh')
  } finally {
    await db.close()
  }
})

test('session_start binding materialize: a pre-existing live binding is returned without duplication', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900007', session: 'tns-codorq-ws', window: 0, pane: 3 }
  ]))
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      tmuxSessionName: 'tns-codorq-ws',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 3
    })

    const result = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: agent.id,
      primaryPaneId: '%900007'
    })
    assert.ok(result && result.status === 'live')
    const all = (await service.listTerminalBindings(workspaceId)).filter((b) => b.agentId === agent.id && b.status !== 'replaced')
    assert.equal(all.length, 1, 'no duplicate live binding is created when one already exists')
  } finally {
    await db.close()
  }
})

test('session_start binding materialize: repairs a live binding that has no tmux wake target', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900525', session: 'tns-codorq-ws', window: 0, pane: 4, title: 'cl-codorq-zeta dev' }
  ]))
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    // A live binding row with NO tmux coordinates — the wake path cannot build a target from it.
    await service.createTerminalBinding({ workspaceId, agentId: agent.id })
    const before = await service.getTerminalBinding(agent.id, workspaceId)
    assert.ok(before && before.status === 'live' && before.tmuxSessionName == null, 'precondition: live binding without tmux target')

    const repaired = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: agent.id,
      primaryPaneId: '%900525',
      tmuxSessionName: 'tns-codorq-ws'
    })

    assert.ok(repaired, 'a coordinate-less live binding must be repaired into a usable wake target')
    assert.equal(repaired!.tmuxSessionName, 'tns-codorq-ws')
    assert.equal(repaired!.tmuxPaneIndex, 4)
    const all = (await service.listTerminalBindings(workspaceId)).filter((b) => b.agentId === agent.id && b.status !== 'replaced')
    assert.equal(all.length, 1, 'repair updates in place; no duplicate live binding')
    assert.equal(all[0].tmuxPaneIndex, 4)
  } finally {
    await db.close()
  }
})

test('session_start binding materialize: repoints a live binding that targets a stale pane to the current pane', async () => {
  // Resume/rebind: agent had a live binding at pane 1, then session_start carries the current
  // pane (%900525 -> pane 4). The binding must be repointed so the wake path targets the current pane.
  const { db, service } = await newService(paneRunner([
    { paneId: '%900525', session: 'tns-codorq-ws', window: 0, pane: 4, title: 'cl-codorq-zeta dev' }
  ]))
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      tmuxSessionName: 'tns-codorq-ws',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const repaired = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: agent.id,
      primaryPaneId: '%900525',
      tmuxSessionName: 'tns-codorq-ws'
    })

    assert.ok(repaired, 'a stale-target live binding must be repointed to the current pane')
    assert.equal(repaired!.tmuxPaneIndex, 4, 'binding must target the current pane (4), not the stale pane (1)')
    const all = (await service.listTerminalBindings(workspaceId)).filter((b) => b.agentId === agent.id && b.status !== 'replaced')
    assert.equal(all.length, 1, 'repoint updates in place; no duplicate live binding')
    assert.equal(all[0].tmuxPaneIndex, 4)
  } finally {
    await db.close()
  }
})

test('session_start binding materialize: returns null when the pane id cannot be resolved (no false binding)', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900999', session: 'tns-codorq-ws', window: 0, pane: 0 }
  ]))
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })

    const result = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: agent.id,
      primaryPaneId: '%900525'
    })
    assert.equal(result, null, 'an unresolvable pane id must not fabricate a binding')
    assert.equal(await service.getTerminalBinding(agent.id, workspaceId), null)
  } finally {
    await db.close()
  }
})

test('session_start binding materialize: repairs a stale or transport_dead binding instead of creating a duplicate', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900525', session: 'tns-codorq-ws', window: 0, pane: 4, title: 'cl-codorq-zeta dev' }
  ]))
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    const binding = await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      tmuxSessionName: 'tns-codorq-ws',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    // Simulate status transition to stale
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET status = 'stale', last_heartbeat_at = NULL
      WHERE id = ?
    `).run(binding.id)

    const repaired = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: agent.id,
      primaryPaneId: '%900525',
      tmuxSessionName: 'tns-codorq-ws'
    })

    assert.ok(repaired, 'a stale binding must be repaired and reactivated')
    assert.equal(repaired!.status, 'live')
    assert.equal(repaired!.tmuxPaneIndex, 4)
    const all = (await service.listTerminalBindings(workspaceId)).filter((b) => b.agentId === agent.id && b.status !== 'replaced')
    assert.equal(all.length, 1, 'repair updates stale binding in place; no duplicate or unique index violation')
    assert.equal(all[0].id, binding.id)
  } finally {
    await db.close()
  }
})

test('session_start binding materialize: explicit retirement allows a same-pane replacement', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900914', session: 'tns-codorq-samplesite', window: 1, pane: 2, title: 'cl-samplesi-zeta dev' }
  ]))
  try {
    const workspaceId = 'samplesite'
    service.upsertWorkspace({ id: workspaceId, title: 'SampleSite', paths: ['/tmp/samplesite'] })
    const older = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    const newer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer', 'dev'] })

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: older.id,
      sessionId: 'sess-zeta',
      primaryPaneId: '%900914',
      tmuxSessionName: 'tns-codorq-samplesite',
      primaryWindowIndex: 1
    })
    await service.unregisterAgentInstanceAsync(older.id, 'rotate', newer.id)
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: newer.id,
      sessionId: 'sess-gamma',
      primaryPaneId: '%900914',
      tmuxSessionName: 'tns-codorq-samplesite',
      primaryWindowIndex: 1
    })

    const binding = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: newer.id,
      sessionId: 'sess-gamma',
      primaryPaneId: '%900914',
      tmuxSessionName: 'tns-codorq-samplesite',
      tmuxWindowIndex: 1
    })

    assert.ok(binding, 'newer agent should keep the current same-pane binding')
    assert.equal(binding!.agentId, newer.id)
    const bindings = await service.listTerminalBindings(workspaceId)
    const olderBinding = bindings.find((entry) => entry.agentId === older.id)
    const newerBinding = bindings.find((entry) => entry.agentId === newer.id && entry.status === 'live')
    assert.equal(olderBinding?.status, 'replaced', 'older same-pane binding must be replaced')
    assert.ok(newerBinding, 'newer same-pane binding must remain live')

    const newerSession = await service.getRuntimeSessionByIdAsync('sess-gamma')
    const olderSessionRow = db.raw().prepare('SELECT status, agent_id FROM sessions WHERE id = ?').get('sess-zeta') as any
    assert.equal(olderSessionRow?.status, 'detached', 'older same-pane runtime session must be detached')
    assert.equal(olderSessionRow?.agent_id, null, 'older same-pane runtime session must no longer claim an agent')
    assert.equal(newerSession?.status, 'active', 'newer same-pane runtime session must remain active')

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(workspaceId)
    assert.ok(dispatchable.some((agent) => agent.id === newer.id), 'newer same-pane agent must be dispatchable')
    const newerDiag = diagnostics.find((diag) => diag.agentId === newer.id)
    assert.equal(newerDiag, undefined, 'newer same-pane agent must not be flagged duplicate_identity')
  } finally {
    await db.close()
  }
})

test('session_start binding materialize: fresh session evidence overrides stale same-agent channel-state session id', async () => {
  const dataDir = testFixturePath('codorq-binding-materialize-stale-channel-state')
  const stateDir = join(dataDir, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })

  const { db, service } = await newService(paneRunner([
    { paneId: '%900909', session: 'tns-codorq-samplesite', window: 1, pane: 9 }
  ], 'codex'), dataDir)
  try {
    const workspaceId = 'samplesite'
    service.upsertWorkspace({ id: workspaceId, title: 'SampleSite', paths: ['/tmp/samplesite'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['reviewer', 'qa'] })

    writeFileSync(join(stateDir, 'codex-stale-session.json'), JSON.stringify({
      agentId: agent.id,
      workspaceId,
      sessionId: 'codex-56773',
      tmuxPane: '%900909',
      watchPid: process.pid
    }))

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'codex-reviewqa-1040-20260621-1458',
      primaryPaneId: '%900909',
      tmuxSessionName: 'tns-codorq-samplesite',
      primaryWindowIndex: 1
    })

    const binding = await service.getTerminalBinding(agent.id, workspaceId)
    assert.equal(binding?.sessionId, 'codex-reviewqa-1040-20260621-1458')

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(workspaceId)
    assert.ok(dispatchable.some((entry) => entry.id === agent.id), 'fresh session_start pane evidence must keep the agent dispatchable')
    const diagnostic = diagnostics.find((entry) => entry.agentId === agent.id)
    assert.equal(diagnostic, undefined, 'stale same-agent channel-state session id must not produce no_current_occupant_confirmation')

    const myWork = await service.workspaceMyWork(workspaceId, agent.id)
    assert.equal(myWork.ok, true, 'workspace_my_work must not reject the fresh session_start identity')
  } finally {
    await db.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('session_start binding materialize: a dot-suffixed pane title is not adopted and the surviving duplicate is flagged', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900008', session: 'tns-codorq-samplesite', window: 1, pane: 4, title: 'cx-samplesi-alpha dev · idle' },
    { paneId: '%900009', session: 'tns-codorq-samplesite', window: 1, pane: 5, title: 'cx-samplesi-alpha.20 DQ · idle' }
  ], 'codex'))
  try {
    const workspaceId = 'samplesite'
    service.upsertWorkspace({ id: workspaceId, title: 'SampleSite', paths: ['/tmp/samplesite'] })
    const alpha = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-samplesi-alpha', operatorLabel: 'cx-samplesi-alpha' }
    })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: alpha.id,
      sessionId: 'codex-alpha-session',
      primaryPaneId: '%900008',
      tmuxSessionName: 'tns-codorq-samplesite',
      primaryWindowIndex: 1
    })

    const zeta = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'codex-zeta-session'
    })
    db.raw().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        ...(zeta.metadata || {}),
        namespace: 'work',
        displayName: 'cx-samplesi-alpha',
        operatorLabel: 'cx-samplesi-alpha',
        operatorCallsign: 'cx-samplesi-alpha'
      }),
      zeta.id
    )

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: zeta.id,
      sessionId: 'codex-zeta-session',
      primaryPaneId: '%900009',
      tmuxSessionName: 'tns-codorq-samplesite',
      primaryWindowIndex: 1
    })

    // d9b07ca (task 3b1f0317) deliberately forbids adopting a dot-suffixed pane
    // title as a durable identity: `<label>.<n>` is exactly the collision-fallback
    // shape whose adoption pollutes an agent's durable label. The
    // reconciliation must therefore REFUSE the '.20' remap this test previously
    // expected; zeta keeps a non-dot label (argued in task 73315d0c before the
    // change - this assertion encoded the retired behaviour).
    const repaired = await service.getAgentInstanceByIdAsync(zeta.id)
    assert.ok(repaired?.displayName && !repaired.displayName.includes('.'), 'a dot-suffixed pane title must not become a durable displayName')
    assert.ok(repaired?.operatorLabel && !repaired.operatorLabel.includes('.'), 'a dot-suffixed pane title must not become a durable operatorLabel')

    // Post-d9b07ca the duplicate is flagged, not silently repaired: two live agents
    // claiming one callsign is an incident state, and the way back is a real
    // agent_register, not a pane-title adoption. The diagnostic is the correct
    // surface for it (previously this test expected auto-repair via adoption).
    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(workspaceId)
    assert.ok(!dispatchable.some((entry) => entry.id === zeta.id), 'a hand-forged duplicate label must not be dispatchable')
    assert.equal(
      diagnostics.find((entry) => entry.agentId === zeta.id)?.reason,
      'duplicate_identity',
      'the surviving duplicate must be flagged as duplicate_identity, loudly'
    )
  } finally {
    await db.close()
  }
})

test('session_start duplicate label remediation names stale duplicate instead of repeating session_start', async () => {
  const dataDir = testFixturePath('codorq-binding-materialize-duplicate-label-remediation')
  const stateDir = join(dataDir, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })

  const { db, service } = await newService(paneRunner([
    { paneId: '%900008', session: 'tns-codorq-samplesite', window: 1, pane: 4, title: 'cx-samplesi-alpha dev · idle' },
    { paneId: '%900009', session: 'tns-codorq-samplesite', window: 1, pane: 5, title: 'cx-samplesi-alpha dev · idle' }
  ], 'codex'), dataDir)
  try {
    const workspaceId = 'samplesite'
    service.upsertWorkspace({ id: workspaceId, title: 'SampleSite', paths: ['/tmp/samplesite'] })
    const prior = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-samplesi-alpha', operatorLabel: 'cx-samplesi-alpha' }
    })
    const current = { id: 'codex-samplesite-30' }
    const now = new Date().toISOString()
    db.raw().prepare(`
      INSERT INTO agent_instances (
        id, workspace_id, family, display_name, role_json, session_id, is_lead,
        lead_state, status, registered_at, updated_at, expires_at, metadata_json
      ) VALUES (?, ?, 'codex', ?, ?, NULL, 0, NULL, 'active', ?, ?, NULL, ?)
    `).run(
      current.id,
      workspaceId,
      'cx-samplesi-alpha',
      JSON.stringify(['dev']),
      now,
      now,
      JSON.stringify({
        namespace: 'work',
        displayName: 'cx-samplesi-alpha',
        operatorLabel: 'cx-samplesi-alpha',
        operatorCallsign: 'cx-samplesi-alpha'
      })
    )

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: prior.id,
      sessionId: 'codex-samplesite-20',
      primaryPaneId: '%900008',
      tmuxSessionName: 'tns-codorq-samplesite',
      primaryWindowIndex: 1
    })
    await service.createTerminalBinding({
      workspaceId,
      agentId: prior.id,
      sessionId: 'codex-samplesite-20',
      tmuxSessionName: 'tns-codorq-samplesite',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 4,
      paneTitle: 'cx-samplesi-alpha dev · idle'
    })
    writeFileSync(join(stateDir, 'codex-samplesite-20.json'), JSON.stringify({
      agentId: prior.id,
      workspaceId,
      sessionId: 'codex-samplesite-20',
      tmuxPane: 'tns-codorq-samplesite:1.4',
      watchPid: process.pid
    }))
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: current.id,
      sessionId: 'codex-samplesite-30',
      primaryPaneId: '%900009',
      tmuxSessionName: 'tns-codorq-samplesite',
      primaryWindowIndex: 1
    })

    const work = await service.workspaceMyWork(workspaceId, current.id)
    assert.equal(work.ok, false)
    assert.equal(work.errorCode, 'agent_not_dispatchable')
    assert.equal(work.presenceRemediation?.reason, 'duplicate_identity')
    assert.match(work.presenceRemediation?.requiredAction || '', new RegExp(prior.id))
    assert.doesNotMatch(work.presenceRemediation?.requiredAction || '', /session_start/)
  } finally {
    await db.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('workspace_my_work refuses stale self agent id after same-pane replacement', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900684', session: 'tns-codorq-runtime', window: 0, pane: 8, title: 'cx-codorq-545 dev' }
  ], 'codex'))
  try {
    const workspaceId = 'codorq-runtime'
    service.upsertWorkspace({ id: workspaceId, title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })
    const stale = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-codorq-beta', operatorLabel: 'cx-codorq-beta' }
    })
    const current = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-codorq-545', operatorLabel: 'cx-codorq-545' }
    })

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: stale.id,
      sessionId: 'codex-codorq-runtime-166-session',
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })
    await service.unregisterAgentInstanceAsync(stale.id, 'rotate', current.id)
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: current.id,
      sessionId: 'codex-codorq-runtime-171-session',
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })

    const listId = `work::workspace-${workspaceId}`
    service.createTask({
      listId,
      title: 'Assigned to current pane occupant',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: current.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    // Reconstruct the legacy active-but-replaced row for this historical read-path regression.
    db.raw().prepare("UPDATE agent_instances SET status = 'active' WHERE id = ?").run(stale.id)
    const staleWork = await service.workspaceMyWork(workspaceId, stale.id)
    assert.equal(staleWork.ok, false)
    assert.equal(staleWork.errorCode, 'stale_self_identity')
    assert.equal(staleWork.suggestedAgentId, current.id)
    assert.match(staleWork.message, /replaced on its terminal pane/)

    const currentWork = await service.workspaceMyWork(workspaceId, current.id)
    assert.equal(currentWork.ok, true)
    assert.ok(currentWork.assignedToMe.some((task) => task.title === 'Assigned to current pane occupant'))
  } finally {
    await db.close()
  }
})

test('workspace_my_work ignores newer historical replaced self binding when a live binding exists', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900684', session: 'tns-codorq-runtime', window: 0, pane: 8, title: 'cx-codorq-current dev' }
  ], 'codex'))
  try {
    const workspaceId = 'codorq-runtime'
    service.upsertWorkspace({ id: workspaceId, title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })
    const current = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-codorq-current', operatorLabel: 'cx-codorq-current' }
    })
    const replacement = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-codorq-replacement', operatorLabel: 'cx-codorq-replacement' }
    })

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: current.id,
      sessionId: 'current-live-session',
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })

    const later = new Date(Date.now() + 60_000).toISOString()
    db.raw().prepare(`
      INSERT INTO terminal_bindings (
        id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index,
        tmux_pane_index, pane_title, last_heartbeat_at, status, replaced_by_agent_id,
        created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'replaced', ?, ?, ?)
    `).run(
      'historical-replaced-current',
      workspaceId,
      current.id,
      null,
      'codorq-runtime',
      0,
      7,
      'cx-codorq-current old',
      later,
      replacement.id,
      later,
      later
    )

    const listId = `work::workspace-${workspaceId}`
    service.createTask({
      listId,
      title: 'Assigned to current live binding',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: current.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const currentWork = await service.workspaceMyWork(workspaceId, current.id)
    assert.equal(currentWork.ok, true)
    assert.ok(currentWork.assignedToMe.some((task) => task.title === 'Assigned to current live binding'))
  } finally {
    await db.close()
  }
})

test('workspace_my_work trusts current channel-state over circular historical replaced bindings', async () => {
  const dataDir = join(TEST_DATA_DIR, 'circular-stale-self')
  const stateDir = join(dataDir, 'channel-state')
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })
  const { db, service } = await newService(paneRunner([
    { paneId: '%900003', session: 'tns-codorq', window: 1, pane: 2, title: 'cl-codorq-561 DRQ' }
  ]), dataDir)
  try {
    const workspaceId = 'codorq-runtime'
    service.upsertWorkspace({ id: workspaceId, title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })
    const current = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer', 'qa'],
      metadata: { displayName: 'cl-codorq-561', operatorLabel: 'cl-codorq-561' }
    })
    const staleReplacement = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer', 'qa'],
      metadata: { displayName: 'cl-codorq-568', operatorLabel: 'cl-codorq-568' }
    })

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: current.id,
      sessionId: 'claude-481-session',
      primaryPaneId: '%900003',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1
    })
    // Historical replacement fixtures now retire the previous owner explicitly.
    await service.unregisterAgentInstanceAsync(current.id, 'rotate', staleReplacement.id)
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: staleReplacement.id,
      sessionId: 'claude-486-session',
      primaryPaneId: '%900003',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1
    })

    const now = new Date(Date.now() + 60_000).toISOString()
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET status = 'replaced', replaced_by_agent_id = ?, updated_at = ?
      WHERE workspace_id = ? AND agent_id = ?
    `).run(staleReplacement.id, now, workspaceId, current.id)
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET status = 'replaced', replaced_by_agent_id = ?, updated_at = ?
      WHERE workspace_id = ? AND agent_id = ?
    `).run(current.id, now, workspaceId, staleReplacement.id)

    writeFileSync(join(stateDir, 'claude-481-session.json'), JSON.stringify({
      agent: 'claude',
      agentId: current.id,
      agentIdResolutionSource: 'agent-register',
      sessionId: 'claude-481-session',
      tmuxPane: '%900003',
      workspaceId,
      projectPath: '/tmp/codorq-runtime',
      updatedAt: new Date().toISOString()
    }))

    // Historical corruption fixture: the old row still reported active after replacement.
    db.raw().prepare("UPDATE agent_instances SET status = 'active', session_id = ? WHERE id = ?").run('claude-481-session', current.id)
    const listId = `work::workspace-${workspaceId}`
    service.createTask({
      listId,
      title: 'Assigned to current channel-state occupant',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: current.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    // A queue observer cannot revive the detached historical session. The already-bound
    // recipient must recover directly, without retiring the other row or restarting here.
    const before = await service.getRuntimeSessionByIdAsync('claude-481-session')
    assert.equal((await service.workspaceMyWork(workspaceId, current.id)).ok, false)
    assert.equal((await service.getRuntimeSessionByIdAsync('claude-481-session'))?.status, before?.status)
    const currentWork = await service.withMcpSession('current-recipient', undefined, 'claude-481-session')
      .workspaceMyWork(workspaceId, current.id, 10, { callerVerified: true })
    assert.equal(currentWork.ok, true)
    assert.ok(currentWork.assignedToMe.some((task) => task.title === 'Assigned to current channel-state occupant'))

    const staleWork = await service.workspaceMyWork(workspaceId, staleReplacement.id)
    assert.equal(staleWork.ok, false)
    assert.equal(staleWork.errorCode, 'agent_not_active')
  } finally {
    await db.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('workspace_my_work allows agent to check in on a new pane after historical replacement', async () => {
  const { db, service } = await newService(paneRunner([
    { paneId: '%900684', session: 'tns-codorq-runtime', window: 0, pane: 8, title: 'cx-codorq-545 dev' },
    { paneId: '%900685', session: 'tns-codorq-runtime', window: 0, pane: 9, title: 'cx-codorq-beta dev' }
  ], 'codex'))
  try {
    const workspaceId = 'codorq-runtime'
    service.upsertWorkspace({ id: workspaceId, title: 'Codorq Runtime', paths: ['/tmp/codorq-runtime'] })
    const stale = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-codorq-beta', operatorLabel: 'cx-codorq-beta' }
    })
    const current = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      metadata: { displayName: 'cx-codorq-545', operatorLabel: 'cx-codorq-545' }
    })

    // Start stale agent session on pane %900684
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: stale.id,
      sessionId: 'stale-session-1',
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })

    // Explicit retirement precedes replacement on pane %900684.
    await service.unregisterAgentInstanceAsync(stale.id, 'rotate', current.id)
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: current.id,
      sessionId: 'current-session-1',
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })

    // Now start stale agent session on a new pane %900685
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: stale.id,
      sessionId: 'stale-session-2',
      primaryPaneId: '%900685',
      tmuxSessionName: 'tns-codorq-runtime',
      primaryWindowIndex: 0
    })

    // Now workspace_my_work should succeed for stale agent
    const staleWork = await service.workspaceMyWork(workspaceId, stale.id)
    if (!staleWork.ok) {
      console.log('DEBUG STALEWORK:', JSON.stringify(staleWork, null, 2))
    }
    assert.equal(staleWork.ok, true)
  } finally {
    await db.close()
  }
})

test('pane evidence takeover from a different live agent is rejected before mutation', async () => {
  // Repro: `tmux display-message` resolves the attached client's active pane,
  // not the caller's, so a background agent can claim a pane a different live agent occupies. The
  // takeover must be rejected before either the live session or its binding changes.
  const { logger, warnings } = warnCapturingLogger()
  const { db, service } = await newService(paneRunner([
    { paneId: '%900700', session: 'tns-codorq-runtime', window: 0, pane: 1, title: 'cl-codorq-holder dev' }
  ]), TEST_DATA_DIR, logger)
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const holder = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    const intruder = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: holder.id,
      sessionId: 'sess-holder',
      primaryPaneId: '%900700',
      tmuxSessionName: 'tns-codorq-runtime'
    })
    assert.equal((await service.getTerminalBinding(holder.id, workspaceId))?.status, 'live')

    await assert.rejects(service.startRuntimeSessionAsync({
      workspaceId,
      agentId: intruder.id,
      sessionId: 'sess-intruder',
      primaryPaneId: '%900700',
      tmuxSessionName: 'tns-codorq-runtime'
    }), /already bound/)

    const collisions = warnings.filter((entry) => entry.event === 'terminal-binding-pane-collision')
    assert.equal(collisions.length, 0, 'the conflicting write must never reach binding replacement')

    const intruderBinding = await service.getTerminalBinding(intruder.id, workspaceId)
    assert.equal(intruderBinding, null)
    assert.equal((await service.getTerminalBinding(holder.id, workspaceId))?.status, 'live')
  } finally {
    await db.close()
  }
})

test('pane reclaim from a genuinely expired owner is not reported as a collision', async () => {
  const { logger, warnings } = warnCapturingLogger()
  const { db, service } = await newService(paneRunner([
    { paneId: '%900701', session: 'tns-codorq-runtime', window: 0, pane: 2, title: 'cl-codorq-expired dev' }
  ]), TEST_DATA_DIR, logger)
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const expiredOwner = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    const successor = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: expiredOwner.id,
      sessionId: 'sess-expired',
      primaryPaneId: '%900701',
      tmuxSessionName: 'tns-codorq-runtime'
    })

    db.raw().prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(expiredOwner.id)

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: successor.id,
      sessionId: 'sess-successor',
      primaryPaneId: '%900701',
      tmuxSessionName: 'tns-codorq-runtime'
    })

    assert.deepEqual(
      warnings.filter((entry) => entry.event === 'terminal-binding-pane-collision'),
      [],
      'an expired owner is a normal reclaim, not a collision worth alarming on'
    )
    const reclaimed = await service.getTerminalBinding(successor.id, workspaceId)
    assert.equal(reclaimed?.status, 'live')
    assert.equal(reclaimed?.agentId, successor.id)
  } finally {
    await db.close()
  }
})

test('same session re-reporting its own pane is not reported as a collision', async () => {
  // agent_register is idempotent and the skill tells agents to re-register on every check-in, so
  // the same sessionId re-asserting its pane must stay quiet even when the row it matches is
  // recorded under a differently-named agent id.
  const { logger, warnings } = warnCapturingLogger()
  const { db, service } = await newService(paneRunner([
    { paneId: '%900702', session: 'tns-codorq-runtime', window: 0, pane: 3, title: 'cl-codorq-rebind dev' }
  ]), TEST_DATA_DIR, logger)
  try {
    const workspaceId = 'ws'
    service.upsertWorkspace({ id: workspaceId, title: 'WS', paths: ['/tmp/ws'] })
    const first = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })
    const second = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'] })

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: first.id,
      sessionId: 'sess-shared',
      primaryPaneId: '%900702',
      tmuxSessionName: 'tns-codorq-runtime'
    })

    await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: second.id,
      sessionId: 'sess-shared',
      primaryPaneId: '%900702',
      tmuxSessionName: 'tns-codorq-runtime'
    })

    assert.deepEqual(
      warnings.filter((entry) => entry.event === 'terminal-binding-pane-collision'),
      [],
      'the AC scopes the warning to a DIFFERENT sessionId'
    )
  } finally {
    await db.close()
  }
})
