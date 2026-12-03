import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: independent report services share the latest durable lead decision`, async () => {
    const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine: 'postgres', postgres: { host: 'localhost', port: 5432, database: 'codorq-test' } } : {})
    const options = partialServiceOptions({ namespace: 'work', tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' }) })
    const writer = new MemoryService(db, options)
    const reader = new MemoryService(db, options)
    try {
      await writer.upsertWorkspaceAsync({ id: 'ws-durable', title: 'Durable', paths: ['/tmp/ws-durable'] })
      const lead = await writer.registerAgentInstance({ workspaceId: 'ws-durable', family: 'human', roles: ['lead'], claimLeadIfMissing: true, metadata: { nonTerminal: true } })
      const empty = await reader.workspaceIdleReport('ws-durable')
      assert.equal(empty.leadWakeBackoff?.durableDecision, undefined)
      assert.equal(empty.leadWakeBackoff?.runtimeStateAvailable, false)
      for (const [kind, reason, submission] of [
        ['skipped', 'cooldown active', undefined],
        ['skipped', 'delivery refused: operator input', undefined],
        ['attention', 'busy: attention only', undefined],
        ['sent', 'historical insertion', undefined],
        ['sent', 'verified delivery', 'verified']
      ] as const) {
        await (writer as any).recordSchedulerWakeAsync({ workspaceId: 'ws-durable', agent: lead, kind, target: '%test', title: 'Wake', reason, terminalSubmission: submission })
        const first = await writer.workspaceIdleReport('ws-durable')
        const second = await reader.workspaceIdleReport('ws-durable')
        const decision = (second.leadWakeBackoff as any)?.durableDecision
        assert.ok(decision, 'durable decision must be available without writer process maps')
        assert.equal(decision.agentId, lead.id)
        assert.equal(decision.workspaceId, 'ws-durable')
        assert.equal(decision.kind, kind)
        assert.equal(decision.target, '%test')
        assert.equal(decision.reason, reason)
        assert.equal(decision.outcome, kind === 'attention' ? 'attention_only' : kind === 'sent' ? 'terminal_delivery_recorded' : 'suppressed')
        assert.equal(decision.terminalSubmission, kind === 'sent' ? submission ?? 'unknown' : 'not_attempted')
        assert.deepEqual(decision, (first.leadWakeBackoff as any)?.durableDecision)
      }
      await writer.upsertWorkspaceAsync({ id: 'ws-other', title: 'Other', paths: ['/tmp/ws-other'] })
      const other = await writer.registerAgentInstance({ workspaceId: 'ws-other', family: 'human', roles: ['lead'], claimLeadIfMissing: true, metadata: { nonTerminal: true } })
      await (writer as any).recordSchedulerWakeAsync({ workspaceId: 'ws-other', agent: other, kind: 'attention', title: 'Other', target: '%other', reason: 'other workspace' })
      // More than the wake-summary window of unrelated events must not hide the lead decision.
      for (let index = 0; index < 301; index++) {
        await (writer as any).recordSchedulerWakeAsync({ workspaceId: 'ws-durable', agent: other, kind: 'heartbeat', title: 'Recovery', reason: 'terminal_binding_rehydration_live_pane' })
      }
      const isolated = await reader.workspaceIdleReport('ws-durable')
      assert.equal(isolated.leadWakeBackoff?.durableDecision?.target, '%test')
      assert.equal(isolated.leadWakeBackoff?.durableDecision?.terminalSubmission, 'verified')
      assert.equal((await reader.workspaceIdleReport('ws-other')).leadWakeBackoff?.durableDecision?.target, '%other')
    } finally { await db.close() }
  })
}
