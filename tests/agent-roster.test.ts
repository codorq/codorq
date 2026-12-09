import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { NamespaceAgentEntry } from '../web/src/types.js'
import { AgentRosterControls, buildGroupedAgentRoster, countAgentsByFilter, filterAndSortAgents } from '../web/src/agents/AgentRoster.js'
import {
  AgentRosterRow,
  describeTerminalControlUnavailable,
  isAgentPaused,
  isMcpOnlyTerminalAgent
} from '../web/src/agents/AgentRosterRow.js'
import { ToastProvider } from '../web/src/useToast.js'
import { AgentInspectorPanel } from '../web/src/agents/AgentInspectorPanel.js'
import {
  buildTerminalAuditRequest,
  clampAuditLookbackMinutes,
  summarizeTerminalAudit
} from '../web/src/agents/terminalAudit.js'

function makeAgent(overrides: Partial<NamespaceAgentEntry>): NamespaceAgentEntry {
  return {
    id: overrides.id || 'agent-1',
    workspaceId: overrides.workspaceId || 'ws-1',
    workspaceTitle: overrides.workspaceTitle || 'Workspace One',
    family: overrides.family || 'codex',
    displayName: overrides.displayName || 'agent-1',
    operatorLabel: overrides.operatorLabel,
    roles: overrides.roles || ['dev'],
    isLead: overrides.isLead || false,
    status: overrides.status || 'active',
    registeredAt: overrides.registeredAt || '2026-05-25T00:00:00.000Z',
    updatedAt: overrides.updatedAt || '2026-05-25T00:00:00.000Z',
    lastHeartbeatAt: overrides.lastHeartbeatAt || overrides.updatedAt || '2026-05-25T00:00:00.000Z',
    isLive: overrides.isLive,
    queueDepth: overrides.queueDepth || 0,
    paused: overrides.paused,
    logicalName: overrides.logicalName,
    operatorCallsign: overrides.operatorCallsign,
    sessionId: overrides.sessionId,
    leadState: overrides.leadState,
    sessionUpdatedAt: overrides.sessionUpdatedAt,
    expiresAt: overrides.expiresAt,
    metadata: overrides.metadata,
    model: overrides.model,
    currentTaskTitle: overrides.currentTaskTitle,
    terminalBinding: overrides.terminalBinding
  }
}

test('agent row pause state resolves from backend paused field or metadata', () => {
  assert.equal(isAgentPaused(makeAgent({ paused: true, metadata: { paused: false } })), true)
  assert.equal(isAgentPaused(makeAgent({ paused: false, metadata: { paused: true } })), true)
  assert.equal(isAgentPaused(makeAgent({ paused: false, metadata: { paused: false } })), false)
})

test('agent row identifies MCP-only terminal fallback agents', () => {
  assert.equal(isMcpOnlyTerminalAgent(makeAgent({ metadata: { terminalMode: 'none' } })), true)
  assert.equal(isMcpOnlyTerminalAgent(makeAgent({ metadata: { terminalMode: 'manual' } })), true)
  assert.equal(isMcpOnlyTerminalAgent(makeAgent({ metadata: { terminalMode: 'non_tmux' } })), true)
  assert.equal(isMcpOnlyTerminalAgent(makeAgent({ metadata: { nonTerminal: true } })), true)
  assert.equal(isMcpOnlyTerminalAgent(makeAgent({ family: 'human' })), true)
  assert.equal(isMcpOnlyTerminalAgent(makeAgent({ metadata: { terminalMode: 'tmux' } })), false)
})

test('agent row renders no-terminal-control fallback without claiming wake support', () => {
  const agent = makeAgent({
    id: 'plain-terminal-agent',
    displayName: 'plain-terminal-agent',
    metadata: { terminalMode: 'none' },
    terminalBinding: null,
    currentTaskTitle: 'Assigned MCP task',
    queueDepth: 1
  })
  const markup = renderToStaticMarkup(createElement(ToastProvider, {
    children: createElement('table', {
      children: createElement('tbody', {
        children: createElement(AgentRosterRow, {
          agent,
          onSelect: () => {},
          isSelected: false
        })
      })
    })
  }))

  assert.ok(markup.includes('MCP work available'), 'fallback label should say MCP work remains available')
  assert.ok(markup.includes('Terminal wake unavailable'), 'fallback label should not imply prompt automation')
  assert.ok(markup.includes('terminal focus, relaunch, title repair, and prompt wake are unavailable'), 'disabled action title should explain unavailable terminal control')
  assert.ok(markup.includes('Assigned MCP task'), 'agent can still show assigned MCP work without terminal control')
})

test('terminal-control unavailable reason distinguishes MCP-only from missing binding', () => {
  assert.match(
    describeTerminalControlUnavailable(makeAgent({ metadata: { terminalMode: 'none' } })),
    /MCP work is available/
  )
  assert.match(
    describeTerminalControlUnavailable(makeAgent({ metadata: { terminalMode: 'tmux' } })),
    /No terminal binding found/
  )
})

function renderRow(agent: NamespaceAgentEntry): string {
  return renderToStaticMarkup(createElement(ToastProvider, {
    children: createElement('table', {
      children: createElement('tbody', {
        children: createElement(AgentRosterRow, { agent, onSelect: () => {}, isSelected: false })
      })
    })
  }))
}

test('agent row exposes a targeted display name field and explicit save action', () => {
  const markup = renderRow(makeAgent({ id: 'fixture-agent', displayName: 'trial-dev' }))
  assert.match(markup, /aria-label="Display name for fixture-agent in roster"/)
  assert.match(markup, /aria-label="Save display name for fixture-agent in roster"/)
  assert.match(markup, /Use letters, digits and hyphens/)
  assert.match(markup, /value="trial-dev"/)
})

test('agent row renders the per-agent context% column and flags overflow risk at/above the hard threshold', () => {
  const high = makeAgent({
    id: 'ctx-high', displayName: 'ctx-high', metadata: { terminalMode: 'tmux' },
    terminalBinding: { id: 'b1', status: 'live', tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 1, contextUsage: { pct: 82.4, source: 'claude-transcript', measuredAt: '2026-07-25T10:00:00.000Z' } }
  })
  const markupHigh = renderRow(high)
  assert.ok(markupHigh.includes('82%'), 'rounded context pct is shown')
  assert.ok(markupHigh.includes('context-overflow-risk'), 'at/above hard threshold surfaces the overflow-risk class')

  const low = makeAgent({
    id: 'ctx-low', displayName: 'ctx-low', metadata: { terminalMode: 'tmux' },
    terminalBinding: { id: 'b2', status: 'live', tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 2, contextUsage: { pct: 30, source: 'claude-transcript', measuredAt: '2026-07-25T10:00:00.000Z' } }
  })
  const markupLow = renderRow(low)
  assert.ok(markupLow.includes('30%'), 'low context pct is shown')
  assert.ok(!markupLow.includes('context-overflow-risk'), 'below hard threshold does not flag overflow risk')

  const none = makeAgent({ id: 'ctx-none', displayName: 'ctx-none', metadata: { terminalMode: 'tmux' }, terminalBinding: { id: 'b3', status: 'live', tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 3 } })
  assert.ok(renderRow(none).includes('context-cell'), 'context column present even without a sample')
})

test('agent row marks an uncalibrated context sample as unmanaged instead of a trusted pct (cbf0c7b6)', () => {
  const uncalibrated = makeAgent({
    id: 'ctx-uncal', displayName: 'ctx-uncal', metadata: { terminalMode: 'tmux' },
    terminalBinding: { id: 'b4', status: 'live', tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 4, contextUsage: { pct: 24, calibrated: false, source: 'claude-transcript', measuredAt: '2026-09-24T10:00:00.000Z' } }
  })
  const markup = renderRow(uncalibrated)
  assert.ok(markup.includes('data-testid="context-uncalibrated"'), 'the uncalibrated state is visible on the row')
  assert.ok(markup.includes('unmanaged'))
  assert.ok(!markup.includes('>24%<'), 'the untrusted pct is not shown as if it were coverage')
})

test('active filter keeps live and stale agents but excludes dead by default', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const active = makeAgent({ id: 'active', displayName: 'active', status: 'active', isLive: true, updatedAt: '2026-05-25T11:59:00.000Z' })
  const stale = makeAgent({ id: 'stale', displayName: 'stale', status: 'idle', isLive: false, updatedAt: '2026-05-25T11:00:00.000Z' })
  const dead = makeAgent({ id: 'dead', displayName: 'dead', status: 'expired', isLive: false, updatedAt: '2026-05-25T10:00:00.000Z' })

  const result = filterAndSortAgents([dead, stale, active], 'active', 'role', now)
  assert.deepEqual(result.map((agent) => agent.id), ['active', 'stale'])
})

test('roster filters count live, stale-binding, disconnected and ended agents by existing rank', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const agents = [
    makeAgent({ id: 'live', status: 'active', isLive: true, updatedAt: '2026-05-25T11:59:00.000Z' }),
    makeAgent({ id: 'binding-stale', status: 'active', isLive: true, updatedAt: '2026-05-25T11:59:00.000Z', terminalBinding: { id: 'binding', status: 'stale' } }),
    makeAgent({ id: 'disconnected', status: 'idle', isLive: false, updatedAt: '2026-05-25T11:00:00.000Z' }),
    makeAgent({ id: 'retired', status: 'expired', isLive: false, updatedAt: '2026-05-25T10:00:00.000Z' })
  ]
  assert.deepEqual(countAgentsByFilter(agents, now), { active: 3, stale: 1, dead: 1, all: 4 })
  assert.deepEqual(filterAndSortAgents(agents, 'stale', 'role', now).map(agent => agent.id), ['disconnected'])
  assert.deepEqual(filterAndSortAgents(agents, 'dead', 'role', now).map(agent => agent.id), ['retired'])
  assert.ok(filterAndSortAgents(agents, 'active', 'role', now).some(agent => agent.id === 'binding-stale'))
})

test('a reported-live agent with an unverified binding has a stale row while its filter rank is live', () => {
  const now = Date.now()
  const agent = makeAgent({
    id: 'unverified-binding', status: 'active', isLive: true,
    updatedAt: new Date(now).toISOString(),
    terminalBinding: { id: 'binding', status: 'live', availability: 'unverified' }
  })
  assert.deepEqual(countAgentsByFilter([agent], now), { active: 1, stale: 0, dead: 0, all: 1 })
  assert.deepEqual(filterAndSortAgents([agent], 'active', 'role', now).map(entry => entry.id), ['unverified-binding'])
  assert.deepEqual(filterAndSortAgents([agent], 'stale', 'role', now), [])
  const markup = renderRow(agent)
  assert.match(markup, /class="status-pill status-stale"[^>]*>stale<\/span>/)
})

test('lead pinning is scoped within each workspace group, not globally', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const freshWorker = makeAgent({ id: 'ws-a-worker', workspaceId: 'ws-a', workspaceTitle: 'A Workspace', displayName: 'fresh worker', updatedAt: '2026-05-25T11:59:00.000Z' })
  const olderLead = makeAgent({ id: 'ws-b-lead', workspaceId: 'ws-b', workspaceTitle: 'B Workspace', displayName: 'older lead', isLead: true, updatedAt: '2026-05-25T11:30:00.000Z' })
  const olderPeer = makeAgent({ id: 'ws-b-peer', workspaceId: 'ws-b', workspaceTitle: 'B Workspace', displayName: 'older peer', updatedAt: '2026-05-25T11:20:00.000Z' })

  const groups = buildGroupedAgentRoster([olderPeer, olderLead, freshWorker], 'all', 'role', now)
  assert.deepEqual(groups.map((group) => group.workspaceId), ['ws-a', 'ws-b'])
  assert.deepEqual(groups[1].agents.map((agent) => agent.id), ['ws-b-lead', 'ws-b-peer'])
})

test('role sort orders multi-role agents by highest configured role', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const multiRole = makeAgent({ id: 'multi', displayName: 'multi', roles: ['qa', 'dev'] })
  const reviewer = makeAgent({ id: 'reviewer', displayName: 'reviewer', roles: ['reviewer'] })
  const qa = makeAgent({ id: 'qa', displayName: 'qa', roles: ['qa'] })
  const other = makeAgent({ id: 'other', displayName: 'other', roles: ['docs_dev'] })

  const result = filterAndSortAgents([other, qa, reviewer, multiRole], 'all', 'role', now)
  assert.deepEqual(result.map((agent) => agent.id), ['multi', 'reviewer', 'qa', 'other'])
})

test('name sort uses operator label before backend id fallback', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const zebra = makeAgent({ id: 'z-backend', displayName: 'z-backend', operatorLabel: 'Bravo' })
  const alpha = makeAgent({ id: 'a-backend', displayName: 'Zulu', operatorLabel: 'Alpha' })

  const result = filterAndSortAgents([zebra, alpha], 'all', 'name', now)
  assert.deepEqual(result.map((agent) => agent.id), ['a-backend', 'z-backend'])
})

test('toolbar markup reflects all filter and sort mode options', () => {
  const modes: ('role' | 'activity' | 'status' | 'name')[] = ['role', 'activity', 'status', 'name']
  const filters: ('active' | 'stale' | 'dead' | 'all')[] = ['active', 'stale', 'dead', 'all']

  for (const filter of filters) {
    for (const sortMode of modes) {
      const markup = renderToStaticMarkup(createElement(AgentRosterControls, {
        filter,
        sortMode,
        counts: { active: 3, stale: 1, dead: 2, all: 5 },
        onFilterChange: () => {},
        onSortChange: () => {}
      }))
      
      const filterLabel = { active: 'Live or not ended', stale: 'Not live / older', dead: 'Ended / transport lost', all: 'All' }[filter]
      assert.ok(markup.includes(`chip active" aria-pressed="true">${filterLabel}`), `Markup for ${filter} should show active chip`)
      assert.equal((markup.match(/aria-pressed="true"/g) || []).length, 1)
      assert.ok(markup.includes(`option value="${sortMode}" selected=""`), `Markup for ${sortMode} should show selected option`)
    }
  }
})

test('lead pinning is preserved across multiple workspaces', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const aLead = makeAgent({ id: 'a-lead', workspaceId: 'ws-a', isLead: true, updatedAt: '2026-05-25T11:00:00.000Z' })
  const aWorker = makeAgent({ id: 'a-worker', workspaceId: 'ws-a', updatedAt: '2026-05-25T11:59:00.000Z' })
  const bLead = makeAgent({ id: 'b-lead', workspaceId: 'ws-b', isLead: true, updatedAt: '2026-05-25T11:30:00.000Z' })
  const bWorker = makeAgent({ id: 'b-worker', workspaceId: 'ws-b', updatedAt: '2026-05-25T11:58:00.000Z' })

  const groups = buildGroupedAgentRoster([aWorker, bWorker, aLead, bLead], 'all', 'role', now)
  
  const aGroup = groups.find(g => g.workspaceId === 'ws-a')
  const bGroup = groups.find(g => g.workspaceId === 'ws-b')
  
  assert.strictEqual(aGroup?.agents[0].id, 'a-lead', 'ws-a lead pinned')
  assert.strictEqual(bGroup?.agents[0].id, 'b-lead', 'ws-b lead pinned')
})

test('status sort mode correctly orders agents', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const active = makeAgent({ id: 'active', status: 'active' })
  const idle = makeAgent({ id: 'idle', status: 'idle' })
  const expired = makeAgent({ id: 'expired', status: 'expired' })

  const result = filterAndSortAgents([expired, idle, active], 'all', 'status', now)
  // 'active', 'expired', 'idle' alphabetical
  assert.deepEqual(result.map(a => a.id), ['active', 'expired', 'idle'])
})

test('switching filter mode changes roster membership', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const live = makeAgent({ id: 'live', status: 'active', isLive: true, updatedAt: '2026-05-25T11:59:00.000Z' })
  const dead = makeAgent({ id: 'dead', status: 'expired', isLive: false, updatedAt: '2026-05-25T10:00:00.000Z' })
  const agents = [live, dead]

  const activeResult = filterAndSortAgents(agents, 'active', 'role', now)
  assert.deepEqual(activeResult.map(a => a.id), ['live'], 'active filter excludes dead')

  const deadResult = filterAndSortAgents(agents, 'dead', 'role', now)
  assert.deepEqual(deadResult.map(a => a.id), ['dead'], 'dead filter shows only dead')

  const allResult = filterAndSortAgents(agents, 'all', 'role', now)
  assert.equal(allResult.length, 2, 'all filter includes both')
})

test('switching sort mode changes agent order', () => {
  const now = new Date('2026-05-25T12:00:00.000Z').getTime()
  const devOffline = makeAgent({ id: 'dev', roles: ['dev'], status: 'active', isLive: false, updatedAt: '2026-05-25T11:58:00.000Z' })
  const qaLive = makeAgent({ id: 'qa', roles: ['qa'], status: 'active', isLive: true, updatedAt: '2026-05-25T11:59:00.000Z' })
  const agents = [devOffline, qaLive]

  const roleOrder = filterAndSortAgents(agents, 'all', 'role', now)
  assert.equal(roleOrder[0].id, 'dev', 'role mode: dev ranks above qa')

  const activityOrder = filterAndSortAgents(agents, 'all', 'activity', now)
  assert.equal(activityOrder[0].id, 'qa', 'activity mode: live agent ranks above offline dev')
})

test('terminal audit request helper preserves preview and selected agent/session scope', () => {
  assert.equal(clampAuditLookbackMinutes(0), 1)
  assert.equal(clampAuditLookbackMinutes(999), 120)

  const request = buildTerminalAuditRequest({
    workspaceId: 'ws-audit',
    targetAgentId: 'agent-1',
    targetSessionId: 'session-1',
    lookbackMinutes: 17.8,
    previewOnly: true
  })

  assert.deepEqual(request, {
    workspaceId: 'ws-audit',
    targetAgentId: 'agent-1',
    targetSessionId: 'session-1',
    lookbackMinutes: 17,
    previewOnly: true
  })

  const summary = summarizeTerminalAudit({
    workspaceId: 'ws-audit',
    generatedAt: '2026-01-01T00:00:00.000Z',
    lookbackMinutes: 15,
    excerpts: [
      { agentId: 'a', captureStatus: 'captured', redactedText: 'ok', omittedLineCount: 0, omittedByteCount: 0 },
      { agentId: 'b', captureStatus: 'failed', redactedText: '', omittedLineCount: 0, omittedByteCount: 0 }
    ],
    skipped: [{ agentId: 'c', reason: 'missing_tmux_target' }]
  })
  assert.equal(summary, '1 captured · 1 failed · 1 skipped')
})

test('a lead without a lead state shows a plain lead chip, never empty parentheses', () => {
  const plain = renderRow(makeAgent({ id: 'lead-plain', displayName: 'lead-plain', isLead: true, leadState: undefined }))
  assert.match(plain, /<span class="chip lead-chip">lead<\/span>/)
  assert.doesNotMatch(plain, /lead \(\)/)
  const locked = renderRow(makeAgent({ id: 'lead-locked', displayName: 'lead-locked', isLead: true, leadState: 'locked' }))
  assert.match(locked, /<span class="chip lead-chip">lead \(locked\)<\/span>/)
})

test('roster shows verified client alive separately from stale heartbeat', () => {
  const entry = makeAgent({ status: 'active', isLive: true, updatedAt: new Date().toISOString(),
    terminalBinding: { id: 'b-alive', status: 'stale', availability: 'verified', tmuxPaneId: '%99' } })
  const markup = renderToStaticMarkup(createElement(ToastProvider, { children: createElement('table', {
    children: createElement('tbody', { children: createElement(AgentRosterRow, { agent: entry, onSelect: () => {}, isSelected: false }) })
  }) }))
  assert.match(markup, /client alive; heartbeat stale/)
  assert.doesNotMatch(markup, /degraded: stale binding/)
})

test('AgentInspectorPanel header renders callsign displayName with agent.id in title', () => {
  const entry = makeAgent({
    id: 'claude-sample-uuid-1',
    displayName: 'cl-sample-alpha',
    logicalName: 'claude-sample-1',
    operatorLabel: 'cl-sample-alpha',
    status: 'active',
    isLive: true
  })
  const markup = renderToStaticMarkup(
    createElement(ToastProvider, {
      children: createElement(AgentInspectorPanel, {
        agent: entry,
        onClose: () => {}
      })
    })
  )
  assert.match(markup, /<span class="muted" title="claude-sample-uuid-1">cl-sample-alpha<\/span>/)
})
