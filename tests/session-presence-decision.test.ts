import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decidePresenceMode,
  PRESENCE_DECISION_REGISTER,
  PRESENCE_DECISION_SHORT_CIRCUIT
} from '../scripts/lib/session-presence-decision.mjs'

const fullState = {
  registrationId: 'reg-1',
  agentId: 'claude-codorq-runtime-99',
  workspaceId: 'codorq-runtime'
}

test('source=startup always registers (cold start sentinel)', () => {
  const decision = decidePresenceMode({
    source: 'startup',
    cachedState: fullState,
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('source=post-response short-circuits when cached state is intact and live', () => {
  const decision = decidePresenceMode({
    source: 'post-response',
    cachedState: fullState,
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_SHORT_CIRCUIT)
})

test('source=clear registers even when state intact (cold-start semantics per AC)', () => {
  let livenessRan = false
  const decision = decidePresenceMode({
    source: 'clear',
    cachedState: fullState,
    checkLiveness: () => { livenessRan = true; return true }
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
  assert.equal(livenessRan, false, 'liveness probe should not run when source already disqualifies')
})

test('source missing short-circuits when cached state is intact and live', () => {
  const decision = decidePresenceMode({
    source: undefined,
    cachedState: fullState,
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_SHORT_CIRCUIT)
})

test('non-string source short-circuits when cached state is intact and live', () => {
  for (const source of [undefined, null, '', 42, {}]) {
    const decision = decidePresenceMode({
      source: source as never,
      cachedState: fullState,
      checkLiveness: () => true
    })
    assert.equal(decision, PRESENCE_DECISION_SHORT_CIRCUIT, `source=${JSON.stringify(source)} should short-circuit`)
  }
})

test('source=compact + missing state registers', () => {
  const decision = decidePresenceMode({
    source: 'compact',
    cachedState: null,
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('source=compact + state without registrationId registers', () => {
  const decision = decidePresenceMode({
    source: 'compact',
    cachedState: { ...fullState, registrationId: '' },
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('source=compact + state without agentId registers', () => {
  const decision = decidePresenceMode({
    source: 'compact',
    cachedState: { ...fullState, agentId: undefined },
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('source=compact + state without workspaceId registers', () => {
  const decision = decidePresenceMode({
    source: 'compact',
    cachedState: { ...fullState, workspaceId: '' },
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('a SessionEnd closing marker forces fresh registration', () => {
  const decision = decidePresenceMode({
    source: 'resume',
    cachedState: {
      ...fullState,
      tmuxPane: '%901320',
      sessionEndClosing: { agentUnregistered: true }
    },
    currentTmuxPane: '%901320',
    heartbeatDaemonAlive: true,
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('source=compact + complete state + liveness=true short-circuits', () => {
  let livenessReceived: unknown = null
  const decision = decidePresenceMode({
    source: 'compact',
    cachedState: fullState,
    checkLiveness: (state: unknown) => { livenessReceived = state; return true }
  })
  assert.equal(decision, PRESENCE_DECISION_SHORT_CIRCUIT)
  assert.deepEqual(livenessReceived, fullState, 'liveness probe should receive cached state')
})

test('source=compact + complete state + liveness=false registers (avoids stale short-circuit)', () => {
  const decision = decidePresenceMode({
    source: 'compact',
    cachedState: fullState,
    checkLiveness: () => false
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('source=resume short-circuits when state intact and live (compact-equivalent)', () => {
  const decision = decidePresenceMode({
    source: 'resume',
    cachedState: fullState,
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_SHORT_CIRCUIT)
})

test('cached tmux pane mismatch registers so a real pane move can rebind', () => {
  const decision = decidePresenceMode({
    source: 'post-response',
    cachedState: { ...fullState, tmuxPane: '%901320' },
    currentTmuxPane: '%901322',
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
})

test('same cached tmux pane short-circuits', () => {
  const decision = decidePresenceMode({
    source: 'post-response',
    cachedState: { ...fullState, tmuxPane: '%901320' },
    currentTmuxPane: '%901320',
    checkLiveness: () => true
  })
  assert.equal(decision, PRESENCE_DECISION_SHORT_CIRCUIT)
})

test('liveness probe is skipped when cheaper preconditions already fail', () => {
  let livenessRan = false
  const decision = decidePresenceMode({
    source: 'compact',
    cachedState: { ...fullState, registrationId: '' },
    checkLiveness: () => { livenessRan = true; return true }
  })
  assert.equal(decision, PRESENCE_DECISION_REGISTER)
  assert.equal(livenessRan, false, 'liveness probe must not run when state is incomplete')
})
