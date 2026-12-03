process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { ConversationView, ConversationTranscript } from '../web/src/conversation/ConversationView.js'
import { OperatorLeadConversation } from '../web/src/conversation/OperatorLeadConversation.js'
import { conversationAttachmentText, CLIPBOARD_IMAGE_LABEL } from '../web/src/conversation/attachmentText.js'
import type { ConversationPageView, HistoryBreakView } from '../web/src/conversation/conversationStream.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'person')

;(globalThis as typeof globalThis & { React: typeof React }).React = React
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


function page(id: number, content = `message-${id}`): ConversationPageView {
  return { ok: true, hasOlder: false, messages: [{ id, agentId: 'lead', role: id % 2 ? 'operator' : 'agent', content, occurredAt: `2026-10-11T06:00:${String(id).padStart(2, '0')}Z` }], captureStatus: { configured: true, oldestIsRetentionBoundary: false, lastCaptureAt: `2026-10-11T06:00:${String(id).padStart(2, '0')}Z` } }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const notice: HistoryBreakView = { id: 'legacy', cause: 'withheld-legacy', occurredAt: '2026-09-27T00:00:00Z', latestOccurredAt: '2026-09-30T00:00:00Z', withheldCount: 1177 }

for (const failure of [false, true]) test(`late ${failure ? 'failed' : 'successful'} poll cannot replace a newer transcript or capture header`, async () => {
  const dom = setupDom()
  const first = deferred<ConversationPageView>()
  let calls = 0
  const load = async () => ++calls === 1 ? first.promise : page(2, 'fresh reply')
  try {
    await act(async () => dom.root.render(React.createElement(OperatorLeadConversation, { workspaceId: 'ws', load, pollMs: 10 })))
    await waitFor(() => bodies(dom.container).includes('fresh reply'), 'newer poll')
    const header = dom.container.querySelector('.operator-lead-capture-status')?.textContent
    await act(async () => { if (failure) first.reject(new Error('obsolete request')); else first.resolve(page(1, 'stale operator turn')) })
    assert.deepEqual(bodies(dom.container), ['fresh reply'])
    assert.equal(dom.container.querySelector('.operator-lead-capture-status')?.textContent, header)
    assert.doesNotMatch(dom.container.textContent || '', /obsolete request/)
  } finally { await dom.restore() }
})

test('workspace and namespace changes clear prior rows and ignore pending responses', async () => {
  const dom = setupDom()
  const pending = deferred<ConversationPageView>()
  const load = async (params: { namespace?: string; workspaceId: string }) => params.namespace === 'old' ? pending.promise : page(3, `operator in ${params.workspaceId}`)
  try {
    await act(async () => dom.root.render(React.createElement(ConversationView, { namespace: 'old', workspaceId: 'a', title: 'Conversation', load, pollMs: 0 })))
    await act(async () => dom.root.render(React.createElement(ConversationView, { namespace: 'new', workspaceId: 'b', title: 'Conversation', load, pollMs: 0 })))
    assert.deepEqual(bodies(dom.container), ['operator in b'])
    await act(async () => pending.resolve(page(1, 'old workspace')))
    assert.deepEqual(bodies(dom.container), ['operator in b'])
  } finally { await dom.restore() }
})

test('older-page responses cannot leak across workspace changes', async () => {
  const dom = setupDom()
  const pending = deferred<ConversationPageView>()
  const load = async (params: { workspaceId: string; before?: string }) => params.before ? pending.promise : { ...page(4, params.workspaceId), hasOlder: true, olderCursor: 'older' }
  try {
    await act(async () => dom.root.render(React.createElement(ConversationView, { workspaceId: 'a', title: 'Conversation', load, pollMs: 0 })))
    await act(async () => (dom.container.querySelector('.conversation-load-older') as HTMLButtonElement).click())
    await act(async () => dom.root.render(React.createElement(ConversationView, { workspaceId: 'b', title: 'Conversation', load, pollMs: 0 })))
    await act(async () => pending.resolve(page(1, 'older-a')))
    assert.deepEqual(bodies(dom.container), ['b'])
    assert.equal((dom.container.querySelector('.conversation-load-older') as HTMLButtonElement).disabled, false)
  } finally { await dom.restore() }
})

test('legacy acknowledgement survives remount, is scoped, and reappears for a new material interval', async () => {
  const dom = setupDom()
  let gap = notice
  const load = async () => ({ ...page(5, 'operator prose'), breaks: [gap] })
  const mount = async (namespace = 'work', workspaceId = 'ws') => act(async () => dom.root.render(React.createElement(ConversationView, { namespace, workspaceId, title: 'Conversation', load, pollMs: 0 })))
  try {
    await mount()
    await act(async () => (dom.container.querySelector('.conversation-break button') as HTMLButtonElement).click())
    assert.match(dom.container.querySelector('summary')?.textContent || '', /acknowledged/)
    assert.equal((dom.container.querySelector('details') as HTMLDetailsElement).open, false)
    assert.deepEqual(bodies(dom.container), ['operator prose'])
    await mount('work', 'other')
    assert.equal(dom.container.querySelector('summary'), null, 'another workspace still needs acknowledgement')
    await mount()
    assert.match(dom.container.querySelector('summary')?.textContent || '', /acknowledged/, 'same browser profile remembers')
    await mount('other', 'ws')
    assert.equal(dom.container.querySelector('summary'), null, 'another namespace has its own preference')
    gap = { ...notice, latestOccurredAt: '2026-10-01T00:00:00Z' }
    await mount()
    assert.equal(dom.container.querySelector('summary'), null, 'changed span reappears even when count is unchanged')
    await act(async () => (dom.container.querySelector('.conversation-break button') as HTMLButtonElement).click())
    await act(async () => (dom.container.querySelector('.conversation-break button') as HTMLButtonElement).click())
    assert.equal(dom.container.querySelector('summary'), null, 'details can restore the full notice')
  } finally { await dom.restore() }
})

test('unavailable preference storage leaves an actionable notice with an error', async () => {
  const dom = setupDom()
  const load = async () => ({ ...page(5), breaks: [notice] })
  try {
    Object.defineProperty(dom.container.ownerDocument.defaultView!, 'localStorage', { get: () => { throw new Error('blocked') } })
    await act(async () => dom.root.render(React.createElement(ConversationView, { workspaceId: 'ws', title: 'Conversation', load, pollMs: 0 })))
    await act(async () => (dom.container.querySelector('.conversation-break button') as HTMLButtonElement).click())
    assert.equal(dom.container.querySelector('summary'), null)
    assert.match(dom.container.querySelector('[role=alert]')?.textContent || '', /Could not save/)
  } finally { await dom.restore() }
})

test('known image XML preserves surrounding prose and hides multiple local paths and names', () => {
  const input = `Please inspect this. <image name="private.png" path="/private/secret/a.png"></image> Compare it with <image path="${macHome}/b.png" name="b.png"/> Thanks.`
  const result = conversationAttachmentText(input)
  assert.match(result, /Please inspect this/)
  assert.match(result, /Compare it with/)
  assert.match(result, /Thanks/)
  assert.equal(result.split(CLIPBOARD_IMAGE_LABEL).length - 1, 2)
  assert.doesNotMatch(result, /private.png|\/private\/secret|\/Users\/person|<image/)
  const html = renderToStaticMarkup(React.createElement(ConversationTranscript, { placeholder: null, stream: [{ kind: 'message', message: { ...page(1).messages[0], content: input } }] }))
  assert.match(html, /Image from clipboard/)
  assert.match(html, /preview unavailable/)
  assert.doesNotMatch(html, /<img|href=|\/private\/secret|\/Users\/person/)
})

test('redacted and incomplete known image tags stay readable without exposing their metadata', () => {
  for (const text of ['Before <image path="[REDACTED]" name="[REDACTED]"></image> After', 'Before <image path="/private/secret/incomplete.png"', 'Before <image name="a>b.png" path="/private/secret/a>b.png"></image> After', 'Before <image path="/private/secret/incomplete.png"\nAfter on a new line']) {
    const result = conversationAttachmentText(text)
    assert.match(result, /Before/)
    assert.match(result, /Image from clipboard/)
    assert.doesNotMatch(result, /\/private\/secret|<image|REDACTED/)
  }
  assert.equal(conversationAttachmentText('Normal prose about an image.'), 'Normal prose about an image.')
})

// Display normalization applies on every render, so old stored rows and newly polled rows
// follow the same path without rewriting their captured content.
test('mounted Conversation hides old and newly polled memory metadata without mutating source', async () => {
  const dom = setupDom()
  const envelope = '<oai-mem-citation>\n<citation_entries>\nMEMORY.md:234-236|note=[fixture]\n</citation_entries>\n<rollout_ids>\nfixture-id\n</rollout_ids>\n</oai-mem-citation>'
  const older = page(1, `Old operator prose.\n${envelope}`)
  const newer = page(2, `New agent prose.\n${envelope}`)
  let current = older
  const oldSource = older.messages[0].content
  const newSource = newer.messages[0].content
  try {
    await act(async () => dom.root.render(React.createElement(ConversationView, {
      workspaceId: 'ws', title: 'Conversation', load: async () => current, pollMs: 10
    })))
    assert.deepEqual(bodies(dom.container), ['Old operator prose.'])
    current = { ...newer, messages: [...older.messages, ...newer.messages] }
    await waitFor(() => bodies(dom.container).length === 2, 'new captured row rendered')
    assert.deepEqual(bodies(dom.container), ['Old operator prose.', 'New agent prose.'])
    assert.doesNotMatch(dom.container.textContent ?? '', /oai-mem-citation|citation_entries|MEMORY\.md|rollout_ids|fixture-id/)
    assert.equal(older.messages[0].content, oldSource)
    assert.equal(newer.messages[0].content, newSource)
  } finally { await dom.restore() }
})
