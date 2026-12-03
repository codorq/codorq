process.env.NODE_ENV = 'test'
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  listConversationMessagesAsync,
  recordConversationCaptureStateAsync,
  recordConversationMessagesAsync,
  type ConversationStoreDeps
} from '../src/core/conversation-store.js'
import { ConversationView } from '../web/src/conversation/ConversationView.js'
import { OperatorLeadConversation } from '../web/src/conversation/OperatorLeadConversation.js'
import { selectOperatorLeadMessages, toConversationPageView } from '../web/src/conversation/conversationStream.js'

// Findings 4894e3d9 and cbd55bbb on ddf3d8b5: both only show up once the real view is mounted and
// polling against the real store, so that is what these tests do.

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const WS = 'ws-conversation-paging'
const LEAD = 'claude-runtime-lead'
const WORKER = 'claude-runtime-worker'
const BASE = Date.now()
const at = (second: number) => new Date(BASE - (600 - second) * 1000).toISOString()

async function newStore() {
  const db = await createTestMemoryDb()
  const now = new Date().toISOString()
  db.getAdapter().requireSqlite().prepare(
    `INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, 'work', 'active', ?, ?)`
  ).run(WS, WS, now, now)
  db.getAdapter().requireSqlite().prepare(
    `INSERT INTO lead_transitions (id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, created_at) VALUES (?, ?, NULL, ?, 'test', ?)`
  ).run('lead-since-0', WS, LEAD, at(0))
  const deps: ConversationStoreDeps = { getAdapter: () => db.getAdapter() }
  await recordConversationCaptureStateAsync(deps, {
    workspaceId: WS, agentId: LEAD, displayName: 'cl-lead', sourceStream: 'lead:1', restarted: false, retentionPurged: false
  })
  return { db, deps }
}

async function say(deps: ConversationStoreDeps, agentId: string, sourceId: string, second: number, role: 'operator' | 'agent' = 'agent') {
  await recordConversationMessagesAsync(deps, {
    workspaceId: WS, agentId, displayName: agentId,
    messages: [{ sourceId, role, content: sourceId, occurredAt: at(second) }]
  })
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/app' })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  const restore = async () => {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
  return { container, root, restore }
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${description}`)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  }
}

const bodies = (container: Element) =>
  [...container.querySelectorAll('.conversation-message-body')].map((node) => node.textContent)

function storeLoad(deps: ConversationStoreDeps, limit: number, audience?: 'operator-lead') {
  return async (params: { workspaceId: string; agentId?: string; query?: string; before?: string }) =>
    toConversationPageView({ ok: true, ...await listConversationMessagesAsync(deps, { ...params, limit, audience }) })
}

async function clickLoadOlder(container: Element) {
  const button = container.querySelector('.conversation-load-older') as HTMLButtonElement | null
  assert.ok(button, 'Load older is offered')
  await act(async () => { button.click() })
}

test('a poll after Load older keeps every message already shown (4894e3d9)', async () => {
  const { db, deps } = await newStore()
  const dom = setupDom()
  try {
    for (const [index, second] of [10, 20, 30, 40].entries()) await say(deps, LEAD, `m${index + 1}`, second)
    await act(async () => {
      dom.root.render(React.createElement(ConversationView, { workspaceId: WS, title: 'Lead', load: storeLoad(deps, 2), pollMs: 40 }))
    })
    await waitFor(() => bodies(dom.container).join() === 'm3,m4', 'initial newest page')
    await clickLoadOlder(dom.container)
    await waitFor(() => bodies(dom.container).join() === 'm1,m2,m3,m4', 'older page joined')

    await say(deps, LEAD, 'm5', 50)
    await waitFor(() => bodies(dom.container).includes('m5'), 'the poll picked up m5')
    assert.deepEqual(bodies(dom.container), ['m1', 'm2', 'm3', 'm4', 'm5'], 'm3 left the newest page but stays on screen')

    // More new rows than one page holds: the newest page no longer meets what is shown, so the view
    // restarts from the newest page instead of joining the two across a hole.
    for (const [index, second] of [60, 70, 80].entries()) await say(deps, LEAD, `n${index + 1}`, second)
    await waitFor(() => bodies(dom.container).includes('n3'), 'the poll picked up n3')
    assert.deepEqual(bodies(dom.container), ['n2', 'n3'])
    assert.ok(dom.container.querySelector('.conversation-load-older'), 'the rest is one Load older away')
  } finally {
    await dom.restore()
    await db.close()
  }
})

test('a newest page full of worker prose still shows the operator ↔ lead exchange (cbd55bbb)', async () => {
  const { db, deps } = await newStore()
  const dom = setupDom()
  try {
    await say(deps, LEAD, 'status please', 10, 'operator')
    await say(deps, LEAD, 'two tasks in review', 11)
    await say(deps, WORKER, 'worker one', 20)
    await say(deps, WORKER, 'worker two', 21)
    await act(async () => {
      dom.root.render(React.createElement(ConversationView, {
        workspaceId: WS, title: 'Operator ↔ Lead', load: storeLoad(deps, 2, 'operator-lead'), pollMs: 0, selectMessages: selectOperatorLeadMessages
      }))
    })
    await waitFor(() => bodies(dom.container).length > 0, 'the exchange renders')
    assert.deepEqual(bodies(dom.container), ['status please', 'two tasks in review'])
    assert.doesNotMatch(dom.container.textContent ?? '', /No conversation yet/)
  } finally {
    await dom.restore()
    await db.close()
  }
})

test('an audience page that scans only other rows says so and keeps Load older (cbd55bbb)', async () => {
  const { db, deps } = await newStore()
  const dom = setupDom()
  try {
    await say(deps, LEAD, 'the real exchange', 1)
    // More worker rows than one audience page scans (10 batches of limit 1).
    for (let index = 0; index < 12; index += 1) await say(deps, WORKER, `worker ${index}`, 100 + index)
    const first = await listConversationMessagesAsync(deps, { workspaceId: WS, limit: 1, audience: 'operator-lead' })
    assert.equal(first.messages.length, 0)
    assert.equal(first.hasOlder, true, 'a capped scan is not the start of history')

    await act(async () => {
      dom.root.render(React.createElement(ConversationView, {
        workspaceId: WS, title: 'Operator ↔ Lead', load: storeLoad(deps, 1, 'operator-lead'), pollMs: 0, selectMessages: selectOperatorLeadMessages
      }))
    })
    await waitFor(() => Boolean(dom.container.querySelector('.conversation-placeholder-older-only')), 'the older-only state')
    assert.doesNotMatch(dom.container.textContent ?? '', /No conversation yet/)
    await clickLoadOlder(dom.container)
    await waitFor(() => bodies(dom.container).includes('the real exchange'), 'paging reaches the exchange')
  } finally {
    await dom.restore()
    await db.close()
  }
})

test('the Operator ↔ Lead pane asks the server for its audience', async () => {
  const dom = setupDom()
  const requested: string[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL) => {
    requested.push(String(input))
    return new Response(JSON.stringify({ ok: true, messages: [], hasOlder: false }), { status: 200 })
  }) as typeof fetch
  try {
    await act(async () => {
      dom.root.render(React.createElement(OperatorLeadConversation, { workspaceId: WS, pollMs: 0 }))
    })
    await waitFor(() => requested.length > 0, 'the first request')
    assert.match(requested[0], /audience=operator-lead/)
  } finally {
    globalThis.fetch = previousFetch
    await dom.restore()
  }
})

// QA 1a47fb2a on e85f980f: a full page of readable lead rows next to legacy rows whose redaction
// cannot be proved. The API reported withheld.count=2, but the Workspaces tab read a lineage-pinned
// page, so rows outside the current lead's lineage were neither counted nor marked.
test('a full page of lead messages still shows the withheld legacy break beside them (QA 1a47fb2a)', async () => {
  const { db, deps } = await newStore()
  const dom = setupDom()
  try {
    await recordConversationMessagesAsync(deps, {
      workspaceId: WS, agentId: LEAD, displayName: 'cl-lead',
      messages: Array.from({ length: 105 }, (_, index) => ({
        sourceId: `lead-${index}`, role: 'agent' as const, content: `lead ${index}`, occurredAt: at(100 + index)
      }))
    })
    for (const [sourceId, second] of [['legacy-1', 150], ['legacy-2', 160]] as const) {
      db.getAdapter().requireSqlite().prepare(
        `INSERT INTO conversation_messages
           (workspace_id, agent_id, display_name, session_id, role, content, occurred_at, source_id, created_at, lineage_key, redaction_state)
         VALUES (?, 'agent-legacy', 'cl-legacy', 'sess-legacy', 'operator', 'unprovable legacy prose', ?, ?, ?, 'cl-legacy', NULL)`
      ).run(WS, at(second), sourceId, new Date().toISOString())
    }

    await act(async () => {
      dom.root.render(React.createElement(OperatorLeadConversation, { workspaceId: WS, load: storeLoad(deps, 100, 'operator-lead'), pollMs: 0 }))
    })
    await waitFor(() => bodies(dom.container).length > 0, 'the newest page renders')
    assert.equal(bodies(dom.container).length, 100)
    const withheld = dom.container.querySelector('.conversation-break-withheld-legacy')
    assert.ok(withheld, 'the withheld break renders next to readable messages')
    assert.match(withheld.textContent ?? '', /2 messages/)
    assert.ok(dom.container.querySelector('.conversation-load-older'), 'the rest of the history is still one Load older away')
    assert.doesNotMatch(dom.container.textContent ?? '', /unprovable legacy prose/, 'withheld content never renders')
  } finally {
    await dom.restore()
    await db.close()
  }
})

test('the Workspaces conversation tab mounts the workspace-wide operator ↔ lead view (QA 1a47fb2a)', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../web/src/WorkspacesTab.tsx', import.meta.url), 'utf8')
  const start = source.indexOf("workspaceView === 'conversation' && (")
  assert.ok(start >= 0, 'the conversation tab exists')
  const block = source.slice(start, source.indexOf("workspaceView === 'overview' && (", start))
  assert.match(block, /<OperatorLeadConversation\b/)
  assert.doesNotMatch(block, /<ConversationView\b/, 'a lineage-pinned view drops earlier leads and withheld rows outside that lineage')
  assert.doesNotMatch(block, /\bagentId=/)
})
