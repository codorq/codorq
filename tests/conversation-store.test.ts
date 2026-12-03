import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import type { ConversationMessage } from '../src/core/conversation-log.js'
import { sweepConversationRetentionAsync } from '../src/core/conversation-retention-sweep.js'
import {
  deleteConversationAsync,
  listConversationMessagesAsync,
  pruneConversationMessagesAsync,
  recordConversationCaptureConfiguredAsync,
  recordConversationCaptureStateAsync,
  recordConversationMessagesAsync,
  recordConversationTruncationMarkersAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'

const WS = 'ws-conversation'

// conversation_messages references workspaces(id), so the parent row has to exist. Kept local
// rather than reaching for the shared helper on the unmerged CI branch.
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
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  return { db, deps }
}

function message(index: number, overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    sourceId: `src-${index}`,
    role: index % 2 === 0 ? 'operator' : 'agent',
    content: `message ${index}`,
    occurredAt: new Date(Date.UTC(2026, 8, 1, 12, 0, index)).toISOString(),
    sessionId: 'sess-1',
    ...overrides
  }
}

test('re-recording the same transcript entries does not duplicate or reorder them', async () => {
  const { db, deps } = await newStore()
  try {
    const messages = [message(1), message(2), message(3)]
    const first = await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', messages })
    assert.equal(first.inserted, 3)

    // A resume re-reads the transcript from the start and sees one new entry.
    const second = await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [...messages, message(4)]
    })
    assert.equal(second.inserted, 1, 'only the unseen entry is stored')

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.deepEqual(page.messages.map((m) => m.content), ['message 1', 'message 2', 'message 3', 'message 4'])
    assert.equal(page.hasOlder, false)
  } finally {
    await db.close()
  }
})

test('persists source stream and byte position without changing legacy transcript ordering', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [message(1, { sourceStream: '42:99', sourcePosition: 4096 })]
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(page.messages[0]?.sourceStream, '42:99')
    assert.equal(page.messages[0]?.sourcePosition, 4096)
  } finally {
    await db.close()
  }
})

test('a truncation marker is durable and replay-idempotent at its source position', async () => {
  const { db, deps } = await newStore()
  try {
    const input = {
      workspaceId: WS,
      agentId: 'agent-a',
      displayName: 'cx-terra',
      sourceStream: '42:99',
      sourcePositions: [0, 0, 8192]
    }
    assert.equal((await recordConversationTruncationMarkersAsync(deps, input)).inserted, 2)
    assert.equal((await recordConversationTruncationMarkersAsync(deps, input)).inserted, 0)
    const rows = db.getAdapter().requireSqlite()
      .prepare('SELECT source_position, kind FROM conversation_capture_markers WHERE workspace_id = ? ORDER BY source_position')
      .all(WS) as Array<{ source_position: number; kind: string }>
    assert.deepEqual(rows, [
      { source_position: 0, kind: 'truncation' },
      { source_position: 8192, kind: 'truncation' }
    ])
    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.deepEqual(page.truncationMarkers, [], 'unanchored markers are retained durably but are not returned on an unrelated page')
  } finally {
    await db.close()
  }
})

test('an anchored marker is returned between retained same-source neighbours', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', messages: [
      message(1, { sourceStream: 'dev:1', sourcePosition: 0 }),
      message(2, { sourceStream: 'dev:1', sourcePosition: 20 })
    ] })
    await recordConversationTruncationMarkersAsync(deps, { workspaceId: WS, agentId: 'agent-a', sourceStream: 'dev:1', sourcePositions: [10] })
    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.deepEqual(page.truncationMarkers.map((marker) => marker.sourcePosition), [10])
  } finally { await db.close() }
})

test('capture health distinguishes configured empty history, retention, gaps, and truncation', async () => {
  const { db, deps } = await newStore()
  try {
    const absent = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(absent.captureHealth.status, 'not_recording')

    await recordConversationCaptureConfiguredAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    let page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(page.captureHealth.status, 'no_conversation_yet')

    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      sourceStream: 'dev:1',
      restarted: false,
      retentionPurged: false,
      lastSuccessfulCaptureAt: '2026-09-01T12:00:00.000Z'
    })
    page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(page.captureHealth.status, 'genuinely_empty')
    assert.equal(page.captureHealth.lastSuccessfulCaptureAt, '2026-09-01T12:00:00.000Z')
    assert.equal(page.captureHealth.oldestRetainedIsTrueStart, true)

    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', sourceStream: 'dev:1', restarted: true,
      retentionPurged: false, windowSkippedPrefix: true, lastSuccessfulCaptureAt: '2026-09-01T12:00:30.000Z'
    })
    page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(page.captureHealth.oldestRetainedIsTrueStart, false)

    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', sourceStream: 'dev:1', restarted: false,
      retentionPurged: true, lastSuccessfulCaptureAt: '2026-09-01T12:01:00.000Z'
    })
    page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(page.captureHealth.status, 'retention_trimmed')
    assert.equal(page.captureHealth.oldestRetainedIsTrueStart, false)

    await recordConversationTruncationMarkersAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', sourceStream: 'dev:2', sourcePositions: [10]
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', sourceStream: 'dev:2', restarted: true,
      retentionPurged: false, lastSuccessfulCaptureAt: '2026-09-01T12:02:00.000Z'
    })
    page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(page.captureHealth.status, 'capture_gap')
    assert.equal(page.captureHealth.hasCaptureGap, true)
  } finally {
    await db.close()
  }
})

// This pair used to be one test named for identity rotation that asserted two separate histories
// and a duplicated workspace row - the opposite of AC3, AC6 and AC7 (finding 87560ad4). Two
// unrelated agents reusing a source id genuinely do keep separate histories; a rotation of one
// agent genuinely must not. Those are different properties and are now separate tests.
test('two different logical agents that reuse a source id keep separate histories', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', messages: [message(1)] })
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-b', messages: [message(1)] })

    const a = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    const b = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-b' })
    assert.equal(a.messages.length, 1)
    assert.equal(b.messages.length, 1)

    const workspaceWide = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(workspaceWide.messages.length, 2, 'the workspace view joins both')
  } finally {
    await db.close()
  }
})

test('identity rotation yields one continuous history and no duplicate workspace row', async () => {
  const { db, deps } = await newStore()
  try {
    // The pane keeps its operator callsign across the rotation; only the backend id changes.
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-old', displayName: 'cl-gamma', messages: [message(1), message(2)]
    })
    // The new identity re-reads the same transcript from the start and adds one turn of its own.
    const after = await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-new', displayName: 'cl-gamma', messages: [message(1), message(2), message(3)]
    })
    assert.equal(after.inserted, 1, 'the re-read entries are already stored under this lineage')

    const viaNew = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-new' })
    assert.deepEqual(
      viaNew.messages.map((m) => m.content),
      ['message 1', 'message 2', 'message 3'],
      'the current identity sees the whole conversation, including what it said under its previous id'
    )

    const viaOld = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-old' })
    assert.deepEqual(
      viaOld.messages.map((m) => m.content),
      ['message 1', 'message 2', 'message 3'],
      'a link opened from the rotated-away id resolves to the same lineage, not to a truncated history'
    )

    const workspaceWide = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(workspaceWide.messages.length, 3, 'the rotation must not duplicate a single message')

    // Backend ids survive as provenance even though nothing keys on them any more.
    assert.deepEqual(viaNew.messages.map((m) => m.agentId), ['agent-old', 'agent-old', 'agent-new'])
    assert.deepEqual([...new Set(viaNew.messages.map((m) => m.lineageKey))], ['cl-gamma'])
  } finally {
    await db.close()
  }
})

test('retention is one budget per lineage, not a fresh one per backend id', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-old', displayName: 'cl-gamma',
      messages: Array.from({ length: 4 }, (_, index) => message(index + 1))
    })
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-new', displayName: 'cl-gamma',
      messages: [message(5), message(6)]
    })

    // Pinned next to the fixtures so only the count cap is under test; on the real clock the
    // 2026-09-01 rows age out of the 14-day window and all six are purged.
    const { purged } = await pruneConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-new', displayName: 'cl-gamma',
      policy: { maxAgeDays: 14, maxPerAgent: 3 },
      now: new Date('2026-09-03T12:00:00.000Z')
    })
    assert.equal(purged, 3, 'the six messages are one conversation, so three exceed a cap of three')

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-new' })
    assert.deepEqual(page.messages.map((m) => m.content), ['message 4', 'message 5', 'message 6'])
  } finally {
    await db.close()
  }
})

test('a credential in visible prose never reaches storage', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [
        message(1, { content: 'use sk-abcdefghijklmnopqrstuvwxyz123456 for the call' }),
        message(2, { content: 'export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz1234' }),
        message(3, { content: 'password: hunter2-correct-horse' }),
        message(4, { content: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' })
      ]
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    const all = page.messages.map((m) => m.content).join('\n')
    for (const secret of [
      'sk-abcdefghijklmnopqrstuvwxyz123456',
      'ghp_abcdefghijklmnopqrstuvwxyz1234',
      'hunter2-correct-horse',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'
    ]) {
      assert.ok(!all.includes(secret), `stored prose still contains ${secret}`)
    }
    assert.ok(all.includes('[REDACTED_OPENAI_KEY]'), 'the message is kept, with the secret replaced')

    // The raw row is checked directly: a redaction applied only on the way out would still leave
    // the credential on disk, which is what AC8 forbids.
    const raw = db.getAdapter().requireSqlite()
      .prepare('SELECT content FROM conversation_messages WHERE workspace_id = ?')
      .all(WS)
      .map((row: any) => row.content)
      .join('\n')
    assert.ok(!raw.includes('sk-abcdefghijklmnopqrstuvwxyz123456'))
    assert.ok(!raw.includes('hunter2-correct-horse'))
  } finally {
    await db.close()
  }
})

test('a workspace never sees another workspace conversation', async () => {
  const { db, deps } = await newStore()
  try {
    insertWorkspaceRow(db, 'ws-other')
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', messages: [message(1)] })
    await recordConversationMessagesAsync(deps, { workspaceId: 'ws-other', agentId: 'agent-a', messages: [message(2)] })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.deepEqual(page.messages.map((m) => m.content), ['message 1'])
  } finally {
    await db.close()
  }
})

test('paging walks backwards from the newest message with a stable cursor', async () => {
  const { db, deps } = await newStore()
  try {
    const messages = Array.from({ length: 25 }, (_, index) => message(index + 1))
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', messages })

    const newest = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', limit: 10 })
    assert.deepEqual(newest.messages.map((m) => m.content), messages.slice(15).map((m) => m.content))
    assert.equal(newest.hasOlder, true)
    assert.ok(newest.olderCursor)

    const older = await listConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      limit: 10,
      before: newest.olderCursor
    })
    assert.deepEqual(older.messages.map((m) => m.content), messages.slice(5, 15).map((m) => m.content))

    const oldest = await listConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      limit: 10,
      before: older.olderCursor
    })
    assert.deepEqual(oldest.messages.map((m) => m.content), messages.slice(0, 5).map((m) => m.content))
    assert.equal(oldest.hasOlder, false, 'the start of retained history reports no more')
  } finally {
    await db.close()
  }
})

test('search matches content case-insensitively and stays scoped', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [
        message(1, { content: 'Reviewed the Postgres isolation branch' }),
        message(2, { content: 'nothing to report' }),
        message(3, { content: 'postgres came back green' })
      ]
    })
    const hits = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', query: 'POSTGRES' })
    assert.deepEqual(hits.messages.map((m) => m.content), [
      'Reviewed the Postgres isolation branch',
      'postgres came back green'
    ])
  } finally {
    await db.close()
  }
})

test('retention purges by age and by per-agent count, and purged rows are gone', async () => {
  const { db, deps } = await newStore()
  try {
    const now = new Date('2026-09-03T12:00:00.000Z')
    const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString()
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [
        message(1, { sourceId: 'old', occurredAt: daysAgo(20), content: 'beyond the window' }),
        message(2, { sourceId: 'edge', occurredAt: daysAgo(13), content: 'inside the window' }),
        message(3, { sourceId: 'fresh', occurredAt: daysAgo(1), content: 'recent' })
      ]
    })

    const byAge = await pruneConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', now })
    assert.equal(byAge.purged, 1)
    const afterAge = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.deepEqual(afterAge.messages.map((m) => m.content), ['inside the window', 'recent'])

    const many = Array.from({ length: 12 }, (_, index) => message(index, {
      sourceId: `count-${index}`,
      occurredAt: new Date(now.getTime() - index * 1000).toISOString(),
      content: `bulk ${index}`
    }))
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', messages: many })
    const byCount = await pruneConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      policy: { maxAgeDays: 14, maxPerAgent: 5 },
      now
    })
    assert.equal(byCount.purged, 9, '14 retained rows trimmed to 5')
    const afterCount = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(afterCount.messages.length, 5)
    assert.equal(afterCount.messages.at(-1)?.content, 'bulk 0', 'the newest message survives')
  } finally {
    await db.close()
  }
})

test('retention is per logical agent, so a busy agent does not evict a quiet one', async () => {
  const { db, deps } = await newStore()
  try {
    const now = new Date('2026-09-03T12:00:00.000Z')
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'quiet',
      messages: [message(1, { sourceId: 'q1', occurredAt: now.toISOString(), content: 'one line' })]
    })
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'busy',
      messages: Array.from({ length: 20 }, (_, index) => message(index, {
        sourceId: `b-${index}`,
        occurredAt: new Date(now.getTime() - index * 1000).toISOString(),
        content: `busy ${index}`
      }))
    })

    await pruneConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'busy',
      policy: { maxAgeDays: 14, maxPerAgent: 3 },
      now
    })
    const quiet = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'quiet' })
    assert.equal(quiet.messages.length, 1)
    const busy = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'busy' })
    assert.equal(busy.messages.length, 3)
  } finally {
    await db.close()
  }
})

test('paging is chronological even when rows were inserted out of order', async () => {
  const { db, deps } = await newStore()
  try {
    // Finding fdb508f1. A resumed backlog and an identity rotation both write older messages after
    // newer ones, so insertion order and chronological order genuinely diverge. With an id-only
    // cursor the 11:00 row - inserted last, so highest id - fell in the gap between pages and was
    // never returned by any of them.
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [
        { sourceId: 's-10', role: 'operator', content: 'ten', occurredAt: '2026-09-04T10:00:00.000Z' },
        { sourceId: 's-12', role: 'agent', content: 'twelve', occurredAt: '2026-09-04T12:00:00.000Z' },
        { sourceId: 's-11', role: 'operator', content: 'eleven', occurredAt: '2026-09-04T11:00:00.000Z' }
      ]
    })

    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 5; page += 1) {
      const result = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', limit: 1, before: cursor })
      seen.unshift(...result.messages.map((m) => m.content))
      if (!result.hasOlder) break
      cursor = result.olderCursor
    }

    assert.deepEqual(seen, ['ten', 'eleven', 'twelve'], 'every message appears exactly once, in time order')
  } finally {
    await db.close()
  }
})

test('messages sharing one timestamp still page without loss or repetition', async () => {
  const { db, deps } = await newStore()
  try {
    const at = '2026-09-04T10:00:00.000Z'
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [
        { sourceId: 'e-1', role: 'operator', content: 'first', occurredAt: at },
        { sourceId: 'e-2', role: 'agent', content: 'second', occurredAt: at },
        { sourceId: 'e-3', role: 'operator', content: 'third', occurredAt: at }
      ]
    })

    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 5; page += 1) {
      const result = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', limit: 1, before: cursor })
      seen.unshift(...result.messages.map((m) => m.content))
      if (!result.hasOlder) break
      cursor = result.olderCursor
    }

    assert.deepEqual(seen, ['first', 'second', 'third'], 'insertion order breaks the timestamp tie, consistently')
  } finally {
    await db.close()
  }
})

test('an unreadable cursor opens at the newest message rather than failing the view', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: 'agent-a',
      messages: [{ sourceId: 'x-1', role: 'operator', content: 'only', occurredAt: '2026-09-04T10:00:00.000Z' }]
    })
    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', before: 'not-a-cursor' })
    assert.deepEqual(page.messages.map((m) => m.content), ['only'])
  } finally {
    await db.close()
  }
})

function recent(index: number): ConversationMessage {
  return message(index, { occurredAt: new Date(Date.now() - (100 - index) * 1000).toISOString() })
}

test('the workspace-wide transcript reports capture health folded over every lineage', async () => {
  const { db, deps } = await newStore()
  try {
    const before = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(before.captureHealth?.status, 'not_recording', 'no lineage has ever been configured')

    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', messages: [recent(1)] })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', sourceStream: 'a:1', restarted: false, retentionPurged: false,
      lastSuccessfulCaptureAt: '2026-09-20T10:00:00.000Z'
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-b', displayName: 'cl-beta', sourceStream: 'b:1', restarted: false, retentionPurged: true,
      lastSuccessfulCaptureAt: '2026-09-21T10:00:00.000Z'
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(page.captureHealth?.configured, true)
    assert.equal(page.captureHealth?.lastSuccessfulCaptureAt, '2026-09-21T10:00:00.000Z', 'the newest pass across lineages')
    assert.equal(page.captureHealth?.status, 'retention_trimmed', 'one trimmed lineage makes the whole transcript trimmed')
  } finally {
    await db.close()
  }
})

test('a workspace sweep that purges rows marks the history as starting at a retention boundary', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha',
      messages: [recent(1), recent(2), recent(3), recent(4)]
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', sourceStream: 'a:1', restarted: false, retentionPurged: false
    })
    assert.equal((await listConversationMessagesAsync(deps, { workspaceId: WS })).captureHealth?.status, 'healthy')

    const result = await sweepConversationRetentionAsync(deps, { workspaceId: WS, policy: { maxAgeDays: 14, maxPerAgent: 2 } })
    assert.equal(result.purged, 2)

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'agent-a' })
    assert.equal(page.captureHealth?.oldestRetainedIsTrueStart, false)
    assert.equal(page.captureHealth?.status, 'retention_trimmed')
  } finally {
    await db.close()
  }
})

test('deleting a lineage removes its markers and never reports the remainder as complete', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha',
      messages: [
        { ...recent(1), sourceStream: 'a:1', sourcePosition: 10 },
        { ...recent(2), sourceStream: 'a:1', sourcePosition: 30 }
      ]
    })
    await recordConversationTruncationMarkersAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', sourceStream: 'a:1', sourcePositions: [20]
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'agent-a', displayName: 'cl-alpha', sourceStream: 'a:1', restarted: false, retentionPurged: false
    })

    const { deleted } = await deleteConversationAsync(deps, { workspaceId: WS, lineageKey: 'cl-alpha' })
    assert.equal(deleted, 2)

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: 'cl-alpha' })
    assert.equal(page.messages.length, 0)
    assert.equal(page.truncationMarkers?.length, 0)
    assert.equal(page.captureHealth?.status, 'retention_trimmed', 'deleted history is not a genuinely empty one')
  } finally {
    await db.close()
  }
})
