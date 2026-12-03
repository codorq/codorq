process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  return { db, service }
}

// Task 4194ddc6 (finding 06b9f56d): one stable backend agent id walked cx-codorq-alpha ->
// cx-codorq-beta -> cx-codorq-gamma across successive agent_register cycles in the live fleet.
// Root cause (finding fb8982e2): 'rotate' was excluded from REVIVABLE_EXIT_REASON_VALUES
// (src/core/agent-liveness.ts) even though SUPERSEDED_EXIT_REASONS (register-identity-helpers.ts)
// already treats a bare 'rotate' exit as a resumable backend-id slot -- so a same-family
// competitor could legally take the freed callsign before the original agent's own reclaim, and
// the reclaim only ever finds a colliding, already-active label to bump away from. Fixed by
// adding 'rotate' to REVIVABLE_EXIT_REASON_VALUES so the two policies agree: the callsign now
// stays reserved through the same reclaim window as the backend id it belongs to.
test('one stable backend agent id keeps a stable callsign across repeated rotate/reclaim cycles even under same-family slot contention', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-repro'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Repro', paths: ['/tmp/repro'] })

    service.upsertSession({ id: 'sess-a-1', agent: 'codex' })
    const a1 = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-a-1' })

    // A "restart" that exits cleanly with 'rotate' now keeps A's slot reserved -- a same-family
    // competitor registering in the gap must not be able to take it.
    service.unregisterAgentInstance(a1.id, 'rotate')

    service.upsertSession({ id: 'sess-b-1', agent: 'codex' })
    const b1 = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-b-1' })
    assert.notEqual(b1.operatorLabel, a1.operatorLabel, 'B must not be able to take A\'s reserved slot')

    service.upsertSession({ id: 'sess-a-2', agent: 'codex' })
    const a2 = await service.registerAgentInstance({
      workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-a-2',
      metadata: { warmStartFrom: a1.id }
    })
    assert.equal(a2.id, a1.id, 'the backend agent id stays stable across the reclaim')
    assert.equal(a2.operatorLabel, a1.operatorLabel, 'the fix: A reclaims its own former slot instead of being bumped')

    service.unregisterAgentInstance(a2.id, 'rotate')

    service.upsertSession({ id: 'sess-c-1', agent: 'codex' })
    const c1 = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-c-1' })
    assert.notEqual(c1.operatorLabel, a2.operatorLabel, 'C must not be able to take A\'s still-reserved slot either')
    assert.notEqual(c1.operatorLabel, b1.operatorLabel, 'C and B are distinct peers and must land on distinct slots')

    service.upsertSession({ id: 'sess-a-3', agent: 'codex' })
    const a3 = await service.registerAgentInstance({
      workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-a-3',
      metadata: { warmStartFrom: a2.id }
    })
    assert.equal(a3.id, a1.id, 'still the same backend agent id on the third cycle')

    // The fixed outcome: one stable callsign for one stable backend id across three
    // rotate/reclaim cycles, even with two other same-family peers contending for slots in
    // between -- the opposite of the live observation this task was opened to explain.
    const labels = [a1.operatorLabel, a2.operatorLabel, a3.operatorLabel]
    assert.equal(new Set(labels).size, 1, `expected one stable slot across all 3 cycles, got ${JSON.stringify(labels)}`)
  } finally {
    await db.close()
  }
})

// Task 432158ef (finding 6282c7ed). The half 4194ddc6 did not cover: the two identity resolvers
// can describe the SAME agent at the SAME instant differently. Live captures, two families:
// metadata.displayName/logicalDisplayName = 'codex-codorq-695' while operatorLabel/operatorCallsign
// = 'cx-codorq-beta'; and after the reservation fix, displayName/logicalDisplayName =
// 'claude-codorq-762' while operatorLabel/operatorCallsign = 'cl-codorq-beta'. The losing side
// renders the raw logical id shape to a human reader.
// The raw logical id shape ('codex-ws-x-1'): family-workspace-ordinal. A callsign is
// 'cx-ws-x-alpha': a two-letter family prefix and a phonetic slot. Rendering the first to a human
// is the failure this task exists to prevent, so the check is shape-based rather than a fixed
// string - it stays meaningful as slots and workspaces change.
function looksLikeRawLogicalId(value: string | undefined): boolean {
  return Boolean(value && /^[a-z]+-[a-z0-9-]+-\d+$/i.test(value.trim()))
}

test('the operator-facing name and the internal logical name stay distinct, and only the callsign is ever surfaced', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-agree'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Agree', paths: ['/tmp/agree'] })

    const assertAgreement = (label: string, agent: any) => {
      const md = (agent.metadata || {}) as Record<string, string | undefined>
      // The human-facing set must agree with itself. These are the values every operator-facing
      // surface reads, so a disagreement here is what announces one agent under two names.
      assert.equal(md.operatorLabel, agent.operatorLabel, `${label}: metadata.operatorLabel must match the record`)
      assert.equal(md.operatorCallsign, agent.operatorLabel, `${label}: metadata.operatorCallsign must match the record`)
      assert.equal(agent.displayName, agent.operatorLabel, `${label}: the record's displayName is an operator-facing surface and must render the callsign`)
      // ...and it must never be the internal shape.
      assert.ok(!looksLikeRawLogicalId(agent.displayName), `${label}: record displayName leaked the raw logical id (${agent.displayName})`)
      assert.ok(!looksLikeRawLogicalId(agent.operatorLabel), `${label}: operatorLabel leaked the raw logical id (${agent.operatorLabel})`)
      // The internal pair is allowed - and expected - to hold the logical form. Pinning this is
      // what makes the distinction deliberate rather than accidental: metadata.displayName is NOT
      // an operator-facing field despite its name, and logicalDisplayName is its explicit twin.
      assert.equal(md.displayName, md.logicalDisplayName, `${label}: the internal pair must agree with each other`)
    }

    service.upsertSession({ id: 'g-a-1', agent: 'codex' })
    const a1 = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'g-a-1' })
    assertAgreement('first registration', a1)

    service.unregisterAgentInstance(a1.id, 'rotate')
    service.upsertSession({ id: 'g-b-1', agent: 'codex' })
    const b1 = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'g-b-1' })
    assertAgreement('same-family peer', b1)

    service.upsertSession({ id: 'g-a-2', agent: 'codex' })
    const a2 = await service.registerAgentInstance({
      workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'g-a-2',
      metadata: { warmStartFrom: a1.id }
    })
    assertAgreement('after warm reclaim', a2)
    assertAgreement('after reload', await service.getAgentInstanceByIdAsync(a2.id))
  } finally {
    await db.close()
  }
})
