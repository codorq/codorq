import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPaneCoordinateKey,
  collectAgentOccupiedPanes,
  decideTerminalPhantoms,
  isTerminalPhantomExitReason,
  type PanePresence,
  type TerminalBackedAgentSnapshot
} from '../src/core/terminal-identity-liveness.js'

const LIVE_PANE = { tmuxSessionName: 'tns-codorq-runtime', tmuxWindowIndex: 0, tmuxPaneIndex: 3 }
const ABSENT_PANE = { tmuxSessionName: 'tns-codorq-runtime', tmuxWindowIndex: 0, tmuxPaneIndex: 9 }

const PRESENCE: PanePresence = {
  coordinateKeys: new Set([buildPaneCoordinateKey('tns-codorq-runtime', 0, 3)]),
  sessionNames: new Set(['tns-codorq-runtime'])
}

function agent(overrides: Partial<TerminalBackedAgentSnapshot> = {}): TerminalBackedAgentSnapshot {
  return {
    id: 'claude-ws-1',
    workspaceId: 'ws',
    family: 'claude',
    bindings: [{ status: 'live', ...LIVE_PANE }],
    ...overrides
  }
}

test('a live binding to an absent pane is a dead-pane phantom', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ bindings: [{ status: 'live', ...ABSENT_PANE }] })],
    panePresence: () => PRESENCE
  })
  assert.deepStrictEqual(decisions, [{ id: 'claude-ws-1', workspaceId: 'ws', family: 'claude', reason: 'dead-pane' }])
})

test('an identity whose bindings are all replaced is a phantom without consulting tmux', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ bindings: [
      { status: 'replaced', ...LIVE_PANE, replacedByAgentId: 'codex-ws-2' },
      { status: 'replaced', ...ABSENT_PANE, replacedByAgentId: 'codex-ws-2' }
    ] })],
    panePresence: () => null
  })
  assert.strictEqual(decisions[0]?.reason, 'bindings-replaced')
})

// The loop this pins: an agent that re-registers keeps only the replaced rows of its previous life
// until binding materialization runs, and every sweep in that window used to expire it again.
test('an identity that re-registered after its bindings were replaced is not a phantom', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({
      registeredAt: '2026-08-05T21:45:00.000Z',
      bindings: [
        { status: 'replaced', updatedAt: '2026-08-05T21:20:00.000Z', ...LIVE_PANE },
        { status: 'replaced', updatedAt: '2026-08-05T21:27:00.000Z', ...ABSENT_PANE }
      ]
    })],
    panePresence: () => null
  })
  assert.deepStrictEqual(decisions, [], 'a fresh registration must survive its own replaced leftovers')
})

test('a replacement newer than the registration still marks the identity a phantom', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({
      registeredAt: '2026-08-05T21:20:00.000Z',
      bindings: [{ status: 'replaced', updatedAt: '2026-08-05T21:45:00.000Z', ...LIVE_PANE, replacedByAgentId: 'codex-ws-2' }]
    })],
    panePresence: () => null
  })
  assert.strictEqual(decisions[0]?.reason, 'bindings-replaced', 'a successor took the pane after this registration')
})

test('a Date-valued timestamp pair decides the same way as ISO strings', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({
      registeredAt: new Date('2026-08-05T21:45:00.000Z'),
      bindings: [{ status: 'replaced', updatedAt: new Date('2026-08-05T21:27:00.000Z'), ...LIVE_PANE }]
    })],
    panePresence: () => null
  })
  assert.deepStrictEqual(decisions, [], 'the postgres driver hands back Date objects, not strings')
})

test('a missing or unparseable timestamp keeps the unconditional replaced rule', () => {
  for (const registeredAt of [undefined, null, 'not-a-date']) {
    const decisions = decideTerminalPhantoms({
      agents: [agent({ registeredAt, bindings: [{ status: 'replaced', updatedAt: '2026-08-05T21:27:00.000Z', ...LIVE_PANE, replacedByAgentId: 'codex-ws-2' }] })],
      panePresence: () => null
    })
    assert.strictEqual(decisions[0]?.reason, 'bindings-replaced', `registeredAt=${String(registeredAt)}`)
  }
  const missingBindingTime = decideTerminalPhantoms({
    agents: [agent({ registeredAt: '2026-08-05T21:45:00.000Z', bindings: [{ status: 'replaced', ...LIVE_PANE, replacedByAgentId: 'codex-ws-2' }] })],
    panePresence: () => null
  })
  assert.strictEqual(missingBindingTime[0]?.reason, 'bindings-replaced')
})

test('a recoverable stale or transport_dead binding is not a phantom', () => {
  for (const status of ['stale', 'transport_dead']) {
    const decisions = decideTerminalPhantoms({
      agents: [agent({ bindings: [{ status, ...LIVE_PANE }] })],
      panePresence: () => PRESENCE
    })
    assert.deepStrictEqual(decisions, [], `${status} is repaired by the lifecycle, not a leftover`)
  }
})

test('a replaced binding alongside a recoverable one is not yet a phantom', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ bindings: [{ status: 'replaced', ...ABSENT_PANE }, { status: 'stale', ...LIVE_PANE }] })],
    panePresence: () => PRESENCE
  })
  assert.deepStrictEqual(decisions, [])
})

test('a genuinely live pane occupant is never a phantom', () => {
  assert.deepStrictEqual(decideTerminalPhantoms({ agents: [agent()], panePresence: () => PRESENCE }), [])
})

test('a replaced binding alongside a live one on a present pane is not a phantom', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ bindings: [{ status: 'replaced', ...ABSENT_PANE }, { status: 'live', ...LIVE_PANE }] })],
    panePresence: () => PRESENCE
  })
  assert.deepStrictEqual(decisions, [])
})

test('an unavailable pane snapshot suppresses dead-pane decisions entirely', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ bindings: [{ status: 'live', ...ABSENT_PANE }] })],
    panePresence: () => null
  })
  assert.deepStrictEqual(decisions, [], 'tmux being unavailable must never expire a live fleet')
})

test('an identity that was never terminal-backed is out of scope', () => {
  assert.deepStrictEqual(decideTerminalPhantoms({ agents: [agent({ bindings: [] })], panePresence: () => PRESENCE }), [])
})

test('an explicitly non-terminal identity is never pruned by pane evidence', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ nonTerminal: true, bindings: [{ status: 'replaced', ...ABSENT_PANE }] })],
    panePresence: () => PRESENCE
  })
  assert.deepStrictEqual(decisions, [])
})

test('a live binding without pane coordinates carries no dead-pane evidence', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ bindings: [{ status: 'live', tmuxSessionName: null, tmuxWindowIndex: null, tmuxPaneIndex: null }] })],
    panePresence: () => PRESENCE
  })
  assert.deepStrictEqual(decisions, [], 'absence of evidence is not evidence of a dead pane')
})

test('a missing window index is treated as window 0, matching the binding target format', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({ bindings: [{ status: 'live', tmuxSessionName: 'tns-codorq-runtime', tmuxWindowIndex: null, tmuxPaneIndex: 3 }] })],
    panePresence: () => PRESENCE
  })
  assert.deepStrictEqual(decisions, [])
})

const OCCUPIED: PanePresence = {
  ...PRESENCE,
  currentCommandByKey: new Map([[buildPaneCoordinateKey('tns-codorq-runtime', 0, 3), 'claude']])
}

test('a present pane running a non-shell command counts as occupied by its agent', () => {
  const occupied = collectAgentOccupiedPanes({ agents: [agent()], panePresence: () => OCCUPIED })
  assert.deepStrictEqual(occupied, [{
    id: 'claude-ws-1',
    workspaceId: 'ws',
    family: 'claude',
    paneKey: 'tns-codorq-runtime:0.3',
    currentCommand: 'claude'
  }])
})

test('a pane that fell back to a shell is not occupied, whatever its binding says', () => {
  for (const command of ['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh']) {
    const occupied = collectAgentOccupiedPanes({
      agents: [agent()],
      panePresence: () => ({
        ...PRESENCE,
        currentCommandByKey: new Map([[buildPaneCoordinateKey('tns-codorq-runtime', 0, 3), command]])
      })
    })
    assert.deepStrictEqual(occupied, [], `${command} means the CLI exited and the pane outlived it`)
  }
})

// A recoverable binding still counts: an idle agent whose binding went stale is exactly the case
// presence mode produces, and its pane is still its own.
test('a stale or transport_dead binding to an occupied pane still counts', () => {
  for (const status of ['stale', 'transport_dead']) {
    const occupied = collectAgentOccupiedPanes({
      agents: [agent({ bindings: [{ status, ...LIVE_PANE }] })],
      panePresence: () => OCCUPIED
    })
    assert.strictEqual(occupied.length, 1, `${status} is repaired by the lifecycle, not a hand-off`)
  }
})

test('a replaced binding never counts, because a successor owns that pane', () => {
  const occupied = collectAgentOccupiedPanes({
    agents: [agent({ bindings: [{ status: 'replaced', ...LIVE_PANE }] })],
    panePresence: () => OCCUPIED
  })
  assert.deepStrictEqual(occupied, [])
})

test('an absent pane, an unavailable snapshot, or a snapshot without commands yields no occupancy', () => {
  assert.deepStrictEqual(
    collectAgentOccupiedPanes({ agents: [agent({ bindings: [{ status: 'live', ...ABSENT_PANE }] })], panePresence: () => OCCUPIED }),
    []
  )
  assert.deepStrictEqual(collectAgentOccupiedPanes({ agents: [agent()], panePresence: () => null }), [])
  assert.deepStrictEqual(
    collectAgentOccupiedPanes({ agents: [agent()], panePresence: () => PRESENCE }),
    [],
    'a snapshot taken without pane commands is unknown, not empty'
  )
})

test('only reconciliation exit reasons block heartbeat resurrection', () => {
  assert.strictEqual(isTerminalPhantomExitReason('dead-pane'), true)
  assert.strictEqual(isTerminalPhantomExitReason('bindings-replaced'), true)
  for (const exitReason of ['exit', 'crash', 'operator', 'rotate', 'pane-rotation', null, undefined]) {
    assert.strictEqual(isTerminalPhantomExitReason(exitReason), false, `${exitReason} must stay resumable`)
  }
})

// Task 07dd15d8: an agent that registered and then had its only binding stamped 'replaced' by
// coordinate-only dedupe (collapseDuplicateLiveTerminalBindingsAsync, which names no successor)
// was expired with exit_reason=bindings-replaced seconds after every register. The reported
// symptom was a 4-second register->expire loop that no re-registration could escape.
test('an all-replaced agent whose replacement names no successor is not a bindings-replaced phantom', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({
      registeredAt: '2026-08-22T18:46:08.882Z',
      bindings: [{
        status: 'replaced',
        ...LIVE_PANE,
        // Written AFTER registration, so the registrationOutlivesBindings grace does not apply.
        updatedAt: '2026-08-22T18:46:12.309Z',
        replacedByAgentId: null
      }]
    })],
    panePresence: () => PRESENCE
  })

  assert.deepEqual(decisions, [])
})

test('an all-replaced agent superseded by a named successor is still a bindings-replaced phantom', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({
      registeredAt: '2026-08-22T18:46:08.882Z',
      bindings: [{
        status: 'replaced',
        ...LIVE_PANE,
        updatedAt: '2026-08-22T18:46:12.309Z',
        replacedByAgentId: 'codex-ws-2'
      }]
    })],
    panePresence: () => PRESENCE
  })

  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].reason, 'bindings-replaced')
})

test('a blank replaced_by_agent_id is treated as naming no successor, not as a successor id', () => {
  const decisions = decideTerminalPhantoms({
    agents: [agent({
      registeredAt: '2026-08-22T18:46:08.882Z',
      bindings: [{
        status: 'replaced',
        ...LIVE_PANE,
        updatedAt: '2026-08-22T18:46:12.309Z',
        replacedByAgentId: '   '
      }]
    })],
    panePresence: () => PRESENCE
  })

  assert.deepEqual(decisions, [])
})
