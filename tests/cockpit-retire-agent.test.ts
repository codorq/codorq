import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { RuntimeHealthStatus } from '../web/src/cockpit/RuntimeHealthStatus.js'
import type { AttentionSignal } from '../web/src/cockpit/types.js'

const signal: AttentionSignal = {
  id: 'lost-fixture', category: 'transport_dead', severity: 'high',
  workspaceId: 'fixture-workspace', workspaceTitle: 'Fixture workspace',
  subject: { kind: 'agent', id: 'fixture-agent', label: 'Fixture agent' },
  reason: 'Connection lost', detectedAt: '2026-10-23T12:00:00Z', requiresOperator: false, leadActionable: true
}

async function mount(options: { held?: boolean; post?: 'refuse' | 'fail'; becomesLive?: boolean; newAssignment?: boolean } = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const saved = Object.getOwnPropertyDescriptors(globalThis)
  const requests: { url: string; method: string; body?: string }[] = []
  let rosterReads = 0
  let graphReads = 0
  let refreshes = 0
  let retired = false
  const history = ['original session', 'original task history']
  const held = { id: 'held-task', title: 'Protected held work', status: 'blocked', assignedAgentId: 'fixture-agent', metadata: { executionReady: false, blockedReason: 'operator hold' } }
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method || 'GET'
    requests.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    assert.equal(new URL(url, 'http://localhost').searchParams.get('namespace'), 'fixture-group')
    if (url.startsWith('/api/workspaces/agents?')) {
      rosterReads++
      return reply({ ok: true, namespace: 'fixture-group', agents: [{
        id: 'fixture-agent', workspaceId: 'fixture-workspace', displayName: 'Fixture agent',
        status: options.becomesLive && rosterReads > 1 ? 'active' : 'transport_dead',
        isLive: options.becomesLive && rosterReads > 1
      }] })
    }
    if (url.startsWith('/api/tasks/graph?')) {
      graphReads++
      return reply({
        ok: true, namespace: 'fixture-group', listId: 'fixture-group::workspace-fixture-workspace',
        graph: { tasks: options.held || (options.newAssignment && graphReads > 1) ? [held] : [] }
      })
    }
    assert.ok(url.startsWith('/api/workspaces/agents/unregister?'), `Unexpected request: ${url}`)
    assert.equal(method, 'POST')
    assert.deepEqual(JSON.parse(String(init?.body)), { agentId: 'fixture-agent', reason: 'operator', inactiveOnly: true })
    if (options.post === 'refuse') return reply({ ok: false, error: 'Agent is no longer inactive. Refresh before closing it.' }, 409)
    if (options.post === 'fail') throw new Error('Simulated request failure')
    retired = true
    return reply({ ok: true, agentId: 'fixture-agent' })
  }
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, React, fetch: fakeFetch, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => root.render(React.createElement(RuntimeHealthStatus, {
    namespace: 'fixture-group', health: { service: { state: 'connected' }, agents: { state: 'attention', issues: [{ signal, kind: 'transport_dead' }] } },
    scopeLabel: 'Fixture workspace', nowMs: Date.parse('2026-10-23T12:01:00Z'), checking: false,
    onRecheck: () => { refreshes++ }, onInspectAgent: () => {}, taskTitle: () => undefined
  })))
  const button = (name: string) => [...dom.window.document.querySelectorAll('button')].find(node => node.textContent === name)!
  const click = async (name: string) => {
    const target = button(name)
    assert.ok(target, `Missing button ${name}`)
    await act(async () => target.click())
  }
  await act(async () => [...dom.window.document.querySelectorAll('button')].find(node => node.textContent?.startsWith('Agents:'))!.click())
  return {
    button, click, requests, history, held,
    text: () => dom.window.document.body.textContent || '',
    refreshes: () => refreshes, retired: () => retired,
    close: async () => {
      await act(async () => root.unmount())
      dom.window.close()
      for (const key of ['window', 'document', 'React', 'fetch', 'IS_REACT_ACT_ENVIRONMENT']) {
        if (saved[key]) Object.defineProperty(globalThis, key, saved[key])
        else Reflect.deleteProperty(globalThis, key)
      }
    }
  }
}

test('disconnected agent exposes explicit retirement with current identity and no outstanding work', async () => {
  const view = await mount()
  try {
    assert.match(view.text(), /Recheck now refreshes runtime and agent health.*does not recover or retire agents/)
    await view.click('Retire agent')
    assert.match(view.text(), /fixture-agent.*Fixture workspace/)
    assert.match(view.text(), /Outstanding assignments: 0/)
    assert.equal(view.button('Confirm retirement').disabled, false)
    assert.equal(view.requests.some(request => request.method === 'POST'), false)
  } finally { await view.close() }
})

test('held outstanding assignment is visible and requires reconciliation without a write', async () => {
  const view = await mount({ held: true })
  try {
    await view.click('Retire agent')
    assert.match(view.text(), /Protected held work · blocked · held-task/)
    assert.match(view.text(), /reconcile these assignments first, including held or blocked work/)
    assert.equal(view.button('Confirm retirement').disabled, true)
    await view.click('Confirm retirement')
    assert.equal(view.requests.some(request => request.method === 'POST'), false)
    assert.deepEqual(view.held.metadata, { executionReady: false, blockedReason: 'operator hold' })
  } finally { await view.close() }
})

test('cancel preserves record and history without a retirement request', async () => {
  const view = await mount()
  try {
    await view.click('Retire agent')
    await view.click('Cancel')
    assert.equal(view.retired(), false)
    assert.equal(view.requests.some(request => request.method === 'POST'), false)
    assert.deepEqual(view.history, ['original session', 'original task history'])
  } finally { await view.close() }
})

test('a record becoming live on confirmation refresh refuses the write', async () => {
  const view = await mount({ becomesLive: true })
  try {
    await view.click('Retire agent')
    await view.click('Confirm retirement')
    assert.match(view.text(), /no longer inactive/)
    assert.equal(view.requests.some(request => request.method === 'POST'), false)
    assert.equal(view.refreshes(), 1)
  } finally { await view.close() }
})

test('new assignment appearing at confirmation requires reconciliation without retirement', async () => {
  const view = await mount({ newAssignment: true })
  try {
    await view.click('Retire agent')
    assert.equal(view.button('Confirm retirement').disabled, false)
    await view.click('Confirm retirement')
    assert.match(view.text(), /Protected held work · blocked · held-task/)
    assert.match(view.text(), /reconcile these assignments first/)
    assert.equal(view.button('Confirm retirement').disabled, true)
    assert.equal(view.requests.some(request => request.method === 'POST'), false)
  } finally { await view.close() }
})

test('authoritative inactive-only race refusal refreshes health without claiming success', async () => {
  const view = await mount({ post: 'refuse' })
  try {
    await view.click('Retire agent')
    await view.click('Confirm retirement')
    assert.match(view.text(), /no longer inactive/)
    assert.equal(view.retired(), false)
    assert.equal(view.refreshes(), 1)
    assert.equal(view.button('Confirm retirement').disabled, true)
  } finally { await view.close() }
})

test('request failure preserves the record and requires a new assignment read', async () => {
  const view = await mount({ post: 'fail' })
  try {
    await view.click('Retire agent')
    await view.click('Confirm retirement')
    assert.match(view.text(), /Simulated request failure/)
    assert.equal(view.retired(), false)
    assert.equal(view.button('Confirm retirement').disabled, true)
    assert.equal(view.refreshes(), 1)
  } finally { await view.close() }
})

test('successful explicit retirement uses guarded endpoint, preserves fixture history and refreshes', async () => {
  const view = await mount()
  try {
    await view.click('Retire agent')
    await view.click('Confirm retirement')
    assert.equal(view.retired(), true)
    assert.match(view.text(), /Agent retired; history retained/)
    assert.equal(view.requests.filter(request => request.method === 'POST').length, 1)
    assert.equal(view.refreshes(), 1)
    assert.deepEqual(view.history, ['original session', 'original task history'])
  } finally { await view.close() }
})
