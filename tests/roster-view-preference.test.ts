// Coverage for task d2f5cf33: a filter or segmented control an operator sets explicitly must come
// back on the next visit to the same page and workspace, must not follow them into a workspace
// where it hides everything, and must be resettable. The storage contract is asserted directly,
// and the behaviour that matters -- return navigation, workspace switch, empty-result widening and
// reset -- is asserted by rendering AgentRoster against JSDOM the way a browser drives it.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { AgentRoster } from '../web/src/agents/AgentRoster.js'
import { ToastProvider } from '../web/src/useToast.js'
import {
  VIEW_PREFERENCE_PREFIX,
  clearViewPreferences,
  readViewPreference,
  viewPreferenceKey,
  writeViewPreference
} from '../web/src/shared/viewPreference.js'
import type { NamespaceAgentEntry } from '../web/src/types.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const FILTERS = ['active', 'stale', 'dead', 'all'] as const

function agent(overrides: Partial<NamespaceAgentEntry> = {}): NamespaceAgentEntry {
  return {
    id: 'claude-alpha-1',
    workspaceId: 'alpha',
    workspaceTitle: 'Alpha',
    family: 'claude',
    roles: ['dev'],
    status: 'active',
    isLive: true,
    isLead: false,
    createdAt: '2026-09-18T00:00:00.000Z',
    updatedAt: '2026-09-18T00:00:00.000Z',
    lastHeartbeatAt: new Date().toISOString(),
    ...overrides
  } as NamespaceAgentEntry
}

class FakeResizeObserver {
  observe(): void {}
  disconnect(): void {}
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/app#agents'
  })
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
  const restore = () => {
    for (const key of globals) {
      const descriptor = previous[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
  return { dom, container, restore }
}

function chipByLabel(container: Element, label: string): HTMLButtonElement {
  const chips = Array.from(container.querySelectorAll('.filter-chips button')) as HTMLButtonElement[]
  const chip = chips.find((button) => (button.textContent || '').startsWith(label))
  assert.ok(chip, `expected a roster chip labelled ${label}`)
  return chip
}

function activeChipLabel(container: Element): string {
  const chips = Array.from(container.querySelectorAll('.filter-chips button')) as HTMLButtonElement[]
  const active = chips.filter((button) => button.className.includes('active'))
  assert.equal(active.length, 1, 'exactly one roster chip carries the active class')
  assert.equal(active[0].getAttribute('aria-pressed'), 'true')
  return (active[0].textContent || '').trim().replace(/\s*\(\d+\)$/, '')
}

async function renderRoster(container: Element, agents: NamespaceAgentEntry[], workspaceScope?: string) {
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(
      ToastProvider,
      null,
      React.createElement(AgentRoster, { agents, workspaceScope, onSelect: () => undefined })
    ))
  })
  return root
}

test('AgentRoster keeps an older agent with no display name visible and starts with an empty editor', async () => {
  const { container, restore } = setupDom()
  try {
    const root = await renderRoster(container, [
      agent({ id: 'legacy-agent' }),
      agent({ id: 'current-agent', displayName: 'current-dev' })
    ], 'alpha')
    try {
      const field = container.querySelector<HTMLInputElement>('[aria-label="Display name for legacy-agent in roster"]')
      assert.ok(field)
      assert.equal(field.value, '')
      assert.equal(field.disabled, false)
      const row = field.closest('tr')
      assert.equal(row?.querySelector('.backend-agent-id-muted')?.textContent, 'legacy-agent')
      const save = row?.querySelector<HTMLButtonElement>('[aria-label="Save display name for legacy-agent in roster"]')
      assert.ok(save)
      assert.equal(save.disabled, true)
      const namedField = container.querySelector<HTMLInputElement>('[aria-label="Display name for current-agent in roster"]')
      assert.equal(namedField?.value, 'current-dev')
    } finally {
      await act(async () => root.unmount())
    }
  } finally {
    restore()
  }
})

test('viewPreferenceKey separates page, control and workspace scope', () => {
  assert.equal(viewPreferenceKey('agents', 'roster-filter', 'alpha'), `${VIEW_PREFERENCE_PREFIX}.agents.roster-filter.alpha`)
  assert.equal(viewPreferenceKey('agents', 'roster-filter'), `${VIEW_PREFERENCE_PREFIX}.agents.roster-filter.@global`)
  assert.notEqual(
    viewPreferenceKey('agents', 'roster-filter', 'alpha'),
    viewPreferenceKey('agents', 'roster-filter', 'beta'),
    'two workspaces must not share one stored selection'
  )
})

test('a stored value outside the control options resolves to the default', () => {
  const { restore } = setupDom()
  try {
    const key = viewPreferenceKey('agents', 'roster-filter', 'alpha')
    writeViewPreference(key, 'stale')
    assert.equal(readViewPreference(key, FILTERS, 'active'), 'stale')
    writeViewPreference(key, 'retired-in-an-older-build')
    assert.equal(readViewPreference(key, FILTERS, 'active'), 'active')
    assert.equal(readViewPreference(viewPreferenceKey('agents', 'roster-filter', 'never-set'), FILTERS, 'active'), 'active')
  } finally {
    restore()
  }
})

test('clearViewPreferences removes only view preferences and announces the reset', () => {
  const { dom, restore } = setupDom()
  try {
    writeViewPreference(viewPreferenceKey('agents', 'roster-filter', 'alpha'), 'all')
    writeViewPreference(viewPreferenceKey('logs', 'level'), 'warn')
    dom.window.localStorage.setItem('codorq-theme', 'light')
    let announced = 0
    dom.window.addEventListener('codorq:view-preferences-reset', () => { announced += 1 })

    assert.equal(clearViewPreferences(), 2)
    assert.equal(announced, 1, 'mounted controls are told to re-read, not left showing a cleared value')
    assert.equal(dom.window.localStorage.getItem('codorq-theme'), 'light', 'theme is not a view preference')
    assert.equal(readViewPreference(viewPreferenceKey('agents', 'roster-filter', 'alpha'), FILTERS, 'active'), 'active')
  } finally {
    restore()
  }
})

test('AgentRoster restores the last explicit filter for the same workspace on return navigation', async () => {
  const { container, restore } = setupDom()
  try {
    const agents = [agent(), agent({ id: 'claude-alpha-2', status: 'expired', isLive: false })]
    const first = await renderRoster(container, agents, 'alpha')
    assert.equal(activeChipLabel(container), 'Live or not ended')

    await act(async () => { chipByLabel(container, 'Ended / transport lost').click() })
    assert.equal(activeChipLabel(container), 'Ended / transport lost')

    await act(async () => first.unmount())
    const second = await renderRoster(container, agents, 'alpha')
    assert.equal(activeChipLabel(container), 'Ended / transport lost', 'the explicit selection survives leaving and returning to the page')
    await act(async () => second.unmount())
  } finally {
    restore()
  }
})

test('AgentRoster keeps one selection per workspace and does not carry it across a switch', async () => {
  const { container, restore } = setupDom()
  try {
    const alphaAgents = [agent(), agent({ id: 'claude-alpha-2', status: 'expired', isLive: false })]
    const betaAgents = [agent({ id: 'claude-beta-1', workspaceId: 'beta', workspaceTitle: 'Beta' })]

    const alpha = await renderRoster(container, alphaAgents, 'alpha')
    await act(async () => { chipByLabel(container, 'Ended / transport lost').click() })
    await act(async () => alpha.unmount())

    const beta = await renderRoster(container, betaAgents, 'beta')
    assert.equal(activeChipLabel(container).startsWith('Live or not ended'), true, 'a workspace with no stored selection opens on its own default')
    await act(async () => beta.unmount())

    const alphaAgain = await renderRoster(container, alphaAgents, 'alpha')
    assert.equal(activeChipLabel(container), 'Ended / transport lost', 'the other workspace keeps its own selection')
    await act(async () => alphaAgain.unmount())
  } finally {
    restore()
  }
})

test('AgentRoster widens a restored filter that would render an empty roster, and leaves an explicit click alone', async () => {
  const { container, restore } = setupDom()
  try {
    writeViewPreference(viewPreferenceKey('agents', 'roster-filter', 'gamma'), 'dead')
    const liveOnly = [agent({ id: 'claude-gamma-1', workspaceId: 'gamma', workspaceTitle: 'Gamma' })]

    const root = await renderRoster(container, liveOnly, 'gamma')
    assert.equal(activeChipLabel(container).startsWith('All'), true, 'a restored filter matching nothing falls back to the widest view')
    // Finding 403b125f: widening is a rendering decision the page makes on the operator's behalf.
    // Storing it would mean one visit at a moment when nothing is dead permanently rewrites a
    // choice the operator made, and AC1 would stop holding for that workspace from then on.
    assert.equal(
      readViewPreference(viewPreferenceKey('agents', 'roster-filter', 'gamma'), FILTERS, 'active'),
      'dead',
      'the automatic widening must not overwrite the stored selection'
    )

    await act(async () => { chipByLabel(container, 'Ended / transport lost').click() })
    assert.equal(activeChipLabel(container), 'Ended / transport lost', 'an explicit click to an empty filter is an answer, not a blank screen to fix')
    await act(async () => root.unmount())

    // And the choice is still there on the next visit, which is the behaviour AC1 promises.
    const again = await renderRoster(container, liveOnly, 'gamma')
    assert.equal(
      readViewPreference(viewPreferenceKey('agents', 'roster-filter', 'gamma'), FILTERS, 'active'),
      'dead',
      'the stored selection survives a workspace that has nothing matching it today'
    )
    await act(async () => again.unmount())
  } finally {
    restore()
  }
})

test('an explicit click on All does store All, so widening and choosing stay distinguishable', async () => {
  const { container, restore } = setupDom()
  try {
    writeViewPreference(viewPreferenceKey('agents', 'roster-filter', 'delta'), 'dead')
    const agents = [agent({ id: 'claude-delta-1', workspaceId: 'delta', workspaceTitle: 'Delta' })]
    const root = await renderRoster(container, agents, 'delta')

    await act(async () => { chipByLabel(container, 'All').click() })
    assert.equal(
      readViewPreference(viewPreferenceKey('agents', 'roster-filter', 'delta'), FILTERS, 'active'),
      'all',
      'an operator choosing the widest view is stored like any other explicit selection'
    )
    await act(async () => root.unmount())
  } finally {
    restore()
  }
})

test('Reset view returns a mounted roster to its default without a reload', async () => {
  const { dom, container, restore } = setupDom()
  try {
    const agents = [agent(), agent({ id: 'claude-alpha-2', status: 'expired', isLive: false })]
    const root = await renderRoster(container, agents, 'alpha')
    await act(async () => { chipByLabel(container, 'Ended / transport lost').click() })
    assert.equal(activeChipLabel(container), 'Ended / transport lost')

    await act(async () => { clearViewPreferences() })
    assert.equal(activeChipLabel(container), 'Live or not ended', 'the reset affordance restores the default in place')
    assert.equal(dom.window.localStorage.getItem(viewPreferenceKey('agents', 'roster-filter', 'alpha')), null)
    await act(async () => root.unmount())
  } finally {
    restore()
  }
})


test('a mounted roster restores the new workspace preference before considering widening', async () => {
  const { dom, container, restore } = setupDom()
  const root = createRoot(container)
  const render = async (workspaceScope: string, agents: NamespaceAgentEntry[]) => act(async () => {
    root.render(React.createElement(ToastProvider, null, React.createElement(AgentRoster, { agents, workspaceScope, onSelect: () => undefined })))
  })
  try {
    const alpha = [agent(), agent({ id: 'dead-alpha', status: 'expired', isLive: false })]
    const beta = [agent({ id: 'dead-beta', workspaceId: 'beta', status: 'expired', isLive: false })]
    writeViewPreference(viewPreferenceKey('agents', 'roster-filter', 'alpha'), 'active')
    writeViewPreference(viewPreferenceKey('agents', 'roster-filter', 'beta'), 'dead')
    await render('alpha', alpha)
    assert.equal(activeChipLabel(container), 'Live or not ended')
    await render('beta', beta)
    assert.equal(activeChipLabel(container), 'Ended / transport lost', 'do not widen using the previous workspace filter')
    await render('alpha', alpha)
    assert.equal(activeChipLabel(container), 'Live or not ended')
    assert.equal(dom.window.localStorage.getItem(viewPreferenceKey('agents', 'roster-filter', 'beta')), 'dead')
  } finally {
    await act(async () => root.unmount())
    restore()
  }
})

test('explicit empty filter names its scope count and All recovery; Reset view resets sort and filter', async () => {
  const { dom, container, restore } = setupDom()
  const root = await renderRoster(container, [agent()], 'alpha')
  try {
    await act(async () => chipByLabel(container, 'Ended / transport lost').click())
    assert.equal(activeChipLabel(container), 'Ended / transport lost')
    assert.match(container.querySelector('[role="status"]')!.textContent!, /No agents match the Ended \/ transport lost filter.*1 agent in this scope.*Choose All/)
    assert.match(chipByLabel(container, 'Ended / transport lost').textContent!, /\(0\)/)
    const sort = container.querySelector('select')!
    await act(async () => { sort.value = 'name'; sort.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    await act(async () => Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Reset view')!.click())
    assert.equal(activeChipLabel(container), 'Live or not ended')
    assert.equal(sort.value, 'role')
    assert.equal(container.querySelector('.roster-filtered-empty'), null)
    await act(async () => chipByLabel(container, 'All').click())
    assert.equal(activeChipLabel(container), 'All')
  } finally {
    await act(async () => root.unmount())
    restore()
  }
})

test('an empty initial roster widens only after agents arrive without storing the fallback', async () => {
  const { dom, container, restore } = setupDom()
  const root = createRoot(container)
  const render = async (agents: NamespaceAgentEntry[]) => act(async () => root.render(React.createElement(ToastProvider, null,
    React.createElement(AgentRoster, { agents, workspaceScope: 'alpha', onSelect: () => undefined }))))
  try {
    writeViewPreference(viewPreferenceKey('agents', 'roster-filter', 'alpha'), 'dead')
    await render([])
    assert.match(container.textContent!, /No agents registered yet/)
    await render([agent()])
    assert.equal(activeChipLabel(container), 'All')
    assert.equal(dom.window.localStorage.getItem(viewPreferenceKey('agents', 'roster-filter', 'alpha')), 'dead')
  } finally {
    await act(async () => root.unmount())
    restore()
  }
})

test('namespace switch keeps separate choices for the same workspace', async () => {
  const { container, restore } = setupDom()
  const root = createRoot(container)
  const agents = [agent(), agent({ id: 'dead-alpha', status: 'expired', isLive: false })]
  const render = async (namespace: string) => act(async () => root.render(React.createElement(ToastProvider, null,
    React.createElement(AgentRoster, { namespace, agents, workspaceScope: 'alpha', onSelect: () => undefined }))))
  try {
    await render('work')
    await act(async () => chipByLabel(container, 'Ended / transport lost').click())
    await render('home')
    assert.equal(activeChipLabel(container), 'Live or not ended')
    await act(async () => chipByLabel(container, 'All').click())
    await render('work')
    assert.equal(activeChipLabel(container), 'Ended / transport lost')
    await render('home')
    assert.equal(activeChipLabel(container), 'All')
  } finally {
    await act(async () => root.unmount())
    restore()
  }
})
