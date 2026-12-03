import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { MemoryService } from '../src/core/service.js'
import { createConfiguredMcpServer } from '../src/mcp/server.js'
import { reserveLeadWake, finishLeadWake, readLeadWakeSlot } from '../src/core/lead-wake-cadence.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

const semantic = {
  enabled: false as const,
  provider: 'local-hash' as const,
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function callMyWork(client: Client, args: Record<string, unknown>) {
  const result = await client.callTool({ name: 'workspace_my_work', arguments: args })
  const text = (result.content as Array<{ text: string }>)[0].text
  return { isError: result.isError === true, body: JSON.parse(text) as Record<string, any> }
}

for (const responseMode of ['inline', 'receipt'] as const) {
  for (const cursorKind of ['full', 'delta'] as const) {
    for (const detail of ['compact', 'full'] as const) {
      test(`MCP workspace_my_work ACKs the exact lead slot with ${responseMode}/${cursorKind}/${detail}`, async () => {
        const db = await createTestMemoryDb()
        const service = new MemoryService(db, {
          namespace: 'work',
          schedulerDisabled: true,
          redactSensitive: false,
          policy: 'default',
          sensitivity: 'private',
          semantic,
          mcpRuntimeSessionId: 'session-own'
        })
        const transportId = `transport-${responseMode}-${cursorKind}-${detail}`
        const dataDir = testFixturePath(`workspace-my-work-cadence-ack-${responseMode}-${cursorKind}-${detail}`)
        const server = createConfiguredMcpServer(service, {
          dataDir,
          memoryDir: join(dataDir, 'memory'),
          longTermMemoryPath: join(dataDir, 'MEMORY.md')
        }, 'work', () => transportId, () => new Set([transportId]))
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'workspace-my-work-cadence-ack', version: '1.0.0' }, { capabilities: {} })
        const scope = { workspaceId: 'ws-my-work-cadence-ack', agentId: '', sessionId: 'session-own' }

        try {
          await service.upsertWorkspaceAsync({ id: scope.workspaceId, title: scope.workspaceId, paths: ['/tmp/ws-my-work-cadence-ack'] })
          const agent = await service.registerAgentInstance({
            workspaceId: scope.workspaceId,
            family: 'claude',
            roles: ['dev', 'lead'],
            sessionId: scope.sessionId
          })
          scope.agentId = agent.id
          await service.startRuntimeSessionAsync({ workspaceId: scope.workspaceId, agentId: agent.id, sessionId: scope.sessionId })
          await service.bindMcpTransportSessionAsync({ transportSessionId: transportId, runtimeSessionId: scope.sessionId })
          await server.connect(serverTransport)
          await client.connect(clientTransport)

          for (let index = 0; index < 8; index += 1) {
            await service.createTaskAsync({
              listId: `work::workspace-${scope.workspaceId}`,
              title: `Assigned cadence receipt row ${index} ${'x'.repeat(100)}`,
              status: 'ready',
              actorAgent: 'human',
              metadata: {
                workspaceId: scope.workspaceId,
                assignedAgentId: scope.agentId,
                requiredRoles: ['lead'],
                acceptanceCriteria: ['Preserve exact session acknowledgement'],
                testPlan: ['Read the assigned task through workspace_my_work']
              }
            })
          }

          const baseline = await callMyWork(client, {
            workspaceId: scope.workspaceId,
            agentId: scope.agentId,
            cursor: 'full',
            detail: 'full',
            responseMode: 'inline'
          })
          assert.equal(baseline.isError, false)
          assert.equal(baseline.body.kind, 'inline')
          const nextCursor = baseline.body.data.nextCursor as string
          assert.ok(nextCursor)

          const reserved = await reserveLeadWake(service.getAdapter(), {
            ...scope,
            now: Date.now(),
            cooldownMs: 120000,
            attentionOnly: false,
            taskId: 'fixture-task',
            reason: 'fixture'
          })
          assert.ok('token' in reserved)
          await finishLeadWake(service.getAdapter(), scope, { token: reserved.token, delivered: true, now: Date.now() })
          assert.equal((await readLeadWakeSlot(service.getAdapter(), scope))?.state, 'pending')

          const result = await callMyWork(client, {
            workspaceId: scope.workspaceId,
            agentId: scope.agentId,
            cursor: cursorKind === 'full' ? 'full' : nextCursor,
            detail,
            responseMode
          })
          assert.equal(result.isError, false)
          if (responseMode === 'inline') assert.equal(result.body.kind, 'inline')
          // Receipt mode intentionally falls back to the smaller baseline envelope when
          // a receipt would cost more than inline or file-ref delivery.
          assert.equal((await readLeadWakeSlot(service.getAdapter(), scope))?.state, 'acknowledged')
        } finally {
          await client.close()
          await server.close()
          await db.close()
        }
      })
    }
  }
}

for (const mismatch of ['foreign-agent', 'wrong-session', 'unbound'] as const) {
  test(`MCP workspace_my_work ${mismatch} cannot acknowledge the lead slot`, async () => {
    const db = await createTestMemoryDb()
    const service = new MemoryService(db, {
      namespace: 'work',
      schedulerDisabled: true,
      redactSensitive: false,
      policy: 'default',
      sensitivity: 'private',
      semantic,
      mcpRuntimeSessionId: 'session-foreign'
    })
    const transportId = `transport-${mismatch}`
    const dataDir = testFixturePath(`workspace-my-work-cadence-refusal-${mismatch}`)
    const server = createConfiguredMcpServer(service, {
      dataDir,
      memoryDir: join(dataDir, 'memory'),
      longTermMemoryPath: join(dataDir, 'MEMORY.md')
    }, 'work', () => transportId, () => new Set([transportId]))
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'workspace-my-work-cadence-ack', version: '1.0.0' }, { capabilities: {} })
    const workspaceId = 'ws-my-work-cadence-refusal'
    let ownAgentId = ''
    let foreignAgentId = ''
    const ownScope = { workspaceId, agentId: '', sessionId: 'session-own' }

    try {
      await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/ws-my-work-cadence-refusal'] })
      const initialSession = mismatch === 'wrong-session' ? 'session-old' : ownScope.sessionId
      const ownAgent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['lead'], sessionId: initialSession })
      ownAgentId = ownAgent.id
      ownScope.agentId = ownAgentId
      await service.startRuntimeSessionAsync({ workspaceId, agentId: ownAgentId, sessionId: initialSession })
      if (mismatch !== 'unbound') {
        await service.bindMcpTransportSessionAsync({ transportSessionId: transportId, runtimeSessionId: initialSession })
      }
      if (mismatch === 'foreign-agent') {
        const foreignAgent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'session-foreign' })
        foreignAgentId = foreignAgent.id
        await service.startRuntimeSessionAsync({ workspaceId, agentId: foreignAgentId, sessionId: 'session-foreign' })
      }
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      if (mismatch === 'wrong-session') {
        const baseline = await callMyWork(client, { workspaceId, agentId: ownAgentId, cursor: 'full', detail: 'full', responseMode: 'inline' })
        assert.equal(baseline.isError, false)
        // Reproduce a same-agent transport bound to its older runtime session while
        // the agent row names a newer canonical session. This is fixture-only mutation.
        const adapter = service.getAdapter()
        assert.equal(adapter.engine, 'sqlite')
        ownScope.sessionId = 'session-current'
        adapter.requireSqlite().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run(ownScope.sessionId, ownAgentId)
      }

      const reserved = await reserveLeadWake(service.getAdapter(), {
        ...ownScope,
        now: Date.now(),
        cooldownMs: 120000,
        attentionOnly: false,
        taskId: 'fixture-task',
        reason: 'fixture'
      })
      assert.ok('token' in reserved)
      await finishLeadWake(service.getAdapter(), ownScope, { token: reserved.token, delivered: true, now: Date.now() })

      const requestedAgentId = mismatch === 'foreign-agent' ? foreignAgentId : ownAgentId
      const result = await callMyWork(client, { workspaceId, agentId: requestedAgentId, cursor: 'full', responseMode: 'inline' })
      assert.equal(result.isError, true)
      assert.equal(result.body.error, mismatch === 'unbound' ? 'unbound_caller' : 'identity_conflict')
      assert.equal((await readLeadWakeSlot(service.getAdapter(), ownScope))?.state, 'pending')
    } finally {
      await client.close()
      await server.close()
      await db.close()
    }
  })
}

test('canary records the verified recipient check-in against the current task wake', async (t) => {
  const previousRunId = process.env.CODORQ_WAKE_CANARY_RUN_ID
  const runId = 'b2a703f1'
  const workspaceId = `canary-${runId}`
  const sessionId = 'canary-test-session'
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work', schedulerDisabled: true, redactSensitive: false, policy: 'default',
    sensitivity: 'private', semantic, mcpRuntimeSessionId: sessionId
  })
  try {
    await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/wake-canary-fixture'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId })
    const binding = await service.createTerminalBinding({
      workspaceId, agentId: agent.id, sessionId, tmuxSessionName: 'tns-canary-codex', tmuxPaneId: '%181'
    })
    // Keep the real task and session checks while replacing the external pane-presence probe.
    t.mock.method(service, 'getDispatchableAgentsAsync', async () => ({ dispatchable: [agent], diagnostics: [] }))
    const task = await service.createTaskAsync({
      listId: `work::workspace-${workspaceId}`, title: 'Canary evidence fixture', status: 'ready', actorAgent: 'human',
      metadata: {
        workspaceId, assignedAgentId: agent.id, requiredRoles: ['dev'],
        acceptanceCriteria: ['Check the exact bound recipient'], testPlan: ['Read the canary event']
      }
    })
    const recordedWake = await service['writeSchedulerTaskStateAsync'](workspaceId, task, {
      metadata: {
        ...task.metadata,
        wakeSubmission: {
          state: 'inserted', agentId: agent.id, bindingId: binding.id, sessionId,
          submissionAttemptId: 'current-attempt', insertedAt: new Date(Date.now() - 2000).toISOString()
        }
      },
      eventReason: 'canary_fixture_wake'
    })
    assert.equal(recordedWake, true)
    const queued = await service.getTaskByIdAsync(task.id)
    assert.equal(queued?.status, 'ready')
    assert.ok(queued?.metadata?.wakeSubmission, JSON.stringify(queued?.metadata))
    assert.equal(binding.status, 'live')
    assert.equal(await service.isWorkspaceMyWorkCallerVerifiedAsync(workspaceId, agent.id), true)
    const readEvents = () => db.getAdapter().requireSqlite().prepare(
      "SELECT metadata_json FROM messages WHERE session_id = ? AND json_extract(metadata_json, '$.kind') = 'canary_workspace_my_work'"
    ).all(`workspace/${workspaceId}/scheduler`) as Array<{ metadata_json: string }>

    process.env.CODORQ_WAKE_CANARY_RUN_ID = '00000000'
    await service.workspaceMyWork(workspaceId, agent.id, 1, { callerVerified: true, cursor: 'full' })
    assert.equal(readEvents().length, 0)
    process.env.CODORQ_WAKE_CANARY_RUN_ID = runId
    await service.workspaceMyWork(workspaceId, agent.id, 1, { callerVerified: false, cursor: 'full' })
    assert.equal(readEvents().length, 0)
    const response = await service.workspaceMyWork(workspaceId, agent.id, 1, { callerVerified: true, cursor: 'full' })
    assert.ok(response.ok, JSON.stringify(response))
    assert.ok(response.assignedToMe.some(row => row.id === task.id))
    const events = readEvents().map(row => JSON.parse(row.metadata_json))
    assert.equal(events.length, 1)
    assert.deepEqual(
      [events[0].taskId, events[0].agentId, events[0].sessionId, events[0].bindingId, events[0].submissionAttemptId],
      [task.id, agent.id, sessionId, binding.id, 'current-attempt']
    )
  } finally {
    if (previousRunId === undefined) delete process.env.CODORQ_WAKE_CANARY_RUN_ID
    else process.env.CODORQ_WAKE_CANARY_RUN_ID = previousRunId
    await db.close()
  }
})
