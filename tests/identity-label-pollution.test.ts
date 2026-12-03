// Fix coverage for task 3b1f0317: an agent's displayName can become a `<callsign>.<n>`
// label — a concatenation of another agent's callsign with a third agent's numeric
// suffix — after a pane-binding collision, and that polluted label then persisted
// into durable task metadata (assignedDisplayName). See also tests/mcp-sync-pane-title.test.ts
// for the resolveSyncPaneDisplayName half of this fix.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import {
  isOperatorCallsignLike,
  canonicalizeAgentUpdateIdentityMetadata
} from '../src/core/register-identity-helpers.js'
import { reconcileAgentOperatorIdentityFromPaneTitleAsync } from '../src/core/terminal-bindings.js'
import type { TerminalBindingsDeps } from '../src/core/terminal-bindings.js'

// resolveOperatorCallsign (src/core/callsign.ts) is deliberately NOT restricted here: it is the
// same read path a genuine explicit rename (agent_update with a dot-suffixed displayName) goes
// through, and tests/agent-logical-display-name.test.ts already pins that such a rename must
// survive verbatim. The actual write-time guard for the incident's derivation path
// (reconcileAgentOperatorIdentityFromPaneTitleAsync, terminal-bindings.ts:287) is
// isOperatorCallsignLike below, which is shared by canonicalizeAgentUpdateIdentityMetadata's
// operator-label-only (sync, not rename) branch.

test('isOperatorCallsignLike rejects a <callsign>.<n> shaped label', () => {
  assert.equal(isOperatorCallsignLike('cl-orb2-lead.17'), false)
  assert.equal(isOperatorCallsignLike('cl-orb2-lead'), true)
})

test('canonicalizeAgentUpdateIdentityMetadata reverts a rejected operatorLabel instead of leaving the raw spread value in place', () => {
  const currentMetadata = { operatorLabel: 'cl-orb2-gamma', operatorCallsign: 'cl-orb2-gamma', displayName: 'cl-orb2-gamma' }
  // Simulates the shape callers build: nextMetadata already carries the incoming request via a
  // full spread of requestedMetadata BEFORE this function runs (updateAgentInstance/Async).
  const requestedMetadata = { ...currentMetadata, operatorLabel: 'cl-orb2-lead.17', operatorCallsign: 'cl-orb2-lead.17' }
  const nextMetadata: Record<string, unknown> = { ...currentMetadata, ...requestedMetadata }

  canonicalizeAgentUpdateIdentityMetadata(nextMetadata, requestedMetadata, currentMetadata)

  assert.equal(nextMetadata.operatorLabel, 'cl-orb2-gamma', 'rejected label must not survive the earlier spread')
  assert.equal(nextMetadata.operatorCallsign, 'cl-orb2-gamma')
  assert.equal(nextMetadata.displayName, 'cl-orb2-gamma', 'displayName must be untouched by a rejected operator-label-only write')
})

test('canonicalizeAgentUpdateIdentityMetadata still accepts a genuinely shaped operator label', () => {
  const currentMetadata = { operatorLabel: 'cl-orb2-gamma', displayName: 'cl-orb2-gamma' }
  const requestedMetadata = { ...currentMetadata, operatorLabel: 'cl-orb2-delta', operatorCallsign: 'cl-orb2-delta' }
  const nextMetadata: Record<string, unknown> = { ...currentMetadata, ...requestedMetadata }

  canonicalizeAgentUpdateIdentityMetadata(nextMetadata, requestedMetadata, currentMetadata)

  assert.equal(nextMetadata.operatorLabel, 'cl-orb2-delta')
  assert.equal(nextMetadata.operatorCallsign, 'cl-orb2-delta')
})

test('canonicalizeAgentUpdateIdentityMetadata heals a pre-existing polluted displayName on a subsequent valid operator label', () => {
  // Before the isOperatorCallsignLike tightening, a dot-suffixed displayName still satisfied the
  // heal gate's `isOperatorCallsignLike(currentDisplayName)` check, so a later valid operator
  // label overwrote it. Tightening the same regex used by the heal gate would otherwise reclassify
  // an already-polluted record as a deliberate custom name and freeze it forever (finding
  // 4f8adcae) — isPollutedCallsignShape keeps the heal path open for exactly that shape.
  const currentMetadata = { operatorLabel: 'cl-orb2-lead.17', operatorCallsign: 'cl-orb2-lead.17', displayName: 'cl-orb2-lead.17' }
  const requestedMetadata = { ...currentMetadata, operatorLabel: 'cl-orb2-gamma', operatorCallsign: 'cl-orb2-gamma' }
  const nextMetadata: Record<string, unknown> = { ...currentMetadata, ...requestedMetadata }

  canonicalizeAgentUpdateIdentityMetadata(nextMetadata, requestedMetadata, currentMetadata)

  assert.equal(nextMetadata.operatorLabel, 'cl-orb2-gamma')
  assert.equal(nextMetadata.operatorCallsign, 'cl-orb2-gamma')
  assert.equal(nextMetadata.displayName, 'cl-orb2-gamma', 'a pre-existing polluted displayName must still be healed by a valid operator label')
})

test('reconcileAgentOperatorIdentityFromPaneTitleAsync does not adopt a polluted pane title as this agent\'s own identity (88398da7)', async () => {
  // Drives the actual call site the incident traced to (terminal-bindings.ts:281-324), not just
  // the isOperatorCallsignLike gate it depends on in isolation. Before this fix, a stale pane
  // title's leading token was adopted verbatim into operatorLabel/operatorCallsign/displayName via
  // updateAgentInstanceAsync({ canonicalizeIdentityLabels: false }) — a write path the canonical
  // rename guard never runs over, so the isOperatorCallsignLike gate at line 287 was the only thing
  // standing between a stale title and a durable write.
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: '/tmp/codorq-test'
  } as any)

  const workspaceId = 'identity-reconcile-ws'
  service.upsertWorkspace({ id: workspaceId, title: 'Reconcile pollution', paths: [`/tmp/${workspaceId}`] })
  service.upsertSession({ id: 'sess-gamma', agent: 'claude' })

  const gamma = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-gamma',
    metadata: { operatorCallsign: 'cl-ws-gamma' }
  })

  const deps = (service as unknown as { terminalBindingsDeps(): TerminalBindingsDeps }).terminalBindingsDeps()
  await reconcileAgentOperatorIdentityFromPaneTitleAsync(deps, {
    workspaceId,
    agentId: gamma.id,
    paneTitle: 'cl-ws-lead.17 DR · idle'
  })

  const after = await service.getAgentInstanceByIdAsync(gamma.id)
  assert.equal(after?.displayName, gamma.displayName, 'displayName must be unchanged by the reconcile')
  assert.equal(after?.metadata?.operatorLabel, 'cl-ws-gamma')
  assert.equal(after?.metadata?.operatorCallsign, 'cl-ws-gamma')
  assert.equal(after?.metadata?.logicalDisplayName, gamma.metadata?.logicalDisplayName)

  await db.close()
})

test('memoryConsistencyChecks flags a live agent whose displayName contains another live agent\'s displayName as a prefix', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: '/tmp/codorq-test'
  } as any)

  const workspaceId = 'identity-collision-ws'
  service.upsertWorkspace({ id: workspaceId, title: 'Identity collision', paths: [`/tmp/${workspaceId}`] })
  service.upsertSession({ id: 'sess-lead', agent: 'claude' })
  service.upsertSession({ id: 'sess-gamma', agent: 'claude' })

  // displayName is resolved at read time via resolveOperatorCallsign (src/core/callsign.ts) from
  // metadata.operatorCallsign/operatorLabel, not trusted verbatim from raw storage — that
  // resolution is the other half of this fix (a dot-suffixed explicit label like
  // the fixture's `<callsign>.<n>` label no longer survives it). This check's own target is a *legitimate*
  // pair of explicit labels that happen to prefix-collide, which the slot allocator does not
  // itself prevent and which is exactly the shape task 3b1f0317's incident had once the (now
  // separately rejected) dot-suffix is set aside.
  const lead = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['lead'],
    sessionId: 'sess-lead',
    metadata: { operatorCallsign: 'cl-orb2-lead' }
  })
  const gamma = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-gamma',
    metadata: { operatorCallsign: 'cl-orb2-lead-shadow' }
  })

  const result = await service.memoryConsistencyChecks(workspaceId)
  const flagged = result.find((c) => c.kind === 'identity_prefix_collision' && c.id === `identity-prefix-collision-${gamma.id}`)

  assert.ok(flagged, 'expected a collision check for the polluted agent')
  assert.match(flagged!.detail, new RegExp(lead.id))

  await db.close()
})

test('memoryConsistencyChecks flags two live agents sharing the exact same displayName (bdee33bd)', async () => {
  // Observed live 2026-08-08: two different tmux panes both titled cl-codorq-delta. Unlike a
  // prefix collision (a label being WRONG), this is a label being AMBIGUOUS — it resolves to two
  // panes at once, and no amount of reading the durable record on either agent disambiguates them.
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: '/tmp/codorq-test'
  } as any)

  const workspaceId = 'identity-duplicate-ws'
  service.upsertWorkspace({ id: workspaceId, title: 'Duplicate displayName', paths: [`/tmp/${workspaceId}`] })
  service.upsertSession({ id: 'sess-delta-1', agent: 'claude' })
  service.upsertSession({ id: 'sess-delta-2', agent: 'claude' })

  const first = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-delta-1',
    metadata: { operatorCallsign: 'cl-codorq-delta' }
  })
  const second = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-delta-2'
  })
  // Registration's slot allocator (resolveOperatorCallsign) keeps two same-family explicit
  // requests from colliding, so the real incident's shape — a rename landing on an
  // already-taken callsign — has to be reproduced the way it actually happened: a direct
  // agent_update rename, the one write path with no dedup check against other live agents.
  service.updateAgentInstance({ agentId: second.id, metadata: { displayName: 'cl-codorq-delta' } })

  const result = await service.memoryConsistencyChecks(workspaceId)
  const ids = [first.id, second.id].sort()
  const flagged = result.find((c) => c.kind === 'identity_duplicate_displayname' && c.id === `identity-duplicate-displayname-${ids.join('-')}`)

  assert.ok(flagged, 'expected a duplicate-displayName check for the colliding pair')
  assert.match(flagged!.detail, new RegExp(first.id))
  assert.match(flagged!.detail, new RegExp(second.id))

  await db.close()
})

test('memoryConsistencyChecks does not flag two active agents with unrelated labels', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: '/tmp/codorq-test'
  } as any)

  const workspaceId = 'identity-no-collision-ws'
  service.upsertWorkspace({ id: workspaceId, title: 'No collision', paths: [`/tmp/${workspaceId}`] })
  service.upsertSession({ id: 'sess-a', agent: 'claude' })
  service.upsertSession({ id: 'sess-b', agent: 'claude' })

  await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-a',
    metadata: { displayName: 'cl-orb2-gamma' }
  })
  await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-b',
    metadata: { displayName: 'cl-orb2-delta' }
  })

  const result = await service.memoryConsistencyChecks(workspaceId)
  assert.equal(result.filter((c) => c.kind === 'identity_prefix_collision').length, 0)

  await db.close()
})
