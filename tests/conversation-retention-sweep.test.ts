import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import type { ConversationMessage } from '../src/core/conversation-log.js'
import {
  deleteConversationAsync,
  listConversationMessagesAsync,
  recordConversationMessagesAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'
import {
  DEFAULT_RETENTION_SWEEP_INTERVAL_MS,
  listConversationLineagesAsync,
  shouldRunRetentionSweep,
  sweepConversationRetentionAsync
} from '../src/core/conversation-retention-sweep.js'

const WS = 'ws-sweep'
const OTHER_WS = 'ws-sweep-other'

function insertWorkspaceRow(db: Awaited<ReturnType<typeof createTestMemoryDb>>, id: string): void {
  const now = new Date().toISOString()
  db.getAdapter().requireSqlite().prepare(
    `INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at)
     VALUES (?, ?, 'work', 'active', ?, ?)`
  ).run(id, id, now, now)
}

async function newStore() {
  const db = await createTestMemoryDb()
  insertWorkspaceRow(db, WS)
  insertWorkspaceRow(db, OTHER_WS)
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  return { db, deps }
}

const daysAgo = (days: number, second = 0) =>
  new Date(Date.UTC(2026, 8, 1, 12, 0, second) - days * 24 * 60 * 60 * 1000).toISOString()

const NOW = new Date(Date.UTC(2026, 8, 1, 12, 0, 0))

const said = (sourceId: string, occurredAt: string): ConversationMessage => ({
  sourceId,
  role: 'agent',
  content: `said ${sourceId}`,
  occurredAt
})

async function seedLineage(
  deps: ConversationStoreDeps,
  workspaceId: string,
  lineageKey: string,
  messages: ConversationMessage[]
): Promise<void> {
  await recordConversationMessagesAsync(deps, {
    workspaceId,
    agentId: `${lineageKey}-backend`,
    lineageKey,
    messages
  })
}

test('one sweep enforces the age limit for a lineage whose agent is long gone', async () => {
  const { db, deps } = await newStore()
  try {
    // Nothing will ever run capture for this lineage again, which is exactly why retention as a
    // capture side effect never reached it.
    await seedLineage(deps, WS, 'cl-rotated-away', [
      said('old-1', daysAgo(30, 1)),
      said('old-2', daysAgo(20, 2)),
      said('fresh', daysAgo(1, 3))
    ])

    const result = await sweepConversationRetentionAsync(deps, { now: NOW })
    assert.equal(result.lineages, 1)
    assert.equal(result.purged, 2)
    assert.deepEqual(result.failures, [])

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.deepEqual(page.messages.map((entry) => entry.sourceId), ['fresh'])
  } finally {
    db.close()
  }
})

test('a single sweep covers every lineage, not just the one that last spoke', async () => {
  const { db, deps } = await newStore()
  try {
    await seedLineage(deps, WS, 'cl-alpha', [said('a-old', daysAgo(40, 1)), said('a-new', daysAgo(2, 2))])
    await seedLineage(deps, WS, 'cl-beta', [said('b-old', daysAgo(40, 3)), said('b-new', daysAgo(3, 4))])
    await seedLineage(deps, OTHER_WS, 'cl-gamma', [said('g-old', daysAgo(40, 5))])

    const lineages = await listConversationLineagesAsync(db.getAdapter())
    assert.equal(lineages.length, 3, 'lineages are enumerated from stored rows, across workspaces')

    const result = await sweepConversationRetentionAsync(deps, { now: NOW })
    assert.equal(result.purged, 3)

    const kept = await listConversationMessagesAsync(deps, { workspaceId: WS })
    // Oldest first, so b-new (three days old) precedes a-new (two days old) regardless of lineage.
    assert.deepEqual(kept.messages.map((entry) => entry.sourceId), ['b-new', 'a-new'])
  } finally {
    db.close()
  }
})

test('the sweep can be narrowed to one workspace and leaves the others alone', async () => {
  const { db, deps } = await newStore()
  try {
    await seedLineage(deps, WS, 'cl-alpha', [said('a-old', daysAgo(40, 1))])
    await seedLineage(deps, OTHER_WS, 'cl-gamma', [said('g-old', daysAgo(40, 2))])

    const result = await sweepConversationRetentionAsync(deps, { workspaceId: WS, now: NOW })
    assert.equal(result.lineages, 1)
    assert.equal(result.purged, 1)

    const untouched = await listConversationMessagesAsync(deps, { workspaceId: OTHER_WS })
    assert.equal(untouched.messages.length, 1)
  } finally {
    db.close()
  }
})

test('the count limit applies per lineage, so a rotation does not buy a second budget', async () => {
  const { db, deps } = await newStore()
  try {
    const messages = Array.from({ length: 6 }, (_, index) => said(`m-${index}`, daysAgo(0, index)))
    // Two different backend ids writing under one lineage: the rotation case.
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'claude-runtime-1',
      lineageKey: 'cl-alpha',
      messages: messages.slice(0, 3)
    })
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'claude-runtime-2',
      lineageKey: 'cl-alpha',
      messages: messages.slice(3)
    })

    const result = await sweepConversationRetentionAsync(deps, {
      now: NOW,
      policy: { maxAgeDays: 14, maxPerAgent: 4 }
    })
    assert.equal(result.purged, 2, 'six messages under one lineage are capped at four, not at four each')
  } finally {
    db.close()
  }
})

test('deleting the workspace hard-deletes its conversation rows', async () => {
  const { db, deps } = await newStore()
  try {
    await seedLineage(deps, WS, 'cl-alpha', [said('a', daysAgo(1, 1))])
    db.getAdapter().requireSqlite().prepare('DELETE FROM workspaces WHERE id = ?').run(WS)

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(page.messages.length, 0, 'the workspace owns its conversation rows and takes them with it')
  } finally {
    db.close()
  }
})

test('unregistering an agent leaves its lineage history intact', async () => {
  const { db, deps } = await newStore()
  try {
    await seedLineage(deps, WS, 'cl-alpha', [said('a', daysAgo(1, 1))])
    // An unregister is a routine rotation event, not a deletion request. Nothing in the store is
    // keyed on the agent row, which is the property that has to keep holding.
    db.getAdapter().requireSqlite().prepare('DELETE FROM agent_instances WHERE id = ?').run('cl-alpha-backend')

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(page.messages.length, 1)
  } finally {
    db.close()
  }
})

test('operator deletion is bounded to one lineage and reports an audit entry', async () => {
  const { db, deps } = await newStore()
  try {
    await seedLineage(deps, WS, 'cl-alpha', [said('a-1', daysAgo(1, 1)), said('a-2', daysAgo(1, 2))])
    await seedLineage(deps, WS, 'cl-beta', [said('b-1', daysAgo(1, 3))])

    const { deleted, audit } = await deleteConversationAsync(deps, {
      workspaceId: WS,
      lineageKey: 'cl-alpha',
      actorAgentId: 'human-operator',
      reason: 'operator request'
    })
    assert.equal(deleted, 2)
    assert.equal(audit.action, 'conversation_deleted')
    assert.equal(audit.metadata.scope, 'lineage')
    assert.equal(audit.metadata.lineageKey, 'cl-alpha')
    assert.equal(audit.actorAgentId, 'human-operator')

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.deepEqual(page.messages.map((entry) => entry.sourceId), ['b-1'], 'the other lineage is untouched')
  } finally {
    db.close()
  }
})

test('operator deletion scoped to the workspace removes every lineage in it and only it', async () => {
  const { db, deps } = await newStore()
  try {
    await seedLineage(deps, WS, 'cl-alpha', [said('a', daysAgo(1, 1))])
    await seedLineage(deps, WS, 'cl-beta', [said('b', daysAgo(1, 2))])
    await seedLineage(deps, OTHER_WS, 'cl-gamma', [said('g', daysAgo(1, 3))])

    const { deleted, audit } = await deleteConversationAsync(deps, { workspaceId: WS })
    assert.equal(deleted, 2)
    assert.equal(audit.metadata.scope, 'workspace')
    assert.equal(audit.metadata.lineageKey, null)

    const neighbour = await listConversationMessagesAsync(deps, { workspaceId: OTHER_WS })
    assert.equal(neighbour.messages.length, 1)
  } finally {
    db.close()
  }
})

test('there is no way to delete one message through the deletion surface', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/core/conversation-store.ts', import.meta.url), 'utf8')
  const deletion = source.slice(source.indexOf('export async function deleteConversationAsync'))
  assert.doesNotMatch(
    deletion,
    /\bid\s*=\s*\?|sourceId|source_id/,
    'a per-message scope would make the transcript an editable record'
  )
})

test('the sweep cadence runs once and then waits out its interval', () => {
  const state = {}
  assert.equal(shouldRunRetentionSweep(state, 1_000), true, 'a runtime that has never swept sweeps now')
  const swept = { lastSweepAt: 1_000 }
  assert.equal(shouldRunRetentionSweep(swept, 1_000 + DEFAULT_RETENTION_SWEEP_INTERVAL_MS - 1), false)
  assert.equal(shouldRunRetentionSweep(swept, 1_000 + DEFAULT_RETENTION_SWEEP_INTERVAL_MS), true)
})

test('the sweep owns no timer of its own', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/core/conversation-retention-sweep.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /setInterval|setTimeout/, 'it rides the existing maintenance tick')
})

test('the maintenance tick actually runs the sweep, and only once per interval', async () => {
  const { MemoryService } = await import('../src/core/service.js')
  const db = await createTestMemoryDb()
  insertWorkspaceRow(db, WS)
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  const service = new MemoryService(db as any, {
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 2000,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private',
    backgroundTimersDisabled: true
  } as any) as any
  // Liveness is a separate concern and needs its own fixtures; stubbed the same way the existing
  // reaper test does so this measures the retention half of the tick.
  service.expireAllStaleAgents = async () => 0

  try {
    const stale = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
    await seedLineage(deps, WS, 'cl-gone', [
      { sourceId: 'stale', role: 'agent', content: 'said stale', occurredAt: stale },
      { sourceId: 'fresh', role: 'agent', content: 'said fresh', occurredAt: new Date().toISOString() }
    ])

    await service.runReaperTick()
    const afterFirst = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.deepEqual(
      afterFirst.messages.map((entry) => entry.sourceId),
      ['fresh'],
      'the tick enforced retention for a lineage with no live agent'
    )

    // A second tick inside the interval must not sweep again; proven by seeding another stale row
    // and finding it still there.
    await seedLineage(deps, WS, 'cl-gone', [
      { sourceId: 'stale-2', role: 'agent', content: 'said stale again', occurredAt: stale }
    ])
    await service.runReaperTick()
    const afterSecond = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.ok(
      afterSecond.messages.some((entry) => entry.sourceId === 'stale-2'),
      'the cadence gate held, so the sweep did not run on every tick'
    )
  } finally {
    await service.close()
    db.close()
  }
})
