import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'
import type { ConversationMessage } from '../src/core/conversation-log.js'
import {
  listConversationMessagesAsync,
  recordConversationMessagesAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'
import {
  attachLeadAttribution,
  conversationPageInterval,
  resolveLeadAttribution,
  resolveLeadHolderAt,
  type LeadCoverage
} from '../src/core/conversation-attribution.js'

const WS = 'ws-attribution'
const OTHER_WS = 'ws-attribution-other'

const ALPHA = 'claude-runtime-1'
const BETA = 'claude-runtime-2'

const at = (second: number) => new Date(Date.UTC(2026, 8, 1, 12, 0, second)).toISOString()

function insertWorkspaceRow(db: Awaited<ReturnType<typeof createTestMemoryDb>>, id: string): void {
  const now = new Date().toISOString()
  db.getAdapter().requireSqlite().prepare(
    `INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at)
     VALUES (?, ?, 'work', 'active', ?, ?)`
  ).run(id, id, now, now)
}

function insertTransition(
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  workspaceId: string,
  newLeadAgentId: string | null,
  createdAt: string
): void {
  db.getAdapter().requireSqlite().prepare(
    `INSERT INTO lead_transitions (id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, created_at)
     VALUES (?, ?, NULL, ?, 'test', ?)`
  ).run(`${workspaceId}-${createdAt}-${newLeadAgentId ?? 'null'}`, workspaceId, newLeadAgentId, createdAt)
}

async function newStore() {
  const db = await createTestMemoryDb()
  insertWorkspaceRow(db, WS)
  insertWorkspaceRow(db, OTHER_WS)
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  return { db, deps }
}

const agentSaid = (index: number, second: number): ConversationMessage => ({
  sourceId: `src-${index}`,
  role: 'agent',
  content: `agent said ${index}`,
  occurredAt: at(second)
})

const coverage = (points: Array<[string | null, number]>, truncatedAfter?: string): LeadCoverage => ({
  transitions: points.map(([newLeadAgentId, second]) => ({ newLeadAgentId, createdAt: at(second) })),
  truncatedAfter
})

test('an instant before the whole transition series is unresolvable, never not-lead', () => {
  const series = coverage([[ALPHA, 30]])
  assert.equal(resolveLeadHolderAt(series, at(10)), undefined)
  assert.equal(resolveLeadAttribution(series, { agentId: ALPHA, occurredAt: at(10) }), 'unresolvable')
  assert.equal(resolveLeadAttribution(series, { agentId: BETA, occurredAt: at(10) }), 'unresolvable')
})

test('attribution follows the holder at the message instant across two handovers', () => {
  const series = coverage([[ALPHA, 10], [BETA, 20], [ALPHA, 30]])
  const holderAt = (second: number) => resolveLeadHolderAt(series, at(second))
  assert.equal(holderAt(10), ALPHA, 'a transition applies from its own instant')
  assert.equal(holderAt(15), ALPHA)
  assert.equal(holderAt(25), BETA)
  assert.equal(holderAt(35), ALPHA)
  assert.equal(resolveLeadAttribution(series, { agentId: ALPHA, occurredAt: at(25) }), 'not-lead')
  assert.equal(resolveLeadAttribution(series, { agentId: BETA, occurredAt: at(25) }), 'lead')
})

test('lead being cleared is an answer, not an absence of one', () => {
  const series = coverage([[ALPHA, 10], [null, 20]])
  assert.equal(resolveLeadHolderAt(series, at(25)), null)
  assert.equal(resolveLeadAttribution(series, { agentId: ALPHA, occurredAt: at(25) }), 'not-lead')
})

test('a series known to be incomplete stops answering rather than guessing', () => {
  const series = coverage([[ALPHA, 10], [BETA, 20]], at(20))
  assert.equal(resolveLeadAttribution(series, { agentId: ALPHA, occurredAt: at(15) }), 'lead')
  assert.equal(
    resolveLeadAttribution(series, { agentId: BETA, occurredAt: at(25) }),
    'unresolvable',
    'past the truncation point a dropped transition may have replaced the holder'
  )
})

test('operator turns are attributed by the lineage whose pane they were typed into (3aba5610)', () => {
  const stamped = attachLeadAttribution(
    [
      { role: 'operator', agentId: ALPHA, occurredAt: at(15) },
      { role: 'agent', agentId: ALPHA, occurredAt: at(15) },
      { role: 'operator', agentId: 'worker-pane', occurredAt: at(15) },
      { role: 'operator', agentId: ALPHA, occurredAt: at(5) }
    ],
    coverage([[ALPHA, 10]])
  )
  assert.deepEqual(stamped.map((row) => row.leadAttribution), ['lead', 'lead', 'not-lead', 'unresolvable'])
})

test('the covered interval spans the page regardless of the order rows arrive in', () => {
  assert.equal(conversationPageInterval([]), undefined)
  const interval = conversationPageInterval([{ occurredAt: at(30) }, { occurredAt: at(10) }, { occurredAt: at(20) }])
  assert.deepEqual(interval, { from: at(10), to: at(30) })
})

test('the read path attributes each stored message to the lead of its own moment', async () => {
  const { db, deps } = await newStore()
  try {
    insertTransition(db, WS, ALPHA, at(5))
    insertTransition(db, WS, BETA, at(20))

    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: ALPHA,
      lineageKey: 'cl-alpha',
      messages: [agentSaid(1, 10), agentSaid(2, 25)]
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.deepEqual(
      page.messages.map((entry) => [entry.content, entry.leadAttribution]),
      [['agent said 1', 'lead'], ['agent said 2', 'not-lead']],
      'the same lineage is lead before the handover and not-lead after it'
    )
  } finally {
    db.close()
  }
})

test('a message captured after a later handover is still attributed to the lead of its own instant', async () => {
  const { db, deps } = await newStore()
  try {
    insertTransition(db, WS, ALPHA, at(5))
    insertTransition(db, WS, BETA, at(20))

    // The incremental reader routinely writes older entries after newer ones; stamping at write
    // time would give this message the current holder instead of the historical one.
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: ALPHA,
      lineageKey: 'cl-alpha',
      messages: [agentSaid(2, 25)]
    })
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: ALPHA,
      lineageKey: 'cl-alpha',
      messages: [agentSaid(1, 10)]
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.deepEqual(
      page.messages.map((entry) => [entry.content, entry.leadAttribution]),
      [['agent said 1', 'lead'], ['agent said 2', 'not-lead']]
    )
  } finally {
    db.close()
  }
})

test('history older than the transition series reads as unresolvable through the store', async () => {
  const { db, deps } = await newStore()
  try {
    insertTransition(db, WS, ALPHA, at(40))
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: ALPHA,
      lineageKey: 'cl-alpha',
      messages: [agentSaid(1, 10)]
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(page.messages[0].leadAttribution, 'unresolvable')
  } finally {
    db.close()
  }
})

test('transitions from another workspace never attribute this one', async () => {
  const { db, deps } = await newStore()
  try {
    insertTransition(db, OTHER_WS, ALPHA, at(5))
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: ALPHA,
      lineageKey: 'cl-alpha',
      messages: [agentSaid(1, 10)]
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.equal(
      page.messages[0].leadAttribution,
      'unresolvable',
      'a neighbouring workspace electing a lead says nothing about this one'
    )
  } finally {
    db.close()
  }
})

test('the predecessor transition is fetched so a page opening mid-tenure is still resolvable', async () => {
  const { db, deps } = await newStore()
  try {
    // The only transition predates the whole page, so attribution works only if the read reaches
    // back for the last transition before the page interval rather than querying inside it.
    insertTransition(db, WS, ALPHA, at(1))
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS,
      agentId: ALPHA,
      lineageKey: 'cl-alpha',
      messages: [agentSaid(1, 30), agentSaid(2, 40)]
    })

    const page = await listConversationMessagesAsync(deps, { workspaceId: WS })
    assert.deepEqual(page.messages.map((entry) => entry.leadAttribution), ['lead', 'lead'])
  } finally {
    db.close()
  }
})
