process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { OperatorHoldControls } from '../web/src/shared/OperatorHoldControls.js'
import { clearAllResources } from '../web/src/lib/resource-cache.js'
import type { OperatorHoldRecord } from '../src/core/operator-holds.js'

async function mount(props: React.ComponentProps<typeof OperatorHoldControls> = { namespace: 'work' }, forward?: string) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch, React: (globalThis as any).React, act: (globalThis as any).IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, React, IS_REACT_ACT_ENVIRONMENT: true })
  clearAllResources()
  const now = new Date().toISOString()
  let records: Array<OperatorHoldRecord & { inFlight: number }> = [
    { id: 'runtime', scope: 'runtime', scopeId: null, families: null, state: 'draining', reason: 'maintenance', actor: 'operator', createdAt: now, updatedAt: now, inFlight: 2 },
    { id: 'group', scope: 'group', scopeId: 'team', families: ['claude'], state: 'paused', reason: 'budget', actor: 'operator', createdAt: now, updatedAt: now, inFlight: 0 },
    { id: 'workspace', scope: 'workspace', scopeId: 'a', families: ['codex'], state: 'paused', actor: 'operator', createdAt: now, updatedAt: now, inFlight: 0 },
    { id: 'foreign', scope: 'workspace', scopeId: 'b', families: null, state: 'paused', actor: 'operator', createdAt: now, updatedAt: now, inFlight: 0 }
  ]
  const writes: Array<{ url: string; init: RequestInit }> = []
  let failure = false
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith('/api/operator/holds')) {
      if (init?.method === 'POST') writes.push({ url, init })
      if (forward) return saved.fetch(forward + url, init)
      if (failure) return new Response(JSON.stringify({ error: 'fixture unavailable' }), { status: 503 })
      if (init?.method === 'POST') {
        if (url.endsWith('/end')) records = records.filter(entry => !url.includes(entry.id))
        return new Response(JSON.stringify({ ok: true }))
      }
      return new Response(JSON.stringify({ holds: records }))
    }
    if (url === '/api/workspace-groups') return new Response(JSON.stringify({ groups: [{ id: 'team', title: 'Team', memberWorkspaceIds: ['a'] }] }))
    if (url.startsWith('/api/workspaces?')) return new Response(JSON.stringify({ workspaces: [{ id: 'a', title: 'Alpha', status: 'active' }, { id: 'b', title: 'Beta', status: 'active' }] }))
    throw new Error(url)
  }
  const root = createRoot(dom.window.document.getElementById('root')!)
  const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)) }) }
  await act(async () => root.render(React.createElement(OperatorHoldControls, props)))
  await flush()
  const doc = dom.window.document
  const button = (name: string) => [...doc.querySelectorAll<HTMLButtonElement>('button')].find(entry => entry.textContent === name)!
  const click = async (entry: HTMLElement) => { await act(async () => entry.click()); await flush() }
  return { dom, doc, writes, button, click, flush, fail: () => { failure = true }, cleanup: async () => {
    await act(async () => root.unmount()); clearAllResources(); dom.window.close()
    Object.assign(globalThis, { window: saved.window, document: saved.document, fetch: saved.fetch, React: saved.React, IS_REACT_ACT_ENVIRONMENT: saved.act })
  } }
}

test('workspace controls show inherited causes and resume only their own hold through operator authority', async () => {
  const ui = await mount({ namespace: 'work', workspaceId: 'a' })
  try {
    assert.match(ui.doc.body.textContent || '', /Runtime.*draining.*maintenance.*2 in flight/s)
    assert.match(ui.doc.body.textContent || '', /Group: Team.*claude.*inherited/s)
    assert.doesNotMatch(ui.doc.body.textContent || '', /Workspace: Beta/)
    assert.equal(ui.doc.querySelectorAll('.operator-hold-row button').length, 1)
    await ui.click(ui.button('Resume Workspace: Alpha'))
    assert.equal(ui.writes[0].url, '/api/operator/holds/workspace/end')
    assert.equal((ui.writes[0].init.headers as Record<string, string>)['x-operator-authority'], 'true')
    assert.match(ui.doc.body.textContent || '', /Runtime.*Group: Team/s)
  } finally { await ui.cleanup() }
})

test('pause requires explicit scoped confirmation and family payload; refresh failure disables mutation', async () => {
  const ui = await mount({ namespace: 'work', groupId: 'team' })
  try {
    await ui.click(ui.doc.querySelector<HTMLInputElement>('input[type="checkbox"]')!)
    await ui.click(ui.button('Pause new work…'))
    assert.equal(ui.writes.length, 0)
    assert.match(ui.doc.querySelector('[aria-label="Confirm operator hold"]')!.textContent || '', /Group: Team.*codex/s)
    await ui.click(ui.button('Confirm pause'))
    const body = JSON.parse(String(ui.writes[0].init.body))
    assert.equal(body.scope, 'group'); assert.equal(body.groupId, 'team'); assert.deepEqual(body.families, ['codex'])
    assert.equal(body.workspaceId, undefined); assert.equal(body.actor, 'operator-ui')
    ui.fail(); await ui.click(ui.button('Refresh holds'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
    assert.match(ui.doc.querySelector('[role="alert"]')!.textContent || '', /unavailable/)
    assert.equal(ui.button('Pause new work…').disabled, true)
    assert.match(ui.doc.body.textContent || '', /maintenance/)
  } finally { await ui.cleanup() }
})

test('Admin workspace target is required and its pause body never carries a Group target', async () => {
  const ui = await mount({ namespace: 'work', admin: true })
  try {
    const scope = ui.doc.querySelector<HTMLSelectElement>('[aria-label="Hold scope"]')!
    await act(async () => { scope.value = 'workspace'; scope.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true })) })
    assert.equal(ui.button('Pause new work…').disabled, true)
    const target = ui.doc.querySelector<HTMLSelectElement>('[aria-label="Hold workspace"]')!
    await act(async () => { target.value = 'a'; target.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true })) })
    await ui.click(ui.button('Pause new work…'))
    await ui.click(ui.button('Confirm pause'))
    const body = JSON.parse(String(ui.writes[0].init.body))
    assert.equal(body.scope, 'workspace')
    assert.equal(body.workspaceId, 'a')
    assert.equal(body.groupId, undefined)
    assert.deepEqual(body.families, [])
  } finally { await ui.cleanup() }
})

test('Info dialog focuses, traps Tab, closes with Escape and restores opener', async () => {
  const ui = await mount()
  try {
    const opener = ui.doc.querySelector<HTMLButtonElement>('[aria-label="About operator holds"]')!
    await ui.click(opener)
    const dialog = ui.doc.querySelector<HTMLElement>('[role="dialog"]')!
    assert.equal(ui.doc.activeElement, dialog)
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    await act(async () => dialog.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })))
    assert.equal(ui.doc.activeElement?.textContent, 'Close')
    await act(async () => dialog.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    assert.equal(ui.doc.querySelector('[role="dialog"]'), null)
    assert.equal(ui.doc.activeElement, opener)
  } finally { await ui.cleanup() }
})

test('real private HTTP hold API accepts UI authority and ends exactly the created runtime hold', async () => {
  const { createTestMemoryDb } = await import('./support/memory-db.js')
  const { startWebServer } = await import('../src/web/server.js')
  const db = await createTestMemoryDb()
  const server = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  const ui = await mount({ namespace: 'work' }, `http://${server.host}:${server.port}`)
  try {
    await ui.click(ui.button('Pause new work…')); await ui.click(ui.button('Confirm pause'))
    assert.equal(ui.writes.length, 1)
    assert.match(ui.doc.body.textContent || '', /Hold created/)
    await ui.click(ui.button('Resume Runtime'))
    assert.equal(ui.writes.length, 2)
    assert.match(ui.writes[1].url, /\/end$/)
    assert.match(ui.doc.body.textContent || '', /No active operator holds/)
  } finally { await ui.cleanup(); await server.close(); await db.close() }
})
