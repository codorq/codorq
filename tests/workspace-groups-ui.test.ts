import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

;(globalThis as unknown as { React: typeof React }).React = React
import { WorkspaceGroupsPanel, type WorkspaceGroup } from '../web/src/admin/WorkspaceGroupsPanel.js'
import { ADMIN_SUBPAGE_ROUTES, navigationGroups, resolveHashLocation } from '../web/src/shared/navigation.js'

// Task e84fe2c6: Admin › Groups manages operator workspace groups through the operator-only API.

type Call = { url: string; method: string; operator: string | null; body: Record<string, unknown> }

async function mount(initialGroups: WorkspaceGroup[], options: { failPath?: string; failMessage?: string } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  // React's text-input polyfill (used because react-dom loads before this DOM exists) watches the
  // focused field through the IE-only attachEvent/detachEvent; without them only the first field
  // ever gets watched, so give jsdom no-op versions.
  const proto = dom.window.HTMLElement.prototype as unknown as Record<string, unknown>
  proto.attachEvent = () => undefined
  proto.detachEvent = () => undefined
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  let groups = initialGroups.map((group) => ({ ...group }))
  const calls: Call[] = []
  const respond = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
    fetch: {
      configurable: true,
      writable: true,
      value: (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith('/api/workspace-groups?')) return respond(200, { ok: true, groups })
        if (url === '/api/admin/workspaces') {
          return respond(200, { ok: true, workspaces: [
            { id: 'ws-a', title: 'Alpha', status: 'active' },
            { id: 'ws-b', title: 'Beta', status: 'active' },
            { id: 'ws-old', title: 'Old', status: 'archived' }
          ] })
        }
        const headers = new Headers(init?.headers)
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
        calls.push({ url, method: init?.method || 'GET', operator: headers.get('x-codorq-operator'), body })
        if (options.failPath && url === options.failPath) return respond(400, { ok: false, error: options.failMessage })
        if (url === '/api/workspace-groups') {
          groups = [...groups, { id: 'g-new', title: String(body.title), memberWorkspaceIds: [] }]
          return respond(201, { ok: true })
        }
        const match = url.match(/^\/api\/workspace-groups\/([^/]+)\/(.+)$/)
        if (match) {
          groups = groups.map((group) => {
            if (group.id !== decodeURIComponent(match[1])) return group
            if (match[2] === 'rename') return { ...group, title: String(body.title) }
            if (match[2] === 'archive') return { ...group, archivedAt: '2026-10-10T00:00:00Z' }
            if (match[2] === 'restore') return { ...group, archivedAt: undefined }
            if (match[2] === 'members/add') return { ...group, memberWorkspaceIds: [...group.memberWorkspaceIds, String(body.workspaceId)] }
            if (match[2] === 'members/remove') return { ...group, memberWorkspaceIds: group.memberWorkspaceIds.filter((id) => id !== body.workspaceId) }
            return group
          })
          return respond(200, { ok: true })
        }
        return respond(404, { ok: false, error: 'unexpected' })
      }
    }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(React.createElement(WorkspaceGroupsPanel)) })
  const doc = dom.window.document
  // A save reloads groups and workspaces before the form is enabled again; let that whole chain finish.
  const settle = async () => {
    for (let i = 0; i < 10; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  }
  await settle()
  const setValue = async (element: HTMLInputElement | HTMLSelectElement, value: string) => {
    const isSelect = element.tagName === 'SELECT'
    const proto = isSelect ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype
    await act(async () => {
      if (isSelect) {
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value)
        element.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
        return
      }
      // react-dom loads before this DOM exists, so it tracks text fields with its focus + key
      // polyfill instead of the input event (same as tests/cockpit-progress.test.ts).
      element.dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }))
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value)
      element.dispatchEvent(new dom.window.KeyboardEvent('keyup', { bubbles: true }))
      element.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }))
    })
  }
  const submit = async (form: Element) => {
    await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })) })
    await settle()
  }
  const click = async (element: Element) => {
    await act(async () => { (element as HTMLElement).click() })
    await settle()
  }
  const restore = async () => {
    await act(async () => root.unmount())
    for (const key of keys) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
  }
  return { doc, calls, setValue, submit, click, restore }
}

test('an empty install says there are no groups and offers creation', async () => {
  const ui = await mount([])
  try {
    assert.match(ui.doc.body.textContent || '', /No groups yet/)
    assert.ok(ui.doc.querySelector('label[for="workspace-group-new-title"]'))
  } finally { await ui.restore() }
})

test('create, rename, add and remove members, archive and restore go to the operator-only API', async () => {
  const ui = await mount([{ id: 'g1', title: 'Release crew', memberWorkspaceIds: ['ws-a'] }])
  try {
    const text = () => ui.doc.body.textContent || ''
    assert.match(text(), /Release crew/)
    assert.match(text(), /1 workspace/)
    assert.match(text(), /Alpha/, 'members are shown by workspace title')

    await ui.setValue(ui.doc.querySelector<HTMLInputElement>('#workspace-group-new-title')!, 'Night shift')
    await ui.submit(ui.doc.querySelector('.workspace-group-create')!)
    assert.match(text(), /Night shift/)

    await ui.setValue(ui.doc.querySelector<HTMLInputElement>('#group-g1-rename')!, 'Release team')
    await ui.submit(ui.doc.querySelector('[data-group-id="g1"] .workspace-group-rename')!)
    assert.match(text(), /Release team/)

    const add = ui.doc.querySelector<HTMLSelectElement>('#group-g1-add')!
    assert.deepEqual([...add.options].map((option) => option.value), ['', 'ws-b'], 'only active non-members can be added')
    await ui.setValue(add, 'ws-b')
    await ui.submit(ui.doc.querySelector('[data-group-id="g1"] .workspace-group-add')!)
    assert.match(text(), /2 workspaces/)

    await ui.click(ui.doc.querySelector('[aria-label="Remove Alpha from Release team"]')!)
    assert.match(text(), /1 workspace/)

    const archive = [...ui.doc.querySelectorAll('[data-group-id="g1"] button')].find((button) => button.textContent === 'Archive')!
    await ui.click(archive)
    assert.match(text(), /Archived groups \(1\)/)
    const restoreButton = [...ui.doc.querySelectorAll('[data-group-id="g1"] button')].find((button) => button.textContent === 'Restore')!
    await ui.click(restoreButton)
    assert.doesNotMatch(text(), /Archived groups/)

    assert.deepEqual(ui.calls.map((call) => `${call.method} ${call.url}`), [
      'POST /api/workspace-groups',
      'POST /api/workspace-groups/g1/rename',
      'POST /api/workspace-groups/g1/members/add',
      'POST /api/workspace-groups/g1/members/remove',
      'POST /api/workspace-groups/g1/archive',
      'POST /api/workspace-groups/g1/restore'
    ])
    assert.ok(ui.calls.every((call) => call.operator === 'true'), 'every change carries the operator header')
    assert.deepEqual(ui.calls[0].body, { title: 'Night shift' })
    assert.deepEqual(ui.calls[2].body, { workspaceId: 'ws-b' })
  } finally { await ui.restore() }
})

test('an archive refused because a group hold is active shows the server reason and keeps the group', async () => {
  const refusal = 'Group g1 has an active hold (hold 1234abcd); end the hold before archiving the group.'
  const ui = await mount([{ id: 'g1', title: 'Held group', memberWorkspaceIds: [] }], { failPath: '/api/workspace-groups/g1/archive', failMessage: refusal })
  try {
    const archive = [...ui.doc.querySelectorAll('[data-group-id="g1"] button')].find((button) => button.textContent === 'Archive')!
    await ui.click(archive)
    assert.equal(ui.doc.querySelector('[role="alert"]')?.textContent, refusal)
    assert.doesNotMatch(ui.doc.body.textContent || '', /Archived groups/)
    assert.match(ui.doc.body.textContent || '', /No workspaces yet/)
  } finally { await ui.restore() }
})

test('#admin/groups is its own Admin page and the Overview item is not active there', () => {
  const location = resolveHashLocation('#admin/groups')
  assert.equal(location.tab, 'admin')
  assert.equal(location.route, 'workspaces/groups')
  assert.ok(ADMIN_SUBPAGE_ROUTES.has('groups'))
  const admin = navigationGroups('admin', 'groups', '').find((group) => group.id === 'admin')!
  assert.deepEqual(admin.items.map(({ label, active }) => ({ label, active })), [{ label: 'Settings', active: true }])
})
