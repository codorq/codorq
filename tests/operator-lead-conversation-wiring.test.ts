import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebServer } from '../src/web/server.js'
import { conversationAttachmentsForMessage } from '../src/core/conversation-attachments.js'
import type { ConversationApiPage } from '../web/src/conversation/conversationStream.js'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  listConversationMessagesAsync,
  recordConversationCaptureStateAsync,
  recordConversationMessagesAsync,
  recordConversationTruncationMarkersAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'
import { ConversationTranscript } from '../web/src/conversation/ConversationView.js'
import {
  buildConversationStream,
  describeCaptureStatus,
  selectConversationPlaceholder,
  selectOperatorLeadMessages,
  toConversationPageView
} from '../web/src/conversation/conversationStream.js'

// The reader's model was built against fixtures and the backend against its own tests, so nothing
// had ever put the real store page in front of the real selectors. These tests do: the page comes
// out of the store exactly as `/api/conversation` spreads it, and every assertion is on what the
// reader derives from it.

const WS = 'ws-wiring'
const LEAD = 'claude-runtime-lead'
const WORKER = 'claude-runtime-worker'

const BASE = Date.now()
const at = (second: number) => new Date(BASE - (600 - second) * 1000).toISOString()

type Db = Awaited<ReturnType<typeof createTestMemoryDb>>

function sqlite(db: Db) {
  return db.getAdapter().requireSqlite()
}

async function newStore() {
  const db = await createTestMemoryDb()
  const now = new Date().toISOString()
  sqlite(db).prepare(
    `INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at)
     VALUES (?, ?, 'work', 'active', ?, ?)`
  ).run(WS, WS, now, now)
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  return { db, deps }
}

function leadSince(db: Db, agentId: string, createdAt: string): void {
  sqlite(db).prepare(
    `INSERT INTO lead_transitions (id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, created_at)
     VALUES (?, ?, NULL, ?, 'test', ?)`
  ).run(`${agentId}-${createdAt}`, WS, agentId, createdAt)
}

function insertLegacyRow(db: Db, sourceId: string, occurredAt: string): void {
  sqlite(db).prepare(
    `INSERT INTO conversation_messages
       (workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, created_at, lineage_key, redaction_state)
     VALUES (?, 'agent-legacy', 'cl-legacy', 'sess-legacy', 'operator', 'legacy prose', ?, ?, ?, 'cl-legacy', NULL)`
  ).run(WS, occurredAt, sourceId, new Date().toISOString())
}

async function apiPage(deps: ConversationStoreDeps, input: { query?: string; before?: string; limit?: number; audience?: 'operator-lead' } = {}) {
  return { ok: true, ...await listConversationMessagesAsync(deps, { workspaceId: WS, ...input }) }
}

function renderView(view: ReturnType<typeof toConversationPageView>): string {
  const selected = { ...view, messages: selectOperatorLeadMessages(view.messages) }
  return renderToStaticMarkup(React.createElement(ConversationTranscript, {
    stream: buildConversationStream(selected),
    placeholder: selectConversationPlaceholder({ page: selected, loading: false, error: null })
  }))
}

test('historical lead attribution from the store reaches the badge and the default audience', async () => {
  const { db, deps } = await newStore()
  try {
    leadSince(db, LEAD, at(0))
    // Production capture stores an operator turn under the agent whose pane it was typed into, never
    // under a synthetic 'operator' id (finding 3aba5610).
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: LEAD, displayName: 'cl-lead',
      messages: [
        { sourceId: 'lead-op-1', role: 'operator', content: 'status please', occurredAt: at(10) },
        { sourceId: 'lead-1', role: 'agent', content: 'two tasks in review', occurredAt: at(20) }
      ]
    })
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: WORKER, displayName: 'cl-worker',
      messages: [
        { sourceId: 'worker-op-1', role: 'operator', content: 'c - dev in reviewer', occurredAt: at(25) },
        { sourceId: 'worker-1', role: 'agent', content: 'worker chatter', occurredAt: at(30) }
      ]
    })

    const view = toConversationPageView(await apiPage(deps))
    assert.deepEqual(view.messages.map((message) => message.leadAttribution), ['lead', 'lead', 'not-lead', 'not-lead'])
    assert.deepEqual(selectOperatorLeadMessages(view.messages).map((message) => message.content), ['status please', 'two tasks in review'])

    const filtered = toConversationPageView(await apiPage(deps, { audience: 'operator-lead' }))
    assert.deepEqual(filtered.messages.map((message) => message.content), ['status please', 'two tasks in review'],
      'the server-side audience drops the worker pane, operator turns included')

    const html = renderView(view)
    assert.equal(html.match(/conversation-lead-badge/g)?.length, 1, 'only the lead reply carries the badge, not the operator turn')
    assert.doesNotMatch(html, /worker chatter/)
    assert.doesNotMatch(html, /c - dev in reviewer/, 'a turn typed into a worker pane is not part of the operator ↔ lead thread')
  } finally {
    await db.close()
  }
})

test('a withheld legacy interval stays visible even when it is the only thing on the page', async () => {
  const { db, deps } = await newStore()
  try {
    insertLegacyRow(db, 'legacy-1', at(1))
    insertLegacyRow(db, 'legacy-2', at(2))
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: LEAD, displayName: 'cl-lead', sourceStream: 'lead:1', restarted: false, retentionPurged: false
    })

    const view = toConversationPageView(await apiPage(deps))
    assert.equal(view.messages.length, 0)
    assert.deepEqual(view.breaks, [{ id: 'withheld-legacy', cause: 'withheld-legacy', occurredAt: at(1), withheldCount: 2, latestOccurredAt: at(2) }])

    const html = renderView(view)
    assert.match(html, /conversation-break-withheld-legacy/)
    assert.match(html, /2 messages/)
    assert.doesNotMatch(html, /conversation-placeholder/, 'an empty-state sentence would call the partial record complete')
  } finally {
    await db.close()
  }
})

test('a stored truncation marker renders between its own neighbours', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'operator', displayName: 'operator',
      messages: [
        { sourceId: 'op-1', role: 'operator', content: 'before the hole', occurredAt: at(10), sourceStream: 'op:1', sourcePosition: 100 },
        { sourceId: 'op-2', role: 'operator', content: 'after the hole', occurredAt: at(20), sourceStream: 'op:1', sourcePosition: 300 }
      ]
    })
    await recordConversationTruncationMarkersAsync(deps, {
      workspaceId: WS, agentId: 'operator', displayName: 'operator', sourceStream: 'op:1', sourcePositions: [200]
    })

    const view = toConversationPageView(await apiPage(deps))
    const order = buildConversationStream(view).map((entry) => entry.kind === 'break' ? entry.historyBreak.cause : entry.message.content)
    assert.deepEqual(order, ['before the hole', 'truncation', 'after the hole'])
  } finally {
    await db.close()
  }
})

test('capture health from the store drives the header and the retention boundary', async () => {
  const { db, deps } = await newStore()
  try {
    assert.equal(describeCaptureStatus(toConversationPageView(await apiPage(deps)).captureStatus), 'Not recording')

    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'operator', displayName: 'operator',
      messages: [{ sourceId: 'op-1', role: 'operator', content: 'kept', occurredAt: at(10) }]
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'operator', displayName: 'operator', sourceStream: 'op:1', restarted: false, retentionPurged: true,
      lastSuccessfulCaptureAt: at(15)
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'operator', displayName: 'operator', sourceStream: 'op:2', restarted: true, retentionPurged: false,
      lastSuccessfulCaptureAt: at(16)
    })

    const view = toConversationPageView(await apiPage(deps))
    assert.deepEqual(view.captureStatus, { configured: true, lastCaptureAt: at(16), oldestIsRetentionBoundary: true, hasCaptureGap: true })
    assert.equal(describeCaptureStatus(view.captureStatus), 'Recording, with a capture gap')
    assert.deepEqual(buildConversationStream(view).map((entry) => entry.kind), ['break', 'message'])
    assert.match(renderView(view), /conversation-break-retention/)
  } finally {
    await db.close()
  }
})

test('the retention boundary is drawn once, above the oldest page only', async () => {
  const { db, deps } = await newStore()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: 'operator', displayName: 'operator',
      messages: [1, 2, 3].map((index) => ({ sourceId: `op-${index}`, role: 'operator' as const, content: `m${index}`, occurredAt: at(index) }))
    })
    await recordConversationCaptureStateAsync(deps, {
      workspaceId: WS, agentId: 'operator', displayName: 'operator', sourceStream: 'op:1', restarted: false, retentionPurged: true
    })

    const newest = await apiPage(deps, { limit: 2 })
    assert.equal(newest.hasOlder, true)
    assert.deepEqual(toConversationPageView(newest).breaks, [])

    const oldest = await apiPage(deps, { limit: 2, before: newest.olderCursor })
    assert.deepEqual(toConversationPageView(oldest).breaks?.map((entry) => entry.cause), ['retention'])
  } finally {
    await db.close()
  }
})


test('real conversation API preserves stored image identities through citation removal and rendered output for both roles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cq386-citation-images-'))
  const db = await createTestMemoryDb({ dataDir: root })
  const keys = ['CODORQ_DIR', 'CODORQ_LOGGING_DIR', 'CODORQ_EVENTS_DIR', 'CODORQ_NAMESPACE', 'CODORQ_SEMANTIC_ENABLED']
  const previous = keys.map(key => process.env[key])
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  const deps = { getAdapter: () => db.getAdapter(), dataDir: root, namespace: 'work' }
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNn0AAAAASUVORK5CYII=', 'base64')
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`
  const content = 'Literal closer </oai-mem-citation>.\n<oai-mem-citation><citation_entries>private <image name="hidden.png"/></citation_entries></oai-mem-citation>\nInline: `<image name="inline-example.png"/>`\n\n```xml\n<image name="fenced-example.png"/>\n```\nBefore <image name="first.png"/> Between <image name="second.png"/> After'
  try {
    Object.assign(process.env, { CODORQ_DIR: root, CODORQ_LOGGING_DIR: join(root, 'logs'), CODORQ_EVENTS_DIR: join(root, 'events'), CODORQ_NAMESPACE: 'work', CODORQ_SEMANTIC_ENABLED: 'false' })
    sqlite(db).prepare("INSERT INTO workspaces (id,title,namespace,status,created_at,updated_at) VALUES (?,?,'work','active',?,?)").run(WS, WS, at(0), at(0))
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: LEAD, messages: ['operator', 'agent'].map((role, index) => ({
      role: role as 'operator' | 'agent', sourceId: `citation-images-${role}`, occurredAt: at(index + 1), content,
      imageReferences: [{ ordinal: 3, dataUrl }, { ordinal: 4, dataUrl }]
    })) })
    runtime = await startWebServer({ db, host: '127.0.0.1', port: 0, startIdleWakeTimer: false })
    const base = `http://${runtime.host}:${runtime.port}`
    const response = await fetch(`${base}/api/conversation?workspaceId=${WS}&namespace=work`)
    assert.equal(response.status, 200)
    const api = await response.json() as ConversationApiPage
    const view = toConversationPageView(api)
    assert.equal(view.messages.length, 2)
    for (const message of view.messages) {
      const stored = await conversationAttachmentsForMessage(deps, { namespace: 'work', workspaceId: WS, messageId: message.id })
      assert.deepEqual(stored.map(attachment => [attachment.ordinal, attachment.status]), [[0, 'unavailable'], [3, 'available'], [4, 'available']])
      assert.deepEqual(message.attachments?.map(attachment => [attachment.ordinal, attachment.id]), [[0, stored[1].id], [1, stored[2].id]])
      assert.equal((sqlite(db).prepare('SELECT content FROM conversation_messages WHERE id = ?').get(message.id) as { content: string }).content, content)
      const html = renderToStaticMarkup(React.createElement(ConversationTranscript, { placeholder: null, stream: [{ kind: 'message', message }] }))
      assert.doesNotMatch(html, /citation_entries|hidden.png|preview unavailable|private/)
      assert.match(html, /Literal closer &lt;\/oai-mem-citation&gt;\./)
      assert.match(html, /Before.*Preview image 1.*Between.*Preview image 2.*After/s)
      assert.match(html, /<code>&lt;image name=&quot;inline-example.png&quot;\/&gt;<\/code>/)
      assert.match(html, /<pre><code>&lt;image name=&quot;fenced-example.png&quot;\/&gt;<\/code><\/pre>/)
      assert.equal((html.match(/conversation-image-thumbnail/g) ?? []).length, 2)
      assert.ok(html.indexOf(stored[1].id!) < html.indexOf(stored[2].id!))
      for (const attachment of message.attachments ?? []) {
        const binary = await fetch(base + attachment.url)
        assert.equal(binary.status, 200)
        assert.deepEqual(Buffer.from(await binary.arrayBuffer()), png)
      }
    }
  } finally {
    await runtime?.close(); await db.close(); rmSync(root, { recursive: true, force: true })
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
  }
})
