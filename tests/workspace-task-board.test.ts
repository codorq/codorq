import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { SidePanel } from '../web/src/components.js'
import { TaskBoard } from '../web/src/workspaces/task-board.js'
import { BOARD_PREVIEW_LANES } from '../web/src/workspaces/boardPreview.js'
import { TASK_STATUSES } from '../web/src/shared/status.js'
import type { TaskNode, TaskStatus } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const tasks: TaskNode[] = TASK_STATUSES.map((status, i) => ({
  id: status, listId: 'board', title: `${status} task`, status, priority: i % 4,
  complexity: 2, createdAt: '2026-09-26', updatedAt: '2026-09-26', dependsOn: [],
  blockedBy: status === 'blocked' ? ['in_progress'] : [], isReady: false,
  metadata: { assignedAgentId: 'agent-a' }
}))

test('seven lane mapping includes every workflow status exactly once', () => {
  assert.equal(BOARD_PREVIEW_LANES.length, 7)
  assert.deepEqual(BOARD_PREVIEW_LANES.flatMap(lane => lane.statuses).sort(), [...TASK_STATUSES].sort())
})

test('Board retains exact counts, hides dormant cards, expands without losing focus, opens cards by keyboard and gates exact drag targets', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  const keys = ['window', 'document', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window }, document: { configurable: true, value: dom.window.document },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  const opened: string[] = [], dropped: TaskStatus[] = []
  const props = { tasks, selectedTaskId: '', draggingTask: null as TaskNode | null, agentLabel: () => 'Worker A', onOpen: (id: string) => opened.push(id), onDragStart: () => {}, onDragEnd: () => {}, onDrop: (status: TaskStatus) => dropped.push(status) }
  try {
    await act(async () => root.render(React.createElement(TaskBoard, props)))
    const doc = dom.window.document
    const toggles = [...doc.querySelectorAll<HTMLButtonElement>('.board-lane-toggle')]
    assert.deepEqual(toggles.map(button => button.querySelector('strong')?.textContent), ['2', '1', '1', '3', '3', '1', '2'])
    assert.equal(doc.querySelector('#board-lane-completed')?.getAttribute('hidden'), '')
    assert.equal(doc.querySelector('#board-lane-completed .board-card'), null, 'collapsed history does not mount cards')
    assert.equal(doc.querySelector('#board-lane-backlog .board-card'), null)
    assert.equal(doc.querySelectorAll('.board-card').length, 9)
    assert.match(doc.querySelector('#board-lane-integration')!.textContent!, /tested task/)
    assert.match(doc.querySelector('#board-lane-blocked')!.textContent!, /Blocked by in_progress task/)
    assert.match(doc.querySelector('#board-lane-in_progress')!.textContent!, /Worker A/)
    const card = doc.querySelector<HTMLElement>('#board-lane-in_progress .board-card')!
    await act(async () => card.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await act(async () => card.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: ' ', bubbles: true })))
    assert.deepEqual(opened, ['in_progress', 'in_progress'])
    // Native buttons supply keyboard activation; activation leaves focus on the disclosure.
    toggles[6].focus()
    await act(async () => toggles[6].click())
    assert.equal(toggles[6].getAttribute('aria-expanded'), 'true')
    assert.equal(doc.activeElement, toggles[6])
    assert.equal(doc.querySelectorAll('#board-lane-completed .board-card').length, 2)
    assert.match(doc.querySelector('#board-lane-completed')!.textContent!, /CANCELLED/)
    await act(async () => root.render(React.createElement(TaskBoard, { ...props, draggingTask: tasks.find(task => task.status === 'in_progress')! })))
    const target = (text: string) => [...doc.querySelectorAll('.board-status-target')].find(el => el.textContent?.startsWith(text))!
    await act(async () => target('READY FOR REVIEW').dispatchEvent(new dom.window.Event('drop', { bubbles: true, cancelable: true })))
    await act(async () => target('DONE').dispatchEvent(new dom.window.Event('drop', { bubbles: true, cancelable: true })))
    assert.deepEqual(dropped, ['ready_for_review'], 'invalid stage skipping cannot call the mutation handler')
    await act(async () => toggles[6].click())
    assert.equal(doc.querySelector('#board-lane-completed .board-card'), null)
    const history = Array.from({ length: 90 }, (_, i) => ({ ...tasks.find(task => task.status === 'done')!, id: `done-${i}`, title: `Finished ${i}`, status: 'done' as const }))
    await act(async () => root.render(React.createElement(TaskBoard, { ...props, tasks: history })))
    await act(async () => toggles[6].click())
    assert.equal(doc.querySelectorAll('.board-card').length, 40)
    await act(async () => doc.querySelector<HTMLButtonElement>('#board-lane-completed .board-column-body > button')!.click())
    assert.equal(doc.querySelectorAll('.board-card').length, 80)
    assert.equal((doc.activeElement as HTMLElement).dataset.taskId, 'done-40', 'Show more focuses the first newly revealed card')
    assert.match(doc.querySelector('#board-lane-completed')!.textContent!, /10 remaining/)

    const opener = doc.createElement('button')
    doc.body.append(opener)
    opener.focus()
    const panelProps = { open: true, manageFocus: true, title: 'Task inspector', onClose: () => {}, children: React.createElement('input') }
    await act(async () => root.render(React.createElement(SidePanel, panelProps)))
    assert.equal(doc.activeElement?.textContent, 'Close', 'opening the inspector moves keyboard focus inside')
    await act(async () => root.render(React.createElement(SidePanel, { ...panelProps, open: false })))
    assert.equal(doc.activeElement, opener, 'closing the inspector restores its trigger')
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    dom.window.close()
  }
})
