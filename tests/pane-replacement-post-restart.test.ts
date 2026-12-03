import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

const DEAD_PID = 4194303
const SHORT_TTL = 5_000

async function newService(extraOptions: Record<string, unknown> = {}) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    agentHeartbeatTtlMs: SHORT_TTL,
    ...extraOptions
  } as any)
  return { db, service }
}

// The holder keeps its `active` row and its active session row; only the process is gone and the
// heartbeat has aged out. That is precisely the state a runtime restart leaves behind before the
// reaper has run, and the state agents have to recover from by re-registering on their own pane.
function markHolderProcessGone(db: any, sessionId: string, agentId: string) {
  const stale = new Date(Date.now() - 60_000).toISOString()
  db.raw().prepare("UPDATE sessions SET status = 'active', pid = ?, updated_at = ? WHERE id = ?").run(DEAD_PID, stale, sessionId)
  db.raw().prepare("UPDATE agent_instances SET status = 'active', updated_at = ? WHERE id = ?").run(stale, agentId)
}

function markHolderProcessAlive(db: any, sessionId: string, agentId: string) {
  const fresh = new Date().toISOString()
  db.raw().prepare("UPDATE sessions SET status = 'active', pid = ?, updated_at = ? WHERE id = ?").run(process.pid, fresh, sessionId)
  db.raw().prepare("UPDATE agent_instances SET status = 'active', updated_at = ? WHERE id = ?").run(fresh, agentId)
}

// This is the shape 96edd1e3's follow-up (d48ea349) exists to fix: registering a second agent in
// the same workspace can flip an unrelated session row to 'detached' (see agent-liveness-reaper.ts
// and terminal-bindings.ts, which both null agent_id and set status='detached' on detach) even
// while the pid behind it is still running. Unlike markHolderProcessAlive above, this does not
// force status back to 'active' -- the whole point is that a detached session must not lose its
// pid evidence.
function markHolderSessionDetached(db: any, sessionId: string, agentId: string, pid: number, updatedAtIso: string) {
  db.raw().prepare("UPDATE sessions SET status = 'detached', pid = ?, updated_at = ? WHERE id = ?").run(pid, updatedAtIso, sessionId)
  db.raw().prepare("UPDATE agent_instances SET status = 'active', updated_at = ? WHERE id = ?").run(updatedAtIso, agentId)
}

test('same-workspace pane replacement succeeds when the live-marked holder process is gone', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-restart', title: 'Restart', paths: ['/tmp/ws-restart'] })
    service.upsertSession({ id: 'sess-restart-old', agent: 'codex' })

    const holder = await service.registerAgentInstance({
      workspaceId: 'ws-restart',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-restart-old'
    })
    const oldBinding = await service.createTerminalBinding({
      workspaceId: 'ws-restart',
      agentId: holder.id,
      tmuxSessionName: 'tns-restart',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 5
    })
    assert.equal(oldBinding.status, 'live')

    const replacement = await service.registerAgentInstance({
      workspaceId: 'ws-restart',
      family: 'antigravity',
      roles: ['dev']
    })
    markHolderProcessGone(db, 'sess-restart-old', holder.id)

    const holderView = await service.getAgentInstanceByIdAsync(holder.id)
    assert.equal(holderView?.status, 'active', 'precondition: the holder row is still marked live')
    assert.equal(holderView?.livenessSignal, 'stale', 'precondition: no first-hand evidence that the holder is live')

    const newBinding = await service.createTerminalBinding({
      workspaceId: 'ws-restart',
      agentId: replacement.id,
      tmuxSessionName: 'tns-restart',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 5
    })
    assert.equal(newBinding.agentId, replacement.id)
    assert.equal(newBinding.status, 'live')

    const bindings = await service.listTerminalBindings('ws-restart')
    const displaced = bindings.find((binding) => binding.agentId === holder.id)
    assert.equal(displaced?.status, 'replaced', 'the displaced binding must be marked, not left live')
  } finally {
    await db.close()
  }
})

// A same-workspace claimant reports the pane it resolved from its own process, so it is the
// occupant even when the holder still looks alive. That displacement is allowed, but it must not be
// silent: the old binding is marked and the replacement is logged with the holder's liveness.
test('same-workspace pane replacement of a live holder is allowed but recorded explicitly', async () => {
  const replacementLogs: Array<Record<string, unknown>> = []
  const { db, service } = await newService({
    runtimeLogger: {
      info: (_scope: string, event: string, payload: Record<string, unknown>) => {
        if (event === 'terminal-binding-replaced') replacementLogs.push(payload)
      },
      warn: () => {},
      error: () => {},
      debug: () => {}
    }
  })
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-live-holder', title: 'Live Holder', paths: ['/tmp/ws-live-holder'] })
    service.upsertSession({ id: 'sess-live-holder', agent: 'codex' })

    const holder = await service.registerAgentInstance({
      workspaceId: 'ws-live-holder',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-live-holder'
    })
    await service.createTerminalBinding({
      workspaceId: 'ws-live-holder',
      agentId: holder.id,
      tmuxSessionName: 'tns-restart',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 6
    })

    const claimant = await service.registerAgentInstance({
      workspaceId: 'ws-live-holder',
      family: 'antigravity',
      roles: ['dev']
    })
    markHolderProcessAlive(db, 'sess-live-holder', holder.id)

    const holderView = await service.getAgentInstanceByIdAsync(holder.id)
    assert.equal(holderView?.livenessSignal, 'pid', 'precondition: the holder pid probes alive')

    const newBinding = await service.createTerminalBinding({
      workspaceId: 'ws-live-holder',
      agentId: claimant.id,
      tmuxSessionName: 'tns-restart',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 6
    })
    assert.equal(newBinding.agentId, claimant.id)

    const bindings = await service.listTerminalBindings('ws-live-holder')
    const displaced = bindings.find((binding) => binding.agentId === holder.id)
    assert.equal(displaced?.status, 'replaced')

    assert.equal(replacementLogs.length, 1, 'the displacement must be logged, not silent')
    assert.equal(replacementLogs[0].oldAgentId, holder.id)
    assert.equal(replacementLogs[0].newAgentId, claimant.id)
    assert.equal(replacementLogs[0].oldAgentLiveness, 'pid', 'the log must record that the displaced holder still looked live')
  } finally {
    await db.close()
  }
})

// Pins d48ea349 directly: a session flipping to 'detached' as a side effect of unrelated fleet
// activity must not make a genuinely running process read as stale. Before the fix, every liveness
// query joined `sessions s ON s.id = ai.session_id AND s.status = 'active'`, so a detached session
// dropped sessionPid from the row entirely and computeAgentLivenessSignal fell through to 'stale'.
test('a holder whose session row is detached but whose pid probes alive still computes livenessSignal pid', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-detached-live', title: 'Detached Live', paths: ['/tmp/ws-detached-live'] })
    service.upsertSession({ id: 'sess-detached-live', agent: 'codex' })

    const holder = await service.registerAgentInstance({
      workspaceId: 'ws-detached-live',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-detached-live'
    })
    markHolderSessionDetached(db, 'sess-detached-live', holder.id, process.pid, new Date().toISOString())

    const holderView = await service.getAgentInstanceByIdAsync(holder.id)
    assert.equal(holderView?.livenessSignal, 'pid', 'a live pid must be visible even behind a detached session row')
  } finally {
    await db.close()
  }
})

// Opposite direction of the case above: detaching a session must not let a stale/dead process, or
// the session's own (now-irrelevant) updated_at, masquerade as live. The fix must widen pid
// visibility only -- heartbeat freshness stays gated on status = 'active'.
test('a detached session with a dead pid and a fresh updated_at still computes livenessSignal stale', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-detached-dead', title: 'Detached Dead', paths: ['/tmp/ws-detached-dead'] })
    service.upsertSession({ id: 'sess-detached-dead', agent: 'codex' })

    const holder = await service.registerAgentInstance({
      workspaceId: 'ws-detached-dead',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-detached-dead'
    })
    markHolderSessionDetached(db, 'sess-detached-dead', holder.id, DEAD_PID, new Date().toISOString())

    const holderView = await service.getAgentInstanceByIdAsync(holder.id)
    assert.equal(holderView?.livenessSignal, 'stale', 'a dead pid must not be masked as live by a fresh but detached session timestamp')
  } finally {
    await db.close()
  }
})

// The 7d605c63 hijack refusal does not depend on holder liveness: a foreign workspace has no
// legitimate claim on this pane even when the holder looks stale, so relaxing the same-workspace
// case must not relax this one.
test('cross-workspace pane takeover is refused even when the holder process is gone', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-holder', title: 'Holder', paths: ['/tmp/ws-holder'] })
    await service.upsertWorkspaceAsync({ id: 'ws-foreign', title: 'Foreign', paths: ['/tmp/ws-foreign'] })
    service.upsertSession({ id: 'sess-foreign-holder', agent: 'codex' })

    const holder = await service.registerAgentInstance({
      workspaceId: 'ws-holder',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-foreign-holder'
    })
    await service.createTerminalBinding({
      workspaceId: 'ws-holder',
      agentId: holder.id,
      tmuxSessionName: 'tns-restart',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 7
    })

    const foreign = await service.registerAgentInstance({
      workspaceId: 'ws-foreign',
      family: 'antigravity',
      roles: ['dev']
    })
    markHolderProcessGone(db, 'sess-foreign-holder', holder.id)

    await assert.rejects(
      service.createTerminalBinding({
        workspaceId: 'ws-foreign',
        agentId: foreign.id,
        tmuxSessionName: 'tns-restart',
        tmuxWindowIndex: 1,
        tmuxPaneIndex: 7
      }),
      /unrelated to workspace|is already bound to live agent/
    )
  } finally {
    await db.close()
  }
})
