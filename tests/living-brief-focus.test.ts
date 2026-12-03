import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { LivingBriefPanel } from '../web/src/workspaces/LivingBriefPanel.js'

/**
 * Finding fcc49d97: closing the Memory living-brief editor with Cancel put keyboard focus on BODY
 * because the Edit Brief trigger is unmounted while the editor is open. The panel must hand focus
 * back to its own trigger after React renders it again, for Cancel and for Escape, without saving.
 */

async function mount(element: React.ReactElement) {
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
  let root!: Root
  await act(async () => {
    root = createRoot(dom.window.document.getElementById('root')!)
    root.render(element)
  })
  const document = dom.window.document
  return {
    document,
    button: (scope: Element, label: string) =>
      Array.from(scope.querySelectorAll('button')).find((candidate) => candidate.textContent === label) as HTMLButtonElement,
    click: async (element: Element) => act(async () => (element as HTMLElement).click()),
    focus: async (element: Element) => act(async () => (element as HTMLElement).focus()),
    keydown: async (element: Element, key: string) => act(async () => {
      element.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    }),
    cleanup: async () => {
      await act(async () => root.unmount())
      dom.window.close()
      Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: saved.React })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: saved.window })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: saved.document })
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = saved.actEnvironment
    }
  }
}

/** The state WorkspacesTab keeps for one brief: editing flag, draft text, save callback. */
function BriefHost({ id, onSave }: { id: string; onSave: (draft: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  return React.createElement('div', { 'data-brief': id },
    React.createElement(LivingBriefPanel, {
      sourceTitle: 'Current milestone',
      brief: `brief ${id}`,
      editing,
      draft,
      onEdit: () => { setDraft(`draft ${id}`); setEditing(true) },
      onDraftChange: setDraft,
      onSave: () => { onSave(draft); setEditing(false) },
      onCancel: () => setEditing(false)
    }))
}

test('Cancel closes the living brief editor without saving and returns focus to Edit Brief', async () => {
  const saves: string[] = []
  const page = await mount(React.createElement(BriefHost, { id: 'a', onSave: (draft) => saves.push(draft) }))
  try {
    const trigger = page.button(page.document.body, 'Edit Brief')
    await page.focus(trigger)
    assert.equal(page.document.activeElement, trigger)
    await page.click(trigger)
    assert.ok(page.document.querySelector('textarea.textarea-tall'), 'editor opens')
    assert.equal(page.button(page.document.body, 'Edit Brief'), undefined, 'trigger is replaced while editing')

    await page.click(page.button(page.document.body, 'Cancel'))
    assert.equal(page.document.querySelector('textarea.textarea-tall'), null, 'editor closes')
    assert.deepEqual(saves, [], 'Cancel never saves')
    const restored = page.button(page.document.body, 'Edit Brief')
    assert.ok(restored, 'trigger is rendered again')
    assert.equal(page.document.activeElement, restored, 'focus returns to Edit Brief, not BODY')
  } finally { await page.cleanup() }
})

test('Escape from the textarea, Save or Cancel closes the editor without saving and returns focus to Edit Brief', async () => {
  const saves: string[] = []
  const page = await mount(React.createElement(BriefHost, { id: 'a', onSave: (draft) => saves.push(draft) }))
  try {
    // Finding 0a3aa0e1: Escape must work from every control of the editing region, not only the textarea.
    const origins = [
      () => page.document.querySelector('textarea.textarea-tall')!,
      () => page.button(page.document.body, 'Save'),
      () => page.button(page.document.body, 'Cancel')
    ]
    for (const origin of origins) {
      await page.click(page.button(page.document.body, 'Edit Brief'))
      const control = origin()
      await page.focus(control)
      assert.equal(page.document.activeElement, control)
      await page.keydown(control, 'Escape')
      assert.equal(page.document.querySelector('textarea.textarea-tall'), null, `Escape from ${control.tagName} closes the editor`)
      assert.deepEqual(saves, [], 'Escape never saves')
      assert.equal(page.document.activeElement, page.button(page.document.body, 'Edit Brief'), `focus returns to Edit Brief from ${control.tagName}`)
    }

    await page.click(page.button(page.document.body, 'Edit Brief'))
    await page.keydown(page.document.querySelector('textarea.textarea-tall')!, 'a')
    await page.keydown(page.button(page.document.body, 'Save'), 'Enter')
    assert.ok(page.document.querySelector('textarea.textarea-tall'), 'other keys leave the editor open')
    assert.deepEqual(saves, [])

    await page.click(page.button(page.document.body, 'Cancel'))
    await page.keydown(page.button(page.document.body, 'Edit Brief'), 'Escape')
    assert.ok(page.button(page.document.body, 'Edit Brief'), 'Escape outside the editing state is ignored')
  } finally { await page.cleanup() }
})

test('Save keeps its semantics: the draft is saved and the editor closes', async () => {
  const saves: string[] = []
  const page = await mount(React.createElement(BriefHost, { id: 'a', onSave: (draft) => saves.push(draft) }))
  try {
    await page.click(page.button(page.document.body, 'Edit Brief'))
    await page.click(page.button(page.document.body, 'Save'))
    assert.deepEqual(saves, ['draft a'])
    assert.equal(page.document.querySelector('textarea.textarea-tall'), null)
    assert.ok(page.button(page.document.body, 'Edit Brief'))
  } finally { await page.cleanup() }
})

test('each brief panel returns focus to its own Edit Brief trigger', async () => {
  const page = await mount(React.createElement(React.Fragment, null,
    React.createElement(BriefHost, { id: 'first', onSave: () => {} }),
    React.createElement(BriefHost, { id: 'second', onSave: () => {} })))
  try {
    const second = page.document.querySelector('[data-brief="second"]')!
    await page.click(page.button(second, 'Edit Brief'))
    await page.click(page.button(second, 'Cancel'))
    const first = page.document.querySelector('[data-brief="first"]')!
    assert.equal(page.document.activeElement, page.button(second, 'Edit Brief'))
    assert.notEqual(page.document.activeElement, page.button(first, 'Edit Brief'))
    assert.ok(page.document.querySelector('[data-brief="first"] pre'), 'the other brief stays untouched')
  } finally { await page.cleanup() }
})

test('unmounting the panel while the editor is open does not throw', async () => {
  function Toggle() {
    const [shown, setShown] = useState(true)
    return React.createElement('div', null,
      React.createElement('button', { onClick: () => setShown(false) }, 'Hide brief'),
      shown ? React.createElement(BriefHost, { id: 'a', onSave: () => {} }) : null)
  }
  const page = await mount(React.createElement(Toggle))
  try {
    await page.click(page.button(page.document.body, 'Edit Brief'))
    await page.click(page.button(page.document.body, 'Hide brief'))
    assert.equal(page.document.querySelector('[data-brief="a"]'), null)
    assert.equal(page.document.querySelector('textarea.textarea-tall'), null)
  } finally { await page.cleanup() }
})
