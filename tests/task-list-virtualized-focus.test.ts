// Regression for review finding b5725f1b on task d733fe65: TaskList virtualizes anything over 80
// rows, rendering only the slice around the current scrollTop. The focus-restoration effect used
// to look for the requested row only in that slice and unconditionally declared the request
// handled when it was not found there, permanently stranding focus on <body> the moment a restored
// scroll offset no longer matched where the target row actually sits (e.g. after a re-sort while
// detail was open). The fix brings the row into view first (adjusting scrollTop, which changes the
// rendered slice) and only declares the request handled once the row is actually mounted and
// focused, or reports it missing via a dedicated callback if the task is not in the list at all.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { TaskList } from '../web/src/tasks/TaskList.js'
import type { TaskNode } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

function task(index: number): TaskNode {
  return {
    id: `task-${String(index).padStart(3, '0')}`,
    listId: 'work::workspace-alpha',
    title: `Task ${index}`,
    status: 'ready',
    priority: 2,
    complexity: 1,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    dependsOn: [],
    blockedBy: [],
    isReady: false
  }
}

const HUNDRED_TASKS = Array.from({ length: 100 }, (_, i) => task(i))

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/app' })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window },
    document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator },
    HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, writable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, writable: true, value: dom.window.MouseEvent },
    ResizeObserver: { configurable: true, writable: true, value: FakeResizeObserver },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)
  const restore = async () => {
    await act(async () => root.unmount())
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
  return { dom, container, root, restore }
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 2000): Promise<void> {
  await act(async () => {
    const start = Date.now()
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${description}`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })
}

test('a virtualized row far outside the restored top slice is scrolled into view and focused, not stranded on body', async () => {
  const { container, root, restore } = setupDom()
  try {
    let handledCount = 0
    let missingCount = 0
    await act(async () => {
      root.render(React.createElement(TaskList, {
        tasks: HUNDRED_TASKS,
        selectedTaskId: '',
        onSelect: () => undefined,
        initialScrollTop: 0,
        focusTaskId: 'task-099',
        onFocusHandled: () => { handledCount += 1 },
        onFocusMissing: () => { missingCount += 1 }
      }))
      await Promise.resolve()
    })

    await waitFor(
      () => document.activeElement instanceof HTMLElement && document.activeElement.dataset.taskId === 'task-099',
      'focus reaches the task-099 row once it scrolls into the rendered slice'
    )

    assert.equal(handledCount, 1, 'onFocusHandled fires exactly once, only after the row is actually mounted and focused')
    assert.equal(missingCount, 0, 'the task genuinely exists in the list, so onFocusMissing must never fire')
    const scrollContainer = container.querySelector<HTMLElement>('.task-list-scroll')
    assert.ok(scrollContainer, 'list must render its scroll container')
    assert.ok(scrollContainer.scrollTop > 0, 'the restored top-of-list scroll offset must have moved to bring the row into view')
  } finally {
    await restore()
  }
})

test('a focus request for a task no longer in the list reports missing instead of silently declaring itself handled', async () => {
  const { root, restore } = setupDom()
  try {
    let handledCount = 0
    let missingCount = 0
    await act(async () => {
      root.render(React.createElement(TaskList, {
        tasks: HUNDRED_TASKS,
        selectedTaskId: '',
        onSelect: () => undefined,
        initialScrollTop: 0,
        focusTaskId: 'task-does-not-exist',
        onFocusHandled: () => { handledCount += 1 },
        onFocusMissing: () => { missingCount += 1 }
      }))
      await Promise.resolve()
    })

    await waitFor(() => missingCount === 1, 'onFocusMissing fires for a task absent from the list')
    assert.equal(handledCount, 0, 'onFocusHandled must not fire when the task was never actually found and focused')
  } finally {
    await restore()
  }
})
