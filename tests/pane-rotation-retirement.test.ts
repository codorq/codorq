import test from 'node:test'
import assert from 'node:assert/strict'
import { mayRetireRotatedPaneOccupant, type PaneRotationRetirementEvidence } from '../src/core/pane-rotation-retirement.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const base = {
  workspaceId: 'codorq-runtime',
  cachedSessionId: 'session-old',
  tmuxPane: '%900025',
  weztermPane: null,
  agent: {
    id: 'agent-old', workspaceId: 'codorq-runtime', status: 'active', sessionId: 'session-old'
  },
  binding: {
    id: 'binding-old', workspaceId: 'codorq-runtime', agentId: 'agent-old',
    sessionId: 'session-old', tmuxPaneId: '%900025', status: 'live',
    createdAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z'
  },
  session: {
    sessionId: 'session-old', agentId: 'agent-old', workspaceId: 'codorq-runtime',
    hostId: 'host', status: 'active', startedAt: '2026-09-27T00:00:00.000Z',
    lastHeartbeatAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z',
    primaryPaneId: '%900025'
  }
} as PaneRotationRetirementEvidence

test('retires only the same active session on the pane being replaced', () => {
  assert.equal(mayRetireRotatedPaneOccupant(base), true)
  assert.equal(mayRetireRotatedPaneOccupant({ ...base, agent: null }), true)
})

test('preserves an active agent rebound to another pane', () => {
  assert.equal(mayRetireRotatedPaneOccupant({
    ...base,
    binding: { ...base.binding!, tmuxPaneId: '%900044' },
    session: { ...base.session!, primaryPaneId: '%900044' }
  }), false)
  assert.equal(mayRetireRotatedPaneOccupant({
    ...base,
    binding: null,
    session: { ...base.session!, primaryPaneId: '%900044' }
  }), false)
})

test('fails closed on missing or conflicting continuity evidence', () => {
  assert.equal(mayRetireRotatedPaneOccupant({ ...base, binding: null, session: null }), false)
  assert.equal(mayRetireRotatedPaneOccupant({ ...base, cachedSessionId: null }), false)
  assert.equal(mayRetireRotatedPaneOccupant({ ...base, agent: { ...base.agent!, sessionId: 'new-session' } }), false)
  assert.equal(mayRetireRotatedPaneOccupant({ ...base, binding: { ...base.binding!, tmuxPaneId: '%900044' } }), false)
  assert.equal(mayRetireRotatedPaneOccupant({ ...base, session: { ...base.session!, primaryPaneId: '%900044' } }), false)
})

test('retirement rechecks ownership at the write after a different-pane rebind', async () => {
  const db = await createTestMemoryDb()
  try {
    const provider = providerProcessFixture([{ id: '%900025', session: 'tns-retire', window: 0, index: 1, family: 'codex' }])
    const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot(),
      processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
      tmuxRunner: (args: readonly string[]) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' } } as any)
    service.upsertWorkspace({ id: 'ws-retire', title: 'Retire', paths: ['/tmp/ws-retire'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws-retire', family: 'codex', roles: ['dev'], sessionId: 'session-old'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws-retire', agentId: agent.id, sessionId: 'session-old',
      tmuxSessionName: 'tns-retire', primaryWindowIndex: 0, primaryPaneId: '%900025'
    })
    await service.createTerminalBinding({
      workspaceId: 'ws-retire', agentId: agent.id, sessionId: 'session-old',
      tmuxSessionName: 'tns-retire', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900025'
    })
    const request = { workspaceId: 'ws-retire', agentId: agent.id, cachedSessionId: 'session-old', tmuxPane: '%900025' }
    const before = await service.getAgentInstanceByIdAsync(agent.id)
    assert.ok(before)
    assert.equal(mayRetireRotatedPaneOccupant({ ...request, weztermPane: null, agent: before,
      binding: (await service.listTerminalBindings('ws-retire'))[0]!,
      session: await service.getRuntimeSessionByIdAsync('session-old') }), true)

    // Another pane claims this identity after the old snapshot but before the
    // retirement command reaches its write transaction.
    const movePane = (pane: string) => {
      db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = ? WHERE agent_id = ?').run(pane, agent.id)
      const row = db.raw().prepare('SELECT metadata_json AS metadataJson FROM sessions WHERE id = ?')
        .get('session-old') as { metadataJson: string }
      db.raw().prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...JSON.parse(row.metadataJson), primaryPaneId: pane }), 'session-old')
    }
    movePane('%900044')
    assert.equal(await service.retireRotatedPaneOccupantAsync(request), false)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')

    // A confirmed old-pane ghost can still be retired, and a different workspace
    // cannot retire it using the same cached ID.
    movePane('%900025')
    assert.equal(await service.retireRotatedPaneOccupantAsync({ ...request, workspaceId: 'other-workspace' }), false)
    assert.equal(await service.retireRotatedPaneOccupantAsync(request), true)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.status, 'expired')
  } finally {
    await db.close()
  }
})
