import test from 'node:test'
import assert from 'node:assert/strict'
import {
  agentOperatorIdentityValues,
  buildPaneCoordinateTarget,
  getAgentDispatchDiagnostics,
  normalizePaneEvidenceText,
  paneEvidenceMatchesBindingTarget,
  parseTmuxPaneIndex
} from '../src/core/scheduler-assignment.js'
import { partialRecord } from './support/partial-shape.js'
import type { AgentInstanceRecord, TerminalBindingRecord, WorkspaceRecord } from '../src/core/service.js'

test('actor identity and pane evidence diagnostic helpers parity', () => {
  // 1. normalizePaneEvidenceText
  assert.equal(normalizePaneEvidenceText(null), null)
  assert.equal(normalizePaneEvidenceText('   '), null)
  assert.equal(normalizePaneEvidenceText(' %900012 '), '%900012')

  // 2. parseTmuxPaneIndex
  assert.equal(parseTmuxPaneIndex(undefined), null)
  assert.equal(parseTmuxPaneIndex('7'), 7)
  assert.equal(parseTmuxPaneIndex('tns-codorq:0.3'), 3)
  assert.equal(parseTmuxPaneIndex('session:0.15'), 15)

  // 3. paneEvidenceMatchesBindingTarget
  const binding: TerminalBindingRecord = {
    id: 'bind-1',
    workspaceId: 'ws-1',
    agentId: 'ag-1',
    sessionId: 'sess-1',
    tmuxSessionName: 'tns-mysess',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 4,
    status: 'live',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
  assert.equal(paneEvidenceMatchesBindingTarget('tns-mysess:0.4', binding), true)
  assert.equal(paneEvidenceMatchesBindingTarget('4', binding), true)
  assert.equal(paneEvidenceMatchesBindingTarget('tns-mysess:0.5', binding), false)

  // 4. buildPaneCoordinateTarget & agentOperatorIdentityValues
  assert.equal(buildPaneCoordinateTarget('sess', 1, 2), 'sess:1.2')
  assert.equal(buildPaneCoordinateTarget('sess', undefined, 2), 'sess:0.2')

  const dummyAgent = partialRecord<AgentInstanceRecord>({
    id: 'ag-1',
    workspaceId: 'ws-1',
    family: 'codex',
    roles: ['dev'],
    isLead: false,
    status: 'active',
    displayName: 'cx-alpha',
    operatorLabel: 'cx-alpha-op',
    logicalName: 'cx-alpha'
  })
  const identities = agentOperatorIdentityValues(dummyAgent)
  assert.ok(identities.has('cx-alpha'))
  assert.ok(identities.has('cx-alpha-op'))
})

test('getAgentDispatchDiagnostics classifies duplicate_identity and stale_identity accurately', () => {
  const ws = partialRecord<WorkspaceRecord>({
    id: 'ws-1',
    title: 'Test WS',
    namespace: 'work',
    primaryPath: '/tmp/ws',
    allPaths: ['/tmp/ws'],
    leadState: 'locked',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  })

  const agent1 = partialRecord<AgentInstanceRecord>({
    id: 'ag-fresh',
    workspaceId: 'ws-1',
    family: 'codex',
    roles: ['dev'],
    isLead: false,
    status: 'active',
    lastHeartbeatAt: new Date().toISOString()
  })

  const binding: TerminalBindingRecord = {
    id: 'b-1',
    workspaceId: 'ws-1',
    agentId: 'ag-fresh',
    sessionId: 's-1',
    tmuxSessionName: 'tns-test',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1,
    status: 'live',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }

  // Active agent with channel claim
  // process.pid: a literal pid (123) may or may not exist depending on the host,
  // and a dead watch pid short-circuits to dead_pane before the checks under test.
  const claimsFresh = [{ name: 'claim-1', agentId: 'ag-fresh', tmuxPane: '%900001', watchPid: process.pid, sessionId: 's-1' }]
  const diagFresh = getAgentDispatchDiagnostics(
    agent1, binding, ws, claimsFresh, [binding], [agent1]
  )
  assert.equal(diagFresh.reason, undefined)

  // Stale heartbeat (> ttlMs)
  const agentStale = partialRecord<AgentInstanceRecord>({
    ...agent1,
    id: 'ag-stale',
    lastHeartbeatAt: new Date(Date.now() - 3600_000).toISOString()
  })
  const claimsStale = [{ name: 'claim-2', agentId: 'ag-stale', tmuxPane: '%900001', watchPid: process.pid, sessionId: 's-2' }]
  const bindingStale: TerminalBindingRecord = { ...binding, agentId: 'ag-stale' }
  const diagStale = getAgentDispatchDiagnostics(
    agentStale, bindingStale, ws, claimsStale, [bindingStale], [agentStale]
  )
  assert.equal(diagStale.reason, 'stale_identity')
})

test('getAgentDispatchDiagnostics excludes an agent whose OpenCode adapter transport timed out', () => {
  const now = new Date().toISOString()
  const workspace = partialRecord<WorkspaceRecord>({
    id: 'ws-opencode-stalled',
    title: 'OpenCode stalled',
    namespace: 'work',
    primaryPath: '/tmp/ws-opencode-stalled',
    allPaths: ['/tmp/ws-opencode-stalled'],
    leadState: 'locked',
    status: 'active',
    createdAt: now,
    updatedAt: now
  })
  const agent = partialRecord<AgentInstanceRecord>({
    id: 'opencode-1',
    workspaceId: workspace.id,
    family: 'opencode',
    roles: ['dev'],
    isLead: false,
    status: 'active',
    lastHeartbeatAt: now,
    metadata: {
      adapterTransportStatus: 'timed_out',
      activityReason: 'OpenCode prompt timed out after 100ms; session remains available.'
    }
  })

  const diagnostic = getAgentDispatchDiagnostics(
    agent,
    undefined,
    workspace,
    [],
    [],
    [agent]
  )

  assert.equal(diagnostic.reason, 'adapter_transport_stalled')
  assert.match(diagnostic.details ?? '', /timed out after 100ms/)
})

// Task f48fb087: an anonymous presence record on the agent's own bound pane means the hook ran but
// could not resolve the agent; the diagnostic must say so instead of reporting a missing record.
test('an anonymous presence record on the bound pane is reported as a resolver failure', () => {
  const now = new Date().toISOString()
  const ws = partialRecord<WorkspaceRecord>({ id: 'ws-anon', status: 'active', metadata: {} })
  const agent = partialRecord<AgentInstanceRecord>({
    id: 'ag-anon',
    workspaceId: 'ws-anon',
    family: 'codex',
    roles: ['lead'],
    isLead: true,
    status: 'active',
    lastHeartbeatAt: now
  })
  const binding: TerminalBindingRecord = {
    id: 'b-anon',
    workspaceId: 'ws-anon',
    agentId: 'ag-anon',
    sessionId: 's-anon',
    tmuxSessionName: 'tns-codorq',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 1,
    tmuxPaneId: '%900777',
    status: 'live',
    createdAt: now,
    updatedAt: now
  }
  const anonymous = [{ name: 'codex-s-anon.json', agentId: null as unknown as string, tmuxPane: '%900777', watchPid: null, sessionId: 's-anon' }]
  const diag = getAgentDispatchDiagnostics(agent, binding, ws, anonymous, [binding], [agent])
  assert.equal(diag.reason, 'no_current_channel_state')
  assert.match(diag.details || '', /codex-s-anon\.json for bound pane %900777 carries no agent id/)
  assert.match(diag.details || '', /could not resolve workspace\/agent; re-run the hook/)

  const none = getAgentDispatchDiagnostics(agent, binding, ws, [], [binding], [agent])
  assert.equal(none.reason, 'no_current_channel_state')
  assert.equal(none.details, 'No active channel-state presence record found in channel-state directory')
})
