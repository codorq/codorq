import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { AgentRoster } from '../web/src/agents/AgentRoster.js'
import { ToastProvider } from '../web/src/useToast.js'
import { SidePanel } from '../web/src/components.js'
import { LaunchWizard } from '../web/src/launch/LaunchWizard.js'
import type { NamespaceAgentEntry } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

// Task 56316d9f (UI audit C7): fixed overlays must not cover content. The version badge was a fixed
// box over every page's bottom-right controls; the conversation drawer was translucent and kept focus
// neither inside it nor on its trigger.

const styles = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
const app = readFileSync(new URL('../web/src/App.tsx', import.meta.url), 'utf8')

test('the version is shown in the Settings panel, not as a fixed badge over page content', () => {
  assert.doesNotMatch(styles, /\.version-badge/)
  assert.doesNotMatch(app, /version-badge/)
  const panel = app.slice(app.indexOf('id="topbar-settings-panel"'), app.indexOf('</header>'))
  assert.match(panel, /className="topbar-settings-version">Codorq v\{APP_VERSION\}</)
})

test('every theme draws dialogs, drawers and popovers on an opaque surface', () => {
  const values = [...styles.matchAll(/--modal-bg:\s*([^;]+);/g)].map((match) => match[1].trim())
  assert.equal(values.length, 3, 'dark, light and the third theme each define --modal-bg')
  for (const value of values) {
    assert.doesNotMatch(value, /rgba\(|\/\s*0?\.\d/, `${value} lets the page show through`)
  }
})

test('a modal side panel blocks the page behind and closes on an outside click; a non-modal one does not', async () => {
  assert.match(styles, /\.side-panel-backdrop\s*\{[^}]*pointer-events:\s*none/, 'the shared backdrop stays non-blocking for non-modal panels')
  assert.match(styles, /\.side-panel-backdrop-modal\s*\{[^}]*pointer-events:\s*auto[^}]*background:\s*var\(--modal-backdrop\)/)
  const dom = new JSDOM('<button id="opener">Open</button><div id="root"></div>', { url: 'http://localhost' })
  const keys = ['window', 'document', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true }
  })
  const doc = dom.window.document
  const root = createRoot(doc.getElementById('root')!)
  try {
    const opener = doc.getElementById('opener') as HTMLButtonElement
    opener.focus()
    let open = true
    const render = (manageFocus: boolean) => root.render(React.createElement(SidePanel, {
      open, manageFocus, title: 'Panel', onClose: () => { open = false; render(manageFocus) }, children: React.createElement('input')
    }))
    await act(async () => render(false))
    assert.ok(!doc.querySelector('.side-panel-backdrop')!.classList.contains('side-panel-backdrop-modal'), 'a non-modal panel keeps the page usable')
    await act(async () => { open = false; render(false) })

    open = true
    await act(async () => render(true))
    const backdrop = doc.querySelector<HTMLElement>('.side-panel-backdrop-modal')!
    assert.ok(backdrop, 'a modal panel blocks the page behind it')
    doc.querySelector<HTMLElement>('.side-panel input')!.click()
    await act(async () => {})
    assert.ok(doc.querySelector('[role="dialog"]'), 'a click inside the panel does not close it')
    await act(async () => backdrop.click())
    assert.ok(doc.querySelector('[role="dialog"]') === null, 'a click outside closes the modal panel')
    assert.ok(doc.activeElement === opener, 'and focus returns to the opener')
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})

test('the agent conversation drawer takes focus, keeps Tab inside, closes on Escape and returns focus', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  const keys = ['window', 'document', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT', 'fetch'] as const
  const previous = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
    fetch: { configurable: true, value: async () => ({ ok: true, json: async () => ({ messages: [] }) }) }
  })
  // JSDOM lays nothing out; the trap only cycles through controls that occupy space.
  dom.window.HTMLElement.prototype.getClientRects = function () { return [{}] as unknown as DOMRectList }
  const doc = dom.window.document
  const agent = {
    id: 'agent-a', workspaceId: 'ws-a', workspaceTitle: 'Workspace A', family: 'codex', displayName: 'cx-alpha',
    roles: ['dev'], isLead: false, status: 'active', registeredAt: '2026-10-10T00:00:00.000Z',
    updatedAt: '2026-10-10T00:00:00.000Z', lastHeartbeatAt: '2026-10-10T00:00:00.000Z', queueDepth: 0
  } as NamespaceAgentEntry
  const opener = doc.createElement('button')
  doc.body.append(opener)
  opener.focus()
  const root = createRoot(doc.getElementById('root')!)
  const press = (key: string, shiftKey = false) =>
    doc.activeElement!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
  try {
    await act(async () => root.render(React.createElement(ToastProvider, null,
      React.createElement(AgentRoster, { agents: [agent], onSelect: () => {}, openConversationForAgentId: 'agent-a' }))))
    const dialog = doc.querySelector<HTMLElement>('[role="dialog"]')!
    assert.equal(dialog.getAttribute('aria-label'), 'Conversation with cx-alpha')
    assert.ok(dialog.classList.contains('side-panel') && dialog.querySelector('.side-panel-head'), 'uses the shared drawer')
    assert.ok(dialog.contains(doc.activeElement), 'opening moves focus inside the drawer')
    assert.equal(doc.activeElement!.textContent, 'Close')

    press('Tab', true); await act(async () => {})
    const controls = dialog.querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]')
    assert.ok(doc.activeElement === controls[controls.length - 1], 'Shift+Tab from the first control wraps to the last')
    press('Tab'); await act(async () => {})
    assert.equal(doc.activeElement!.textContent, 'Close', 'Tab from the last control wraps to the first')

    // QA finding 39543573: a click on an exposed background control moved focus behind the open
    // drawer, and Tab then walked the page. Focus that lands outside now returns to the drawer.
    const background = doc.createElement('button')
    background.textContent = 'Stale'
    doc.body.append(background)
    background.focus(); await act(async () => {})
    assert.ok(dialog.contains(doc.activeElement), 'focus moved to the page behind returns to the drawer')
    press('Tab'); await act(async () => {})
    assert.ok(dialog.contains(doc.activeElement), 'Tab after an outside focus attempt stays inside the drawer')

    press('Escape'); await act(async () => {})
    assert.ok(doc.querySelector('[role="dialog"]') === null, 'Escape closes the drawer')
    assert.ok(doc.activeElement === opener, 'closing returns focus to where it was')
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})

// Finding ec962643 (live audit 6ce71fed): the Launch workspace drawer was marked aria-modal but left
// focus on its opener, let Tab walk the workspace list behind it, ignored Escape from that background
// focus and dropped focus on the body when it closed.
test('the Launch workspace drawer takes focus, keeps Tab inside, closes on Escape and returns focus', async () => {
  const dom = new JSDOM('<button id="opener">+ Launch workspace</button><div id="root"></div>', { url: 'http://localhost' })
  const keys = ['window', 'document', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true }
  })
  dom.window.HTMLElement.prototype.getClientRects = function () { return [{}] as unknown as DOMRectList }
  // react-dom loads before this DOM exists, so its text-input polyfill watches the focused field
  // through the IE-only attachEvent/detachEvent; without them only the first field is ever watched
  // (as tests/workspace-groups-ui.test.ts notes).
  const proto = dom.window.HTMLElement.prototype as unknown as Record<string, unknown>
  proto.attachEvent = () => undefined
  proto.detachEvent = () => undefined
  const doc = dom.window.document
  const opener = doc.getElementById('opener') as HTMLButtonElement
  opener.focus()
  const root = createRoot(doc.getElementById('root')!)
  let open = true
  let closes = 0
  const render = () => root.render(React.createElement(LaunchWizard, { open, onClose: () => { closes += 1; open = false; render() } }))
  const press = (key: string, shiftKey = false) =>
    doc.activeElement!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
  try {
    await act(async () => render())
    const dialog = doc.querySelector<HTMLElement>('[role="dialog"]')!
    assert.equal(dialog.getAttribute('aria-label'), 'Launch workspace')
    assert.ok(doc.querySelector('.side-panel-backdrop-modal'), 'the wizard blocks the page behind it')
    assert.ok(dialog.contains(doc.activeElement), 'opening moves focus inside the wizard')
    assert.equal(doc.activeElement!.textContent, 'Close')

    const controls = Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input, select, textarea, a[href], [tabindex="0"]'))
    press('Tab', true); await act(async () => {})
    assert.ok(doc.activeElement === controls[controls.length - 1], 'Shift+Tab from the first control wraps to the last')
    press('Tab'); await act(async () => {})
    assert.equal(doc.activeElement!.textContent, 'Close', 'Tab from the last control wraps to the first')

    opener.focus(); await act(async () => {})
    assert.ok(dialog.contains(doc.activeElement), 'focus moved to the page behind returns to the wizard')

    press('Escape'); await act(async () => {})
    assert.equal(closes, 1, 'Escape closes through the wizard close path')
    assert.ok(doc.querySelector('[role="dialog"]') === null, 'Escape closes the wizard')
    assert.ok(doc.activeElement === opener, 'closing returns focus to the opener')

    // Review finding 70fb1598: the modal backdrop closes on an outside click, which must not
    // silently discard a filled-in draft.
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
    // The same polyfill reads text fields on focusin + keyup instead of the `input` event.
    const typeInto = (input: HTMLInputElement, value: string) => {
      input.dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }))
      setValue.call(input, value)
      input.dispatchEvent(new dom.window.KeyboardEvent('keyup', { bubbles: true }))
    }
    const button = (label: string) => Array.from(doc.querySelectorAll<HTMLButtonElement>('.side-panel button')).find((b) => b.textContent === label)!
    open = true
    await act(async () => render())
    const [title, primaryPath] = Array.from(doc.querySelectorAll<HTMLInputElement>('.side-panel input'))
    await act(async () => typeInto(title, 'Draft workspace'))
    await act(async () => typeInto(primaryPath, '~/work/draft'))
    await act(async () => button('Next').click())
    assert.equal(doc.querySelector('.launch-wizard-step.is-active')!.textContent, '2Roster')
    await act(async () => doc.querySelector<HTMLElement>('.side-panel-backdrop-modal')!.click())
    assert.equal(closes, 2, 'an outside click closes through the wizard close path')
    assert.ok(doc.querySelector('[role="dialog"]') === null, 'an outside click closes the wizard')
    assert.ok(doc.activeElement === opener, 'and focus returns to the opener')

    open = true
    await act(async () => render())
    assert.equal(doc.querySelector('.launch-wizard-step.is-active')!.textContent, '2Roster', 'reopening resumes the unfinished step')
    await act(async () => button('Back').click())
    const [titleAgain, pathAgain] = Array.from(doc.querySelectorAll<HTMLInputElement>('.side-panel input'))
    assert.equal(titleAgain.value, 'Draft workspace', 'the drafted title survives the outside click')
    assert.equal(pathAgain.value, '~/work/draft', 'the drafted path survives the outside click')
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})
