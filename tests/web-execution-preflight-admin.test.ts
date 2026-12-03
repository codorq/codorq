import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { App } from '../web/src/App.js'

test('execution preflight lives under Settings System while legacy execution links open scoped plans', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/app?workspaceId=workspace-a#executions'
  })
  const globals = ['React', 'window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLSelectElement', 'Event', 'MouseEvent', 'PopStateEvent', 'EventSource', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const requests: string[] = []
  const unexpectedRequests: string[] = []
  const workspace = {
    id: 'workspace-a', title: 'Workspace A', namespace: 'work', paths: ['/tmp/workspace-a'],
    status: 'active', leadState: 'missing', createdAt: '2026-01-01', updatedAt: '2026-01-01'
  }
  const response = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
  const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requests.push(url)
    if (url === '/api/config') {
      return response({ ok: true, namespace: 'work', defaultNamespace: 'work', namespaces: ['work'], humanName: 'Operator', channel: {} })
    }
    if (url.startsWith('/api/workspaces?')) return response({ workspaces: [workspace] })
    if (url.startsWith('/api/executions/preflight?')) {
      return response({
        results: [{
          family: 'codex', overall: 'pass', binaryPath: '/usr/bin/codex', checkedAt: '2026-10-10T05:30:00.000Z',
          checks: [{ key: 'binary', label: 'Binary', status: 'pass', detail: 'Codex binary is available.' }]
        }],
        refreshing: false,
        stale: false
      })
    }
    if (url.startsWith('/api/executions/plans?')) return response({ plans: [] })
    if (url === '/api/admin/workspaces') return response({ workspaces: [] })
    if (url === '/api/admin/workspaces/context-policy/bulk?namespace=work' && (init?.method ?? 'GET') === 'GET') {
      return response({
        namespace: 'work', revision: 'a'.repeat(64), count: 0, inactiveCount: 0,
        uniformMode: null, mixed: false, targets: []
      })
    }
    if (url === '/api/admin/skills') return response({ skills: [] })
    if (url === '/api/admin/config') return response({ config: { agentNamePool: {} } })
    if (url === '/api/admin/agent-capabilities') return response({ capabilities: [] })
    if (url.startsWith('/api/workspace-groups')) return response({ groups: [] })
    if (url === '/api/operator/holds') return response({ holds: [] })
    unexpectedRequests.push(url)
    throw new Error(`Unexpected request: ${url}`)
  }
  class EventSourceStub {
    onopen?: () => void
    onerror?: () => void
    onmessage?: (event: { data: string }) => void
    addEventListener() {}
    removeEventListener() {}
    close() {}
  }
  Object.defineProperties(globalThis, {
    React: { configurable: true, writable: true, value: React },
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    localStorage: { configurable: true, writable: true, value: dom.window.localStorage },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    HTMLSelectElement: { configurable: true, writable: true, value: dom.window.HTMLSelectElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    PopStateEvent: { configurable: true, writable: true, value: dom.window.PopStateEvent },
    EventSource: { configurable: true, writable: true, value: EventSourceStub },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    fetch: { configurable: true, writable: true, value: fetchMock }
  })

  const container = dom.window.document.getElementById('root')!
  let root = createRoot(container)
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await Promise.resolve()
    })
  }
  try {
    await act(async () => root.render(React.createElement(App)))
    await flush()
    assert.equal(dom.window.location.hash, '#plans', 'legacy #executions is normalized to Plans')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.ok(container.textContent?.includes('Create Execution Plan'))
    assert.ok(!container.textContent?.includes('Execution Environment'))
    assert.ok(requests.some((url) => url.startsWith('/api/executions/preflight?')),
      'plan start validation still loads preflight state')

    const navigateLink = async (link: HTMLAnchorElement) => {
      await act(async () => {
        link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        await Promise.resolve()
      })
      await flush()
    }
    const settings = Array.from(container.querySelectorAll<HTMLAnchorElement>('.app-nav-link'))
      .find(anchor => anchor.getAttribute('href')?.endsWith('#admin'))
    assert.ok(settings, 'the primary navigation exposes Settings')
    assert.ok(settings.href.includes('workspaceId=workspace-a'), 'Settings retains workspace scope')
    await navigateLink(settings)
    assert.equal(dom.window.location.hash, '#admin')
    const system = Array.from(container.querySelectorAll<HTMLAnchorElement>('.admin-category-nav a'))
      .find(anchor => anchor.textContent === 'System')
    assert.ok(system, 'Settings exposes the System category')
    await navigateLink(system)
    assert.equal(dom.window.location.hash, '#admin/system/runtime')
    const environment = Array.from(container.querySelectorAll<HTMLAnchorElement>('.admin-section-nav a'))
      .find(anchor => anchor.textContent === 'Environment')
    assert.ok(environment, 'System exposes Environment')
    await navigateLink(environment)
    assert.equal(dom.window.location.hash, '#admin/system/execution-environment')
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.match(container.querySelector('main')?.textContent || '', /Execution Environment/)
    assert.match(container.textContent || '', /Codex binary is available/)
    assert.ok(!container.textContent?.includes('Create Execution Plan'))

    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () => root.render(React.createElement(App)))
    await flush()
    assert.match(container.querySelector('main')?.textContent || '', /Execution Environment/,
      'reloading the nested Settings URL restores the preflight page')

    await act(async () => {
      dom.window.history.back()
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    await flush()
    assert.equal(dom.window.location.hash, '#admin/system/runtime', 'Back restores the System Runtime page')
    assert.ok(container.querySelector('.admin-section-nav'))
    await act(async () => { dom.window.history.go(-2); await new Promise(resolve => setTimeout(resolve, 10)) })
    await flush()
    assert.equal(dom.window.location.hash, '#plans', 'Back through Settings restores the Work plans page')
    assert.ok(container.textContent?.includes('Create Execution Plan'))
    assert.equal(new URL(dom.window.location.href).searchParams.get('workspaceId'), 'workspace-a')
    assert.deepEqual(unexpectedRequests, [], 'every frontend request has an explicit transport stub')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
