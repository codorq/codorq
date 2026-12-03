process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { OperatorLeadConversation } from '../web/src/conversation/OperatorLeadConversation.js'
import { ConversationCaptureSettings } from '../web/src/settings/ConversationCaptureSettings.js'
import {
  describeCaptureStatus,
  selectConversationPlaceholder,
  toConversationPageView,
  type ConversationApiPage,
  type ConversationPageView
} from '../web/src/conversation/conversationStream.js'
;(globalThis as typeof globalThis & { React: typeof React }).React = React

// Stored capture state still says "configured, captured recently" after the operator turns capture
// off. These pin that the off and unreadable states survive the projection into the reader's model,
// and win over that stored state in the badge, the empty-state text and the header.

const CAPTURED_AT = '2026-10-25T11:00:00.000Z'
const apiPage = (status: ConversationApiPage['captureHealth']['status'], withHistory: boolean): ConversationApiPage => ({
  ok: true,
  hasOlder: false,
  truncationMarkers: [],
  messages: withHistory
    ? [{ id: 1, workspaceId: 'ws', agentId: 'lead', role: 'operator', content: 'said before the switch', occurredAt: CAPTURED_AT } as ConversationApiPage['messages'][number]]
    : [],
  captureHealth: { status, configured: true, lastSuccessfulCaptureAt: CAPTURED_AT, oldestRetainedIsTrueStart: true, hasCaptureGap: false }
})

for (const [status, header, placeholder] of [
  ['disabled', 'Capture off (all agents, all workspaces)', 'capture-off'],
  ['setting_invalid', 'Capture setting unreadable — capture paused', 'capture-setting-invalid']
] as const) {
  test(`a ${status} capture outranks stored recording state with and without history`, () => {
    const empty = toConversationPageView(apiPage(status, false))
    assert.equal(empty.captureStatus?.paused, status)
    assert.equal(describeCaptureStatus(empty.captureStatus), header)
    assert.deepEqual(selectConversationPlaceholder({ page: empty, loading: false }), { kind: placeholder })

    const history = toConversationPageView(apiPage(status, true))
    assert.equal(describeCaptureStatus(history.captureStatus), header)
    assert.equal(selectConversationPlaceholder({ page: history, loading: false }), null, 'stored history stays readable')
  })
}

test('a healthy page carries no pause and still reads as recording', () => {
  const view = toConversationPageView(apiPage('healthy', true))
  assert.equal('paused' in (view.captureStatus ?? {}), false)
  assert.equal(describeCaptureStatus(view.captureStatus), 'Recording')
})

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/app' })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT', 'fetch'] as const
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

test('the operator-lead header shows the off badge and links to the setting, keeping the last capture time', async () => {
  const dom = setupDom()
  const load = async (): Promise<ConversationPageView> => toConversationPageView(apiPage('disabled', true))
  try {
    await act(async () => dom.root.render(React.createElement(OperatorLeadConversation, { workspaceId: 'ws', load, pollMs: 0 })))
    await waitFor(() => Boolean(dom.container.querySelector('.operator-lead-capture-status a')), 'settings link')
    const header = dom.container.querySelector('.operator-lead-capture-status')!
    assert.ok(header.querySelector('.badge.conversation-capture-off'))
    assert.match(header.textContent || '', /Capture off \(all agents, all workspaces\)/)
    assert.match(header.textContent || '', /Last captured/)
    assert.doesNotMatch(header.textContent || '', /Recording/)
    assert.equal(header.querySelector('a')?.getAttribute('href'), '#admin/system/runtime')
  } finally { await dom.restore() }
})

test('the admin toggle shows an unreadable setting as an error and repairs it with operator authority', async () => {
  const dom = setupDom()
  const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = []
  let config = { enabled: false, source: 'invalid-file', path: '/data/conversation-capture.json', error: 'The conversation capture setting could not be read, so capture is paused.', applyMode: 'next-response' }
  Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined })
    if (init.method === 'POST') config = { enabled: true, source: 'file', path: config.path, applyMode: 'next-response' } as typeof config
    return new Response(JSON.stringify({ ok: true, config: { conversationCapture: config } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  } })
  try {
    await act(async () => dom.root.render(React.createElement(ConversationCaptureSettings)))
    await waitFor(() => Boolean(dom.container.querySelector('input[type="checkbox"]')), 'toggle')
    const box = dom.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    assert.equal(box.checked, false)
    assert.match(dom.container.textContent || '', /Conversation capture \(all agents, all workspaces\)/)
    assert.match(dom.container.querySelector('[role="alert"]')?.textContent || '', /could not be read/)
    await act(async () => { box.click() })
    await waitFor(() => requests.some(request => request.method === 'POST'), 'save')
    const save = requests.find(request => request.method === 'POST')!
    assert.equal(save.url, '/api/admin/config')
    assert.equal(save.headers['x-codorq-operator'], 'true')
    assert.deepEqual(save.body, { conversationCaptureEnabled: true })
    await waitFor(() => dom.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, 'saved state')
    assert.equal(dom.container.querySelector('[role="alert"]'), null)
  } finally { await dom.restore() }
})
