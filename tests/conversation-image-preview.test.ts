process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { ConversationMessageBody } from '../web/src/conversation/ConversationMessageBody.js'
import { CLIPBOARD_IMAGE_LABEL } from '../web/src/conversation/attachmentText.js'
;(globalThis as typeof globalThis & { React: typeof React }).React = React

async function fixture() {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div><button id="background">Background</button></body>', { url: 'http://localhost/app' })
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.entries(globals).forEach(([key, value]) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value }))
  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  const available = { ordinal: 0, status: 'available' as const, url: '/api/conversation/attachments/opaque?workspaceId=owned&messageId=1' }
  const render = (content = 'before <image name="attachment"/> after') => act(async () => root.render(React.createElement(ConversationMessageBody, { content, attachments: [available] })))
  const cleanup = async () => {
    await act(async () => root.unmount())
    Object.keys(globals).forEach(key => { if (previous[key]) Object.defineProperty(globalThis, key, previous[key]!); else delete (globalThis as Record<string, unknown>)[key] })
    dom.window.close()
  }
  return { dom, container, root, render, cleanup }
}

test('thumbnail dialog supports keyboard focus, Escape, Tab containment and focus return', async () => {
  const s = await fixture()
  try {
    await s.render()
    const trigger = s.container.querySelector('button')!
    assert.equal(trigger.getAttribute('aria-label'), 'Preview image 1')
    assert.deepEqual([...s.container.querySelectorAll('p')].map(p => p.textContent), ['before', 'after'])
    trigger.focus()
    await act(async () => trigger.click())
    const dialog = s.dom.window.document.querySelector('[role="dialog"]')!
    const close = dialog.querySelector('button')!
    assert.equal(s.dom.window.document.activeElement, close)
    assert.equal(s.container.inert, true)
    assert.equal(s.dom.window.document.body.style.overflow, 'hidden')
    const tab = new s.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => close.dispatchEvent(tab))
    assert.equal(tab.defaultPrevented, true)
    assert.equal(s.dom.window.document.activeElement, close)
    await act(async () => close.dispatchEvent(new s.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    assert.equal(s.dom.window.document.querySelector('[role="dialog"]'), null)
    assert.equal(s.dom.window.document.activeElement, trigger)
    assert.equal(s.container.inert, undefined, 'restores prior DOM inert state')
    assert.equal(s.dom.window.document.body.style.overflow, '')
  } finally { await s.cleanup() }
})

test('close, backdrop and unmount release the preview and restore background interaction', async () => {
  const s = await fixture()
  try {
    await s.render()
    for (const selector of ['[role="dialog"] button', '.conversation-image-backdrop']) {
      await act(async () => s.container.querySelector('button')!.click())
      await act(async () => (s.dom.window.document.querySelector(selector) as HTMLElement).click())
      assert.equal(s.dom.window.document.querySelector('[role="dialog"]'), null)
      assert.equal(s.dom.window.document.body.style.overflow, '')
    }
    await act(async () => s.container.querySelector('button')!.click())
    await act(async () => s.root.render(null))
    assert.equal(s.dom.window.document.querySelector('[role="dialog"]'), null)
    assert.equal(s.container.inert, undefined)
    assert.equal(s.dom.window.document.body.style.overflow, '')
  } finally { await s.cleanup() }
})

test('image load failure and missing descriptors show concise unavailable entries in source order', async () => {
  const s = await fixture()
  try {
    await s.render('first <image name="one"/> middle <image name="two"/> last')
    assert.equal(s.container.querySelectorAll('button').length, 1)
    assert.ok(s.container.textContent?.includes(CLIPBOARD_IMAGE_LABEL))
    await act(async () => s.container.querySelector('img')!.dispatchEvent(new s.dom.window.Event('error')))
    assert.equal(s.container.querySelectorAll('img').length, 0)
    assert.equal(s.container.querySelectorAll('.conversation-image-unavailable').length, 2)
    const text = s.container.textContent!
    assert.ok(text.indexOf('first') < text.indexOf(CLIPBOARD_IMAGE_LABEL))
    assert.ok(text.indexOf('middle') < text.lastIndexOf(CLIPBOARD_IMAGE_LABEL))
    assert.ok(text.lastIndexOf(CLIPBOARD_IMAGE_LABEL) < text.indexOf('last'))
  } finally { await s.cleanup() }
})
