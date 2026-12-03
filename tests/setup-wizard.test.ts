import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { SetupWizard } from '../web/src/setup/SetupWizard.js'
import type { SetupSnapshot, SetupProgress } from '../src/setup/contracts.js'

const initial: SetupSnapshot = {
  mode: 'unknown', targetVersion: '0.5.0', installedVersion: null, checkedAt: null,
  checks: [], installAvailable: false, stage: 'unchecked'
}
const inspected: SetupSnapshot = { ...initial, checkedAt: '2026-10-23T00:00:00Z', checks: [
  { id: 'postgres', label: 'PostgreSQL target', status: 'unknown', required: true,
    detail: 'Database readiness has not been inspected.', remediation: 'Configure PostgreSQL privately.' }
] }
async function fixture(snapshot = initial, options: { inspection?: SetupSnapshot; progress?: SetupProgress; startRun?: SetupProgress; terminal?: SetupProgress } = {}) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://127.0.0.1:49123' })
  const requests: Array<{ path: string; options?: RequestInit }> = []
  let pending: ((value: Response) => void) | undefined
  let delay = false
  let fail = false
  const mockedFetch = async (path: string | URL | Request, requestOptions?: RequestInit): Promise<Response> => {
    requests.push({ path: String(path), options: requestOptions })
    if (String(path).endsWith('/session')) return new Response(JSON.stringify({ token: 'fake-token', snapshot, progress: options.progress }))
    if (fail) throw new Error('fake transport failure')
    if (String(path).endsWith('/status')) return new Response(JSON.stringify(options.terminal ?? options.progress))
    if (String(path).endsWith('/cancel')) return new Response(JSON.stringify(options.progress))
    if (String(path).endsWith('/install')) return new Response(JSON.stringify(options.startRun))
    if (delay) return new Promise(resolve => { pending = resolve })
    return new Response(JSON.stringify(options.inspection ?? inspected))
  }
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true, fetch: mockedFetch }
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.entries(globals).forEach(([key, value]) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }))
  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  await act(async () => root.render(React.createElement(SetupWizard)))
  const button = (label: string) => [...container.querySelectorAll('button')].find(element => element.textContent === label)!
  const click = async (label: string) => { const target = button(label); assert.ok(target, label); await act(async () => target.click()) }
  return { dom, container, requests, button, click,
    delay: () => { delay = true }, fail: () => { fail = true },
    finish: async () => { await act(async () => pending?.(new Response(JSON.stringify(inspected)))) },
    close: async () => {
      await act(async () => root.unmount())
      Object.keys(globals).forEach(key => {
        const descriptor = previous[key]
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete (globalThis as Record<string, unknown>)[key]
      })
      dom.window.close()
    } }
}

test('opening guide fetches only its session; Start focuses optional client stage and Back returns focus', async () => {
  const f = await fixture()
  try {
    assert.deepEqual(f.requests.map(request => request.path), ['/api/setup/session'])
    assert.match(f.container.textContent!, /Installation runs only when you choose Install/)
    f.button('Start setup').focus()
    await f.click('Start setup')
    assert.equal(f.dom.window.document.activeElement, f.container.querySelector('h1'))
    assert.equal(f.container.querySelectorAll('input[type="checkbox"]').length, 4)
    assert.ok([...f.container.querySelectorAll('input')].every(input => !input.checked))
    assert.match(f.container.querySelector('legend')!.textContent!, /Clients/)
    await f.click('Back')
    assert.equal(f.dom.window.document.activeElement, f.button('Start setup'))
    assert.equal(f.requests.length, 1)
    assert.ok(f.container.querySelector('a.skip[href="#setup-main"]'))
  } finally { await f.close() }
})

test('explicit check sends fixed selection/token, renders required unknown status and keeps Install disabled', async () => {
  const f = await fixture()
  try {
    await f.click('Start setup')
    await act(async () => (f.container.querySelector('input') as HTMLInputElement).click())
    await f.click('Check prerequisites')
    const request = f.requests[1]
    assert.equal(request.path, '/api/setup/preflight')
    assert.equal(request.options?.method, 'POST')
    assert.deepEqual(JSON.parse(request.options?.body as string), { families: ['codex'] })
    assert.equal((request.options?.headers as Record<string, string>)['X-Codorq-Setup-Token'], 'fake-token')
    assert.match(f.container.textContent!, /Not verified · Required/)
    assert.match(f.container.textContent!, /Configure PostgreSQL privately/)
    assert.equal(f.button('Install').disabled, true)
    assert.ok(f.container.querySelector('[role="status"][aria-live="polite"]'))
    await f.click('Retry checks')
    assert.equal(f.requests.length, 3)
  } finally { await f.close() }
})

test('Cancel aborts pending inspection, returns focus and ignores a late result', async () => {
  const f = await fixture()
  try {
    await f.click('Start setup')
    f.delay()
    await f.click('Check prerequisites')
    assert.equal(f.button('Checking…').disabled, true)
    assert.equal(f.button('Cancel').disabled, false)
    await f.click('Cancel')
    assert.equal(f.requests[1].options?.signal?.aborted, true)
    assert.equal(f.dom.window.document.activeElement, f.button('Start setup'))
    await f.finish()
    assert.ok(f.button('Start setup'))
    assert.equal(f.container.querySelector('.checks'), null)
    assert.match(f.container.querySelector('[role="status"]')!.textContent!, /No installation changes/)
  } finally { await f.close() }
})

test('transport failure is announced safely and offers reload without a write action', async () => {
  const f = await fixture()
  try {
    await f.click('Start setup')
    f.fail()
    await f.click('Check prerequisites')
    assert.match(f.container.querySelector('[role="alert"]')!.textContent!, /could not finish/)
    assert.equal(f.container.textContent!.includes('fake transport failure'), false)
    assert.ok(f.button('Reload guide'))
    assert.ok(f.requests.every(request => !request.path.includes('install')))
  } finally { await f.close() }
})

test('existing record routes to version status and Help instead of fresh wizard', async () => {
  const f = await fixture({ ...initial, mode: 'existing', installedVersion: '0.4.1' })
  try {
    assert.equal(f.container.querySelector('h1')!.textContent, 'Review your installation')
    assert.match(f.container.textContent!, /0.4.1/)
    assert.equal(f.button('Start setup'), undefined)
    assert.ok(f.container.querySelector('a[href="/docs/release/RELEASE_HISTORY.md"]'))
    assert.equal(f.requests.length, 1)
  } finally { await f.close() }
})

test('keyboard navigation uses native tabbable controls, labelled inputs and a focusable stage heading', async () => {
  const f = await fixture()
  try {
    const start = f.button('Start setup')
    assert.equal(start.tagName, 'BUTTON')
    assert.equal(start.tabIndex, 0)
    start.focus()
    assert.equal(f.dom.window.document.activeElement, start)
    await f.click('Start setup')
    assert.equal(f.container.querySelector('h1')?.tabIndex, -1)
    assert.equal(f.container.querySelector('[tabindex="1"]'), null)
    for (const input of f.container.querySelectorAll('input')) {
      assert.ok(input.closest('label')?.textContent?.trim())
      input.focus()
      assert.equal(f.dom.window.document.activeElement, input)
    }
    assert.ok(f.container.querySelector('main#setup-main'))
    // Real Tab / Shift+Tab / Enter / Space activation is separately required in served browser QA.
  } finally { await f.close() }
})

test('unknown target cannot start Install and changing selections requires another check', async () => {
  const f = await fixture()
  try {
    await f.click('Start setup'); await f.click('Check prerequisites')
    assert.equal(f.button('Install').disabled, true)
    await f.click('Back')
    await act(async () => (f.container.querySelector('input') as HTMLInputElement).click())
    assert.match(f.container.textContent!, /OpenCode configuration is not supported/)
    assert.equal(f.requests.some(request => request.path.endsWith('/install')), false)
    await f.click('Cancel')
    assert.equal(f.dom.window.document.activeElement, f.button('Start setup'))
  } finally { await f.close() }
})

const ready: SetupSnapshot = { ...initial, mode: 'fresh', checkedAt: '2026-10-23T00:00:00Z', stage: 'checked', installAvailable: true,
  checks: [{ id: 'postgres', label: 'PostgreSQL target', status: 'pass', required: true, detail: 'Fresh target verified.', remediation: '' }] }
const active: SetupProgress = { id: '12345678-1234-1234-1234-123456789abc', phase: 'running', current: 'initialize',
  verified: ['preflight', 'database'], message: 'Current step is not yet verified.', snapshot: ready }
test('reconnect restores verified progress and Cancel requests the current-step boundary', async () => {
  const f = await fixture(initial, { progress: active })
  try {
    assert.match(f.container.textContent!, /Database ownership/)
    assert.match(f.container.textContent!, /has not been verified yet/)
    assert.equal(f.button('Install'), undefined)
    await f.click('Cancel after current step')
    const request = f.requests.find(request => request.path.endsWith('/cancel'))!
    assert.deepEqual(JSON.parse(request.options?.body as string), { runId: active.id })
    assert.match(f.container.textContent!, /completed changes remain/)
    assert.equal(f.dom.window.document.activeElement, f.container.querySelector('h1'))
  } finally { await f.close() }
})
test('failure keeps last verified steps and permits a new fresh check without a completion claim', async () => {
  const failed: SetupProgress = { ...active, phase: 'failed', current: null, message: 'Setup stopped; earlier verified steps remain.' }
  const f = await fixture(initial, { progress: failed })
  try {
    const progress = f.container.querySelector('section[aria-label="Verified setup progress"]')!
    assert.ok(progress)
    assert.deepEqual([...progress.querySelectorAll('li strong')].map(item => item.textContent),
      ['Fresh prerequisite and ownership check', 'Database ownership'])
    assert.equal(f.container.textContent!.includes('Installation version recorded'), false)
    assert.match(progress.textContent!, /Completed database or client changes remain; setup does not roll them back\./)
    assert.notEqual(f.container.querySelector('h1')?.textContent, 'Setup verified')
    await f.click('Start setup')
    await f.click('Check prerequisites')
    assert.deepEqual(f.requests.filter(request => request.path.endsWith('/preflight')).map(request =>
      JSON.parse(request.options?.body as string)), [{ families: [] }])
    assert.equal(f.button('Install').disabled, true)
    assert.equal(f.requests.some(request => request.path.endsWith('/install')), false)
  } finally { await f.close() }
})
test('verified record completion displays version and explicit runtime startup guidance', async () => {
  const done: SetupProgress = { ...active, phase: 'succeeded', current: null,
    verified: ['preflight', 'database', 'initialize', 'migrations', 'record'], message: 'All selected setup steps were verified.' }
  const f = await fixture(ready, { progress: done })
  try {
    assert.equal(f.container.querySelector('h1')?.textContent, 'Setup verified')
    assert.match(f.container.textContent!, /0.5.0 is recorded/)
    assert.match(f.container.textContent!, /Start the runtime explicitly/)
    assert.equal(f.button('Install'), undefined)
    assert.equal(f.button('Start setup'), undefined)
  } finally { await f.close() }
})

test('Install sends only the checked selection and moves through server verified completion', async () => {
  const done: SetupProgress = { ...active, phase: 'succeeded', current: null, verified: ['preflight', 'database', 'initialize', 'migrations', 'record'], message: 'Installation verified.' }
  const f = await fixture(initial, { inspection: ready, startRun: active, terminal: done })
  try {
    await f.click('Start setup'); await f.click('Check prerequisites')
    assert.equal(f.button('Install').disabled, false)
    await f.click('Install')
    const request = f.requests.find(request => request.path.endsWith('/install'))!
    assert.deepEqual(JSON.parse(request.options?.body as string), { families: [] })
    assert.equal(f.container.querySelector('h1')?.textContent, 'Setup verified')
    assert.match(f.container.textContent!, /Installation version recorded/)
  } finally { await f.close() }
})
