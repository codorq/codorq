import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { MemoryDb } from '../src/db/index.js'

type TmuxResult = { status: number | null; stdout: string; stderr: string }
type TmuxRunner = (args: ReadonlyArray<string>) => TmuxResult

const WS = 'ws-terminal-phantoms'
const LIVE_PANE = { tmuxSessionName: 'tns-codorq-runtime', tmuxWindowIndex: 0, tmuxPaneIndex: 3 }
// The shape from the live QA evidence: a binding that still says 'live' pointing at a pane tmux
// no longer lists.
const ABSENT_PANE = { tmuxSessionName: 'tns-codorq-runtime', tmuxWindowIndex: 0, tmuxPaneIndex: 9 }

// Only pane 3 exists. list-panes is the single tmux call the reconciliation depends on.
function paneRunner(panes: ReadonlyArray<{ id: string; win: number; pane: number }>): TmuxRunner {
  return (args) => {
    if (args[0] !== 'list-panes') return { status: 0, stdout: '', stderr: '' }
    const stdout = panes
      .map((p) => `${p.id}\ttns-codorq-runtime\t${p.win}\t${p.pane}\tpane-title\t/tmp\tnode`)
      .join('\n')
    return { status: 0, stdout, stderr: '' }
  }
}

const ONLY_PANE_3 = paneRunner([{ id: '%3', win: 0, pane: 3 }])

async function createTestService(tmuxRunner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    tmuxRunner
  } as any)
  service.upsertWorkspace({ id: WS, title: 'Terminal phantoms', paths: ['/tmp/ws-terminal-phantoms'] })
  return { db, service }
}

// A presence process that outlived the pane keeps the session fresh and its pid alive, which is
// exactly what defeats the heartbeat-only reaper.
function keepHeartbeatFresh(db: MemoryDb, sessionId: string) {
  db.raw()
    .prepare('UPDATE sessions SET updated_at = ?, last_heartbeat_at = ?, pid = ?, status = \'active\' WHERE id = ?')
    .run(new Date().toISOString(), new Date().toISOString(), process.pid, sessionId)
}

async function statusOf(service: MemoryService, agentId: string): Promise<string | undefined> {
  return (await service.getAgentInstanceByIdAsync(agentId))?.status
}

test('an agent whose live binding points at an absent pane is expired despite a fresh heartbeat', async () => {
  const { db, service } = await createTestService(ONLY_PANE_3)
  try {
    const phantom = await service.registerAgentInstance({
      workspaceId: WS, family: 'antigravity', roles: ['dev'], sessionId: 'sess-dead-pane'
    })
    await service.createTerminalBinding({ workspaceId: WS, agentId: phantom.id, ...ABSENT_PANE })
    keepHeartbeatFresh(db, 'sess-dead-pane')

    await service.expireStaleAgents(WS)

    assert.notStrictEqual(await statusOf(service, phantom.id), 'active', 'a dead pane must not stay live')
    const reloaded = await service.getAgentInstanceByIdAsync(phantom.id)
    assert.strictEqual(reloaded?.exitReason, 'dead-pane')
  } finally {
    await db.close()
  }
})

// Since 3c30292 (task 07dd15d8 AC3) a 'replaced' row only proves supersession when it names the
// successor: the coordinate dedupe stamps 'replaced' with no replaced_by_agent_id, and expiring on
// that shape re-killed a fresh register in a loop. The replacement here is therefore attributable,
// and dated after the phantom's registration, exactly as a real takeover writes it.
test('an agent whose bindings are all replaced by a named successor is expired despite a fresh heartbeat', async () => {
  const { db, service } = await createTestService(ONLY_PANE_3)
  try {
    const phantom = await service.registerAgentInstance({
      workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-replaced'
    })
    const successor = await service.registerAgentInstance({
      workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-successor'
    })
    await service.createTerminalBinding({ workspaceId: WS, agentId: phantom.id, ...LIVE_PANE })
    const takeoverAt = new Date(Date.now() + 1_000).toISOString()
    db.raw()
      .prepare("UPDATE terminal_bindings SET status = 'replaced', replaced_by_agent_id = ?, updated_at = ? WHERE agent_id = ?")
      .run(successor.id, takeoverAt, phantom.id)
    keepHeartbeatFresh(db, 'sess-replaced')

    await service.expireStaleAgents(WS)

    assert.notStrictEqual(await statusOf(service, phantom.id), 'active')
    const reloaded = await service.getAgentInstanceByIdAsync(phantom.id)
    assert.strictEqual(reloaded?.exitReason, 'bindings-replaced')
    assert.strictEqual(await statusOf(service, successor.id), 'active', 'the named successor is untouched')
  } finally {
    await db.close()
  }
})

test('an unattributable replacement does not expire a freshly registered agent', async () => {
  const { db, service } = await createTestService(ONLY_PANE_3)
  try {
    const fresh = await service.registerAgentInstance({
      workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-unattributed'
    })
    await service.createTerminalBinding({ workspaceId: WS, agentId: fresh.id, ...LIVE_PANE })
    db.raw().prepare("UPDATE terminal_bindings SET status = 'replaced', replaced_by_agent_id = NULL WHERE agent_id = ?").run(fresh.id)
    keepHeartbeatFresh(db, 'sess-unattributed')

    await service.expireStaleAgents(WS)

    assert.strictEqual(await statusOf(service, fresh.id), 'active')
  } finally {
    await db.close()
  }
})

test('a late heartbeat does not resurrect a reconciled terminal phantom', async () => {
  const { db, service } = await createTestService(ONLY_PANE_3)
  try {
    const phantom = await service.registerAgentInstance({
      workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-late-beat'
    })
    await service.createTerminalBinding({ workspaceId: WS, agentId: phantom.id, ...ABSENT_PANE })
    keepHeartbeatFresh(db, 'sess-late-beat')
    await service.expireStaleAgents(WS)
    assert.notStrictEqual(await statusOf(service, phantom.id), 'active', 'setup: the phantom must be expired first')

    // The orphan presence process is still running and keeps touching liveness.
    await service.touchLivenessAsync('sess-late-beat')

    assert.notStrictEqual(await statusOf(service, phantom.id), 'active', 'a heartbeat is not evidence of a pane')
  } finally {
    await db.close()
  }
})

// 'stale' and 'transport_dead' are repaired by the ordinary lifecycle (touchLivenessAsync revives a
// stale binding, session_start repairs both), so reconciliation must leave that recovery intact.
for (const bindingStatus of ['stale', 'transport_dead']) {
  test(`an agent whose binding is ${bindingStatus} keeps its heartbeat recovery path`, async () => {
    const { db, service } = await createTestService(ONLY_PANE_3)
    try {
      const recovering = await service.registerAgentInstance({
        workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: `sess-${bindingStatus}`
      })
      await service.createTerminalBinding({ workspaceId: WS, agentId: recovering.id, ...LIVE_PANE })
      db.raw().prepare('UPDATE terminal_bindings SET status = ? WHERE agent_id = ?').run(bindingStatus, recovering.id)
      keepHeartbeatFresh(db, `sess-${bindingStatus}`)

      await service.expireStaleAgents(WS)
      assert.strictEqual(await statusOf(service, recovering.id), 'active', 'a recoverable binding is not a leftover')

      await service.touchLivenessAsync(`sess-${bindingStatus}`)
      assert.strictEqual(await statusOf(service, recovering.id), 'active')
    } finally {
      await db.close()
    }
  })
}

test('a genuinely live pane occupant survives reconciliation', async () => {
  const { db, service } = await createTestService(ONLY_PANE_3)
  try {
    const occupant = await service.registerAgentInstance({
      workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'sess-occupant'
    })
    await service.createTerminalBinding({ workspaceId: WS, agentId: occupant.id, ...LIVE_PANE })
    keepHeartbeatFresh(db, 'sess-occupant')

    await service.expireStaleAgents(WS)

    assert.strictEqual(await statusOf(service, occupant.id), 'active', 'the live occupant must be protected')
    await service.touchLivenessAsync('sess-occupant')
    assert.strictEqual(await statusOf(service, occupant.id), 'active')
  } finally {
    await db.close()
  }
})

test('an agent that was never terminal-backed is not pruned by pane evidence', async () => {
  const { db, service } = await createTestService(ONLY_PANE_3)
  try {
    const mcpOnly = await service.registerAgentInstance({
      workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'sess-mcp-only'
    })
    keepHeartbeatFresh(db, 'sess-mcp-only')

    await service.expireStaleAgents(WS)

    assert.strictEqual(await statusOf(service, mcpOnly.id), 'active', 'no bindings means out of scope, not phantom')
  } finally {
    await db.close()
  }
})

test('an unavailable tmux does not expire a terminal-backed fleet', async () => {
  const { db, service } = await createTestService(() => ({ status: 1, stdout: '', stderr: 'no server running' }))
  try {
    const agent = await service.registerAgentInstance({
      workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: 'sess-no-tmux'
    })
    await service.createTerminalBinding({ workspaceId: WS, agentId: agent.id, ...ABSENT_PANE })
    keepHeartbeatFresh(db, 'sess-no-tmux')

    await service.expireStaleAgents(WS)

    assert.strictEqual(await statusOf(service, agent.id), 'active', 'no pane snapshot means no dead-pane evidence')
  } finally {
    await db.close()
  }
})
