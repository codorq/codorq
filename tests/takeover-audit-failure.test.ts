import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  for (const failure of ['audit', 'durable-message'] as const) {
    test(`${dbEngine}: ${failure} failure preserves incumbent, binding and reusable approval`, async () => {
      const config = buildTestMemoryConfig({ dbEngine })
      const db = await createTestMemoryDb(config)
      const provider = providerProcessFixture()
      const service = new MemoryService(db, { namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false, semantic: config.semantic,
        hostMachineIdReader: () => 'fixture-host-f8c462eb',
        processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
        tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' } })
      try {
        await service.upsertWorkspaceAsync({ id: 'ws-audit', title: 'Audit failure', paths: ['/tmp/ws-audit'] })
        const agent = await service.registerAgentInstance({ workspaceId: 'ws-audit', family: 'codex', roles: ['dev'], sessionId: 'incumbent' })
        provider.declare({ id: '%900001', session: 'tns-audit-test', window: 0, index: 1, family: 'codex' })
        await service.startRuntimeSessionAsync({ workspaceId: 'ws-audit', agentId: agent.id, sessionId: 'incumbent', tmuxSessionName: 'tns-audit-test', primaryPaneId: '%900001', primaryWindowIndex: 0 })
        const binding = await service.createTerminalBinding({ workspaceId: 'ws-audit', agentId: agent.id, sessionId: 'incumbent', tmuxSessionName: 'tns-audit-test', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900001' })
        // The audit rollback cases begin after the incumbent pane has closed. Keep its
        // historical session/binding, but not the live test PID recorded by the proven start.
        provider.retire('%900001')
        if (dbEngine === 'sqlite') db.raw().prepare('UPDATE sessions SET pid = NULL WHERE id = ?').run('incumbent')
        else await db.getAdapter().requirePostgres().query('UPDATE sessions SET pid = NULL WHERE id = $1', ['incumbent'])
        const approval = await service.createApprovalRequestAsync({ workspaceId: 'ws-audit', agentId: agent.id, sessionId: 'incumbent', requestType: 'identity_takeover', description: 'audit test', metadata: {
          takeover: { workspaceId: 'ws-audit', agentId: agent.id, incumbentSessionId: 'incumbent', targetSessionId: 'replacement' }
        } })
        await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })
        const beforeSession = await service.getRuntimeSessionByIdAsync('incumbent')
        const beforeApproval = await service.getApprovalRequestByIdAsync(approval.id)
        const readBinding = async () => dbEngine === 'postgres'
          ? (await db.getAdapter().requirePostgres().query('SELECT status, session_id, updated_at FROM terminal_bindings WHERE id = $1', [binding.id])).rows[0]
          : db.raw().prepare('SELECT status, session_id, updated_at FROM terminal_bindings WHERE id = ?').get(binding.id)
        const beforeBinding = await readBinding()
        const method = failure === 'audit' ? 'recordOperatorTakeoverAuditAsync' : 'addMessageAsync'
        const original = (service as any)[method]
        ;(service as any)[method] = async () => { throw new Error('injected mandatory audit failure') }
        provider.declare({ id: '%900002', session: 'tns-audit-test', window: 0, index: 2, family: 'codex' })
        const start = () => service.startRuntimeSessionAsync({ workspaceId: 'ws-audit', agentId: agent.id, sessionId: 'replacement', primaryPaneId: '%900002', metadata: { operatorApprovedRotation: true, takeoverApprovalId: approval.id } }, { route: 'operator_ui' })
        await assert.rejects(start, /injected mandatory audit failure/)
        assert.deepEqual(await service.getRuntimeSessionByIdAsync('incumbent'), beforeSession)
        assert.deepEqual(await readBinding(), beforeBinding)
        assert.deepEqual(await service.getApprovalRequestByIdAsync(approval.id), beforeApproval)
        assert.equal(await service.getRuntimeSessionByIdAsync('replacement'), null)
        ;(service as any)[method] = original
        ;(service as any).options.runtimeLogger = {
          debug: () => {}, info: () => {}, error: () => {},
          warn: (_component: string, event: string) => {
            if (event === 'operator-identity-takeover-attempt') throw new Error('diagnostic log unavailable')
          }
        }
        const replacement = await start()
        assert.equal(replacement.agentId, agent.id)
        assert.equal(replacement.sessionId, 'replacement')
        const consumed = await service.getApprovalRequestByIdAsync(approval.id)
        assert.ok((consumed?.metadata?.takeover as Record<string, unknown>)?.consumedAt)
        assert.equal((await service.getRuntimeSessionByIdAsync('incumbent'))?.agentId, undefined)
      } finally { await service.close() }
    })
  }
  test(`${dbEngine}: concurrent approval consumption has exactly one winner`, async () => {
    const config = buildTestMemoryConfig({ dbEngine })
    const db = await createTestMemoryDb(config)
    const service = new MemoryService(db, { namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false, semantic: config.semantic })
    try {
      await service.upsertWorkspaceAsync({ id: 'ws-consume', title: 'Consume', paths: ['/tmp/ws-consume'] })
      const agent = await service.registerAgentInstance({ workspaceId: 'ws-consume', family: 'codex', roles: ['dev'], sessionId: 'incumbent' })
      const approval = await service.createApprovalRequestAsync({ workspaceId: 'ws-consume', agentId: agent.id, sessionId: 'incumbent', requestType: 'identity_takeover', description: 'consume once', metadata: {
        takeover: { workspaceId: 'ws-consume', agentId: agent.id, incumbentSessionId: 'incumbent', targetSessionId: 'replacement' }
      } })
      await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })
      const input = { workspaceId: 'ws-consume', agentId: agent.id, incumbentSessionId: 'incumbent', attemptedSessionId: 'replacement', approvalId: approval.id }
      const results = await Promise.allSettled([
        (service as any).consumeTakeoverApprovalAsync(input),
        (service as any).consumeTakeoverApprovalAsync(input)
      ])
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
      const refused = results.find(result => result.status === 'rejected') as PromiseRejectedResult
      assert.match(String(refused.reason), /already used|changed/)
    } finally { await service.close() }
  })
}
