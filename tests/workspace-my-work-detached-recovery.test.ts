import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { MemoryService } from '../src/core/service.js'
import { createConfiguredMcpServer } from '../src/mcp/server.js'
import { reserveLeadWake, finishLeadWake, readLeadWakeSlot } from '../src/core/lead-wake-cadence.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const cases = ['recipient', 'observer', 'unbound', 'foreign', 'missing-presence', 'wrong-session',
  'wrong-pane', 'absent-pane', 'competing-claim', 'planned-offline', 'retired', 'stale-recipient',
  'dead-pane', 'wrong-coordinates', 'dead-session', 'wrong-workspace', 'foreign-wrong-workspace', 'replaced-transport', 'unbound-inherited-context',
  'live-binding-recipient', 'failed-recovery-live-binding'] as const

for (const engine of ['sqlite', 'postgres'] as const) {
  for (const scenario of cases) {
    test(`${engine}: ${scenario === 'wrong-workspace' ? 'active same-agent wrong-workspace check-in' : 'detached check-in ' + scenario} preserves recovery and ACK boundaries`, {
      skip: engine === 'postgres' && !process.env.CODORQ_CADENCE_TEST_PG_URL
    }, async (t) => {
      const db = await createTestMemoryDb(engine === 'postgres' ? {
        dbEngine: 'postgres', postgres: { url: process.env.CODORQ_CADENCE_TEST_PG_URL!, host: '127.0.0.1', port: 5432, database: 'codorq-test' }
      } : {})
      const adapter = db.getAdapter()
      const sql = async (query: string, values: unknown[] = []) => {
        if (engine === 'sqlite') return adapter.requireSqlite().prepare(query).all(...values)
        let index = 0
        return (await adapter.requirePostgres().query(query.replace(/\?/g, () => `$${++index}`), values)).rows
      }
      const dataDir = testFixturePath(`detached-${engine}-${scenario}`)
      const stateDir = join(dataDir, 'channel-state')
      mkdirSync(stateDir, { recursive: true })
      let panePresent = true
      let paneDead = false
      let paneSession = 'tns-codorq'
      const provider = providerProcessFixture([{ id: '%900003', session: 'tns-codorq', window: 1, index: 2, family: 'claude', rootPid: process.ppid }])
      const service = new MemoryService(db, {
        namespace: 'work', dataDir, schedulerDisabled: true, redactSensitive: false,
        policy: 'default', sensitivity: 'private', semantic: { enabled: false, provider: 'local-hash',
          model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
        processLister: provider.processLister,
        processStartTimeReader: provider.processStartTimeReader,
        tmuxRunner: (args) => provider.merge(args, { status: 0, stdout: args[0] === 'list-panes' && panePresent
          ? `%900003\t${paneSession}\t1\t2\tcl-codorq-current\t/tmp/ws\tclaude\t\t${paneDead ? 1 : 0}` : '', stderr: '' })
      })
      const transportId = `transport-${engine}-${scenario}`
      const serverService = scenario === 'unbound-inherited-context'
        ? service.withMcpSession('inherited-context', undefined, 'current-session') : service
      const server = createConfiguredMcpServer(serverService, {
        dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md')
      }, 'work', () => transportId, () => new Set([transportId]))
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'detached-recovery-test', version: '1.0.0' }, { capabilities: {} })
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args })
        const block = result.content as Array<{ text: string }>
        const parsed = JSON.parse(block[0].text)
        return parsed.kind === 'inline' ? parsed.data : parsed
      }
      try {
        const workspaceId = 'ws-detached'
        await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/ws'] })
        const current = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], metadata: { nonTerminal: true } })
        const stale = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], metadata: { nonTerminal: true } })
        const sessionId = 'current-session'
        await service.startRuntimeSessionAsync({ workspaceId, agentId: current.id, sessionId,
          primaryPaneId: '%900003', tmuxSessionName: 'tns-codorq', primaryWindowIndex: 1 })
        await server.connect(serverTransport)
        await client.connect(clientTransport)
        if (scenario !== 'unbound' && scenario !== 'unbound-inherited-context') {
          const foreign = scenario === 'foreign' || scenario === 'foreign-wrong-workspace'
          const transportAgent = foreign
            ? await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], metadata: { nonTerminal: true } })
            : current
          if (foreign) await service.startRuntimeSessionAsync({ workspaceId, agentId: transportAgent.id, sessionId: 'foreign-session' })
          // Seed an authenticated transport before historical corruption. The check-in loads
          // the real server's durable binding into its transport map; no caller ids bind it.
          await service.bindMcpTransportSessionAsync({ transportSessionId: transportId, runtimeSessionId: foreign ? 'foreign-session' : sessionId })
          const bound = await call('workspace_my_work', { workspaceId, agentId: transportAgent.id, cursor: 'full', responseMode: 'inline' })
          assert.equal(bound.ok, true, JSON.stringify(bound))
        }
        if (scenario !== 'wrong-workspace') {
          await service.unregisterAgentInstanceAsync(current.id, 'rotate', stale.id)
          await service.startRuntimeSessionAsync({ workspaceId, agentId: stale.id, sessionId: 'stale-session',
            primaryPaneId: '%900003', tmuxSessionName: 'tns-codorq', primaryWindowIndex: 1 })
          await sql("UPDATE terminal_bindings SET status = 'replaced', replaced_by_agent_id = ? WHERE agent_id = ? RETURNING id", [stale.id, current.id])
          await sql("UPDATE terminal_bindings SET status = 'replaced', replaced_by_agent_id = ? WHERE agent_id = ? RETURNING id", [current.id, stale.id])
          await sql("UPDATE agent_instances SET status = 'active', session_id = ? WHERE id = ? RETURNING id", [sessionId, current.id])
        }
        if (scenario !== 'missing-presence') {
          writeFileSync(join(stateDir, 'current-session.json'), JSON.stringify({ agent: 'claude', agentId: current.id,
            sessionId: scenario === 'wrong-session' ? 'wrong-session' : sessionId,
            tmuxPane: scenario === 'wrong-pane' ? '%900004' : '%900003', workspaceId }))
        }
        if (scenario === 'competing-claim') writeFileSync(join(stateDir, 'stale-session.json'), JSON.stringify({ agent: 'claude', agentId: stale.id, sessionId: 'stale-session', tmuxPane: '%900003', workspaceId }))
        // The scenario's own pane answer replaces the declared provider pane from here on.
        if (scenario === 'absent-pane' || scenario === 'dead-pane' || scenario === 'wrong-coordinates') provider.retire('%900003')
        if (scenario === 'absent-pane') panePresent = false
        if (scenario === 'dead-pane') paneDead = true
        if (scenario === 'wrong-coordinates') paneSession = 'other-tmux-session'
        if (scenario === 'planned-offline') await sql("UPDATE sessions SET status = 'planned_offline', agent_id = ? WHERE id = ? RETURNING id", [current.id, sessionId])
        if (scenario === 'dead-session') await sql("UPDATE sessions SET status = 'dead', agent_id = ? WHERE id = ? RETURNING id", [current.id, sessionId])
        if (scenario === 'retired') await sql("UPDATE agent_instances SET status = 'expired' WHERE id = ? RETURNING id", [current.id])
        if (scenario === 'wrong-workspace' || scenario === 'foreign-wrong-workspace') {
          await service.upsertWorkspaceAsync({ id: 'other-workspace', title: 'Other workspace', paths: ['/tmp/other-ws'] })
        }
        if (scenario === 'replaced-transport') await service.bindMcpTransportSessionAsync({ transportSessionId: 'replacement-transport', runtimeSessionId: sessionId })
        if (scenario === 'stale-recipient') writeFileSync(join(stateDir, 'current-session.json'), JSON.stringify({ agent: 'claude', agentId: stale.id, sessionId: 'stale-session', tmuxPane: '%900003', workspaceId }))
        if (scenario === 'live-binding-recipient' || scenario === 'failed-recovery-live-binding') {
          await sql("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ? RETURNING id", [current.id])
          assert.equal((await service.listRegisteredAgentsAsync(workspaceId)).find((agent) => agent.id === current.id)?.isLive, true)
        }
        await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Current occupant work', status: 'ready',
          metadata: { workspaceId, assignedAgentId: current.id, requiredRoles: ['dev'], acceptanceCriteria: ['recover current occupant'], testPlan: ['exact recipient check-in'] } })
        const scope = { workspaceId, agentId: current.id, sessionId }
        const reserved = await reserveLeadWake(adapter, { ...scope, now: Date.now(), cooldownMs: 120000, attentionOnly: false, taskId: 'fixture', reason: 'fixture' })
        assert.ok('token' in reserved)
        await finishLeadWake(adapter, scope, { token: reserved.token, delivered: true, now: Date.now() })
        const before = await sql('SELECT agent_id, status, last_heartbeat_at, metadata_json FROM sessions WHERE id = ?', [sessionId])
        const oldWorkActivity = '2000-01-01T00:00:00.000Z'
        const currentMetadata = (await service.getAgentInstanceByIdAsync(current.id))?.metadata
        await sql('UPDATE agent_instances SET metadata_json = ? WHERE id = ? RETURNING id',
          [JSON.stringify({ ...currentMetadata, lastWorkActivityAt: oldWorkActivity }), current.id])
        if (scenario === 'failed-recovery-live-binding') {
          t.mock.method(MemoryService.prototype, 'startRuntimeSessionAsync', async () => { throw new Error('fixture: guarded recovery failed') })
        }
        const assertNoRecoveryEffects = async (why: string) => {
          assert.deepEqual(await sql('SELECT agent_id, status, last_heartbeat_at, metadata_json FROM sessions WHERE id = ?', [sessionId]), before,
            `${why} must not revive, heartbeat or rewrite its session`)
          assert.equal((await readLeadWakeSlot(adapter, scope))?.state, 'pending', `${why} cannot consume the wake`)
          assert.equal((await service.getAgentInstanceByIdAsync(current.id))?.metadata?.lastWorkActivityAt, oldWorkActivity,
            `${why} cannot renew work activity`)
        }
        if (scenario === 'recipient' || scenario === 'live-binding-recipient') {
          // A server with no in-memory entry for this transport (only the durable row names it) must refuse:
          // recovery below is authorized by the live connection's own entry, not by the durable row alone.
          const [coldClientTransport, coldServerTransport] = InMemoryTransport.createLinkedPair()
          const coldServer = createConfiguredMcpServer(service, {
            dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md')
          }, 'work', () => transportId, () => new Set([transportId]))
          const coldClient = new Client({ name: 'detached-recovery-cold', version: '1.0.0' }, { capabilities: {} })
          try {
            await coldServer.connect(coldServerTransport)
            await coldClient.connect(coldClientTransport)
            const cold = await coldClient.callTool({ name: 'workspace_my_work', arguments: { workspaceId, agentId: current.id, cursor: 'full', responseMode: 'inline' } })
            assert.equal(cold.isError, true)
            assert.equal(JSON.parse((cold.content as Array<{ text: string }>)[0].text).error, 'unbound_caller')
            await assertNoRecoveryEffects('a refused check-in on a transport with no live entry')
          } finally {
            await coldClient.close()
            await coldServer.close()
          }
        }
        const result = scenario === 'observer'
          ? await service.workspaceMyWork(workspaceId, current.id, 10, { callerVerified: true })
          : await call('workspace_my_work', {
              workspaceId: scenario === 'wrong-workspace' || scenario === 'foreign-wrong-workspace' ? 'other-workspace' : workspaceId,
              agentId: current.id, cursor: 'full', responseMode: 'inline'
            })
        if (scenario === 'recipient' || scenario === 'live-binding-recipient') {
          assert.equal(result.ok, true, JSON.stringify(result))
          assert.equal((await service.getRuntimeSessionByMcpTransportIdAsync(transportId))?.sessionId, sessionId,
            'recovery must come from the transport that stayed durably bound to the session, not a new binding')
          assert.ok(result.assignedToMe.some((task: { title: string }) => task.title === 'Current occupant work'))
          assert.equal((await service.getRuntimeSessionByIdAsync(sessionId))?.status, 'active')
          assert.equal((await readLeadWakeSlot(adapter, scope))?.state, 'acknowledged')
          const workActivity = (await service.getAgentInstanceByIdAsync(current.id))?.metadata?.lastWorkActivityAt
          assert.equal(typeof workActivity, 'string', 'a successful verified check-in renews work activity')
          assert.notEqual(workActivity, oldWorkActivity)
          const staleWork = await service.workspaceMyWork(workspaceId, stale.id)
          assert.equal(staleWork.ok, false)
        } else {
          // An unverified service read may return the queue, but only as a read: no session, heartbeat,
          // liveness, work-activity or wake-acknowledgement change. The MCP path still refuses it.
          assert.equal(result.ok, scenario === 'observer', JSON.stringify(result))
          if (scenario === 'wrong-workspace') {
            assert.equal(result.error, 'workspace_scope_mismatch')
            assert.equal(result.requestedWorkspaceId, 'other-workspace')
            assert.equal(result.expectedWorkspaceId, workspaceId)
            assert.match(result.message, new RegExp(`Retry with workspaceId ${workspaceId}`))
            assert.doesNotMatch(result.message, /identity-proof-mint|identity_adopt|agent_register/i)
          }
          if (scenario === 'foreign-wrong-workspace') {
            assert.equal(result.error, 'identity_conflict')
            assert.equal(result.expectedWorkspaceId, undefined, 'do not disclose a different occupant\'s workspace')
            assert.doesNotMatch(result.message, /workspace ws-detached|workspace other-workspace/)
          }
          if (scenario === 'unbound') assert.equal(result.error, 'unbound_caller')
          await assertNoRecoveryEffects('a refused check-in or unverified read')
        }
      } finally {
        await client.close()
        await server.close()
        await db.close()
      }
    })
  }
}
