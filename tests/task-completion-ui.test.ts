import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { DEFAULT_DELIVERY_POLICY } from '../src/core/delivery-receipt.js'
import { TaskCompletionPolicyFields, TaskCompletionHelp } from '../web/src/tasks/TaskCompletionHelp.js'
import { DEFAULT_DELIVERY_GATES, DEFAULT_DELIVERY_TARGET, completionPolicyChanges, readCompletionDraft, taskCompletionSummary } from '../web/src/tasks/taskCompletion.js'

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
  return {
    document: dom.window.document,
    click: async (element: Element) => act(async () => (element as HTMLElement).click()),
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

test('the UI default Git delivery policy matches the runtime and presents the destination controls', async () => {
  assert.deepEqual(DEFAULT_DELIVERY_GATES, DEFAULT_DELIVERY_POLICY.requires)
  assert.equal(DEFAULT_DELIVERY_TARGET, DEFAULT_DELIVERY_POLICY.targetRef)
  assert.deepEqual(readCompletionDraft(undefined), {
    completionPolicy: '',
    deliveryRequires: [...DEFAULT_DELIVERY_POLICY.requires],
    deliveryTargetRef: DEFAULT_DELIVERY_POLICY.targetRef
  })

  const html = renderToStaticMarkup(React.createElement(TaskCompletionPolicyFields, {
    policy: 'git',
    requires: DEFAULT_DELIVERY_GATES,
    targetRef: DEFAULT_DELIVERY_TARGET,
    onPolicyChange: () => {},
    onRequiresChange: () => {},
    onTargetRefChange: () => {}
  }))
  assert.match(html, /aria-label="Task final destination"/)
  assert.match(html, /aria-label="Task integration target"/)
  assert.match(html, /Required delivery gates after integration/)
  assert.match(html, /Delivery order/)
  assert.match(html, /Move push later/)
  assert.match(html, /About task completion and delivery/)
})

test('the operator can reorder delivery receipts before QA without changing their selection', async () => {
  function Form() {
    const [requires, setRequires] = React.useState<('push' | 'ci' | 'deploy' | 'package')[]>(['push', 'ci'])
    return React.createElement(TaskCompletionPolicyFields, {
      policy: 'git', requires, targetRef: 'refs/heads/main',
      onPolicyChange: () => {}, onRequiresChange: setRequires, onTargetRefChange: () => {}
    })
  }
  const ui = await mount(React.createElement(Form))
  try {
    const order = () => Array.from(ui.document.querySelectorAll('.task-delivery-order li'))
      .map(item => item.textContent?.trim().split(/\s/)[0])
    assert.deepEqual(order(), ['push', 'CI'])
    await ui.click(ui.document.querySelector('button[aria-label="Move push later"]')!)
    assert.deepEqual(order(), ['CI', 'push'])
    assert.equal(ui.document.querySelectorAll('.task-delivery-gate input:checked').length, 2)
  } finally {
    await ui.cleanup()
  }
})

test('the destination help explains local-only Git integration without bypassing integration', async () => {
  const ui = await mount(React.createElement(TaskCompletionHelp))
  try {
    await ui.click(ui.document.querySelector('button[aria-label="About task completion and delivery"]')!)
    const dialog = ui.document.querySelector('[role="dialog"][aria-modal="true"]')!
    assert.match(dialog.textContent || '', /local or non-repository result/i)
    assert.match(dialog.textContent || '', /select no push, CI, deployment, or package gates/i)
    assert.match(dialog.textContent || '', /developer integrates the accepted commit/i)
    assert.match(dialog.textContent || '', /workspace's configured plan and actual authorizations/i)
    assert.doesNotMatch(dialog.textContent || '', /lead and operator review.*before.*push/i)
    assert.match(dialog.textContent || '', /cannot declare their own work non-Git/i)
  } finally {
    await ui.cleanup()
  }
})

test('task detail summarizes local, repository and unselected completion requirements', () => {
  assert.deepEqual(taskCompletionSummary({ completionPolicy: 'non_git' }), {
    destination: 'Local or non-repository result',
    completion: 'An independent current-round QA PASS with an accepted result for this task closes it at done.',
    gates: 'No Git integration, push, CI, deployment, or package receipt is required.'
  })
  assert.match(taskCompletionSummary({ completionPolicy: 'git', deliveryPolicy: { requires: [], targetRef: 'refs/heads/release' } }).completion, /refs\/heads\/release/)
  assert.match(taskCompletionSummary({}).completion, /must set the destination before QA/)
})

test('completion edits omit synthesized policy defaults until the operator changes a value', () => {
  const unset = readCompletionDraft(undefined)
  assert.deepEqual(completionPolicyChanges(undefined, unset), {})

  const legacyGit = { completionPolicy: 'git' }
  assert.deepEqual(completionPolicyChanges(legacyGit, readCompletionDraft(legacyGit)), {})

  assert.deepEqual(completionPolicyChanges(undefined, { ...unset, completionPolicy: 'non_git' }), {
    completionPolicy: 'non_git',
    deliveryPolicy: null
  })

  assert.deepEqual(completionPolicyChanges(legacyGit, {
    ...readCompletionDraft(legacyGit),
    deliveryRequires: ['ci']
  }), { deliveryPolicy: { repository: 'workspace', requires: ['ci'], targetRef: DEFAULT_DELIVERY_TARGET } })
})

test('completion summary discloses authorized QA as not independent and rejects stale candidate scope', () => {
  const metadata = { completionPolicy: 'git', workspaceId: 'ws', evidence: { commit: 'a'.repeat(40) }, routing: { sodException: {
    taskId: 'task', workspaceId: 'ws', stage: 'qa', agentId: 'qa', candidateCommit: 'a'.repeat(40),
    authorizedBy: 'operator:web', authorizedAt: '2026-10-11T11:00:00Z', reason: 'Disclosed participation', independent: false
  } } }
  assert.match(taskCompletionSummary(metadata).completion, /explicit exception \(not independent\)/)
  assert.match(taskCompletionSummary({ ...metadata, evidence: { commit: 'b'.repeat(40) } }).completion, /An independent current-round QA PASS/)
})


test('completion summary preserves the retained source cleanup obligation after task closure', () => {
  const commit = 'a'.repeat(40)
  const summary = taskCompletionSummary({ completionPolicy: 'git', evidence: { commit },
    acceptedCandidate: { commit, qaResultId: 'qa-pass' }, deliveryReceipt: { cleanup: { state: 'retained',
      worktreePath: '/fixture/source', reason: 'Consumer still active', ownerAgentId: 'source-owner', nextAction: 'Retire after consumer completion' } }
  }, 'done')
  assert.deepEqual(summary.plan?.retainedSource, { worktreePath: '/fixture/source', reason: 'Consumer still active', ownerAgentId: 'source-owner', nextAction: 'Retire after consumer completion' })
  assert.match(summary.completion, /independent current-round QA PASS/)
})
