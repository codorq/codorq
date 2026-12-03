import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { decideTerminalPhantoms } from '../src/core/terminal-identity-liveness.js'
import { healTerminalBindingFromStablePaneAsync } from '../src/core/terminal-bindings.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { MemoryDb } from '../src/db/index.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// The bug this file pins (source report: bug-terminal-identity-binds-on-pane-index.md): a tmux pane
// index is a position, so closing, inserting or swapping a pane moves a DIFFERENT pane onto the
// coordinates an agent registered under, and a positional collision key then marked the survivor's
// binding 'replaced' while its process kept running. The stable pane id (%N) is what identifies a
// pane; coordinates are only the address a wake is delivered to.

type Pane = { id: string; win: number; pane: number; cmd?: string }
type TmuxResult = { status: number | null; stdout: string; stderr: string }
type TmuxRunner = (args: ReadonlyArray<string>) => TmuxResult

const WS = 'ws-stable-pane-id'
const SESSION = 'tns-stable-pane-id'

const paneStates = new WeakMap<TmuxRunner, { panes: Pane[] }>()
const providerPanes = new WeakMap<MemoryService, Map<string, string>>()

function paneRunner(state: { panes: Pane[] }): TmuxRunner {
  const runner: TmuxRunner = (args) => {
    if (args[0] !== 'list-panes') return { status: 0, stdout: '', stderr: '' }
    const stdout = state.panes
      .map((p) => `${p.id}\t${SESSION}\t${p.win}\t${p.pane}\tpane-title\t/tmp\t${p.cmd ?? 'node'}`)
      .join('\n')
    return { status: 0, stdout, stderr: '' }
  }
  paneStates.set(runner, state)
  return runner
}

async function createTestService(tmuxRunner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const state = paneStates.get(tmuxRunner)
  // Each pane a test binds is declared once with its provider family; afterwards it follows the
  // suite's own topology, so a move readdresses it and a close retires it with its process.
  const owned = new Map<string, string>()
  const follow = () => {
    for (const [id, family] of owned) {
      const pane = state?.panes.find((p) => p.id === id)
      if (pane) provider.declare({ id, session: SESSION, window: pane.win, index: pane.pane, family })
      else provider.retire(id)
    }
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    tmuxRunner: (args: ReadonlyArray<string>) => {
      follow()
      return provider.merge(args, tmuxRunner(args) as { status: number; stdout: string; stderr: string })
    },
    processLister: () => {
      follow()
      return provider.processLister()
    },
    processStartTimeReader: provider.processStartTimeReader
  } as any)
  providerPanes.set(service, owned)
  await service.upsertWorkspaceAsync({ id: WS, title: 'Stable pane ids', paths: ['/tmp/ws-stable-pane-id'] })
  return { db, service }
}

const declarePane = (service: MemoryService, paneId: string, family = 'claude') => providerPanes.get(service)!.set(paneId, family)

function keepHeartbeatFresh(db: MemoryDb, sessionId: string) {
  const now = new Date().toISOString()
  db.raw()
    .prepare("UPDATE sessions SET updated_at = ?, last_heartbeat_at = ?, pid = ?, status = 'active' WHERE id = ?")
    .run(now, now, process.pid, sessionId)
}

// One agent per pane, bound the way agent_register/session_start bind: from the pane id it read
// out of $TMUX_PANE, with coordinates resolved from the live pane list.
async function bindAgent(service: MemoryService, name: string, paneId: string) {
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: `sess-${name}` })
  declarePane(service, paneId)
  await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId: `sess-${name}`, primaryPaneId: paneId })
  return agent
}

async function bindingOf(service: MemoryService, agentId: string) {
  const binding = await service.getTerminalBinding(agentId, WS)
  assert.ok(binding, `agent ${agentId} has a binding`)
  return binding
}

test('a binding persists the stable pane id alongside its coordinates', async () => {
  const state = { panes: [{ id: namespacedPaneId(1), win: 0, pane: 0 }] }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const agent = await bindAgent(service, 'alpha', namespacedPaneId(1))
    const binding = await bindingOf(service, agent.id)
    assert.equal(binding.tmuxPaneId, namespacedPaneId(1))
    assert.equal(binding.tmuxSessionName, SESSION)
    assert.equal(binding.tmuxPaneIndex, 0)
    const listed = (await service.listTerminalBindings(WS)).find((row) => row.agentId === agent.id)
    assert.equal(listed?.tmuxPaneId, namespacedPaneId(1))
  } finally {
    await db.close()
  }
})

test('closing a lower-index pane shifts the survivors without transferring identity', async () => {
  const state = {
    panes: [
      { id: namespacedPaneId(10), win: 0, pane: 0 },
      { id: namespacedPaneId(11), win: 0, pane: 1 },
      { id: namespacedPaneId(12), win: 0, pane: 2 }
    ]
  }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const first = await bindAgent(service, 'first', namespacedPaneId(10))
    const alpha = await bindAgent(service, 'alpha', namespacedPaneId(11))
    const beta = await bindAgent(service, 'beta', namespacedPaneId(12))
    const task = await service.createTaskAsync({
      listId: `work::workspace-${WS}`,
      title: 'Assigned to alpha',
      status: 'ready',
      metadata: {
        assignedAgentId: alpha.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['alpha keeps this assignment across the pane close'],
        testPlan: ['this test']
      }
    })

    // kill-pane on index 0: tmux renumbers, so alpha is now at index 0 and beta at index 1 -- the
    // coordinates alpha registered under.
    state.panes = [
      { id: namespacedPaneId(11), win: 0, pane: 0 },
      { id: namespacedPaneId(12), win: 0, pane: 1 }
    ]
    await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: beta.id, sessionId: 'sess-beta', primaryPaneId: namespacedPaneId(12) })

    const alphaBinding = await bindingOf(service, alpha.id)
    assert.notEqual(alphaBinding.status, 'replaced', 'beta re-reporting at alpha\'s old index must not replace alpha')
    assert.equal(alphaBinding.tmuxPaneId, namespacedPaneId(11))
    const betaBinding = await bindingOf(service, beta.id)
    assert.equal(betaBinding.tmuxPaneId, namespacedPaneId(12))
    assert.equal(betaBinding.tmuxPaneIndex, 1, 'beta\'s address follows its pane')

    // alpha's row still says index 1 until something re-resolves it; the wake path does that from
    // the stable id instead of delivering into beta's pane.
    assert.equal(alphaBinding.tmuxPaneIndex, 1)
    const healed = await healTerminalBindingFromStablePaneAsync((service as any).terminalBindingsDeps(), alphaBinding)
    assert.equal(healed?.tmuxPaneIndex, 0)
    assert.equal((await bindingOf(service, alpha.id)).tmuxPaneIndex, 0)

    // The liveness sweep sees alpha's pane on screen and keeps the identity and its task.
    keepHeartbeatFresh(db, 'sess-alpha')
    keepHeartbeatFresh(db, 'sess-beta')
    await service.expireStaleAgents(WS)
    assert.equal((await service.getAgentInstanceByIdAsync(alpha.id))?.status, 'active')
    assert.equal((await service.getAgentInstanceByIdAsync(beta.id))?.status, 'active')
    const reloadedTask = await service.getTaskByIdAsync(task.id)
    assert.equal(reloadedTask?.metadata?.assignedAgentId, alpha.id, 'no assignment recovery ran against a live identity')

    const dispatch = await service.getDispatchableAgentsAsync(WS)
    const alphaDiag = dispatch.diagnostics.find((entry) => entry.agentId === alpha.id)
    assert.ok(
      !alphaDiag || !['missing_binding', 'dead_pane', 'expired', 'stale_identity', 'duplicate_identity'].includes(alphaDiag.reason),
      `alpha must not be reported as unbound or gone: ${JSON.stringify(alphaDiag)}`
    )
    // The pane that was actually closed is gone under its id too, so its identity does expire.
    assert.notEqual((await service.getAgentInstanceByIdAsync(first.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('inserting a pane in the middle does not hand the shifted neighbour\'s identity to the newcomer', async () => {
  const state = {
    panes: [
      { id: namespacedPaneId(20), win: 0, pane: 0 },
      { id: namespacedPaneId(21), win: 0, pane: 1 }
    ]
  }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const alpha = await bindAgent(service, 'alpha', namespacedPaneId(20))
    const beta = await bindAgent(service, 'beta', namespacedPaneId(21))

    // split-window inserts positionally: the new pane takes index 1 and beta moves to index 2.
    state.panes = [
      { id: namespacedPaneId(20), win: 0, pane: 0 },
      { id: namespacedPaneId(22), win: 0, pane: 1 },
      { id: namespacedPaneId(21), win: 0, pane: 2 }
    ]
    const gamma = await bindAgent(service, 'gamma', namespacedPaneId(22))

    assert.notEqual((await bindingOf(service, beta.id)).status, 'replaced')
    assert.equal((await bindingOf(service, beta.id)).tmuxPaneId, namespacedPaneId(21))
    assert.equal((await bindingOf(service, gamma.id)).tmuxPaneId, namespacedPaneId(22))
    assert.equal((await bindingOf(service, alpha.id)).tmuxPaneId, namespacedPaneId(20))
  } finally {
    await db.close()
  }
})

test('swapping two panes moves their addresses and leaves both identities where they were', async () => {
  const state = {
    panes: [
      { id: namespacedPaneId(30), win: 0, pane: 0 },
      { id: namespacedPaneId(31), win: 0, pane: 1 }
    ]
  }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const alpha = await bindAgent(service, 'alpha', namespacedPaneId(30))
    const beta = await bindAgent(service, 'beta', namespacedPaneId(31))

    state.panes = [
      { id: namespacedPaneId(31), win: 0, pane: 0 },
      { id: namespacedPaneId(30), win: 0, pane: 1 }
    ]
    // alpha re-reports from its own pane, which now sits at beta's former index.
    await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: alpha.id, sessionId: 'sess-alpha', primaryPaneId: namespacedPaneId(30) })

    const alphaBinding = await bindingOf(service, alpha.id)
    assert.equal(alphaBinding.tmuxPaneId, namespacedPaneId(30))
    assert.equal(alphaBinding.tmuxPaneIndex, 1)
    const betaBinding = await bindingOf(service, beta.id)
    assert.notEqual(betaBinding.status, 'replaced', 'a swap moves no process and must transfer no identity')
    assert.equal(betaBinding.tmuxPaneId, namespacedPaneId(31))

    keepHeartbeatFresh(db, 'sess-alpha')
    keepHeartbeatFresh(db, 'sess-beta')
    await service.expireStaleAgents(WS)
    assert.equal((await service.getAgentInstanceByIdAsync(beta.id))?.status, 'active', 'beta\'s pane is still listed under its id')
  } finally {
    await db.close()
  }
})

test('a live same-workspace holder of the same stable pane is displaced loudly, not silently', async () => {
  const state = { panes: [{ id: namespacedPaneId(40), win: 0, pane: 0 }] }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const holder = await bindAgent(service, 'holder', namespacedPaneId(40))
    const claimant = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-claimant' })
    await service.createTerminalBinding({
      workspaceId: WS, agentId: claimant.id, sessionId: 'sess-claimant',
      tmuxSessionName: SESSION, tmuxWindowIndex: 0, tmuxPaneIndex: 0, tmuxPaneId: namespacedPaneId(40)
    })
    const holderBinding = await service.getTerminalBinding(holder.id, WS)
    assert.ok(!holderBinding || holderBinding.status === 'replaced', 'the same stable pane can have one live binding')
    const takeover = (await service.getAgentInstanceByIdAsync(claimant.id))?.metadata?.paneTakeover as Record<string, unknown> | undefined
    assert.ok(takeover, 'the takeover is stamped on the claimant')
    assert.equal(takeover.replacedAgentId, holder.id)
    assert.equal(takeover.tmuxPaneId, namespacedPaneId(40))
  } finally {
    await db.close()
  }
})

test('callers without a pane id keep the positional fallback when tmux cannot name the pane', async () => {
  const { db, service } = await createTestService(() => ({ status: 0, stdout: '', stderr: '' }))
  try {
    const first = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'sess-legacy-1' })
    const second = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-legacy-2' })
    const coords = { tmuxSessionName: SESSION, tmuxWindowIndex: 0, tmuxPaneIndex: 3 }
    const firstBinding = await service.createTerminalBinding({ workspaceId: WS, agentId: first.id, sessionId: 'sess-legacy-1', ...coords })
    assert.equal(firstBinding.tmuxPaneId, undefined)
    await service.createTerminalBinding({ workspaceId: WS, agentId: second.id, sessionId: 'sess-legacy-2', ...coords })
    const replaced = await service.getTerminalBinding(first.id, WS)
    assert.ok(!replaced || replaced.status === 'replaced', 'two id-less rows on one coordinate still collide positionally')
  } finally {
    await db.close()
  }
})

test('the liveness classifier trusts a live stable pane over a positional replacement, but not over a same-pane successor', () => {
  const presence = () => ({
    coordinateKeys: new Set([`${SESSION}:0.0`, `${SESSION}:0.1`]),
    sessionNames: new Set([SESSION]),
    paneIds: new Set([namespacedPaneId(50), namespacedPaneId(51)]),
    coordinateKeyByPaneId: new Map([[namespacedPaneId(50), `${SESSION}:0.0`], [namespacedPaneId(51), `${SESSION}:0.1`]])
  })
  const positionalVictim = {
    id: 'victim', workspaceId: WS, family: 'claude', registeredAt: '2026-01-01T00:00:00.000Z',
    primaryPaneId: namespacedPaneId(50),
    bindings: [{
      status: 'replaced', tmuxSessionName: SESSION, tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: null,
      updatedAt: '2026-01-01T01:00:00.000Z', replacedByAgentId: 'newcomer'
    }]
  }
  const superseded = {
    id: 'superseded', workspaceId: WS, family: 'claude', registeredAt: '2026-01-01T00:00:00.000Z',
    primaryPaneId: namespacedPaneId(51),
    bindings: [{
      status: 'replaced', tmuxSessionName: SESSION, tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: namespacedPaneId(51),
      updatedAt: '2026-01-01T01:00:00.000Z', replacedByAgentId: 'successor'
    }]
  }
  const movedButLive = {
    id: 'moved', workspaceId: WS, family: 'claude', registeredAt: '2026-01-01T00:00:00.000Z',
    bindings: [{
      status: 'live', tmuxSessionName: SESSION, tmuxWindowIndex: 0, tmuxPaneIndex: 7, tmuxPaneId: namespacedPaneId(50)
    }]
  }
  const decisions = decideTerminalPhantoms({ agents: [positionalVictim, superseded, movedButLive], panePresence: presence })
  assert.deepEqual(decisions.map((d) => [d.id, d.reason]), [['superseded', 'bindings-replaced']])
})

test('the Agents API exposes the stable pane id next to the mutable position', async () => {
  const state = { panes: [{ id: namespacedPaneId(60), win: 0, pane: 2 }] }
  const { db, service } = await createTestService(paneRunner(state))
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  try {
    const agent = await bindAgent(service, 'ui', namespacedPaneId(60))
    const res = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents?namespace=work`)
    assert.equal(res.status, 200)
    const body = await res.json() as any
    const entry = body.agents.find((row: any) => row.id === agent.id)
    assert.equal(entry?.terminalBinding?.tmuxPaneId, namespacedPaneId(60))
    assert.equal(entry?.terminalBinding?.tmuxPaneIndex, 2)
  } finally {
    await runtime.close()
    await db.close()
  }
})

test('a coordinate-only agent_register still reclaims the identity bound to its pane once rows carry ids', async () => {
  const state = { panes: [{ id: namespacedPaneId(70), win: 0, pane: 0 }] }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const sessA = 'sess-coord-only-a'
    db.raw().prepare('INSERT INTO sessions (id, agent, updated_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sessA, 'claude', new Date().toISOString(), new Date().toISOString())
    const predecessor = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev', 'reviewer'], sessionId: sessA })
    declarePane(service, namespacedPaneId(70))
    await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: predecessor.id, sessionId: sessA, primaryPaneId: namespacedPaneId(70) })
    assert.equal((await bindingOf(service, predecessor.id)).tmuxPaneId, namespacedPaneId(70), 'the row carries the stable id')
    // The predecessor's process is gone: a new session starts in the same pane and registers
    // the way older callers do, with coordinates and no pane id.
    db.raw().prepare("UPDATE sessions SET status = 'detached', pid = NULL WHERE id = ?").run(sessA)

    const successor = await service.registerAgentInstance({
      workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'sess-coord-only-b',
      tmuxSessionName: SESSION, tmuxWindowIndex: 0, tmuxPaneIndex: 0
    })
    assert.equal(successor.id, predecessor.id, 'the pane is named from the live list, so the id-bearing row is reclaimed')
  } finally {
    await db.close()
  }
})

test('a live same-workspace claim through session_start is rejected without displacing the holder', async () => {
  const state = { panes: [{ id: namespacedPaneId(80), win: 0, pane: 0 }] }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const holder = await bindAgent(service, 'holder', namespacedPaneId(80))
    const intruder = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-intruder' })
    // The presence-hook path: no coordinates asserted, only the pane id the process read.
    await assert.rejects(service.startRuntimeSessionAsync({ workspaceId: WS, agentId: intruder.id, sessionId: 'sess-intruder', primaryPaneId: namespacedPaneId(80) }), /already bound/)

    const holderBinding = await service.getTerminalBinding(holder.id, WS)
    assert.equal(holderBinding?.status, 'live')
    const takeover = (await service.getAgentInstanceByIdAsync(intruder.id))?.metadata?.paneTakeover as Record<string, unknown> | undefined
    assert.equal(takeover, undefined, 'a refused claim must not record a completed takeover')
  } finally {
    await db.close()
  }
})

// Task a6487326, as observed live: removing the pane ahead of Gamma moved his stable pane %24 from
// codorq:1.3 to 1.2 while his binding kept 1.3, and agent346, bound on pane %4 which now sits at
// 1.3, was refused by workspace_my_work as duplicate_identity. Gamma recovered by re-registering his
// own identity, so no new identity was ever needed: the dispatch sweep must reconcile it itself.
test('a pane moved under a live agent is reconciled and its new neighbour is not a duplicate', async () => {
  const gammaPane = namespacedPaneId(24)
  const otherPane = namespacedPaneId(4)
  const state = {
    panes: [
      { id: namespacedPaneId(90), win: 1, pane: 2 },
      { id: gammaPane, win: 1, pane: 3 }
    ]
  }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const gamma = await bindAgent(service, 'gamma', gammaPane)
    assert.equal((await bindingOf(service, gamma.id)).tmuxPaneIndex, 3)

    state.panes = [
      { id: gammaPane, win: 1, pane: 2 },
      { id: otherPane, win: 1, pane: 3 }
    ]
    const other = await bindAgent(service, 'agent346', otherPane)
    assert.equal((await bindingOf(service, other.id)).tmuxPaneIndex, 3)
    assert.equal((await bindingOf(service, gamma.id)).tmuxPaneIndex, 3, 'precondition: gamma still holds the stale coordinate')
    keepHeartbeatFresh(db, 'sess-gamma')
    keepHeartbeatFresh(db, 'sess-agent346')

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(WS)
    const reasons = Object.fromEntries(diagnostics.map((diag) => [diag.agentId, diag.reason]))
    assert.notEqual(reasons[other.id], 'duplicate_identity', JSON.stringify(diagnostics))
    assert.notEqual(reasons[gamma.id], 'duplicate_identity', JSON.stringify(diagnostics))
    assert.deepEqual(dispatchable.map((agent) => agent.id).sort(), [gamma.id, other.id].sort(), JSON.stringify(diagnostics))

    const healed = await bindingOf(service, gamma.id)
    assert.equal(healed.tmuxPaneId, gammaPane, 'identity stays on the stable pane id')
    assert.equal(healed.tmuxPaneIndex, 2, 'the stored address follows the pane')
    assert.equal((await bindingOf(service, other.id)).tmuxPaneIndex, 3)
  } finally {
    await db.close()
  }
})

test('a second agent claiming a moved agent\'s stable pane is still refused', async () => {
  const gammaPane = namespacedPaneId(34)
  const state = { panes: [{ id: namespacedPaneId(91), win: 1, pane: 2 }, { id: gammaPane, win: 1, pane: 3 }] }
  const { db, service } = await createTestService(paneRunner(state))
  try {
    const gamma = await bindAgent(service, 'gamma-spoof', gammaPane)
    state.panes = [{ id: gammaPane, win: 1, pane: 2 }]
    keepHeartbeatFresh(db, 'sess-gamma-spoof')
    const spoofer = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-spoofer' })
    await assert.rejects(
      service.startRuntimeSessionAsync({ workspaceId: WS, agentId: spoofer.id, sessionId: 'sess-spoofer', primaryPaneId: gammaPane }),
      /already bound/
    )
    const { dispatchable } = await service.getDispatchableAgentsAsync(WS)
    assert.ok(dispatchable.some((agent) => agent.id === gamma.id))
    assert.ok(!dispatchable.some((agent) => agent.id === spoofer.id))
    assert.equal((await bindingOf(service, gamma.id)).status, 'live')
  } finally {
    await db.close()
  }
})
