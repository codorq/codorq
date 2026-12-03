import test from 'node:test'
import assert from 'node:assert/strict'
import {
  choosePaneCoordinateReclaimId,
  isTombstonedIdentity,
  type PaneReclaimCandidate
} from '../src/core/register-identity-helpers.js'

const NOW = Date.parse('2026-07-30T12:00:00.000Z')

function candidate(overrides: Partial<PaneReclaimCandidate> = {}): PaneReclaimCandidate {
  return {
    id: 'claude-ws-1',
    status: 'active',
    isLead: false,
    sessionId: 'sess-old',
    sessionStatus: 'active',
    sessionUpdatedAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
    exitReason: null,
    metadata: null,
    ...overrides
  }
}

test('isTombstonedIdentity treats a pane-rotation retirement as unrecoverable', () => {
  assert.strictEqual(isTombstonedIdentity({ status: 'expired', exitReason: 'pane-rotation' }), true)
})

test('isTombstonedIdentity treats a successor pointer as unrecoverable', () => {
  assert.strictEqual(
    isTombstonedIdentity({ status: 'expired', exitReason: 'rotate', metadata: { replacedByAgentId: 'claude-ws-2' } }),
    true
  )
})

test('isTombstonedIdentity keeps plain rotate/exit/crash slots reclaimable', () => {
  for (const exitReason of ['rotate', 'exit', 'crash', 'operator']) {
    assert.strictEqual(
      isTombstonedIdentity({ status: 'expired', exitReason }),
      false,
      `${exitReason} must stay reclaimable (priorAgentId and clean-exit reclaim depend on it)`
    )
  }
})

test('isTombstonedIdentity never tombstones a still-active row', () => {
  assert.strictEqual(
    isTombstonedIdentity({ status: 'active', exitReason: 'pane-rotation', metadata: { replacedByAgentId: 'x' } }),
    false
  )
})

test('pane reclaim adopts an active row whose owning session went stale (pid change)', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate()],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.deepStrictEqual(choice, { agentId: 'claude-ws-1', refusal: null, adoptedDeadSessionId: null })
})

test('pane reclaim refuses while the prior session is genuinely live', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate({ sessionUpdatedAt: new Date(NOW - 1000).toISOString() })],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.deepStrictEqual(choice, { agentId: null, refusal: 'pane_candidate_session_live', adoptedDeadSessionId: null })
})

test('pane reclaim adopts immediately when the prior pid is dead despite a fresh heartbeat', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate({ sessionUpdatedAt: new Date(NOW - 1000).toISOString(), sessionProcessAlive: false })],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.deepStrictEqual(
    choice,
    { agentId: 'claude-ws-1', refusal: null, adoptedDeadSessionId: 'sess-old' },
    'An immediate restart must not wait out the heartbeat window'
  )
})

test('pane reclaim refuses a stale heartbeat while the prior pid is still running', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate({ sessionProcessAlive: true })],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.strictEqual(choice.refusal, 'pane_candidate_session_live', 'A running process outranks its stale heartbeat')
})

test('pane reclaim reports no dead session when the adopted candidate had no pid', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate({ sessionProcessAlive: null })],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.deepStrictEqual(choice, { agentId: 'claude-ws-1', refusal: null, adoptedDeadSessionId: null })
})

test('pane reclaim adopts a retired row even when its session row still looks fresh', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate({ status: 'expired', sessionUpdatedAt: new Date(NOW - 1000).toISOString() })],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.strictEqual(choice.agentId, 'claude-ws-1', 'A retired identity is not live regardless of its session row')
})

test('pane reclaim adopts a live row when it is the caller own session', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate({ sessionId: 'sess-mine', sessionUpdatedAt: new Date(NOW - 1000).toISOString() })],
    requestSessionId: 'sess-mine',
    nowMs: NOW
  })
  assert.strictEqual(choice.agentId, 'claude-ws-1')
})

test('pane reclaim refuses a tombstoned candidate instead of resurrecting it', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [candidate({ status: 'expired', exitReason: 'pane-rotation', sessionStatus: 'expired' })],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.deepStrictEqual(choice, { agentId: null, refusal: 'pane_candidate_tombstoned', adoptedDeadSessionId: null })
})

test('pane reclaim refuses a candidate that already points at a successor', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [
      candidate({ status: 'expired', sessionStatus: 'expired', metadata: { replacedByAgentId: 'claude-ws-2' } })
    ],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.strictEqual(choice.refusal, 'pane_candidate_tombstoned')
})

test('pane reclaim adopts a lead candidate only when the workspace pointer still designates it', () => {
  const lead = candidate({ id: 'claude-ws-lead', isLead: true })
  assert.strictEqual(
    choosePaneCoordinateReclaimId({
      candidates: [lead],
      requestSessionId: 'sess-new',
      workspaceLeadAgentId: 'claude-ws-lead',
      nowMs: NOW
    }).agentId,
    'claude-ws-lead'
  )
  assert.deepStrictEqual(
    choosePaneCoordinateReclaimId({
      candidates: [lead],
      requestSessionId: 'sess-new',
      workspaceLeadAgentId: 'codex-ws-other',
      nowMs: NOW
    }),
    { agentId: null, refusal: 'pane_candidate_foreign_lead', adoptedDeadSessionId: null }
  )
})

test('pane reclaim skips ineligible candidates and takes the first eligible one', () => {
  const choice = choosePaneCoordinateReclaimId({
    candidates: [
      candidate({ id: 'claude-ws-3', status: 'expired', exitReason: 'pane-rotation' }),
      candidate({ id: 'claude-ws-2' })
    ],
    requestSessionId: 'sess-new',
    nowMs: NOW
  })
  assert.deepStrictEqual(choice, { agentId: 'claude-ws-2', refusal: null, adoptedDeadSessionId: null })
})

test('a live foreign occupant refuses the whole pane, in either candidate order', () => {
  const live = candidate({ id: 'claude-ws-live', sessionId: 'sess-live', sessionUpdatedAt: new Date(NOW - 1000).toISOString() })
  const stale = candidate({ id: 'claude-ws-stale', sessionId: 'sess-stale' })
  for (const candidates of [[live, stale], [stale, live]]) {
    assert.deepStrictEqual(
      choosePaneCoordinateReclaimId({ candidates, requestSessionId: 'sess-new', nowMs: NOW }),
      { agentId: null, refusal: 'pane_candidate_session_live', adoptedDeadSessionId: null },
      'A stale duplicate binding must never be adopted around a live pane occupant'
    )
  }
})

test('pane reclaim reports no refusal when there are no candidates at all', () => {
  const choice = choosePaneCoordinateReclaimId({ candidates: [], requestSessionId: 'sess-new', nowMs: NOW })
  assert.deepStrictEqual(choice, { agentId: null, refusal: null, adoptedDeadSessionId: null })
})
