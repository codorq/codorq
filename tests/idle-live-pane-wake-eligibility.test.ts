import test from 'node:test'
import assert from 'node:assert/strict'
import { getAgentDispatchDiagnostics } from '../src/core/scheduler-assignment.js'
import { partialRecord } from './support/partial-shape.js'
import type { AgentInstanceRecord, TerminalBindingRecord, WorkspaceRecord } from '../src/core/service.js'
import type { TmuxPaneSnapshot } from '../src/terminal/tmux-orchestrator.js'

// An agent records heartbeats while it runs a turn, so an IDLE pane stops producing them and ages
// out of the TTL window while its CLI is still on screen. Observed on a live Codex pane that went
// non-dispatchable although the pane was alive and correctly bound, and could only be revived by
// an operator typing into it by hand (task 08c36660).
const ONE_HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString()

const workspace = partialRecord<WorkspaceRecord>({
  id: 'ws-idle',
  title: 'Idle pane workspace',
  namespace: 'work',
  primaryPath: '/tmp/ws-idle',
  allPaths: ['/tmp/ws-idle'],
  leadState: 'locked',
  status: 'active',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
})

const idleCodexAgent = partialRecord<AgentInstanceRecord>({
  id: 'cx-idle',
  workspaceId: workspace.id,
  family: 'codex',
  roles: ['dev'],
  isLead: false,
  status: 'active',
  displayName: 'cx-codorq-idle',
  lastHeartbeatAt: ONE_HOUR_AGO
})

const binding: TerminalBindingRecord = {
  id: 'b-idle',
  workspaceId: workspace.id,
  agentId: idleCodexAgent.id,
  sessionId: 's-idle',
  tmuxSessionName: 'tns-idle',
  tmuxWindowIndex: 0,
  tmuxPaneIndex: 2,
  status: 'live',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
}

const claims = [
  { name: 'claim-idle', agentId: idleCodexAgent.id, tmuxPane: '%idle-1', watchPid: process.pid, sessionId: 's-idle' }
]

function pane(currentCommand: string | undefined): TmuxPaneSnapshot {
  return {
    paneId: '%idle-1',
    sessionName: 'tns-idle',
    windowIndex: 0,
    paneIndex: 2,
    paneTitle: 'cx-codorq-idle [dev]',
    currentPath: '/tmp/ws-idle',
    currentCommand
  }
}

function diagnose(currentTmuxPanes?: TmuxPaneSnapshot[]) {
  return getAgentDispatchDiagnostics(
    idleCodexAgent,
    binding,
    workspace,
    claims,
    [binding],
    [idleCodexAgent],
    undefined,
    undefined,
    undefined,
    undefined,
    currentTmuxPanes
  )
}

test('an idle-but-live Codex pane stays dispatchable past the heartbeat TTL', () => {
  assert.equal(diagnose([pane('codex')]).reason, undefined)
})

test('a bound pane that decayed to a bare shell is still refused', () => {
  // The CLI exited and only the binding survived, which is the case the TTL is actually for. A
  // shell is not positive evidence, so the heartbeat verdict stands and the agent stays refused.
  assert.equal(diagnose([pane('zsh')]).reason, 'stale_identity')
})

test('a shell pane under a fresh heartbeat still reports shell_pane_no_agent', () => {
  // The pane check only ever rescues a stale identity; it must not shadow the precise reason a
  // pane that decayed while the agent was still heartbeating already gets.
  const freshAgent = partialRecord<AgentInstanceRecord>({ ...idleCodexAgent, lastHeartbeatAt: new Date().toISOString() })
  const diagnostic = getAgentDispatchDiagnostics(
    freshAgent,
    binding,
    workspace,
    claims,
    [binding],
    [freshAgent],
    undefined,
    undefined,
    undefined,
    undefined,
    [pane('zsh')]
  )
  assert.equal(diagnostic.reason, 'shell_pane_no_agent')
})

test('a bound pane missing from the tmux snapshot is still refused', () => {
  const otherPane: TmuxPaneSnapshot = { ...pane('codex'), paneId: '%somewhere-else', paneIndex: 9 }
  assert.equal(diagnose([otherPane]).reason, 'stale_identity')
})

test('an unrecognised non-shell command counts as a live CLI, not a corpse', () => {
  // Deliberately a blocklist: an allowlist of agent binaries reclassifies every wrapper it has
  // not heard of as dead, which is the failure mode this whole path exists to avoid.
  assert.equal(diagnose([pane('some-wrapper')]).reason, undefined)
})

test('with no tmux snapshot the heartbeat verdict is unchanged', () => {
  assert.equal(diagnose(undefined).reason, 'stale_identity')
})

// An idle agent's presence heartbeat process exits with its turn, so the channel-state claim that
// carries the stable pane id disappears and its runtime session row ages out too. All that is left
// is the binding, whose COORDINATES are a mutable address: tmux renumbers panes whenever one joins
// or leaves the window. Resolving by coordinates alone then finds the wrong pane or none, and a
// live Antigravity CLI sitting at its own pane is declared stale_identity with no way back but an
// operator typing into it. The binding also records tmuxPaneId, which is stable across exactly
// those renumberings, and that is what these two cases pin (task 30be52df).
const bindingWithStalePaneCoordinates: TerminalBindingRecord = {
  ...binding,
  agentId: 'ag-idle',
  tmuxPaneId: '%idle-agy',
  tmuxPaneIndex: 2
}

const idleAntigravityAgent = partialRecord<AgentInstanceRecord>({
  id: 'ag-idle',
  workspaceId: workspace.id,
  family: 'antigravity',
  roles: ['qa'],
  isLead: false,
  status: 'active',
  displayName: 'ag-codorq-idle',
  lastHeartbeatAt: ONE_HOUR_AGO
})

function diagnoseAntigravityWithoutClaim(currentTmuxPanes?: TmuxPaneSnapshot[]) {
  return getAgentDispatchDiagnostics(
    idleAntigravityAgent,
    bindingWithStalePaneCoordinates,
    workspace,
    [],
    [bindingWithStalePaneCoordinates],
    [idleAntigravityAgent],
    undefined,
    undefined,
    undefined,
    undefined,
    currentTmuxPanes
  )
}

test('an idle Antigravity pane stays dispatchable when tmux renumbered it and the claim is gone', () => {
  const renumbered: TmuxPaneSnapshot = {
    paneId: '%idle-agy',
    sessionName: 'tns-idle',
    windowIndex: 0,
    paneIndex: 7,
    paneTitle: 'ag-codorq-idle [qa]',
    currentPath: '/tmp/ws-idle',
    currentCommand: 'agy'
  }
  assert.equal(diagnoseAntigravityWithoutClaim([renumbered]).reason, undefined)
})

test('a binding whose stable pane id is absent from tmux is still refused', () => {
  // The other half of the same rule: the stable id must rescue a pane that MOVED, never invent one
  // that is gone. Without this the fix would keep dead identities artificially live.
  const unrelated: TmuxPaneSnapshot = {
    paneId: '%someone-else',
    sessionName: 'tns-idle',
    windowIndex: 0,
    paneIndex: 7,
    paneTitle: 'cl-other [dev]',
    currentPath: '/tmp/ws-idle',
    currentCommand: 'agy'
  }
  assert.equal(diagnoseAntigravityWithoutClaim([unrelated]).reason, 'stale_identity')
})
