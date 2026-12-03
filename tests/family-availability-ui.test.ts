import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as React from 'react'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import {
  FamilyAvailabilityPanel,
  describeAvailability,
  describeUntil,
  type FamilyAvailabilityRow
} from '../web/src/admin/FamilyAvailabilityPanel.js'
import { buildAttentionSignalActions } from '../web/src/cockpit/attention-actions.js'
import { attentionSignalToInboxItem, buildOperatorInbox } from '../web/src/cockpit/operator-inbox.js'
import type { AttentionSignal } from '../web/src/cockpit/types.js'
import { AgentRoster } from '../web/src/agents/AgentRoster.js'
import { AgentRosterRow } from '../web/src/agents/AgentRosterRow.js'
import { AgentInspectorPanel as CockpitAgentInspectorPanel } from '../web/src/cockpit/inspector/AgentInspectorPanel.js'
import { ToastProvider } from '../web/src/useToast.js'
import type { NamespaceAgentEntry } from '../web/src/types.js'

// Three separate confusions this covers, all of them the operator reading the wrong thing into a
// screen: an intentional policy disable read as a provider incident, a provider suppression that
// says nothing about whether it will lift on its own, and one workspace title repeated on every
// card once the Cockpit is already narrowed to it.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const css = readFileSync(join(repoRoot, 'web/src/styles.css'), 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '')

const row = (over: Partial<FamilyAvailabilityRow> = {}): FamilyAvailabilityRow => ({
  family: 'claude',
  configured: 'inherit',
  effective: 'enabled',
  source: 'default',
  ...over
})

const signal = (over: Partial<AttentionSignal> = {}): AttentionSignal => ({
  id: 'provider_capacity:family:claude',
  category: 'provider_capacity',
  severity: 'high',
  workspaceId: 'ws-1',
  workspaceTitle: 'Codorq Runtime',
  subject: { kind: 'agent', id: 'claude-1', label: 'claude family' },
  reason: 'claude family suppressed by organization spend limit; operator clearance required',
  detectedAt: new Date().toISOString(),
  requiresOperator: true,
  leadActionable: false,
  ...over
})

test('an operator policy disable reads as configuration, never as a provider incident', () => {
  const disabled = describeAvailability(row({
    configured: 'disabled',
    effective: 'disabled',
    source: 'workspace',
    reason: 'paused during the theme migration',
    updatedBy: 'admin'
  }))
  assert.match(disabled, /operator policy/i)
  assert.match(disabled, /not a provider incident/i)
  assert.match(disabled, /paused during the theme migration/)
  assert.match(disabled, /Set by admin\./)

  const enabled = describeAvailability(row())
  assert.match(enabled, /Available for autonomous dispatch/)
  assert.match(enabled, /inherited from the default/i)
  assert.doesNotMatch(enabled, /incident|suppress/i)
})

test('a global policy disable explains global authority and precedence', () => {
  const globalDisabled = describeAvailability(row({
    family: 'codex',
    configured: 'inherit',
    effective: 'disabled',
    source: 'global',
    reason: 'global operator maintenance',
    updatedBy: 'operator'
  }))
  assert.match(globalDisabled, /Disabled globally by operator policy/i)
  assert.match(globalDisabled, /global disable is authoritative/i)
  assert.match(globalDisabled, /global operator maintenance/)
  assert.match(globalDisabled, /Set by operator/)

  const wsEnabledUnderGlobal = describeAvailability(row({
    family: 'codex',
    configured: 'enabled',
    effective: 'disabled',
    source: 'global',
    reason: 'global ceiling enforced',
    updatedBy: 'admin'
  }), false)
  assert.match(wsEnabledUnderGlobal, /Disabled globally by operator policy/i)
  assert.match(wsEnabledUnderGlobal, /global disable is authoritative/i)

  const wsExplicitlyEnabled = describeAvailability(row({
    family: 'codex',
    configured: 'enabled',
    effective: 'enabled',
    source: 'workspace',
    updatedBy: 'admin'
  }))
  assert.match(wsExplicitlyEnabled, /Explicitly enabled for this workspace/i)
})

test('an unenforced "until" is never presented as an expiry', () => {
  // The value is stored and echoed back, but nothing compares it against the clock; a panel that
  // said "lifts at ..." would promise a reset that never happens.
  const unenforced = describeUntil(row({ configured: 'disabled', effective: 'disabled', until: '2026-09-10T08:00:00Z' }))
  assert.ok(unenforced)
  assert.match(unenforced, /not enforced/i)
  assert.match(unenforced, /stays until resumed/i)
  assert.doesNotMatch(unenforced, /^Scheduled/)

  const enforced = describeUntil(row({ until: '2026-09-10T08:00:00Z', untilEnforced: true }))
  assert.match(String(enforced), /Scheduled to lift at 2026-09-10T08:00:00Z/)

  assert.equal(describeUntil(row()), null)
})

test('the panel states that a change affects future dispatch, and that there is no global scope yet', () => {
  const markup = renderToStaticMarkup(React.createElement(FamilyAvailabilityPanel, {
    workspacesState: 'ready',
    workspaces: [{ id: 'ws-1', title: 'Codorq Runtime' }],
    selectedWorkspaceId: 'ws-1'
  }))
  assert.match(markup, /future autonomous\s+dispatch only/)
  assert.match(markup, /never stops work an agent is already doing/)
  // Before data arrives the panel must not draw a table of guesses.
  assert.doesNotMatch(markup, /family-availability-table/)
  assert.match(markup, /Loading family availability/)
})

test('a provider suppression offers a direct clear that says what it re-opens', () => {
  const actions = buildAttentionSignalActions(signal({
    capacity: {
      provider: 'claude',
      kind: 'organization_spend_limit',
      scope: 'family',
      family: 'claude',
      agentId: 'claude-1',
      clearRequired: true,
      subjectPresent: true
    }
  }))
  const clear = actions.find((action) => action.key === 'capacity-clear')
  assert.ok(clear, 'a provider_capacity signal carries a clear action')
  assert.equal(clear.kind, 'capacity-clear')
  assert.match(clear.label, /Resume dispatch/)
  assert.match(String((clear as { confirmMessage?: string }).confirmMessage), /the claude family/)
  assert.match(String((clear as { confirmMessage?: string }).confirmMessage), /no timed reset/)
  assert.match(String((clear as { confirmMessage?: string }).confirmMessage), /does not restart work that was already stopped/)
  assert.equal(clear.disabledReason, undefined)
})

test('a timed suppression says it would lift on its own, and an agentless one refuses honestly', () => {
  const timed = buildAttentionSignalActions(signal({
    capacity: {
      provider: 'antigravity',
      kind: 'individual_quota',
      scope: 'agent',
      family: 'antigravity',
      agentId: 'ag-1',
      nextRetryAt: '2026-09-09T10:00:00Z',
      clearRequired: false,
      subjectPresent: true
    }
  })).find((action) => action.key === 'capacity-clear')
  assert.match(String((timed as { confirmMessage?: string }).confirmMessage), /resume on its own after 2026-09-09T10:00:00Z/)

  const agentless = buildAttentionSignalActions(signal({
    capacity: {
      provider: 'claude',
      kind: 'organization_spend_limit',
      scope: 'family',
      family: 'claude',
      clearRequired: true,
      subjectPresent: false
    }
  })).find((action) => action.key === 'capacity-clear')
  assert.match(String(agentless?.disabledReason), /no agent to send the clearance to/i)

  const noRecord = buildAttentionSignalActions(signal()).find((action) => action.key === 'capacity-clear')
  assert.match(String(noRecord?.disabledReason), /no suppression record/i)
})

test('a card drops its workspace label only when the scope already names that workspace', () => {
  const scoped = attentionSignalToInboxItem(signal(), { scopeWorkspaceId: 'ws-1' })
  assert.equal(scoped.source, undefined, 'the scope header already names this workspace')

  const allScopes = attentionSignalToInboxItem(signal())
  assert.equal(allScopes.source, 'Codorq Runtime')

  const otherWorkspace = attentionSignalToInboxItem(
    signal({ workspaceId: 'ws-2', workspaceTitle: 'Sample design catalog' }),
    { scopeWorkspaceId: 'ws-1' }
  )
  assert.equal(otherWorkspace.source, 'Sample design catalog', 'a card from elsewhere keeps its provenance')

  const inbox = buildOperatorInbox({ signals: [signal()], scopeWorkspaceId: 'ws-1' })
  const items = [...inbox.actionRequired, ...inbox.leadRuntimeQueue, ...inbox.progress, ...inbox.diagnostics]
  assert.ok(items.length > 0, 'the signal reached a surface')
  for (const item of items) assert.equal(item.source, undefined)
})

test('every class these surfaces render has a rule behind it', () => {
  // A class with no rule is not a cosmetic problem: an unstyled visually-hidden label once rendered
  // as visible text and blew a hierarchy row apart (task 45f8b709).
  for (const selector of [
    '.family-availability-panel',
    '.family-availability-table',
    '.family-availability-enabled',
    '.family-availability-disabled',
    '.family-availability-inherit',
    '.cockpit-attention-item-capacity',
    '.cockpit-inspector-conversation'
  ]) {
    assert.ok(css.includes(`${selector} `) || css.includes(`${selector},`) || css.includes(`${selector}{`),
      `${selector} is used in markup but has no rule in styles.css`)
  }
})

test('the conversation route reaches one agent without a second workspace label', async (t) => {
  const agentsTab = readFileSync(join(repoRoot, 'web/src/AgentsTab.tsx'), 'utf-8')
  assert.match(agentsTab, /route\?\.startsWith\('conversation\/'\)/, 'the agents tab reads the conversation route')
  assert.match(agentsTab, /openConversationForAgentId=\{routedConversationAgentId\}/)

  const inspector = readFileSync(join(repoRoot, 'web/src/cockpit/inspector/AgentInspectorPanel.tsx'), 'utf-8')
  assert.match(inspector, /Open conversation/, 'the inspector offers the affordance')
  // The inspector already prints the workspace once in its own dl; the affordance must not add
  // another copy of it.
  const button = inspector.slice(inspector.indexOf('cockpit-inspector-conversation'), inspector.indexOf('cockpit-inspector-dl'))
  assert.doesNotMatch(button, /workspaceTitle/, 'the affordance carries no workspace label of its own')

  const target: NamespaceAgentEntry = {
    id: 'agent-a', workspaceId: 'ws-a', workspaceTitle: 'Workspace A', namespace: 'work',
    displayName: 'cx-alpha', family: 'codex', roles: ['dev'], isLead: false, status: 'active',
    registeredAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z',
    queueDepth: 0, terminalBinding: null
  }
  const otherWorkspace = { ...target, workspaceId: 'ws-b', workspaceTitle: 'Workspace B', displayName: 'cx-other-workspace' }
  const otherNamespace = { ...target, namespace: 'personal', displayName: 'cx-other-namespace' }
  const collisions = [otherWorkspace, otherNamespace]
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  const doc = dom.window.document
  const globals = ['React', 'window', 'document', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  const requests: Array<{ method: string; url: URL }> = []
  const fetchFixture: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request?.url ?? String(input), dom.window.location.href)
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    requests.push({ method, url })
    if (method !== 'GET' || url.origin !== dom.window.location.origin || url.pathname !== '/api/conversation') {
      throw new Error(`Unexpected Roster request: ${method} ${url.pathname}`)
    }
    return Response.json({ ok: true, messages: [], hasOlder: false })
  }
  Object.defineProperties(globalThis, {
    // SidePanel relies on the React binding for JSX in the Node test runner.
    React: { configurable: true, value: React },
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: doc },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    fetch: { configurable: true, value: fetchFixture },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true }
  })
  const root = createRoot(doc.getElementById('root')!)
  const render = (agents: NamespaceAgentEntry[]) => act(async () => {
    root.render(React.createElement(ToastProvider, null, React.createElement(AgentRoster, {
      agents, namespace: target.namespace, workspaceScope: target.workspaceId,
      onSelect: () => {}, openConversationForAgentId: target.id
    })))
  })
  try {
    // Keep the initial reader request independent of wall-clock polling.
    t.mock.timers.enable({ apis: ['setInterval'] })
    const schedulePoll = t.mock.method(globalThis, 'setInterval')
    const clearPoll = t.mock.method(globalThis, 'clearInterval')

    await render(collisions)
    assert.equal(doc.querySelector('[role="dialog"]'), null, 'same-ID rows outside the scope do not open a drawer')
    assert.equal(requests.length, 0, 'same-ID rows outside the scope do not start a reader')
    // The existing rows already have their display intervals. Opening the drawer adds the reader's.
    const intervalBoundary = schedulePoll.mock.callCount()

    // Keep one row per workspace and ID in each render, as the roster table expects.
    await render([otherWorkspace, target])
    const labels = Array.from(doc.querySelectorAll('[role="dialog"]'), dialog => dialog.getAttribute('aria-label'))
    assert.deepEqual(labels, ['Conversation with cx-alpha'])
    assert.equal(requests.length, 1)
    const [{ method, url }] = requests
    assert.equal(method, 'GET')
    assert.equal(`${url.origin}${url.pathname}`, 'http://localhost/api/conversation')
    assert.deepEqual([...url.searchParams].sort(), [
      ['agentId', target.id], ['namespace', target.namespace], ['workspaceId', target.workspaceId]
    ])
    const readerPolls = schedulePoll.mock.calls.slice(intervalBoundary)
    assert.equal(readerPolls.length, 1, 'the reader starts one polling interval')
    const [{ result: poll }] = readerPolls
    assert.ok(poll !== undefined, 'the polling interval has a handle')
    const readerClears = () => clearPoll.mock.calls.filter(({ arguments: [handle] }) => handle === poll)
    assert.equal(readerClears().length, 0, 'the interval is still scheduled while the drawer is open')

    const requestBoundary = requests.length
    await render(collisions)
    assert.equal(doc.querySelector('[role="dialog"]'), null, 'the drawer closes when only out-of-scope matches remain')
    assert.equal(readerClears().length, 1, 'the reader clears its interval on removal')
    assert.deepEqual(requests.slice(requestBoundary), [], 'losing the eligible row does not start a reader for a collision')
    assert.deepEqual(requests.filter(({ method }) => method !== 'GET'), [], 'route resolution does not write')
  } finally {
    try {
      await act(async () => root.unmount())
    } finally {
      t.mock.restoreAll()
      t.mock.timers.reset()
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      }
      dom.window.close()
    }
  }
})

test('FamilyAvailabilityPanel prevents stale workspace rows from remaining actionable during rapid switch, load, and apply', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/'
  })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))

  type Deferred = {
    promise: Promise<Response>
    resolve: (res: Response) => void
  }
  const createDeferred = (): Deferred => {
    let resolve!: (res: Response) => void
    const promise = new Promise<Response>((r) => { resolve = r })
    return { promise, resolve }
  }

  const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })

  const deferredRequests = new Map<string, Deferred[]>()
  let mockPolicyPostError: string | null = null
  const postedPolicies: Array<{ scope: string; workspaceId?: string; family: string; mode?: string }> = []

  const getOrCreateDeferred = (key: string): Deferred => {
    const d = createDeferred()
    const list = deferredRequests.get(key) || []
    list.push(d)
    deferredRequests.set(key, list)
    return d
  }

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
        if (url.startsWith('/api/admin/agent-family-availability')) {
          const parsed = new URL(url, 'http://localhost')
          const wsId = parsed.searchParams.get('workspaceId') || 'unknown'
          const d = getOrCreateDeferred(`get-${wsId}`)
          return d.promise
        }
        if (url.startsWith('/api/agent-family-policy')) {
          if (mockPolicyPostError) {
            return Promise.resolve(new Response(JSON.stringify({ error: mockPolicyPostError }), {
              status: 403,
              headers: { 'Content-Type': 'application/json' }
            }))
          }
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
          postedPolicies.push(body)
          return Promise.resolve(jsonResponse({ ok: true }))
        }
        throw new Error(`Unexpected fetch to ${url}`)
      }
    }
  })

  const container = dom.window.document.getElementById('root')!
  const root = createRoot(container)

  const workspaces = [
    { id: 'ws-1', title: 'Workspace One' },
    { id: 'ws-2', title: 'Workspace Two' },
    { id: 'ws-3', title: 'Workspace Three' }
  ]

  try {
    // 1. Initial mount on ws-1 (do not resolve ws-1 yet)
    await act(async () => {
      root.render(React.createElement(FamilyAvailabilityPanel, { workspaces, workspacesState: 'ready', selectedWorkspaceId: 'ws-1' }))
      await Promise.resolve()
    })

    assert.match(container.textContent || '', /Loading family availability/)
    assert.equal(container.querySelectorAll('[data-testid^="family-availability-"]').length, 0)

    const ws1InitialDeferred = deferredRequests.get('get-ws-1')?.shift()
    assert.ok(ws1InitialDeferred, 'GET for ws-1 requested on mount')

    // 2. Select ws-2 in dropdown while ws-1 is still in flight (rapid switch)
    const select = container.querySelector<HTMLSelectElement>('#family-availability-workspace')!
    assert.ok(select, 'workspace select present')

    await act(async () => {
      select.value = 'ws-2'
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })

    const ws2Deferred = deferredRequests.get('get-ws-2')?.shift()
    assert.ok(ws2Deferred, 'GET for ws-2 requested after switch')

    // Late-resolving ws-1 response arrives AFTER ws-2 switch is already in flight:
    // It must be safely ignored because cancelled, never rendering ws-1 rows under ws-2!
    await act(async () => {
      ws1InitialDeferred.resolve(jsonResponse({
        ok: true,
        workspaceId: 'ws-1',
        globalScopeSupported: true,
        appliesTo: 'ws-1',
        globalFamilies: [{ family: 'claude', enabled: true, configured: 'enabled' }],
        families: [
          { family: 'claude', configured: 'disabled', effective: 'disabled', source: 'workspace' }
        ]
      }))
      await Promise.resolve()
    })

    assert.equal(
      container.querySelectorAll('[data-testid="family-availability-claude"]').length,
      0,
      'late-resolving ws-1 response does not render when ws-2 switch is in flight'
    )
    assert.match(container.textContent || '', /Loading family availability/)

    // Now resolve ws-2
    await act(async () => {
      ws2Deferred.resolve(jsonResponse({
        ok: true,
        workspaceId: 'ws-2',
        globalScopeSupported: true,
        appliesTo: 'ws-2',
        globalFamilies: [{ family: 'claude', enabled: true, configured: 'enabled' }],
        families: [
          { family: 'claude', configured: 'inherit', effective: 'enabled', source: 'default' }
        ]
      }))
      await Promise.resolve()
    })

    // ws-2 is now rendered
    const ws2Row = container.querySelector('[data-testid="family-availability-claude"]')
    assert.ok(ws2Row, 'ws-2 claude row rendered')
    assert.match(ws2Row.textContent || '', /inherit/)

    // 3. Test apply mutation safety on current workspace ws-2
    const disableBtn = Array.from(ws2Row.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Disable here'))
    assert.ok(disableBtn, 'Disable here button exists for ws-2 row')

    await act(async () => {
      disableBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    assert.equal(postedPolicies.length, 1)
    assert.equal(postedPolicies[0].scope, 'workspace')
    assert.equal(postedPolicies[0].workspaceId, 'ws-2', 'mutation must target current workspace ws-2')
    assert.equal(postedPolicies[0].family, 'claude')
    assert.equal(postedPolicies[0].mode, 'disabled')

    // While apply reload is in-flight:
    const ws2Reload = deferredRequests.get('get-ws-2')?.shift()
    assert.ok(ws2Reload, 'ws-2 reload requested after policy change')
    assert.ok(select.disabled, 'workspace select is disabled while policy mutation is pending')
    assert.ok(disableBtn.disabled, 'action buttons are disabled while policy mutation is pending')
    assert.equal(disableBtn.getAttribute('aria-busy'), 'true', 'action button indicates aria-busy while pending')

    await act(async () => {
      ws2Reload.resolve(jsonResponse({
        ok: true,
        workspaceId: 'ws-2',
        globalScopeSupported: true,
        appliesTo: 'ws-2',
        globalFamilies: [{ family: 'claude', enabled: true, configured: 'enabled' }],
        families: [
          { family: 'claude', configured: 'disabled', effective: 'disabled', source: 'workspace' }
        ]
      }))
      await Promise.resolve()
    })

    assert.match(container.textContent || '', /disabled for this workspace/)

    // 4. Scope-mismatch test with busy === false (proving non-vacuity of view.workspaceId === workspaceId):
    // Switch from ws-2 to ws-3 while view holds ws-2 data
    await act(async () => {
      select.value = 'ws-3'
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })

    const ws3FailDeferred = deferredRequests.get('get-ws-3')?.shift()
    assert.ok(ws3FailDeferred, 'GET for ws-3 requested')

    // Simulate fetch failure on ws-3 (e.g. network/server error).
    // In FamilyAvailabilityPanel: catch sets error and finally sets busy = false.
    await act(async () => {
      ws3FailDeferred.resolve(new Response(JSON.stringify({ error: 'Network error fetching ws-3' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      }))
      await Promise.resolve()
    })

    // At this point: busy is FALSE, workspaceId is 'ws-3', but view still holds 'ws-2' data.
    // The scope guard (view.workspaceId === workspaceId) must prevent rendering the stale ws-2 rows!
    assert.match(container.textContent || '', /Network error fetching ws-3/)
    assert.equal(
      container.querySelectorAll('[data-testid="family-availability-claude"]').length,
      0,
      'stale ws-2 rows must NOT render when ws-3 fetch fails and busy is false'
    )

    // 5. Finding 5ca2ce71: Verify failure state does NOT announce Loading indefinitely, and test local Retry button:
    assert.doesNotMatch(
      container.textContent || '',
      /Loading family availability/,
      'failed load stops announcing Loading family availability indefinitely'
    )
    const retryBtn = container.querySelector<HTMLButtonElement>('.family-availability-retry-btn')
    assert.ok(retryBtn, 'Retry button is rendered on failed load')
    assert.equal(retryBtn.textContent?.trim(), 'Retry')

    // Click Retry without changing workspace or remounting:
    await act(async () => {
      retryBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    const ws3RetryDeferred = deferredRequests.get('get-ws-3')?.shift()
    assert.ok(ws3RetryDeferred, 'clicking Retry issues new GET for ws-3')
    assert.match(container.textContent || '', /Loading family availability/)

    // Resolve retry successfully with ws-3 data:
    await act(async () => {
      ws3RetryDeferred.resolve(jsonResponse({
        ok: true,
        workspaceId: 'ws-3',
        globalScopeSupported: true,
        appliesTo: 'ws-3',
        globalFamilies: [{ family: 'claude', enabled: true, configured: 'enabled' }],
        families: [
          { family: 'claude', configured: 'disabled', effective: 'disabled', source: 'workspace' }
        ]
      }))
      await Promise.resolve()
    })

    // Verify table is mounted and shows ws-3 data, error panel is gone:
    assert.equal(container.querySelector('.family-availability-error-panel'), null)
    const ws3ClaudeRow = container.querySelector('[data-testid="family-availability-claude"]')
    assert.ok(ws3ClaudeRow, 'ws-3 claude row renders after successful retry')
    assert.match(ws3ClaudeRow.textContent || '', /disabled/)

    // 6. Finding 0b5a3ad7: Test authorization-denied mutation and pessimistic rollback:
    const returnInheritBtn = Array.from(ws3ClaudeRow.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('Return to inherit'))
    assert.ok(returnInheritBtn, 'Return to inherit button exists')

    // Configure fetch mock to reject next policy post with 403
    mockPolicyPostError = 'Operator or admin authority is required'

    await act(async () => {
      returnInheritBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })

    // Verify error alert is rendered and table retains previous configured state (pessimistic update)
    assert.match(container.textContent || '', /Operator or admin authority is required/)
    assert.match(ws3ClaudeRow.textContent || '', /disabled/, 'row state is retained/rolled back on mutation rejection')
    assert.equal(returnInheritBtn.disabled, false, 'button is re-enabled after failed mutation')

    // Reset error mock
    mockPolicyPostError = null
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.window.close()
    for (const key of globals) {
      if (previous[key]) {
        Object.defineProperty(globalThis, key, previous[key]!)
      } else {
        delete (globalThis as any)[key]
      }
    }
  }
})

test('Agent views expose intentional family-policy disables, distinguishing them from provider capacity suppression and individual pause', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="inspector-root"></div><table><tbody id="table-body"></tbody></table></body></html>', {
    url: 'http://localhost/'
  })
  const globals = ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'MouseEvent', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))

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
      value: (input: string | URL | Request) => {
        const url = String(input)
        if (url.startsWith('/api/workspaces/agents')) {
          return Promise.resolve(new Response(JSON.stringify({
            ok: true,
            agents: [
              {
                id: 'claude-1',
                workspaceId: 'ws-1',
                workspaceTitle: 'Codorq Runtime',
                family: 'claude',
                displayName: 'claude-1',
                roles: ['backend_dev'],
                isLead: false,
                registeredAt: new Date().toISOString(),
                model: 'claude-3-7-sonnet',
                familyPolicy: {
                  effective: false,
                  effectiveMode: 'disabled',
                  configuredGlobal: false,
                  configuredWorkspace: 'disabled',
                  source: 'global',
                  reason: 'Emergency provider pause'
                }
              }
            ]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
        }
        if (url.startsWith('/api/terminal/binding')) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, binding: null }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          }))
        }
        return Promise.resolve(new Response('{}', { status: 200 }))
      }
    }
  })

  const tbody = dom.window.document.getElementById('table-body')!
  const root = createRoot(tbody)

  try {
    // 1. AgentRosterRow: Coexistence of global policy disable, provider capacity suppression, individual pause, and active task
    const testAgent: NamespaceAgentEntry = {
      id: 'claude-test-1',
      workspaceId: 'ws-1',
      workspaceTitle: 'Codorq Runtime',
      family: 'claude',
      displayName: 'Claude #1',
      logicalName: 'Claude #1',
      operatorLabel: 'Claude #1',
      operatorCallsign: 'Claude #1',
      roles: ['backend_dev'],
      isLead: false,
      registeredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      model: 'claude-3-7-sonnet',
      status: 'active',
      isLive: true,
      sessionId: 'sess-1',
      queueDepth: 0,
      currentTaskTitle: 'Fix issue 123',
      paused: true,
      capacitySuppression: {
        active: true,
        reason: 'Provider rate limit exceeded',
        nextRetryAt: 'in 5m'
      },
      familyPolicy: {
        effective: false,
        effectiveMode: 'disabled',
        configuredGlobal: false,
        configuredWorkspace: 'inherit',
        source: 'global',
        reason: 'Global cost ceiling reached'
      }
    }

    await act(async () => {
      root.render(
        React.createElement(ToastProvider, null,
          React.createElement(AgentRosterRow, {
            agent: testAgent,
            isSelected: false,
            onSelect: () => {}
          })
        )
      )
      await Promise.resolve()
    })

    // Assert that all distinct indicators coexist cleanly and without collision:
    // (a) Operator policy disable is rendered as configuration
    const policyStatus = tbody.querySelector('[data-testid="family-policy-status"]')
    assert.ok(policyStatus, 'family policy status pill is rendered')
    assert.match(policyStatus.textContent || '', /globally disabled/)
    assert.match(policyStatus.getAttribute('title') || '', /Global cost ceiling reached/)

    // (b) Provider capacity suppression is rendered as provider incident
    const capacityPill = tbody.querySelector('.status-capacity-paused')
    assert.ok(capacityPill, 'provider capacity paused pill is rendered separately')
    assert.match(tbody.querySelector('.capacity-suppression-status')?.textContent || '', /capacity paused/)

    // (c) Active task title is retained
    assert.match(tbody.querySelector('.active-task')?.textContent || '', /Fix issue 123/)

    // (d) Family chip has policy disabled indicator and tooltip
    const familyChip = tbody.querySelector('.family-chip')
    assert.ok(familyChip?.classList.contains('family-policy-disabled'))
    assert.match(familyChip?.getAttribute('title') || '', /disabled by global policy: Global cost ceiling reached/)

    // 2. Cockpit AgentInspectorPanel: renders policy eligibility and detailed policy restriction
    const inspectorContainer = dom.window.document.getElementById('inspector-root')!
    const inspectorRoot = createRoot(inspectorContainer)

    await act(async () => {
      inspectorRoot.render(
        React.createElement(ToastProvider, null,
          React.createElement(CockpitAgentInspectorPanel, {
            agentId: 'claude-1',
            workspaceId: 'ws-1'
          })
        )
      )
    })

    for (let i = 0; i < 20; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      })
      if (inspectorContainer.querySelector('[data-testid="inspector-family-policy"]')) break
    }
    const policyBadge = inspectorContainer.querySelector('[data-testid="inspector-family-policy"]')
    assert.ok(policyBadge, 'inspector family policy badge rendered')
    assert.match(policyBadge.textContent || '', /policy: globally disabled/)

    const policyDetail = inspectorContainer.querySelector('[data-testid="inspector-family-policy-detail"]')
    assert.ok(policyDetail, 'inspector family policy detail rendered')
    assert.match(policyDetail.textContent || '', /Disabled globally by operator policy — global disable is authoritative\. Reason: Emergency provider pause/)

    await act(async () => {
      inspectorRoot.unmount()
    })
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.window.close()
    for (const key of globals) {
      if (previous[key]) {
        Object.defineProperty(globalThis, key, previous[key]!)
      } else {
        delete (globalThis as any)[key]
      }
    }
  }
})

test('availability starts on the selected nonfirst workspace and sends an explicit switched target', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const previous = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = []
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ url, body })
    if (url.startsWith('/api/admin/agent-family-availability?')) {
      const workspaceId = new URL(url, 'http://localhost').searchParams.get('workspaceId')
      return json({ workspaceId, globalScopeSupported: false, families: [row()] })
    }
    if (url === '/api/agent-family-policy') return json({ ok: true })
    throw new Error(`Unexpected ${url}`)
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, writable: true, value: dom.window }, document: { configurable: true, writable: true, value: dom.window.document },
    navigator: { configurable: true, writable: true, value: dom.window.navigator }, HTMLElement: { configurable: true, writable: true, value: dom.window.HTMLElement },
    fetch: { configurable: true, writable: true, value: fetchMock }, IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true }
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => {
      root.render(React.createElement(FamilyAvailabilityPanel, { workspacesState: 'ready', selectedWorkspaceId: 'ws-b', workspaces: [{ id: 'ws-a', title: 'A' }, { id: 'ws-b', title: 'B' }] }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    const select = dom.window.document.querySelector<HTMLSelectElement>('#family-availability-workspace')!
    assert.equal(select.value, 'ws-b')
    assert.ok(requests.some(request => request.url.includes('workspaceId=ws-b')))
    assert.match(dom.window.document.body.textContent || '', /global scope: ws-b/)
    await act(async () => { select.value = 'ws-a'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); await new Promise(resolve => setTimeout(resolve, 0)) })
    const button = [...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find(entry => entry.textContent === 'Disable here')!
    assert.ok(button && !button.disabled)
    await act(async () => { button.click(); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(requests.find(request => request.url === '/api/agent-family-policy')?.body?.workspaceId, 'ws-a')
    assert.equal(requests.find(request => request.url === '/api/agent-family-policy')?.body?.scope, 'workspace')
  } finally {
    await act(async () => root.unmount())
    for (const key of keys) { const descriptor = previous[key]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    dom.window.close()
  }
})
