import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideRegisterLeadElection,
  LEAD_OPERATOR_GATE_TIMEOUT_MS,
  PROVISIONAL_LEAD_GRACE_MS,
  type RegisterLeadElectionInput
} from '../src/core/lead-continuity.js'

const NOW = Date.parse('2026-07-11T12:00:00.000Z')

function baseInput(overrides: Partial<RegisterLeadElectionInput> = {}): RegisterLeadElectionInput {
  return {
    rolesToPersist: ['lead', 'dev'],
    reclaimed: null,
    claimLeadIfMissing: true,
    hasOtherActiveLead: false,
    workspace: {
      leadAgentId: null,
      leadState: 'missing',
      updatedAt: new Date(NOW - 60 * 60 * 1000).toISOString(),
      leadGateOpenedAt: null
    },
    leadClaimTier: 3,
    nowMs: NOW,
    ...overrides
  }
}

test('explicit lead role + claimLeadIfMissing on a lead-less workspace elects a provisional lead', () => {
  const result = decideRegisterLeadElection(baseInput())
  assert.equal(result.isLead, true)
  assert.equal(result.leadState, 'provisional')
  assert.equal(result.electionPath, 'explicit-claim-if-missing')
  assert.equal(result.transitionTrigger, 'implicit-register')
})

test('claimLeadIfMissing without an explicit lead role is refused', () => {
  const result = decideRegisterLeadElection(baseInput({ rolesToPersist: ['dev', 'reviewer'] }))
  assert.equal(result.isLead, false)
  assert.equal(result.leadState, null)
  assert.equal(result.electionPath, null)
})

test('explicit lead role without claimLeadIfMissing is refused', () => {
  const result = decideRegisterLeadElection(baseInput({ claimLeadIfMissing: false }))
  assert.equal(result.isLead, false)
  assert.equal(result.electionPath, null)
})

test('another active lead blocks the election', () => {
  const result = decideRegisterLeadElection(baseInput({ hasOtherActiveLead: true }))
  assert.equal(result.isLead, false)
})

test('stale_locked workspace blocks the election', () => {
  const result = decideRegisterLeadElection(baseInput({
    workspace: { ...baseInput().workspace, leadState: 'stale_locked', leadAgentId: 'other-agent' }
  }))
  assert.equal(result.isLead, false)
})

test('a foreign provisional lead within its grace window blocks the election', () => {
  const result = decideRegisterLeadElection(baseInput({
    workspace: {
      ...baseInput().workspace,
      leadState: 'provisional',
      leadAgentId: 'other-agent',
      updatedAt: new Date(NOW - PROVISIONAL_LEAD_GRACE_MS + 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, false)
})

test('a foreign provisional lead past its grace window can be displaced', () => {
  const result = decideRegisterLeadElection(baseInput({
    workspace: {
      ...baseInput().workspace,
      leadState: 'provisional',
      leadAgentId: 'other-agent',
      updatedAt: new Date(NOW - PROVISIONAL_LEAD_GRACE_MS - 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, true)
  assert.equal(result.transitionReason, 'Provisional lead grace period expired; displaced inactive provisional during agent registration.')
})

test('an active operator gate blocks the election', () => {
  const result = decideRegisterLeadElection(baseInput({
    workspace: {
      ...baseInput().workspace,
      leadGateOpenedAt: new Date(NOW - LEAD_OPERATOR_GATE_TIMEOUT_MS + 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, false)
})

test('a timed-out operator gate allows a tier>=3 election with the operator-timeout-fallback trigger', () => {
  const result = decideRegisterLeadElection(baseInput({
    workspace: {
      ...baseInput().workspace,
      leadGateOpenedAt: new Date(NOW - LEAD_OPERATOR_GATE_TIMEOUT_MS - 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, true)
  assert.equal(result.electionPath, 'explicit-claim-if-missing')
  assert.equal(result.transitionTrigger, 'operator-timeout-fallback')
})

test('a timed-out operator gate refuses agents below capability tier 3', () => {
  const result = decideRegisterLeadElection(baseInput({
    leadClaimTier: 2,
    workspace: {
      ...baseInput().workspace,
      leadGateOpenedAt: new Date(NOW - LEAD_OPERATOR_GATE_TIMEOUT_MS - 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, false)
})

test('warm reclaim of the agent already holding a locked lead retains lead without claimLeadIfMissing', () => {
  const result = decideRegisterLeadElection(baseInput({
    claimLeadIfMissing: false,
    reclaimed: { id: 'agent-1', isLead: true, leadState: 'locked' },
    workspace: { ...baseInput().workspace, leadState: 'locked', leadAgentId: 'agent-1' }
  }))
  assert.equal(result.isLead, true)
  assert.equal(result.leadState, 'locked')
  assert.equal(result.electionPath, 'reclaimed-existing-lock')
})

test('warm reclaim over a locked lead row is refused when the request omits the lead role (finding a090ca0e)', () => {
  const result = decideRegisterLeadElection(baseInput({
    rolesToPersist: ['dev', 'reviewer', 'qa'],
    claimLeadIfMissing: false,
    reclaimed: { id: 'agent-1', isLead: true, leadState: 'locked' }
  }))
  assert.equal(result.isLead, false)
  assert.equal(result.leadState, null)
  assert.equal(result.electionPath, null)
})

test('the recorded provisional lead re-registering under its own id confirms the lock instead of displacing itself', () => {
  const result = decideRegisterLeadElection(baseInput({
    claimLeadIfMissing: false,
    reclaimed: { id: 'agent-1', isLead: true, leadState: 'provisional' },
    workspace: {
      ...baseInput().workspace,
      leadState: 'provisional',
      leadAgentId: 'agent-1',
      updatedAt: new Date(NOW - PROVISIONAL_LEAD_GRACE_MS - 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, true)
  assert.equal(result.leadState, 'locked')
  assert.equal(result.electionPath, 'reclaimed-existing-lock')
  assert.equal(result.transitionTrigger, 'implicit-register')
  assert.equal(result.transitionReason, 'Provisional lead confirmed its own lock on re-registration.')
})

test('a self-reclaiming provisional lead is not pushed through the operator-gate fallback', () => {
  const result = decideRegisterLeadElection(baseInput({
    claimLeadIfMissing: false,
    leadClaimTier: 1,
    reclaimed: { id: 'agent-1', isLead: true, leadState: 'provisional' },
    workspace: {
      leadState: 'provisional',
      leadAgentId: 'agent-1',
      updatedAt: new Date(NOW - PROVISIONAL_LEAD_GRACE_MS - 1000).toISOString(),
      leadGateOpenedAt: new Date(NOW - LEAD_OPERATOR_GATE_TIMEOUT_MS - 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, true)
  assert.equal(result.leadState, 'locked')
  assert.equal(result.transitionTrigger, 'implicit-register')
})

test('a foreign provisional lead is still displaced as provisional, never confirmed as locked', () => {
  const result = decideRegisterLeadElection(baseInput({
    reclaimed: { id: 'agent-2', isLead: false, leadState: null },
    workspace: {
      ...baseInput().workspace,
      leadState: 'provisional',
      leadAgentId: 'agent-1',
      updatedAt: new Date(NOW - PROVISIONAL_LEAD_GRACE_MS - 1000).toISOString()
    }
  }))
  assert.equal(result.isLead, true)
  assert.equal(result.leadState, 'provisional')
  assert.equal(result.electionPath, 'explicit-claim-if-missing')
})

test('a reclaimed provisional (not locked) lead row does not retain lead by itself', () => {
  const result = decideRegisterLeadElection(baseInput({
    claimLeadIfMissing: false,
    reclaimed: { id: 'agent-1', isLead: true, leadState: 'provisional' }
  }))
  assert.equal(result.isLead, false)
})
