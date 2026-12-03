// Fix coverage for task 308d658a's second live repro: Zeta and Epsilon had distinct backend ids,
// but after Epsilon rebound its own pane BOTH panes rendered `ag-codorq-zeta`. Root cause was
// reconcileAgentOperatorIdentityFromPaneTitleAsync adopting a stale-but-valid callsign from the
// pane title into Epsilon's durable operatorLabel/operatorCallsign/displayName. Its only ownership
// guard required a *live* conflicting owner, and Zeta's roster row had expired — so nothing fired.
//
// A manual select-pane repaint only masked the symptom: the corrupted durable identity survived and
// would recur on the next sync. These tests pin the identity, not the rendered title.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { reconcileAgentOperatorIdentityFromPaneTitleAsync } from '../src/core/terminal-bindings.js'
import type { TerminalBindingsDeps } from '../src/core/terminal-bindings.js'

async function fixture(workspaceId: string) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', dataDir: '/tmp/codorq-test' } as any)
  service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
  const deps = (service as unknown as { terminalBindingsDeps(): TerminalBindingsDeps }).terminalBindingsDeps()
  return { db, service, deps }
}

test('an expired agent still owns its callsign: a stale pane title must not rename the rebinding agent', async () => {
  const workspaceId = 'stale-title-ws'
  const { db, service, deps } = await fixture(workspaceId)
  try {
    service.upsertSession({ id: 'sess-zeta', agent: 'antigravity' })
    service.upsertSession({ id: 'sess-epsilon', agent: 'antigravity' })

    const zeta = await service.registerAgentInstance({
      workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-zeta',
      metadata: { operatorCallsign: 'ag-codorq-zeta' }
    })
    const epsilon = await service.registerAgentInstance({
      workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-epsilon',
      metadata: { operatorCallsign: 'ag-codorq-epsilon' }
    })

    // The incident's precondition: Zeta's row is gone from the live roster while its title text
    // survives on the pane Epsilon is about to rebind.
    await service.expireAllStaleAgents()
    db.raw().prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(zeta.id)

    await reconcileAgentOperatorIdentityFromPaneTitleAsync(deps, {
      workspaceId,
      agentId: epsilon.id,
      paneTitle: 'ag-codorq-zeta DQ · idle'
    })

    const after = await service.getAgentInstanceByIdAsync(epsilon.id)
    assert.equal(after?.metadata?.operatorCallsign, 'ag-codorq-epsilon', 'Epsilon must keep its own callsign')
    assert.equal(after?.metadata?.operatorLabel, 'ag-codorq-epsilon')
    assert.notEqual(after?.displayName, 'ag-codorq-zeta', 'Epsilon must not adopt the stale title as its identity')
  } finally {
    await db.close()
  }
})

test('two Agy panes keep distinct operator identities across a rebind, with no manual repaint', async () => {
  const workspaceId = 'two-agy-ws'
  const { db, service, deps } = await fixture(workspaceId)
  try {
    service.upsertSession({ id: 'sess-z', agent: 'antigravity' })
    service.upsertSession({ id: 'sess-e', agent: 'antigravity' })

    const zeta = await service.registerAgentInstance({
      workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-z',
      metadata: { operatorCallsign: 'ag-codorq-zeta' }
    })
    const epsilon = await service.registerAgentInstance({
      workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-e',
      metadata: { operatorCallsign: 'ag-codorq-epsilon' }
    })

    // Both live this time: reconcile Epsilon against a pane still showing Zeta's title.
    await reconcileAgentOperatorIdentityFromPaneTitleAsync(deps, {
      workspaceId, agentId: epsilon.id, paneTitle: 'ag-codorq-zeta DQ · idle'
    })

    const afterZeta = await service.getAgentInstanceByIdAsync(zeta.id)
    const afterEpsilon = await service.getAgentInstanceByIdAsync(epsilon.id)

    assert.equal(afterZeta?.metadata?.operatorCallsign, 'ag-codorq-zeta')
    assert.equal(afterEpsilon?.metadata?.operatorCallsign, 'ag-codorq-epsilon')
    assert.notEqual(
      afterZeta?.metadata?.operatorCallsign,
      afterEpsilon?.metadata?.operatorCallsign,
      'the two panes must not collapse onto one identity — that is what rendered Zeta on both'
    )
  } finally {
    await db.close()
  }
})

// The adoption feature itself must survive: an agent with no callsign yet is exactly who pane-title
// adoption exists for. Without this the fix could pass by disabling the behaviour outright.
test('an agent with no operator callsign still adopts an unowned pane title', async () => {
  const workspaceId = 'fresh-adopt-ws'
  const { db, service, deps } = await fixture(workspaceId)
  try {
    service.upsertSession({ id: 'sess-fresh', agent: 'antigravity' })
    const fresh = await service.registerAgentInstance({
      workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-fresh'
    })

    await reconcileAgentOperatorIdentityFromPaneTitleAsync(deps, {
      workspaceId, agentId: fresh.id, paneTitle: 'ag-codorq-newname DQ · idle'
    })

    const after = await service.getAgentInstanceByIdAsync(fresh.id)
    assert.equal(after?.metadata?.operatorCallsign, 'ag-codorq-newname', 'unowned adoption must still work')
  } finally {
    await db.close()
  }
})
