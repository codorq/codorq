import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { toTerminalBindingRecord } from '../src/core/sessions.js'
import { classifyWakeBindingReachability } from '../src/core/scheduler-wake.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// A live, pane-bound agent that simply has not made an MCP call for a minute must not be reported
// as a dead transport. toTerminalBindingRecord derived 'transport_dead' from heartbeat age alone,
// so every reader that filters on status saw four live cross-family agents as unbound while their
// persisted rows still said 'live' and their identities were 'active' (task 26b77f27).

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const agoIso = (ms: number) => new Date(Date.now() - ms).toISOString()

const FAMILY_CLI: Record<string, string> = { codex: 'codex', antigravity: 'agy', opencode: 'opencode', claude: 'claude' }

async function newService(opts: { paneCommand?: string } = {}) {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_dead}')) return { status: 0, stdout: '0', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: opts.paneCommand ?? 'codex', stderr: '' }
    }
    if (args[0] === 'capture-pane') return { status: 0, stdout: '› \n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {}, tmuxRunner: (args) => provider.merge(args, runner(args)),
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader
  })
  providers.set(service, provider)
  return { db, service, calls, provider }
}

async function bindAgent(service: MemoryService, wsId: string, family: 'codex' | 'antigravity' | 'opencode', pane: number) {
  const sessionId = `sess-${family}`
  const agent = await service.registerAgentInstance({
    workspaceId: wsId, family, roles: ['dev'], sessionId,
    // A linear-adapter OpenCode identity is the terminal-backed OpenCode path on this base commit;
    // the native TUI is refused earlier by its own attention-only rule, which task a2587cfa covers.
    metadata: family === 'opencode' ? { openCodeTerminalMode: 'linear' } : {}
  })
  providers.get(service)?.declare({ id: namespacedPaneId(pane), session: 'tns-td', window: 0, index: pane, family: FAMILY_CLI[family] })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId, agentId: agent.id, sessionId,
    tmuxSessionName: 'tns-td', primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(pane)
  })
  await service.createTerminalBinding({
    workspaceId: wsId, agentId: agent.id, sessionId,
    tmuxSessionName: 'tns-td', tmuxWindowIndex: 0, tmuxPaneIndex: pane
  })
  return agent
}

function ageBindingHeartbeat(service: MemoryService, agentId: string, ageMs: number, status = 'live') {
  service.getAdapter().requireSqlite()
    .prepare(`UPDATE terminal_bindings SET status = ?, last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`)
    .run(status, agoIso(ageMs), new Date().toISOString(), agentId)
}

const bindingMissingCheck = (checks: Array<{ id: string; kind: string }>, agentId: string) =>
  checks.find((check) => check.kind === 'agent_terminal_binding_missing' && check.id.includes(agentId))

test('heartbeat age never derives transport_dead; only a persisted status can', () => {
  const row = (over: Record<string, unknown>) => toTerminalBindingRecord({
    id: 'b1', workspace_id: 'ws', agent_id: 'a1', tmux_session_name: 'tns', tmux_window_index: 0, tmux_pane_index: 1, ...over
  } as any)

  // The reported production shape: persisted live, identity active, one quiet minute.
  assert.equal(row({ status: 'live', last_heartbeat_at: agoIso(90_000) }).status, 'stale')
  assert.equal(row({ status: 'live', last_heartbeat_at: agoIso(8 * 60_000) }).status, 'stale')
  assert.equal(row({ status: 'live', last_heartbeat_at: agoIso(5_000) }).status, 'live')
  assert.equal(row({ status: 'stale', last_heartbeat_at: agoIso(5_000) }).status, 'live')

  // Genuine states stay intact: both are written only with real evidence (process death, takeover).
  assert.equal(row({ status: 'transport_dead', last_heartbeat_at: agoIso(5_000) }).status, 'transport_dead')
  assert.equal(row({ status: 'transport_dead', last_heartbeat_at: agoIso(90_000) }).status, 'transport_dead')
  assert.equal(row({ status: 'replaced', last_heartbeat_at: agoIso(5_000) }).status, 'replaced')
  assert.equal(row({ status: 'replaced', last_heartbeat_at: agoIso(90_000) }).status, 'replaced')

  // A row that never heartbeat keeps its persisted verdict rather than being called dead.
  assert.equal(row({ status: 'live', last_heartbeat_at: null }).status, 'live')
  assert.equal(row({ status: 'stale', last_heartbeat_at: null }).status, 'stale')
  assert.equal(row({ status: 'transport_dead', last_heartbeat_at: null }).status, 'transport_dead')
})

for (const family of ['codex', 'antigravity', 'opencode'] as const) {
  test(`a quiet but live ${family} pane keeps a usable binding and is woken without operator c`, async () => {
    const { db, service, calls } = await newService({ paneCommand: FAMILY_CLI[family] })
    try {
      const wsId = `ws-td-${family}`
      service.upsertWorkspace({ id: wsId, title: `Transport dead ${family}`, paths: [`/tmp/${wsId}`] })
      const agent = await bindAgent(service, wsId, family, 1)
      ageBindingHeartbeat(service, agent.id, 90_000)

      const aged = await service.getTerminalBinding(agent.id, wsId)
      assert.equal(aged?.status, 'stale', 'a quiet minute is staleness, not a dead transport')

      const before = await service.memoryConsistencyChecks(wsId)
      assert.equal(bindingMissingCheck(before.checks as any, agent.id), undefined, 'a live agent must not be reported as having lost its binding')

      // The keepalive owns autonomous recovery: it probes the pane and the bound process, then
      // refreshes the binding so role-ready dispatch can see it again without the operator typing c.
      await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
      const recovered = await service.getTerminalBinding(agent.id, wsId)
      assert.equal(recovered?.status, 'live', 'a verified live pane recovers its canonical binding')

      calls.length = 0
      service.createTask({
        listId: `work::workspace-${wsId}`, title: `Assigned ${family} task`, status: 'ready', actorAgent: 'human',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      await tick()
      assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'exactly one submitted wake, no retry loop')
    } finally {
      await db.close()
    }
  })
}

test('genuinely unusable transports stay refused and are never revived', async () => {
  const { db, service, calls } = await newService({ paneCommand: 'codex' })
  try {
    const wsId = 'ws-td-negative'
    service.upsertWorkspace({ id: wsId, title: 'Transport dead negatives', paths: ['/tmp/ws-td-negative'] })
    const dead = await bindAgent(service, wsId, 'codex', 1)
    ageBindingHeartbeat(service, dead.id, 90_000, 'transport_dead')

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    const stillDead = await service.getTerminalBinding(dead.id, wsId)
    assert.equal(stillDead?.status, 'transport_dead', 'a reaped dead transport is not revived by the keepalive')
    const checks = await service.memoryConsistencyChecks(wsId)
    assert.ok(bindingMissingCheck(checks.checks as any, dead.id), 'a genuinely dead transport is still reported to the operator')

    // The reason code stays explicit for every caller that classifies without touching tmux.
    assert.deepEqual(classifyWakeBindingReachability(stillDead!), { ok: false, reason: 'stale_binding' })
    const replacedBinding = { ...stillDead!, status: 'replaced' as const }
    assert.deepEqual(classifyWakeBindingReachability(replacedBinding), { ok: false, reason: 'missing_binding' })

    // And through the resolver the wake paths actually use, whose tmux probe reports this pane
    // alive: a pane outliving its dead bound process is not evidence the agent is back, so the
    // reaper's verdict must not be probed away (finding 15d42173).
    const target = 'tns-td:0.1'
    assert.deepEqual(
      (service as any).resolveBindingWakeReachability(stillDead, target),
      { ok: false, reason: 'stale_binding' },
      'a persisted transport_dead binding is refused even while its pane exists'
    )
    // The same resolver still recovers the defect this task is about: persisted live, quiet, pane
    // alive. Without that contrast the assertion above would pass by refusing everything.
    const agedLive = { ...stillDead!, status: 'stale' as const, lastHeartbeatAt: agoIso(90_000) }
    assert.deepEqual(
      (service as any).resolveBindingWakeReachability(agedLive, target),
      { ok: true, reason: 'stale_binding_live_pane' },
      'a heartbeat-aged live binding at a live pane still recovers'
    )

    // End to end on the directed wake path: nothing is typed into a dead transport's pane.
    calls.length = 0
    service.createTask({
      listId: `work::workspace-${wsId}`, title: 'Dead transport task', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dead.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'no wake reaches a persisted dead transport')
  } finally {
    await db.close()
  }
})

test('a bare shell at the bound pane is not accepted as a live agent process', async () => {
  const { db, service, provider } = await newService({ paneCommand: 'zsh' })
  try {
    const wsId = 'ws-td-bare-shell'
    service.upsertWorkspace({ id: wsId, title: 'Bare shell', paths: ['/tmp/ws-td-bare-shell'] })
    const agent = await bindAgent(service, wsId, 'codex', 1)
    provider.configure(namespacedPaneId(1), { family: 'zsh' })
    ageBindingHeartbeat(service, agent.id, 90_000)
    service.getAdapter().requireSqlite().prepare(`UPDATE sessions SET pid = NULL WHERE agent_id = ?`).run(agent.id)

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    const after = await service.getTerminalBinding(agent.id, wsId)
    assert.equal(after?.status, 'stale', 'without a live bound process the binding is not promoted back to live')
  } finally {
    await db.close()
  }
})
