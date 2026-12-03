import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

// Task b629f49a. Two live sessions operated as claude-codorq-runtime-593 for roughly half an hour.
// The runtime DID refuse the second binding - that guard already worked - but the refusal was a log
// line and an inline error to whichever caller registered second. Neither session could see it, the
// lead could not see it, and the agent that suspected a collision had no way to confirm or rule it
// out, so it became the default explanation for an unrelated fault. These cover the reporting, not
// the refusing.

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot()
  } as any)
  return { db, service }
}

function markSessionLive(db: any, sessionId: string) {
  const now = new Date().toISOString()
  db.raw()
    .prepare("UPDATE sessions SET status = 'active', pid = ?, updated_at = ?, last_heartbeat_at = ? WHERE id = ?")
    .run(process.pid, now, now, sessionId)
}

/**
 * Registers one live agent, then has a second transport try to resume its id. The attempt is
 * expected to be REJECTED: a resume request answered by silently minting a different agent gives
 * the operator a second identity nobody asked for and hides the accidental duplicate resume
 * (finding 33597295).
 */
async function collide(service: MemoryService, db: any) {
  await service.upsertWorkspaceAsync({ id: 'ws-collide', title: 'Collide', paths: ['/tmp/ws-collide'] })
  service.upsertSession({ id: 'sess-incumbent', agent: 'claude' })
  const incumbent = await service.registerAgentInstance({
    workspaceId: 'ws-collide', family: 'claude', roles: ['dev'], sessionId: 'sess-incumbent'
  })
  markSessionLive(db, 'sess-incumbent')

  service.upsertSession({ id: 'sess-intruder', agent: 'claude' })
  const rejection = await service.registerAgentInstance({
    workspaceId: 'ws-collide',
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-intruder',
    metadata: { warmStartFrom: incumbent.id }
  }).then(() => null, (error: Error) => error)
  return { incumbent, rejection }
}

test('a second transport cannot take a live identity, and the refusal is now recorded on it', async () => {
  const { db, service } = await newService()
  try {
    const { incumbent, rejection } = await collide(service, db)

    assert.ok(rejection, 'the duplicate resume must be rejected, not answered with a different agent')
    assert.match(rejection.message, /already live on session sess-incumbent/)

    const row = db.raw()
      .prepare('SELECT metadata_json as metadataJson FROM agent_instances WHERE id = ?')
      .get(incumbent.id) as { metadataJson: string | null } | undefined
    const collision = JSON.parse(row?.metadataJson || '{}').lastIdentityCollision as Record<string, unknown> | undefined
    assert.ok(collision, 'the refusal must survive the moment it happened')
    assert.equal(collision.incumbentSessionId, 'sess-incumbent')
    assert.equal(collision.attemptedSessionId, 'sess-intruder')
    assert.ok(typeof collision.at === 'string' && Date.parse(collision.at) > 0)
  } finally {
    db.close?.()
  }
})

test('the collision reaches the lead and the contested agent, naming both sessions', async () => {
  const { db, service } = await newService()
  try {
    const { incumbent } = await collide(service, db)

    const rows = db.raw()
      .prepare("SELECT session_id as sessionId, content, metadata_json as metadataJson FROM messages WHERE content LIKE '%Duplicate session binding refused%'")
      .all() as Array<{ sessionId: string; content: string; metadataJson: string }>

    const topics = rows.map((row) => row.sessionId)
    assert.ok(topics.includes('workspace/ws-collide/lead'), 'the lead must be told')
    assert.ok(
      topics.includes(`workspace/ws-collide/agent/${incumbent.id}`),
      "the contested agent's own topic must carry it, so its next check-in shows the attempt"
    )
    for (const row of rows) {
      assert.match(row.content, /sess-incumbent/, 'the alert must name the incumbent session')
      const metadata = JSON.parse(row.metadataJson || '{}')
      assert.equal(metadata.kind, 'duplicate_session_binding')
      assert.equal(metadata.attemptedSessionId, 'sess-intruder')
    }
  } finally {
    db.close?.()
  }
})

test('a retrying pane produces one alert, not a flood', async () => {
  const { db, service } = await newService()
  try {
    const { incumbent } = await collide(service, db)

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(() => service.registerAgentInstance({
        workspaceId: 'ws-collide',
        family: 'claude',
        roles: ['dev'],
        sessionId: 'sess-intruder',
        metadata: { warmStartFrom: incumbent.id }
      }), /already live on session/)
    }

    const count = db.raw()
      .prepare("SELECT COUNT(*) as n FROM messages WHERE session_id = 'workspace/ws-collide/lead' AND content LIKE '%Duplicate session binding refused%'")
      .get() as { n: number }
    assert.equal(count.n, 1, 'the same contested identity and attempting session alert once per cooldown')
  } finally {
    db.close?.()
  }
})

test('the consistency check names a recent collision so it can be ruled out in one read', async () => {
  const { db, service } = await newService()
  try {
    const { incumbent } = await collide(service, db)

    const result = await service.memoryConsistencyChecks('ws-collide')
    const checks = (result as any).checks ?? result
    const collision = checks.find((check: any) => check.kind === 'duplicate_session_binding')

    assert.ok(collision, 'a refused collision must be visible as a consistency check')
    assert.match(collision.detail, /sess-incumbent/)
    assert.match(collision.detail, /sess-intruder/)
    assert.equal(collision.id, `duplicate-session-binding-${incumbent.id}`)
  } finally {
    db.close?.()
  }
})

test('an agent with no collision on record raises no check', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-quiet', title: 'Quiet', paths: ['/tmp/ws-quiet'] })
    service.upsertSession({ id: 'sess-only', agent: 'claude' })
    await service.registerAgentInstance({
      workspaceId: 'ws-quiet', family: 'claude', roles: ['dev'], sessionId: 'sess-only'
    })

    const result = await service.memoryConsistencyChecks('ws-quiet')
    const checks = (result as any).checks ?? result
    assert.equal(checks.filter((check: any) => check.kind === 'duplicate_session_binding').length, 0)
  } finally {
    db.close?.()
  }
})

test('two transports racing for one identity: exactly one owns it', async () => {
  const { db, service } = await newService()
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-race', title: 'Race', paths: ['/tmp/ws-race'] })
    service.upsertSession({ id: 'sess-first', agent: 'claude' })
    const incumbent = await service.registerAgentInstance({
      workspaceId: 'ws-race', family: 'claude', roles: ['dev'], sessionId: 'sess-first'
    })
    markSessionLive(db, 'sess-first')

    service.upsertSession({ id: 'sess-race-a', agent: 'claude' })
    service.upsertSession({ id: 'sess-race-b', agent: 'claude' })
    const settled = await Promise.allSettled([
      service.registerAgentInstance({
        workspaceId: 'ws-race', family: 'claude', roles: ['dev'], sessionId: 'sess-race-a',
        metadata: { warmStartFrom: incumbent.id }
      }),
      service.registerAgentInstance({
        workspaceId: 'ws-race', family: 'claude', roles: ['dev'], sessionId: 'sess-race-b',
        metadata: { warmStartFrom: incumbent.id }
      })
    ])

    assert.deepEqual(
      settled.map((result) => result.status),
      ['rejected', 'rejected'],
      'neither racer takes the live identity, and neither is quietly given a different one'
    )

    const owner = db.raw()
      .prepare('SELECT session_id as sessionId FROM agent_instances WHERE id = ?')
      .get(incumbent.id) as { sessionId: string | null }
    assert.equal(owner.sessionId, 'sess-first', 'the incumbent keeps the identity through the race')

    const total = db.raw()
      .prepare("SELECT COUNT(*) as n FROM agent_instances WHERE workspace_id = 'ws-race'").get() as { n: number }
    assert.equal(total.n, 1, 'a race creates no extra identities')
  } finally {
    db.close?.()
  }
})

test('a rejected caller leaves no rows at all behind it', async () => {
  const { db, service } = await newService()
  try {
    const before = db.raw().prepare('SELECT COUNT(*) as n FROM agent_instances').get() as { n: number }
    const { incumbent, rejection } = await collide(service, db)
    assert.ok(rejection)

    // AC1/AC6: the attempt fails before any agent, session, binding or attribution row is written,
    // so there is nothing under the contested identity for a rejected caller to write with.
    const after = db.raw().prepare('SELECT COUNT(*) as n FROM agent_instances').get() as { n: number }
    assert.equal(after.n, before.n + 1, 'only the incumbent was ever created')

    const owner = db.raw()
      .prepare('SELECT session_id as sessionId, status FROM agent_instances WHERE id = ?')
      .get(incumbent.id) as { sessionId: string | null; status: string }
    assert.equal(owner.sessionId, 'sess-incumbent', 'the incumbent binding is untouched by the refusal')
    assert.equal(owner.status, 'active')

    const stolen = db.raw()
      .prepare("SELECT COUNT(*) as n FROM sessions WHERE id = 'sess-intruder' AND agent_id IS NOT NULL")
      .get() as { n: number }
    assert.equal(stolen.n, 0, 'the attempted session owns no identity')

    const bindings = db.raw()
      .prepare("SELECT COUNT(*) as n FROM terminal_bindings WHERE session_id = 'sess-intruder'")
      .get() as { n: number }
    assert.equal(bindings.n, 0, 'and holds no terminal binding')
  } finally {
    db.close?.()
  }
})
