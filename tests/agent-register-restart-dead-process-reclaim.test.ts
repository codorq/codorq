import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

const DEAD_PID = 4194303

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot() } as any)
  return { db, service }
}

// A session that heartbeat moments ago. Whether that means "running" depends entirely on the pid,
// which is the distinction this suite exists to pin.
function markSessionFresh(db: any, sessionId: string, pid: number) {
  const now = new Date().toISOString()
  db.raw()
    .prepare("UPDATE sessions SET status = 'active', pid = ?, updated_at = ?, last_heartbeat_at = ? WHERE id = ?")
    .run(pid, now, now, sessionId)
}

// Task f374e68e. The ordinary restart shape, and the mechanism behind one pane carrying three
// backend ids in a day (538 -> 555 -> 558 on pane %4): the SessionStart hook resolves the pane's
// prior agent and passes it as --warm-start-from, but the restarted process carries a NEW session
// id. The prior row is still marked active and its session heartbeat is seconds old - it beat once
// more just before the process exited - so the warm-start eligibility gate, which reads only
// s.status='active' AND s.updated_at > now-30s and never the pid, judged it "live" and refused the
// reclaim. Registration then minted a sibling, and because a fresh row only carries the roles the
// caller requested, a dev+reviewer identity came back dev-only and reviewer-routed work stranded.
test('a restart reclaims its own identity, and its roles, when the prior process is provably gone', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-restart-dead', title: 'RestartDead', paths: ['/tmp/ws-restart-dead'] })
    service.upsertSession({ id: 'sess-gone', agent: 'claude' })
    const prior = await service.registerAgentInstance({
      workspaceId: 'ws-restart-dead', family: 'claude', roles: ['dev', 'reviewer'], sessionId: 'sess-gone'
    })
    markSessionFresh(db, 'sess-gone', DEAD_PID)

    service.upsertSession({ id: 'sess-restarted', agent: 'claude' })
    const after = await service.registerAgentInstance({
      workspaceId: 'ws-restart-dead', family: 'claude', roles: ['dev'], sessionId: 'sess-restarted',
      metadata: { warmStartFrom: prior.id }
    })

    assert.equal(after.id, prior.id, 'a restart on the same pane must reclaim its prior backend id')
    assert.ok(
      after.roles.includes('reviewer'),
      `the reclaimed identity must keep the roles it held, got ${JSON.stringify(after.roles)} - losing reviewer here is what silently strands reviewer-routed work`
    )
  } finally {
    await db.close()
  }
})

// The fence, and the reason the gate is keyed on a PROVABLY dead pid rather than on a loose
// liveness heuristic: when the prior process is genuinely running, the refusal is correct. Two
// terminals must never share one backend id. isProcessDefinitelyDead trusts ESRCH alone, so a pid
// that merely cannot be probed also lands here rather than being treated as a corpse.
test('a genuinely running prior process is still not displaced by a warm-start reclaim', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-restart-live', title: 'RestartLive', paths: ['/tmp/ws-restart-live'] })
    service.upsertSession({ id: 'sess-running', agent: 'claude' })
    const prior = await service.registerAgentInstance({
      workspaceId: 'ws-restart-live', family: 'claude', roles: ['dev', 'reviewer'], sessionId: 'sess-running'
    })
    markSessionFresh(db, 'sess-running', process.pid)

    service.upsertSession({ id: 'sess-second-terminal', agent: 'claude' })
    // The occupant still keeps its identity, and now the second terminal is told so instead of
    // being handed a sibling it did not ask for. Answering "resume this identity" by silently
    // creating a different one hid the accidental duplicate resume behind an apparently successful
    // registration, and dropped the prior row's roles with it (task b629f49a, AC1).
    await assert.rejects(
      () => service.registerAgentInstance({
        workspaceId: 'ws-restart-live', family: 'claude', roles: ['dev'], sessionId: 'sess-second-terminal',
        metadata: { warmStartFrom: prior.id }
      }),
      /already live on session sess-running/,
      'a live occupant must keep its identity to itself'
    )

    const owner = db.raw()
      .prepare('SELECT session_id as sessionId FROM agent_instances WHERE id = ?')
      .get(prior.id) as { sessionId: string | null }
    assert.equal(owner.sessionId, 'sess-running', 'and the refusal leaves it exactly where it was')
  } finally {
    await db.close()
  }
})
