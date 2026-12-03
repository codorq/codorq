// Task 88fe9e0e: the Roster "Add agent" form launches one agent in an existing workspace. Its
// launch control is distinct from the copy-only startup prompt, carries labelled fields, and
// cannot fire twice while a launch is pending.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { AddAgent, addAgentToWorkspace, emptyAddAgentDraft } from '../web/src/workspaces/AddAgent.js'
import { StartAgent } from '../web/src/workspaces/StartAgent.js'

type Captured = { url: string; body: any }

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function mount(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>, onShowControl?: () => void) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/app' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Node: { configurable: true, writable: true, value: dom.window.Node },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    fetch: { configurable: true, writable: true, value: fetchImpl },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(React.createElement(AddAgent, { workspaceId: 'ws-1', onShowControl })) })
  const restore = async () => {
    await act(async () => root.unmount())
    for (const key of keys) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
  return { dom, doc: dom.window.document, restore }
}

async function setValue(dom: JSDOM, element: HTMLInputElement | HTMLSelectElement, value: string) {
  await act(async () => {
    const proto = element instanceof dom.window.HTMLSelectElement ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value)
    element.dispatchEvent(new dom.window.Event(element instanceof dom.window.HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

async function submit(dom: JSDOM, form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
  })
}

test('launch and copy-only actions carry distinct, truthful labels with labelled fields', () => {
  const add = renderToStaticMarkup(React.createElement(AddAgent, { workspaceId: 'ws-1' }))
  assert.match(add, />Add agent</)
  assert.match(add, />Launch agent in new terminal</)
  assert.match(add, /Existing agents and terminals are not changed/)
  for (const field of ['family', 'role', 'model', 'name']) {
    assert.match(add, new RegExp(`<label for="add-agent-ws-1-${field}"`), `${field} has a label`)
    assert.match(add, new RegExp(`id="add-agent-ws-1-${field}"`))
  }
  assert.doesNotMatch(add, /workspace path|primary path|namespace/i, 'no workspace details are asked for')
  const copy = renderToStaticMarkup(React.createElement(StartAgent, { prompt: 'p' }))
  assert.match(copy, /Start agent manually/)
  assert.match(copy, /nothing is launched/)
  assert.match(copy, /Copy startup prompt/)
  assert.doesNotMatch(copy, /Launch/)
})

test('the client sends only the agent choices and maps refusals and success', async () => {
  const sent: Captured[] = []
  const ok = await addAgentToWorkspace('ws-1', { family: 'codex', model: '  ', role: 'qa', displayName: ' cx-q ' }, async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return jsonResponse(200, { ok: true, agentId: 'a1', displayName: 'cx-q', sessionName: 's', windowIndex: 2, paneId: '%3', createdSession: false, degraded: null, warnings: [] })
  })
  assert.deepEqual(sent, [{ url: '/api/workspace-launch/add-agent', body: { workspaceId: 'ws-1', family: 'codex', role: 'qa', displayName: 'cx-q' } }])
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.paneId, '%3')

  const refused = await addAgentToWorkspace('ws-1', emptyAddAgentDraft(), async () => jsonResponse(409, { ok: false, kind: 'family_paused', error: 'The codex family is paused.' }))
  assert.deepEqual(refused, { ok: false, kind: 'family_paused', message: 'The codex family is paused.', registrationWithdrawn: undefined, paneId: undefined })
  const network = await addAgentToWorkspace('ws-1', emptyAddAgentDraft(), async () => { throw new Error('offline') })
  assert.deepEqual(network, { ok: false, kind: 'network', message: 'offline' })
})

test('a pending launch disables the form and a second submit sends nothing', async () => {
  const requests: Captured[] = []
  let release!: (response: Response) => void
  let shown = 0
  const { dom, doc, restore } = await mount((url, init) => {
    requests.push({ url, body: JSON.parse(String(init?.body)) })
    return new Promise<Response>(resolve => { release = resolve })
  }, () => { shown++ })
  try {
    const form = doc.querySelector('form')!
    const button = form.querySelector('button[type="submit"]') as HTMLButtonElement
    await submit(dom, form)
    assert.equal(requests.length, 0, 'a missing display name is caught before any request')
    assert.equal(doc.querySelector('[role="alert"]')?.textContent, 'Display name is required.')
    assert.equal(doc.activeElement?.id, 'add-agent-ws-1-name')

    await setValue(dom, doc.getElementById('add-agent-ws-1-family') as HTMLSelectElement, 'claude')
    await setValue(dom, doc.getElementById('add-agent-ws-1-role') as HTMLSelectElement, 'reviewer')
    await setValue(dom, doc.getElementById('add-agent-ws-1-name') as HTMLInputElement, 'cl-review')
    await submit(dom, form)
    await submit(dom, form)
    assert.equal(requests.length, 1, 'only one launch request while pending')
    assert.deepEqual(requests[0].body, { workspaceId: 'ws-1', family: 'claude', role: 'reviewer', displayName: 'cl-review' })
    assert.equal(button.disabled, true)
    assert.equal(button.textContent, 'Launching…')
    assert.equal(form.getAttribute('aria-busy'), 'true')

    await act(async () => {
      release(jsonResponse(200, { ok: true, agentId: 'a1', displayName: 'cl-review', sessionName: 'codorq-ws-ws-1', windowIndex: 2, paneId: '%31', createdSession: false, degraded: null, warnings: [] }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    assert.equal(button.disabled, false)
    assert.match(doc.querySelector('[role="status"]')?.textContent || '', /cl-review started in tmux session codorq-ws-ws-1, window 2 \(pane %31\)/)
    assert.equal((doc.getElementById('add-agent-ws-1-name') as HTMLInputElement).value, '', 'the name is cleared so the same launch is not resubmitted')
    const control = [...doc.querySelectorAll('button')].find(node => node.textContent === 'Manage agents in Control')!
    await act(async () => { control.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    assert.equal(shown, 1)
  } finally { await restore() }
})

test('a failed launch says whether the registration was withdrawn', async () => {
  let respond: Response = jsonResponse(502, { ok: false, kind: 'launch_failed', error: 'The terminal could not be started: boom', registrationWithdrawn: true })
  const { dom, doc, restore } = await mount(async () => respond)
  try {
    const form = doc.querySelector('form')!
    await setValue(dom, doc.getElementById('add-agent-ws-1-name') as HTMLInputElement, 'cx-a')
    await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(doc.querySelector('[role="alert"]')?.textContent, 'The terminal could not be started: boom Nothing was registered; you can retry.')
    assert.equal(doc.querySelector('[role="status"]'), null)

    respond = jsonResponse(502, { ok: false, kind: 'launch_failed', error: 'The terminal could not be started: boom', registrationWithdrawn: false, agentId: 'a9' })
    await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.match(doc.querySelector('[role="alert"]')?.textContent || '', /could not be withdrawn; check the roster before retrying/)
  } finally { await restore() }
})
