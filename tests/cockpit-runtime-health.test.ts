import test from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { deriveRuntimeHealth, agentHealthLabel, serviceHealthLabel } from '../web/src/cockpit/runtimeHealth.js'
import { RuntimeHealthStatus } from '../web/src/cockpit/RuntimeHealthStatus.js'
import type { AttentionCategory, AttentionResponse, AttentionSignal } from '../web/src/cockpit/types.js'

// Task d1b416c0: the Cockpit runtime status answers "does the runtime answer?" separately from
// "which agents cannot be reached?", and blocked or critical tasks never make either look broken.

const NOW = Date.parse('2026-10-10T19:00:00.000Z')

function signal(category: AttentionCategory, over: Partial<AttentionSignal> = {}): AttentionSignal {
  return {
    id: `${category}:${over.subject?.id ?? 'x'}`,
    category,
    severity: category === 'human_requested' ? 'critical' : 'high',
    workspaceId: 'codorq-runtime',
    workspaceTitle: 'Codorq Runtime',
    subject: { kind: 'agent', id: 'codex-codorq-runtime-381', label: 'cx-codorq-eta' },
    reason: 'Agent transport marked dead; lead-owned recovery or retirement',
    detectedAt: '2026-10-10T18:40:00.000Z',
    requiresOperator: false,
    leadActionable: true,
    ...over
  }
}

function response(signals: AttentionSignal[], generatedAt = '2026-10-10T18:59:50.000Z'): AttentionResponse {
  return { ok: true, generatedAt, signals, counts: { bySeverity: { critical: 0, high: 0, medium: 0, low: 0 }, byCategory: {} as AttentionResponse['counts']['byCategory'], operatorActionRequired: 0, leadRuntimeQueue: 0 } }
}

test('critical and blocked tasks leave both runtime and agent health untouched', () => {
  const health = deriveRuntimeHealth({
    data: response([
      signal('human_requested', { subject: { kind: 'task', id: 't1', label: 'Ship 0.5' } }),
      signal('blocked_task', { subject: { kind: 'task', id: 't2', label: 'Blocked work' } })
    ]),
    error: null,
    nowMs: NOW
  })
  assert.equal(health.service.state, 'connected')
  assert.equal(health.agents.state, 'ok')
  assert.equal(agentHealthLabel(health.agents), 'no issues')
})

test('dead, stale and capacity-paused agents are agent issues, not a runtime failure', () => {
  const health = deriveRuntimeHealth({
    data: response([
      signal('transport_dead'),
      signal('stale_agent', { subject: { kind: 'agent', id: 'claude-693', label: 'cl-codorq-alpha' } }),
      signal('provider_capacity', { subject: { kind: 'agent', id: 'codex-family', label: 'codex family' } })
    ]),
    error: null,
    nowMs: NOW
  })
  assert.equal(health.service.state, 'connected')
  assert.deepEqual(health.agents.issues.map((issue) => issue.kind), ['transport_dead', 'stale_agent', 'provider_capacity'])
  assert.equal(agentHealthLabel(health.agents), '3 need attention')
})

test('an unanswered, failed or old probe is never shown as healthy', () => {
  const checking = deriveRuntimeHealth({ error: null, nowMs: NOW })
  assert.equal(checking.service.state, 'checking')
  assert.equal(checking.agents.state, 'unknown')

  const failed = deriveRuntimeHealth({ data: response([signal('transport_dead')]), error: new Error('fetch failed'), nowMs: NOW })
  assert.deepEqual(failed.service, { state: 'unreachable', lastAnswerAt: '2026-10-10T18:59:50.000Z', error: 'fetch failed' })
  assert.equal(failed.agents.state, 'unknown', 'agent issues from before the outage are not presented as current')

  const old = deriveRuntimeHealth({ data: response([], '2026-10-10T18:58:00.000Z'), error: null, nowMs: NOW })
  assert.equal(old.service.state, 'stale')
  assert.equal(serviceHealthLabel(old.service.state), 'not refreshed')
  assert.equal(deriveRuntimeHealth({ data: response([], '2026-10-10T18:58:40.000Z'), error: null, nowMs: NOW }).service.state, 'connected', 'within three 30 s refreshes')
})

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
  const doc = dom.window.document
  return {
    doc,
    click: async (element: Element) => act(async () => (element as HTMLElement).click()),
    key: async (element: Element, key: string) => act(async () => {
      element.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true }))
    }),
    restore: async () => {
      await act(async () => root.unmount())
      Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: saved.React })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: saved.window })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: saved.document })
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = saved.actEnvironment
    }
  }
}

const buttonNamed = (doc: Document, text: RegExp) =>
  [...doc.querySelectorAll<HTMLButtonElement>('button')].find((button) => text.test(button.textContent || ''))!

test('the status opens by button into details that name the agent, task and workspace, with recheck and inspect actions', async () => {
  let rechecks = 0
  const inspected: string[] = []
  const health = deriveRuntimeHealth({ data: response([signal('transport_dead', { taskId: 'task-1' })]), error: null, nowMs: NOW })
  const view = await mount(React.createElement(RuntimeHealthStatus, {
    health,
    scopeLabel: 'Codorq Runtime',
    nowMs: NOW,
    checking: false,
    onRecheck: () => { rechecks++ },
    onInspectAgent: (s: AttentionSignal) => { inspected.push(s.subject.id) },
    taskTitle: (taskId: string) => (taskId === 'task-1' ? 'Ship Codorq 0.5.0' : undefined)
  }))
  try {
    const agentsToggle = buttonNamed(view.doc, /^Agents:/)
    assert.match(agentsToggle.textContent || '', /1 needs attention/)
    assert.equal(agentsToggle.getAttribute('aria-expanded'), 'false')
    assert.equal(view.doc.getElementById('cockpit-runtime-detail'), null, 'no hover-only or always-open detail')
    await view.click(agentsToggle)
    const detail = view.doc.getElementById('cockpit-runtime-detail')!
    assert.ok(detail)
    assert.equal(agentsToggle.getAttribute('aria-expanded'), 'true')
    const text = detail.textContent || ''
    assert.match(text, /Runtime service: connected/)
    assert.match(text, /Scope: Codorq Runtime/)
    assert.match(text, /cx-codorq-eta · Codorq Runtime · Connection lost · since 20m ago/)
    assert.match(text, /Working on: Ship Codorq 0\.5\.0\./)
    assert.match(text, /Operator decisions and clarifications are in Needs you; lead\/runtime blockers are in Lead is handling/)
    assert.equal(detail.querySelector('a')?.getAttribute('href'), '/docs/user/USER_MANUAL.html#cockpit-runtime-health')

    await view.click(buttonNamed(view.doc, /^Recheck now$/))
    assert.equal(rechecks, 1)
    await view.click(buttonNamed(view.doc, /^Inspect cx-codorq-eta$/))
    assert.deepEqual(inspected, ['codex-codorq-runtime-381'])

    await view.key(detail, 'Escape')
    assert.equal(view.doc.getElementById('cockpit-runtime-detail'), null)
    assert.equal(view.doc.activeElement, agentsToggle, 'focus returns to the status that opened the details')
  } finally {
    await view.restore()
  }
})

test('while a recheck runs the button says so, and an unreachable runtime explains itself', async () => {
  const health = deriveRuntimeHealth({ data: undefined, error: new Error('Failed to fetch'), nowMs: NOW })
  const view = await mount(React.createElement(RuntimeHealthStatus, {
    health, scopeLabel: 'All workspaces', nowMs: NOW, checking: true, onRecheck: () => {}, onInspectAgent: () => {}, taskTitle: () => undefined
  }))
  try {
    await view.click(buttonNamed(view.doc, /^Runtime:/))
    const detail = view.doc.getElementById('cockpit-runtime-detail')!
    assert.match(detail.querySelector('[role="alert"]')?.textContent || '', /did not answer: Failed to fetch/)
    assert.match(detail.textContent || '', /Last answer: none yet/)
    assert.match(detail.textContent || '', /Agents: unknown/)
    const recheck = buttonNamed(view.doc, /^Checking…$/)
    assert.equal(recheck.disabled, true)
  } finally {
    await view.restore()
  }
})

test('stale empty/nonempty and malformed freshness leave current agent health unknown until a fresh recovery', () => {
  for (const signals of [[], [signal('transport_dead')]]) {
    const stale = deriveRuntimeHealth({ data: response(signals, '2026-10-10T18:00:00Z'), error: null, nowMs: NOW })
    assert.equal(stale.service.state, 'stale')
    assert.deepEqual(stale.agents, { state: 'unknown', issues: [] })
  }
  for (const generatedAt of ['', 'invalid-date', '2026-10-10T20:00:00Z']) {
    const unknown = deriveRuntimeHealth({ data: response([], generatedAt), error: null, nowMs: NOW })
    assert.equal(unknown.service.state, 'unknown')
    assert.equal(unknown.service.lastAnswerAt, undefined)
    assert.equal(unknown.agents.state, 'unknown')
  }
  const recovered = deriveRuntimeHealth({ data: response([]), error: null, nowMs: NOW })
  assert.equal(recovered.service.state, 'connected')
  assert.equal(recovered.agents.state, 'ok')
})

test('retained capacity is named separately from live agent issues', () => {
  const orphan = signal('provider_capacity', { subject: { kind: 'agent', id: 'claude-family', label: 'claude family' },
    capacity: { provider: 'anthropic', kind: 'organization_spend_limit', scope: 'family', family: 'claude', clearRequired: true, subjectPresent: false } })
  const health = deriveRuntimeHealth({ data: response([orphan]), error: null, nowMs: NOW })
  assert.equal(health.agents.state, 'attention', 'retained suppression is not dropped')
  assert.equal(agentHealthLabel(health.agents), '1 retained capacity pause')
  const mixed = deriveRuntimeHealth({ data: response([orphan, signal('transport_dead')]), error: null, nowMs: NOW })
  assert.equal(agentHealthLabel(mixed.agents), '1 agent issue · 1 retained capacity pause')
})

test('an orphan capacity pause explains clearance or retry without inventing an Inspect agent action', async () => {
  for (const clearRequired of [true, false]) {
    const orphan = signal('provider_capacity', { subject: { kind: 'agent', id: 'claude-family', label: 'claude family' },
      capacity: { provider: 'anthropic', kind: 'organization_spend_limit', scope: 'family', family: 'claude', clearRequired, subjectPresent: false, nextRetryAt: '2026-10-10T20:00:00Z' } })
    const view = await mount(React.createElement(RuntimeHealthStatus, {
      health: deriveRuntimeHealth({ data: response([orphan]), error: null, nowMs: NOW }), scopeLabel: 'Codorq Runtime', nowMs: NOW,
      checking: false, onRecheck: () => {}, onInspectAgent: () => assert.fail('synthetic agent must not be inspected'), taskTitle: () => undefined
    }))
    try {
      await view.click(buttonNamed(view.doc, /^Agents:/))
      const detail = view.doc.getElementById('cockpit-runtime-detail')!
      assert.match(detail.textContent || '', /Retained capacity pause/)
      assert.match(detail.textContent || '', /no active agent is present to inspect/)
      assert.match(detail.textContent || '', /Clear is unavailable here without an active agent/)
      assert.match(detail.textContent || '', clearRequired ? /Explicit clearance required/ : /Next retry:/)
      assert.equal(buttonNamed(view.doc, /^Inspect/), undefined)
      assert.ok(buttonNamed(view.doc, /^Recheck now/), 'read-only recovery remains available')
    } finally { await view.restore() }
  }
})

test('the recovery link identifies a real manual anchor and guidance follows operator ownership', async () => {
  const { readFileSync } = await import('node:fs')
  const { RUNTIME_HEALTH_MANUAL_HREF } = await import('../web/src/cockpit/RuntimeHealthStatus.js')
  const { projectSignalLists } = await import('../web/src/cockpit/essentials.js')
  const manual = readFileSync(new URL('../docs/user/USER_MANUAL.md', import.meta.url), 'utf8')
  const html = readFileSync(new URL('../docs/user/USER_MANUAL.html', import.meta.url), 'utf8')
  const [path, fragment] = RUNTIME_HEALTH_MANUAL_HREF.split('#')
  assert.equal(path, '/docs/user/USER_MANUAL.html', 'the link opens the rendered manual, where the fragment scrolls')
  assert.ok(fragment)
  assert.match(manual, new RegExp(`^### .*\\{#${fragment}\\}$`, 'm'))
  assert.ok(html.includes(`id="${fragment}"`))
  assert.doesNotMatch(html, /&lt;a id=/, 'no raw anchor markup is rendered as text')
  assert.match(manual, /lead\/runtime blockers are in\n\*\*Lead is handling\*\*/)
  const lists = projectSignalLists(response([signal('blocked_task', { subject: { kind: 'task', id: 't', label: 'Runtime blocker' }, requiresOperator: false, leadActionable: true })]), 'codorq-runtime')
  assert.equal(lists.needsYou.length, 0)
  assert.equal(lists.leadHandling.length, 1)
})

test('either close control and Escape close the health panel and return focus to its opener', async () => {
  const view = await mount(React.createElement(RuntimeHealthStatus, {
    health: deriveRuntimeHealth({ data: response([]), error: null, nowMs: NOW }),
    scopeLabel: 'Codorq Runtime', nowMs: NOW, checking: false,
    onRecheck: () => {}, onInspectAgent: () => {}, taskTitle: () => undefined
  }))
  try {
    const opener = buttonNamed(view.doc, /^Agents:/)
    for (const action of ['heading', 'footer', 'escape']) {
      await view.click(opener)
      const panel = view.doc.getElementById('cockpit-runtime-detail')!
      assert.ok(panel)
      assert.equal(panel.getAttribute('aria-modal'), null, 'this is an expanded panel, not a modal')
      if (action === 'escape') await view.key(panel, 'Escape')
      else {
        const close = action === 'heading'
          ? panel.querySelector<HTMLButtonElement>('[aria-label="Close runtime and agent health"]')!
          : panel.querySelector<HTMLButtonElement>('.cockpit-runtime-detail-footer button')!
        close.focus()
        await view.click(close)
      }
      assert.equal(view.doc.getElementById('cockpit-runtime-detail'), null)
      assert.equal(view.doc.activeElement, opener)
      assert.equal(opener.getAttribute('aria-expanded'), 'false')
    }
  } finally { await view.restore() }
})
