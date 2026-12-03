import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { ReleasePage } from '../web/src/tasks/ReleasePage.js'
import type { ReleaseExecutionMode } from '../web/src/tasks/releaseHelpers.js'

// Task 48fb62b3: changing a release's execution mode asks through the in-app dialog, not the
// blocking browser confirm(), and only a confirmed change reaches the caller.

async function mountRail(onUpdateExecutionMode: (releaseId: string, mode: ReleaseExecutionMode) => void) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const saved = {
    React: (globalThis as { React?: unknown }).React,
    window: globalThis.window,
    document: globalThis.document,
    actEnvironment: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  }
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  dom.window.confirm = () => { throw new Error('the blocking browser confirm() must not be called') }
  let root!: Root
  await act(async () => {
    root = createRoot(dom.window.document.getElementById('root')!)
    root.render(React.createElement(ReleasePage, {
      release: { id: 'r1', name: '0.4.0', rank: 1, state: 'active', revision: 1, executionMode: 'open' },
      releasesHref: '#tasks',
      onOpenReleases: () => {},
      releases: [{ id: 'r1', name: '0.4.0', rank: 1, state: 'active', revision: 1, executionMode: 'open' }],
      tasks: [],
      onUpdateExecutionMode
    }))
  })
  const doc = dom.window.document
  return {
    doc,
    chooseMode: async (mode: ReleaseExecutionMode) => act(async () => {
      const select = doc.querySelector<HTMLSelectElement>('select')!
      select.value = mode
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    }),
    click: async (element: Element) => act(async () => (element as HTMLElement).click()),
    restore: async () => {
      await act(async () => root.unmount())
      Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: saved.React })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: saved.window })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: saved.document })
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = saved.actEnvironment
    }
  }
}

const dialogButton = (doc: Document, label: string) =>
  [...doc.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((button) => button.textContent === label)!

test('an execution-mode change is applied only after the in-app dialog is confirmed', async () => {
  const changes: Array<[string, ReleaseExecutionMode]> = []
  const rail = await mountRail((releaseId, mode) => changes.push([releaseId, mode]))
  try {
    await rail.chooseMode('planning_only')
    const dialog = rail.doc.querySelector('[role="alertdialog"]')
    assert.ok(dialog, 'the in-app confirmation dialog opens')
    assert.match(dialog!.textContent || '', /Halt queued work for 0\.4\.0\? \(planning-only\)/)
    assert.deepEqual(changes, [], 'nothing changes before the operator answers')
    await rail.click(dialogButton(rail.doc, 'Change mode'))
    assert.deepEqual(changes, [['r1', 'planning_only']])
    assert.equal(rail.doc.querySelector('[role="alertdialog"]'), null)
  } finally {
    await rail.restore()
  }
})

test('cancelling the dialog leaves the execution mode unchanged', async () => {
  const changes: Array<[string, ReleaseExecutionMode]> = []
  const rail = await mountRail((releaseId, mode) => changes.push([releaseId, mode]))
  try {
    await rail.chooseMode('selective')
    assert.match(rail.doc.querySelector('[role="alertdialog"]')?.textContent || '', /Set 0\.4\.0 to selective execution\?/)
    await rail.click(dialogButton(rail.doc, 'Cancel'))
    assert.deepEqual(changes, [])
    assert.equal(rail.doc.querySelector('[role="alertdialog"]'), null)
    assert.equal(rail.doc.querySelector<HTMLSelectElement>('select')!.value, 'open', 'the select still shows the stored mode')
  } finally {
    await rail.restore()
  }
})
