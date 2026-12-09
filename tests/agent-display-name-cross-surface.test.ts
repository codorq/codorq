import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createApprovalRequest, listApprovalHistory, resolveApprovalRequest } from '../src/core/approvals.js'
import { loadConfig } from '../src/config.js'
import { buildAgentRegisterCompactSummary } from '../src/mcp/server.js'
import { overlayConversationMessageSenders, readWorkspaceTerminalSessions } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

test('one stable registered agent keeps consistent callsign and logicalName across self-report, runtime views, and Cockpit contracts, while a second agent stays distinguishable', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    redactSensitive: false,
    sensitivity: 'private'
  }))

  try {
    service.upsertWorkspace({ id: 'sample-workspace', title: 'Sample Workspace', paths: ['/tmp/sample'] })

    const first = await service.registerAgentInstance({
      workspaceId: 'sample-workspace',
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-first'
    })
    const second = await service.registerAgentInstance({
      workspaceId: 'sample-workspace',
      family: 'codex',
      roles: ['reviewer'],
      sessionId: 'sess-second'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'sample-workspace',
      agentId: first.id,
      sessionId: 'sess-first'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'sample-workspace',
      agentId: second.id,
      sessionId: 'sess-second'
    })

    // 1. Registered identity & self-report (workspace_my_work + workspace_bootstrap)
    assert.equal(first.displayName, 'cl-sample-alpha')
    assert.equal(first.operatorLabel, 'cl-sample-alpha')
    assert.equal(first.logicalName, 'claude-sample-1')
    assert.equal(second.displayName, 'cx-sample-beta')
    assert.equal(second.operatorLabel, 'cx-sample-beta')
    assert.equal(second.logicalName, 'codex-sample-2')

    const myWorkFirst = await service.workspaceMyWork('sample-workspace', first.id)
    assert.equal(myWorkFirst.ok, true)
    if (!myWorkFirst.ok) throw new Error('expected workspaceMyWork ok')
    assert.equal(myWorkFirst.displayName, 'cl-sample-alpha')
    assert.equal(myWorkFirst.operatorLabel, 'cl-sample-alpha')
    assert.equal(myWorkFirst.logicalName, 'claude-sample-1')

    const bootstrap = await service.workspaceBootstrap('sample-workspace', first.id)
    assert.ok(bootstrap)
    assert.equal(bootstrap.me?.displayName, 'cl-sample-alpha')
    assert.equal(bootstrap.me?.operatorLabel, 'cl-sample-alpha')
    const secondInBootstrap = bootstrap.agents?.find((agent) => agent.id === second.id)
    assert.equal(secondInBootstrap?.displayName, 'cx-sample-beta')
    assert.equal(secondInBootstrap?.operatorLabel, 'cx-sample-beta')

    // 2. Runtime views: terminal sessions & approval history resolve callsigns rather than raw logical display_name
    const config = loadConfig()
    const terminalSessions = await readWorkspaceTerminalSessions(
      service.getAdapter(),
      config,
      'work',
      undefined,
      { id: 'sample-workspace', title: 'Sample Workspace', primaryPath: '/tmp/sample', paths: ['/tmp/sample'] }
    )
    const firstSession = terminalSessions.find((entry) => entry.agentId === first.id)
    const secondSession = terminalSessions.find((entry) => entry.agentId === second.id)
    assert.equal(firstSession?.displayName, 'cl-sample-alpha')
    assert.equal(secondSession?.displayName, 'cx-sample-beta')

    const approvalDeps = {
      getAdapter: () => service.getAdapter(),
      getAgentInstanceByIdAsync: (id: string) => service.getAgentInstanceByIdAsync(id),
      updateAgentInstanceAsync: (input: { agentId: string; metadata: Record<string, unknown> }) => service.updateAgentInstanceAsync(input),
      getWorkspaceByIdAsync: (id: string) => service.getWorkspaceByIdAsync(id)
    }
    const approval = await createApprovalRequest(approvalDeps, {
      workspaceId: 'sample-workspace',
      sessionId: 'sess-first',
      agentId: first.id,
      requestType: 'isolated_docker_clean_install',
      description: 'Verify clean install'
    })
    await resolveApprovalRequest(approvalDeps, {
      id: approval.id,
      status: 'approved',
      decidedBy: 'operator'
    }, { decidedByKind: 'operator_ui' } as any)

    const history = await listApprovalHistory(approvalDeps, {
      namespace: 'work',
      workspaceId: 'sample-workspace'
    })
    assert.equal(history.items.length, 1)
    assert.equal(history.items[0]?.agentId, first.id)
    assert.equal(history.items[0]?.agentDisplayName, 'cl-sample-alpha')

    // 3. Explicit non-callsign displayName agent also resolves to canonical callsign across all surfaces
    service.upsertWorkspace({ id: 'other-workspace', title: 'Other Workspace', paths: ['/tmp/other'] })
    const explicit = await service.registerAgentInstance({
      workspaceId: 'sample-workspace',
      family: 'antigravity',
      roles: ['qa'],
      sessionId: 'sess-explicit',
      metadata: { displayName: 'Explicit Reviewer' }
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'sample-workspace',
      agentId: explicit.id,
      sessionId: 'sess-explicit'
    })
    const foreign = await service.registerAgentInstance({
      workspaceId: 'other-workspace',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-foreign'
    })

    const explicitApproval = await createApprovalRequest(approvalDeps, {
      workspaceId: 'sample-workspace',
      sessionId: 'sess-explicit',
      agentId: explicit.id,
      requestType: 'isolated_docker_clean_install',
      description: 'Verify explicit-name agent in approval history'
    })
    await resolveApprovalRequest(approvalDeps, {
      id: explicitApproval.id,
      status: 'approved',
      decidedBy: 'operator'
    }, { decidedByKind: 'operator_ui' } as any)
    const explicitHistory = await listApprovalHistory(approvalDeps, {
      namespace: 'work',
      workspaceId: 'sample-workspace'
    })
    const explicitHistoryRow = explicitHistory.items.find((item) => item.agentId === explicit.id)
    assert.equal(explicitHistoryRow?.agentDisplayName, explicit.displayName)

    const terminalWithExplicit = await readWorkspaceTerminalSessions(
      service.getAdapter(),
      config,
      'work',
      undefined,
      { id: 'sample-workspace', title: 'Sample Workspace', primaryPath: '/tmp/sample', paths: ['/tmp/sample'] }
    )
    assert.equal(terminalWithExplicit.find((entry) => entry.agentId === explicit.id)?.displayName, explicit.displayName)

    // 4. Conversation sender overlay resolves missing/id/logicalName to callsign, keeps custom names, and ignores other workspaces
    const conversationMessages: Array<{ role: string; agentId: string; displayName?: string | null }> = [
      { role: 'agent', agentId: first.id, displayName: first.logicalName },
      { role: 'agent', agentId: first.id, displayName: first.id },
      { role: 'agent', agentId: first.id, displayName: undefined },
      { role: 'agent', agentId: first.id, displayName: 'Historical Alias' },
      { role: 'agent', agentId: second.id, displayName: second.logicalName },
      { role: 'agent', agentId: explicit.id, displayName: explicit.logicalName },
      { role: 'agent', agentId: foreign.id, displayName: foreign.logicalName }
    ]
    await overlayConversationMessageSenders(service, 'sample-workspace', conversationMessages)
    assert.deepEqual(
      conversationMessages.map((msg) => msg.displayName),
      [
        'cl-sample-alpha',
        'cl-sample-alpha',
        'cl-sample-alpha',
        'Historical Alias',
        'cx-sample-beta',
        explicit.displayName,
        foreign.logicalName
      ]
    )

    // 5. Self-report compact agent_register summary builder exposes displayName, operatorLabel, and logicalName
    const compactSummary = buildAgentRegisterCompactSummary({
      agent: first,
      sessionId: 'sess-first',
      includeBootstrap: false
    })
    assert.equal(compactSummary.displayName, 'cl-sample-alpha')
    assert.equal(compactSummary.operatorLabel, 'cl-sample-alpha')
    assert.equal(compactSummary.logicalName, 'claude-sample-1')
  } finally {
    await db.close()
  }
})
