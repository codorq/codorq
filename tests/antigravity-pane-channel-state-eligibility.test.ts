import test from 'node:test'
import assert from 'node:assert/strict'
import { getAgentDispatchDiagnostics } from '../src/core/scheduler-assignment.js'
import { partialRecord } from './support/partial-shape.js'
import type { AgentInstanceRecord, TerminalBindingRecord, WorkspaceRecord } from '../src/core/service.js'
import type { TmuxPaneSnapshot } from '../src/terminal/tmux-orchestrator.js'

// Channel state is written by a family's presence hook, and scripts/session-channel-presence.mjs
// has no antigravity path at all, so an antigravity pane never produces a claim. A runtime restart
// also empties the state directory for the families that do. Either way the pane is physically
// live and correctly bound, and refusing delivery strands the assignment until an operator types
// `c` by hand — the deadlock reported after the 2026-09-17 restart (task ce2457fb).

const workspace = partialRecord<WorkspaceRecord>({
  id: 'ws-ag',
  title: 'Antigravity pane workspace',
  namespace: 'work',
  primaryPath: '/tmp/ws-ag',
  allPaths: ['/tmp/ws-ag'],
  leadState: 'locked',
  status: 'active',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
})

const agent = partialRecord<AgentInstanceRecord>({
  id: 'ag-1',
  workspaceId: workspace.id,
  family: 'antigravity',
  roles: ['dev'],
  isLead: false,
  status: 'active',
  displayName: 'ag-codorq-alpha',
  lastHeartbeatAt: new Date().toISOString()
})

const binding: TerminalBindingRecord = {
  id: 'b-ag',
  workspaceId: workspace.id,
  agentId: agent.id,
  sessionId: 's-ag',
  tmuxSessionName: 'tns-ag',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: 4,
  status: 'live',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
}

// The whole point: no channel-state claim exists for this agent.
const noClaims: Array<{ name: string; agentId: string; tmuxPane: string; watchPid: number | null; sessionId: string | null }> = []

function pane(currentCommand: string | undefined): TmuxPaneSnapshot {
  return {
    paneId: '%ag-1',
    sessionName: 'tns-ag',
    windowIndex: 1,
    paneIndex: 4,
    paneTitle: 'ag-codorq-alpha [dev]',
    currentPath: '/tmp/ws-ag',
    currentCommand
  }
}

function diagnose(currentTmuxPanes?: TmuxPaneSnapshot[]) {
  return getAgentDispatchDiagnostics(
    agent,
    binding,
    workspace,
    noClaims,
    [binding],
    [agent],
    undefined,
    undefined,
    undefined,
    undefined,
    currentTmuxPanes
  )
}

test('a live antigravity pane with no channel-state claim is dispatchable', () => {
  assert.equal(diagnose([pane('antigravity')]).reason, undefined)
})

test('with no tmux snapshot the channel-state refusal stands', () => {
  // Nothing can be consulted, so the gate keeps its original verdict rather than guessing.
  assert.equal(diagnose(undefined).reason, 'no_current_channel_state')
})

test('a bound pane absent from the snapshot is still refused', () => {
  const elsewhere: TmuxPaneSnapshot = { ...pane('antigravity'), paneId: '%elsewhere', paneIndex: 9 }
  assert.equal(diagnose([elsewhere]).reason, 'no_current_channel_state')
})

test('a bound pane that decayed to a bare shell is still refused', () => {
  // A shell is not positive occupancy evidence: the CLI exited and only the binding survived,
  // which is the ghost case the gate exists for.
  assert.equal(diagnose([pane('zsh')]).reason, 'no_current_channel_state')
})

test('pane occupancy does not shadow the pane-title mismatch check', () => {
  // The later checks must still see a pane rescued here. A pane titled for someone else is the
  // stale-identity shape that channel state used to catch, and it has to keep being caught.
  const foreign: TmuxPaneSnapshot = { ...pane('antigravity'), paneTitle: 'cx-codorq-gamma [dev]' }
  assert.notEqual(diagnose([foreign]).reason, undefined)
})
