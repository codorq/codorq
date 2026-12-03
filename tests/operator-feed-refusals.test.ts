import test from 'node:test'
import assert from 'node:assert/strict'
import { partitionOperatorFeed, type OperatorFeedRow } from '../src/core/operator-feed.js'
import { assertIntegrationOwnerWrite } from '../src/core/delivery-guards.js'
import { classifyWorkflowRefusal } from '../src/core/workflow-refusal.js'
import { feedKindLabel, refusalSummary } from '../web/src/cockpit/OperatorFeed.js'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { startWebServer } from '../src/web/server.js'
import { OperatorFeed } from '../web/src/cockpit/OperatorFeed.js'
import { ToastProvider } from '../web/src/useToast.js'
import { clearAllResources } from '../web/src/lib/resource-cache.js'
import { resolveHashLocation } from '../web/src/shared/navigation.js'
import { AdminTab } from '../web/src/AdminTab.js'

// Task 36c01e9f: routine refused task writes are agent/lead diagnostics. They stay in the audit
// history, marked resolved once the task moves on, and never fill the operator's active actions.
// Integrity refusals and real operator gates stay active.

const NOW = Date.parse('2026-10-10T19:00:00.000Z')
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString()
const refusal = (minutesAgo: number, taskId: string, error: string, actorAgentId = 'codex-381', stored?: object): OperatorFeedRow => ({
  topic: 'workspace/codorq-runtime/instructions',
  sender: 'system',
  message: `🚨 WORKFLOW REFUSAL: cx-codorq-eta was refused on "Task"; no change was made. Error: ${error}`,
  timestamp: at(minutesAgo),
  metadata: { kind: 'workflow_alert', taskId, actorAgentId, error, ...(stored ? { refusal: stored } : {}) }
})

const RUNTIME_KEY = 'Task t1: metadata.reviewedCandidate is written by the runtime, not by task_update.'
const GIT_QA_DONE = 'Task t2 cannot move from qa_in_progress to done: Git-delivered work moves to tested on QA PASS.'
const SOD = 'Agent cl-codorq-alpha cannot review their own implementation for task t3. Distinct reviewer is required.'

test('the classifier separates authority and identity refusals from routine tool misuse', () => {
  for (const error of [RUNTIME_KEY, GIT_QA_DONE, 'Invalid task status transition: changes_required -> ready_for_review.', 'Task cannot move to ready without testPlan: t9']) {
    assert.equal(classifyWorkflowRefusal(error).class, 'recoverable', error)
  }
  for (const error of [
    SOD,
    'Agent dev requires \'reviewer\' or \'lead\' role to move task t to review_in_progress.',
    'Agent dev cannot close tested task t: the lead owns the final done after serial integration.',
    'Task t: metadata.completionPolicy is a lead decision; only the lead can set it.',
    'task_update identity_conflict: current runtime session s for workspace w is occupied by a, but tool actor is b.',
    'Replacement lineage separation of duties: predecessor codex-1 authored or reviewed this task.'
  ]) {
    assert.equal(classifyWorkflowRefusal(error).class, 'integrity', error)
  }
  assert.equal(classifyWorkflowRefusal(SOD).mutated, false)
})

test('a corrected runtime-owned metadata write is history only, marked resolved', () => {
  const { active, history } = partitionOperatorFeed(
    [refusal(10, 't1', RUNTIME_KEY)],
    new Map([['t1', { status: 'ready_for_qa', updatedAt: at(8), lastTransition: { at: at(8), from: 'review_in_progress', to: 'ready_for_qa', actorAgentId: 'codex-381' } }]]),
    { now: NOW }
  )
  assert.deepEqual(active, [])
  assert.deepEqual(history[0].refusal, { class: 'recoverable', mutated: false, resolved: true, correctedAt: at(8) })
})

test('a Git QA-to-done refusal followed by tested stays out of the active feed; tested alone does not reactivate it', () => {
  const rows = [refusal(10, 't2', GIT_QA_DONE)]
  const corrected = partitionOperatorFeed(rows, new Map([['t2', { status: 'tested', updatedAt: at(9), lastTransition: { at: at(9), from: 'qa_in_progress', to: 'tested', actorAgentId: 'codex-381' } }]]), { now: NOW })
  assert.deepEqual(corrected.active, [])
  assert.equal(corrected.history[0].refusal?.resolved, true)
  const notYet = partitionOperatorFeed(rows, new Map([['t2', { status: 'qa_in_progress', updatedAt: at(30) }]]), { now: NOW })
  assert.deepEqual(notYet.active, [], 'an uncorrected routine refusal is still the agent\'s, not the operator\'s')
  assert.equal(notYet.history[0].refusal?.resolved, false)
})

test('repeated refusals collapse per task and agent; routine repeats never surface', () => {
  const states = new Map([['t3', { status: 'review_in_progress', updatedAt: at(60) }], ['t1', { status: 'in_progress', updatedAt: at(60) }]])
  const { active, history } = partitionOperatorFeed([
    refusal(3, 't3', SOD), refusal(6, 't3', SOD), refusal(9, 't3', SOD),
    refusal(4, 't3', SOD, 'claude-693'),
    refusal(2, 't1', RUNTIME_KEY), refusal(5, 't1', RUNTIME_KEY)
  ], states, { now: NOW })
  assert.equal(history.length, 6, 'every refusal stays in the audit history')
  assert.deepEqual(active.map((row) => [row.metadata?.actorAgentId, row.alert.supersededCount]), [['codex-381', 2], ['claude-693', 0]])
  assert.ok(active.every((row) => (row as { refusal?: { class: string } }).refusal?.class === 'integrity'))
})

test('a real operator gate and an integrity incident stay active; stored classification wins over text', () => {
  const approval: OperatorFeedRow = {
    topic: 'workspace/codorq-runtime/instructions', sender: 'codex-381', message: 'Approve the release push', timestamp: at(5),
    metadata: { kind: 'approval', audience: 'operator', approval: { id: 'ap-1' } }
  }
  const { active } = partitionOperatorFeed([
    approval,
    refusal(5, 't3', SOD),
    refusal(5, 't4', 'free text that looks routine', 'codex-385', { class: 'integrity', mutated: false })
  ], new Map([['t3', { status: 'review_in_progress', updatedAt: at(60) }], ['t4', { status: 'in_progress', updatedAt: at(60) }]]), { now: NOW })
  assert.deepEqual(active.map((row) => row.metadata?.kind === 'approval' ? 'approval' : row.metadata?.taskId), ['approval', 't3', 't4'])
})

test('feed labels read as words, and refusals say what happened', () => {
  assert.equal(feedKindLabel('worktree_discipline_warning'), 'Worktree discipline warning')
  assert.equal(feedKindLabel('workflow_alert', { class: 'recoverable', mutated: false, resolved: true }), 'Workflow refusal')
  assert.equal(feedKindLabel('workflow_alert', { class: 'integrity', mutated: false, resolved: false }), 'Integrity refusal')
  assert.equal(refusalSummary({ class: 'recoverable', mutated: false, resolved: true }), 'Refused: an agent tool error for the agent and lead to fix; no change was made; a matching correction was recorded.')
  assert.equal(refusalSummary({ class: 'integrity', mutated: false, resolved: false }), "Refused: outside the agent's authority; no change was made; no matching correction recorded.")
})


test('foreign integration writer and unknown denials remain visible, including old recoverable labels', () => {
  let error = ''
  try {
    assertIntegrationOwnerWrite({ assignedAgentId: 'owner', requiredRoles: ['dev'] }, { id: 'foreign', displayName: 'Foreign', roles: ['dev'], isLead: false }, 't3')
  } catch (caught) { error = (caught as Error).message }
  assert.match(error, /only its integration owner/)
  for (const cause of [error, 'Unrecognized authority denial']) {
    const result = partitionOperatorFeed([refusal(5, 't3', cause, 'foreign', { class: 'recoverable' })], new Map([['t3', { status: 'tested' }]]), { now: NOW })
    assert.equal(result.active.length, 1)
    assert.equal(result.history[0].refusal?.class, 'integrity')
  }
})

test('task touches, terminal status, unrelated or foreign transitions do not prove correction', () => {
  const row = refusal(10, 't1', RUNTIME_KEY)
  for (const state of [
    { status: 'review_in_progress', updatedAt: at(1) },
    { status: 'done', updatedAt: at(1) },
    { status: 'ready_for_qa', lastTransition: { at: at(1), from: 'review_in_progress', to: 'ready_for_qa', actorAgentId: 'foreign' } },
    { status: 'tested', lastTransition: { at: at(1), from: 'qa_in_progress', to: 'tested', actorAgentId: 'codex-381' } },
    { status: 'ready_for_qa', lastTransition: { at: at(15), from: 'review_in_progress', to: 'ready_for_qa', actorAgentId: 'codex-381' } },
    { status: 'ready_for_qa', lastTransition: { at: 'invalid', from: 'review_in_progress', to: 'ready_for_qa', actorAgentId: 'codex-381' } }
  ]) assert.equal(partitionOperatorFeed([row], new Map([['t1', state]]), { now: NOW }).history[0].refusal?.resolved, false)
})

test('different integrity causes remain separate; identical repeats aggregate without losing audit rows', () => {
  const other = "Agent codex-381 requires 'qa' or 'lead' role"
  const result = partitionOperatorFeed([refusal(3, 't3', SOD), refusal(4, 't3', other), refusal(5, 't3', SOD)], new Map([['t3', { status: 'review_in_progress' }]]), { now: NOW })
  assert.equal(result.active.length, 2)
  assert.deepEqual(result.active.map(row => row.alert.supersededCount), [1, 0])
  assert.equal(result.history.length, 3)
})

test('real feed API and mounted scoped feed keep taskless diagnostics in history and operator controls active', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-taskless-feed-'))
  const env = ['CODORQ_DIR', 'CODORQ_DB_ENGINE', 'NODE_ENV', 'CODORQ_NAMESPACE', 'CODORQ_EVENTS_ENABLED', 'CODORQ_LOGGING_ENABLED', 'CODORQ_WATCH_ENABLED', 'CODORQ_SEMANTIC_ENABLED']
  const previousEnv = Object.fromEntries(env.map(key => [key, process.env[key]]))
  Object.assign(process.env, {
    CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'sqlite', NODE_ENV: 'test', CODORQ_NAMESPACE: 'work',
    CODORQ_EVENTS_ENABLED: 'false', CODORQ_LOGGING_ENABLED: 'false', CODORQ_WATCH_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false'
  })
  const globals = ['React', 'window', 'document', 'navigator', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previousGlobals = globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  const originalFetch = globalThis.fetch
  const now = Date.now()
  const messages = [
    { topic: 'workspace/ws-a/control', message: 'INTEGRITY ALERT technical notice without operator action', metadata: { audience: 'operator' } },
    { topic: 'workspace/ws-a/instructions', message: 'Review the configuration before proceeding.', metadata: { kind: 'question', action: { label: 'Review configuration', route: 'admin/runtime' } } },
    { topic: 'workspace/ws-a/instructions', message: 'Approve the release push.', metadata: { kind: 'approval', approval: { id: 'ap-pending' } } },
    { topic: 'workspace/ws-a/instructions', message: 'Unknown authority refused a write.', metadata: { kind: 'workflow_alert', error: 'Unrecognized authority denial' } },
    { topic: 'workspace/ws-a/instructions', message: 'Earlier approval was resolved.', metadata: { kind: 'approval', approval: { id: 'ap-resolved', resolved: true } } },
    { topic: 'workspace/ws-b/instructions', message: 'Review the other workspace.', metadata: { kind: 'question', action: { label: 'Review other workspace', route: 'tasks' } } },
    { topic: 'workspace/ws-a/instructions', message: 'Unsupported settings destination.', metadata: { kind: 'question', action: { label: 'Open unsupported settings', route: 'settings/security' } } },
    { topic: 'workspace/ws-a/instructions', message: 'Unsupported Admin section.', metadata: { kind: 'question', action: { label: 'Open unsupported Admin', route: 'admin/no-such-section' } } }
  ].map((item, index) => ({ type: 'message', ...item, sender: 'codorq-integrity-guard', timestamp: new Date(now - index * 1_000).toISOString() }))
  mkdirSync(join(dataDir, 'channel-events'))
  writeFileSync(join(dataDir, 'channel-events', '2026-10-11.jsonl'), messages.map(item => JSON.stringify(item)).join('\n') + '\n')
  const db = await createTestMemoryDb({ dataDir })
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  let root: ReturnType<typeof createRoot> | undefined
  let dom: JSDOM | undefined
  try {
    runtime = await startWebServer({ db, host: '127.0.0.1', port: 0, startIdleWakeTimer: false, frontendDistDir: testFixturePath('web-dist') })
    const base = `http://${runtime.host}:${runtime.port}`
    const scoped = await (await originalFetch(`${base}/api/operator-feed?namespace=work&workspaceId=ws-a&pageSize=2`)).json()
    assert.equal(scoped.activeCount, 3)
    assert.equal(scoped.total, 7)
    assert.equal(scoped.items.length, 2)
    assert.ok(scoped.active.every((item: OperatorFeedRow) => item.topic.startsWith('workspace/ws-a/')))
    const page2 = await (await originalFetch(`${base}/api/operator-feed?workspaceId=ws-a&pageSize=2&page=2`)).json()
    assert.equal(page2.total, 7)
    assert.equal(page2.activeCount, 3, 'active count is independent of the history page')
    assert.equal(page2.items.length, 2)
    const all = await (await originalFetch(`${base}/api/operator-feed`)).json()
    assert.equal(all.activeCount, 4)
    assert.equal(all.total, 8)
    const from = encodeURIComponent(messages[1].timestamp)
    const bounded = await (await originalFetch(`${base}/api/operator-feed?workspaceId=ws-a&from=${from}`)).json()
    assert.equal(bounded.activeCount, 1)
    assert.equal(bounded.total, 2, 'time scoping retains the technical notice as history')

    dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
    Object.defineProperties(globalThis, {
      React: { configurable: true, writable: true, value: React },
      window: { configurable: true, value: dom.window }, document: { configurable: true, value: dom.window.document },
      navigator: { configurable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, value: dom.window.HTMLElement },
      fetch: { configurable: true, writable: true, value: (input: string, init?: RequestInit) => originalFetch(base + input, init) },
      IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
    })
    clearAllResources()
    root = createRoot(dom.window.document.getElementById('root')!)
    const navigations: string[][] = []
    const render = async (scopeWorkspaceId?: string, scopeWorkspaceIds?: ReadonlySet<string>) => {
      await act(async () => root!.render(React.createElement(ToastProvider, null, React.createElement(OperatorFeed, {
        namespace: 'work', scopeWorkspaceId, scopeWorkspaceIds, onSelect: () => {}, onOpenTask: () => {},
        onNavigate: (tab: string, route?: string) => navigations.push([tab, route ?? ''])
      }))))
    }
    const count = () => dom!.window.document.querySelector('[data-testid="feed-active-count"]')?.textContent
    const waitForCount = async (expected: string) => {
      for (let attempt = 0; attempt < 100 && count() !== expected; attempt++) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
      }
      assert.equal(count(), expected)
    }
    await render('ws-a')
    await waitForCount('3 active alerts')
    const doc = dom.window.document
    assert.equal(doc.querySelectorAll('[data-feed-section="active"]').length, 3)
    assert.doesNotMatch([...doc.querySelectorAll('[data-feed-section="active"]')].map(item => item.textContent).join(''), /technical notice|Earlier approval was resolved|Unsupported/)
    const review = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Review configuration')
    assert.ok(review)
    await act(async () => review.click())
    assert.deepEqual(navigations, [['admin', 'admin/runtime']])
    // Follow the real App resolver and render its destination, rather than accepting callback
    // arguments that could silently send the operator to Home or Admin Overview.
    const destination = resolveHashLocation(navigations[0][1])
    assert.deepEqual(destination, { tab: 'admin', route: 'system/runtime', canonicalHash: 'admin/system/runtime', needsRewrite: true })
    const destinationElement = doc.createElement('div')
    destinationElement.innerHTML = renderToStaticMarkup(React.createElement(AdminTab, {
      namespace: 'work', availableNamespaces: ['work'], route: destination.route
    }))
    assert.equal(destinationElement.querySelector('[aria-current="page"]')?.textContent, 'Runtime')
    const visiblePanels = [...destinationElement.querySelectorAll('.admin-section-panel')].filter(panel => !panel.hasAttribute('hidden'))
    assert.deepEqual(visiblePanels.map(panel => panel.getAttribute('aria-label')), ['Runtime'])
    assert.ok(doc.querySelector('.feed-btn-approve'))
    assert.ok(doc.querySelector('.feed-btn-deny'))
    await act(async () => (doc.querySelector('[data-testid="feed-history-toggle"]') as HTMLButtonElement).click())
    assert.equal(doc.querySelectorAll('[data-feed-section="history"]').length, 7)
    const historyText = doc.querySelector('.feed-history-section')?.textContent ?? ''
    for (const message of ['technical notice', 'Earlier approval was resolved', 'Unsupported settings destination', 'Unsupported Admin section']) assert.ok(historyText.includes(message), message)
    assert.ok(![...doc.querySelectorAll('button')].some(button => /Open unsupported/.test(button.textContent ?? '')), 'invalid destinations have no misleading button, including in history')
    await render(undefined, new Set(['ws-b']))
    await waitForCount('1 active alert')
    assert.equal(doc.querySelectorAll('[data-feed-section="history"]').length, 1)
    assert.match(doc.querySelector('[data-feed-section="active"]')?.textContent ?? '', /other workspace/)
    assert.doesNotMatch(doc.querySelector('[data-feed-section="active"]')?.textContent ?? '', /configuration|release push/)
  } finally {
    if (root) await act(async () => root!.unmount())
    clearAllResources()
    for (const [key, descriptor] of previousGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom?.window.close()
    await runtime?.close()
    await db.close()
    for (const key of env) {
      if (previousEnv[key] === undefined) delete process.env[key]
      else process.env[key] = previousEnv[key]
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
})
