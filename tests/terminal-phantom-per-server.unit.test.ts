import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPaneCoordinateKey,
  decideTerminalPhantoms,
  type PanePresence,
  type TerminalBackedAgentSnapshot,
  type TerminalBindingSnapshot
} from '../src/core/terminal-identity-liveness.js'

// Task 9ae1a432. A %pane id is local to one tmux server, so a binding that recorded its server is
// judged only against that server, and an identity whose recoverable bindings all point at a pane
// that is confirmed closed there is retired. Live evidence: codex-codorq-runtime-346 stayed active
// for two days after its pane %4 closed because its binding was transport_dead.

const SERVER_A = '/private/tmp/tmux-501/default'
const SERVER_B = '/tmp/cq-other/tmux-501/default'
const PANE = { tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 1, tmuxPaneId: '%4' }

function presence(paneIds: string[], sessionName = 'tns-codorq'): PanePresence {
  const coordinateKeyByPaneId = new Map(paneIds.map((id, index) => [id, buildPaneCoordinateKey(sessionName, 1, index + 1)]))
  return {
    coordinateKeys: new Set(coordinateKeyByPaneId.values()),
    sessionNames: new Set([sessionName]),
    paneIds: new Set(paneIds),
    coordinateKeyByPaneId
  }
}

function agent(bindings: TerminalBindingSnapshot[]): TerminalBackedAgentSnapshot {
  return { id: 'codex-ws-346', workspaceId: 'ws', family: 'codex', bindings }
}

function decide(bindings: TerminalBindingSnapshot[], servers: Record<string, PanePresence | null>, fallback: PanePresence | null = null) {
  return decideTerminalPhantoms({
    agents: [agent(bindings)],
    panePresence: () => fallback,
    socketPanePresence: (socketPath) => (socketPath in servers ? servers[socketPath] : null)
  }).map((decision) => decision.reason)
}

for (const status of ['transport_dead', 'stale'] as const) {
  test(`a ${status} binding whose pane is confirmed closed on its own server retires the identity`, () => {
    assert.deepEqual(decide([{ status, ...PANE, tmuxSocketPath: SERVER_A }], { [SERVER_A]: presence(['%3', '%68']) }), ['dead-pane'])
  })

  test(`a ${status} binding whose pane still exists is left recoverable`, () => {
    assert.deepEqual(decide([{ status, ...PANE, tmuxSocketPath: SERVER_A }], { [SERVER_A]: presence(['%4']) }), [])
  })
}

test('an unreachable tmux server retires nothing', () => {
  assert.deepEqual(decide([{ status: 'transport_dead', ...PANE, tmuxSocketPath: SERVER_A }], { [SERVER_A]: null }), [])
  assert.deepEqual(decide([{ status: 'live', ...PANE, tmuxSocketPath: SERVER_A }], { [SERVER_A]: null }, presence([])), [])
})

test('a binding without a recorded server is unverifiable for the closed-pane rule', () => {
  assert.deepEqual(decide([{ status: 'transport_dead', ...PANE }], {}, presence(['%3'])), [])
})

test('the same %pane id on a different tmux server is not the bound pane', () => {
  // Server A, the runtime's default, has its own unrelated %4. The binding lives on server B, where
  // %4 is gone: the identity is a phantom, and A's %4 must not keep it alive.
  assert.deepEqual(decide([{ status: 'live', ...PANE, tmuxSocketPath: SERVER_B }], { [SERVER_B]: presence(['%9']) }, presence(['%4'])), ['dead-pane'])
  assert.deepEqual(decide([{ status: 'transport_dead', ...PANE, tmuxSocketPath: SERVER_B }], { [SERVER_B]: presence(['%9']) }, presence(['%4'])), ['dead-pane'])
  // And the reverse: present on its own server B, absent from A, so it is alive.
  assert.deepEqual(decide([{ status: 'live', ...PANE, tmuxSocketPath: SERVER_B }], { [SERVER_B]: presence(['%4']) }, presence(['%9'])), [])
})

test('one recoverable binding with an open pane keeps the identity, whatever its other rows say', () => {
  assert.deepEqual(decide([
    { status: 'transport_dead', ...PANE, tmuxSocketPath: SERVER_A },
    { status: 'stale', ...PANE, tmuxPaneId: '%68', tmuxSocketPath: SERVER_A },
    { status: 'replaced', ...PANE, tmuxPaneId: '%2', tmuxSocketPath: SERVER_A, replacedByAgentId: 'codex-ws-357' }
  ], { [SERVER_A]: presence(['%68']) }), [])
})
