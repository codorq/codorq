import test from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { loadConfig } from '../src/config.js'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { createConfiguredMcpServer } from '../src/mcp/server.js'
import type { ToolProfileId } from '../src/mcp/tool-profiles.js'

const ENV_KEYS = ['CODORQ_DIR', 'CODORQ_LOGGING_ENABLED', 'CODORQ_EVENTS_ENABLED', 'CODORQ_WATCH_ENABLED', 'NODE_ENV'] as const

// Trust injection is limited to fixture-owned canonical identity rows and suppression of native
// liveness/pane inspection. Real server transport resolution, dispatch and central writer execute.
// This is not a bootstrap/proof/native identity test and opens no HTTP server or TCP listener.
function withoutNativeLiveness(service: MemoryService): MemoryService {
  const withSession = service.withMcpSession.bind(service)
  const withActor = service.withVerifiedActor.bind(service)
  service.touchLivenessAsync = async () => ({ sessionTouched: false })
  service.withMcpSession = (...args: Parameters<MemoryService['withMcpSession']>) => withoutNativeLiveness(withSession(...args))
  service.withVerifiedActor = (...args: Parameters<MemoryService['withVerifiedActor']>) => withoutNativeLiveness(withActor(...args))
  return service
}

async function withFixture(
  bound: boolean,
  profile: ToolProfileId,
  run: (fixture: {
    client: Client
    service: MemoryService
    taskId: string
    version: string
    db: MemoryDb
    call: (args: Record<string, unknown>) => Promise<{ error: boolean; text: string; body?: any }>
  }) => Promise<void>
) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-transition-handler-'))
  const ownedRoot = lstatSync(dataDir)
  let completed = false
  let db: MemoryDb | undefined
  let client: Client | undefined
  let server: ReturnType<typeof createConfiguredMcpServer> | undefined
  try {
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_LOGGING_ENABLED = 'false'
    process.env.CODORQ_EVENTS_ENABLED = 'false'
    process.env.CODORQ_WATCH_ENABLED = 'false'
    process.env.NODE_ENV = 'test'
    const config = loadConfig()
    db = new MemoryDb({ ...config, dbEngine: 'sqlite', dbPath: ':memory:' })
    await db.init()
    const service = withoutNativeLiveness(new MemoryService(db, {
      dataDir, namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false,
      semantic: { ...config.semantic, enabled: false }, schedulerDisabled: true
    }))
    const now = new Date().toISOString()
    for (const id of ['ws-handler', 'ws-foreign']) {
      db.raw().prepare('INSERT INTO workspaces (id, title, namespace, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, id, 'work', now, now)
    }
    db.raw().prepare(`INSERT INTO agent_instances
      (id, workspace_id, family, display_name, role_json, status, session_id, registered_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('handler-worker', 'ws-handler', 'antigravity', 'Handler Worker', JSON.stringify(['dev']), 'active', 'fixture-runtime', now, now, JSON.stringify({ namespace: 'work', nonTerminal: true }))
    if (bound) {
      // Deliberately injected trusted persisted binding. No registration, identity adoption,
      // proof minting, process ownership or live user workspace is involved.
      db.raw().prepare(`INSERT INTO sessions
        (id, agent, agent_id, workspace_id, host_id, status, started_at, last_heartbeat_at, created_at, updated_at, metadata_json, mcp_transport_session_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('fixture-runtime', 'antigravity', 'handler-worker', 'ws-handler', 'fixture-host', 'active', now, now, now, now, JSON.stringify({ namespace: 'work', nonTerminal: true }), 'fixture-transport')
    }
    const task = service.createTask({
      listId: 'work::workspace-ws-handler', title: 'Actual handler fixture', status: 'ready', actorAgentId: 'handler-worker',
      metadata: { workspaceId: 'ws-handler', assignedAgentId: 'handler-worker', requiredRoles: ['dev'], acceptanceCriteria: ['Own claim'], testPlan: ['Handler refuses spoofing'] }
    })
    server = createConfiguredMcpServer(service, {
      dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md')
    }, 'work', () => 'fixture-transport', () => new Set(['fixture-transport']), { toolProfile: profile })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    client = new Client({ name: 'task-transition-handler-fixture', version: '1' }, { capabilities: {} })
    await client.connect(clientTransport)
    const connected = client
    await run({ client, service, taskId: task.id, version: task.updatedAt, db, call: async args => {
      const result = await connected.callTool({ name: 'task_transition', arguments: args })
      const text = String((result.content as { text: string }[])[0]?.text)
      let body: any
      try { body = JSON.parse(text) } catch { /* legacy Unknown tool is plain text */ }
      return { error: result.isError === true, text, body }
    } })
    completed = true
  } finally {
    try { await client?.close() } finally {
      try { await server?.close() } finally {
        try { await db?.close() } finally {
          try {
            if (completed) {
              // Verify the exact mkdtemp-owned root before successful-fixture cleanup.
              const currentRoot = lstatSync(dataDir)
              assert.ok(currentRoot.isDirectory() && !currentRoot.isSymbolicLink())
              assert.equal(currentRoot.dev, ownedRoot.dev)
              assert.equal(currentRoot.ino, ownedRoot.ino)
              assert.equal(currentRoot.uid, ownedRoot.uid)
              rmSync(dataDir, { recursive: true, force: true })
            } else {
              console.error(`Failed task-transition fixture retained at ${dataDir}`)
            }
          } finally {
            for (const [key, value] of Object.entries(saved)) {
              if (value === undefined) delete process.env[key]
              else process.env[key] = value
            }
          }
        }
      }
    }
  }
}

test('actual MCP handler claims with the actor from its persisted transport binding', async () => {
  await withFixture(true, 'worker', async ({ service, taskId, version, db, call }) => {
    const result = await call({ taskId, expectedVersion: version, action: 'claim_implementation' })
    assert.equal(result.error, false, result.text)
    assert.equal(result.body.status, 'in_progress')
    assert.equal(service.getTaskDetail(taskId)?.status, 'in_progress')
    const events = db.raw().prepare("SELECT actor_agent_id AS actor FROM task_events WHERE task_id = ? AND event_type = 'task_updated'").all(taskId) as { actor: string }[]
    assert.equal(events.length, 1)
    assert.equal(events[0].actor, 'handler-worker')
  })
})

test('actual unbound profile handler refuses without task or mutation-event changes', async () => {
  await withFixture(false, 'worker', async ({ service, taskId, version, db, call }) => {
    const before = service.getTaskDetail(taskId)
    const result = await call({ taskId, expectedVersion: version, action: 'claim_implementation' })
    assert.equal(result.error, true)
    assert.equal(result.body.error.code, 'unbound_caller')
    assert.deepEqual(service.getTaskDetail(taskId), before)
    assert.equal((db.raw().prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND event_type = 'task_updated'").get(taskId) as { n: number }).n, 0)
  })
})

test('actual bound handler rejects forged actor/workspace arguments without mutation', async () => {
  await withFixture(true, 'worker', async ({ service, taskId, version, call }) => {
    const before = service.getTaskDetail(taskId)
    for (const spoof of [{ actorAgentId: 'lead' }, { workspaceId: 'ws-foreign' }]) {
      const result = await call({ taskId, expectedVersion: version, action: 'claim_implementation', ...spoof })
      assert.equal(result.error, true)
      assert.equal(result.body.error.code, 'invalid_transition_input')
      assert.deepEqual(service.getTaskDetail(taskId), before)
    }
  })
})

test('actual handler refuses a task outside the bound actor workspace', async () => {
  await withFixture(true, 'worker', async ({ service, call }) => {
    const foreign = service.createTask({
      listId: 'work::workspace-ws-foreign', title: 'Foreign fixture task', status: 'ready',
      metadata: { workspaceId: 'ws-foreign', requiredRoles: ['dev'], acceptanceCriteria: ['Foreign'], testPlan: ['Refuse'] }
    })
    const foreignBefore = service.getTaskDetail(foreign.id)
    const result = await call({ taskId: foreign.id, expectedVersion: foreign.updatedAt, action: 'claim_implementation' })
    assert.equal(result.error, true)
    assert.equal(result.body.error.code, 'task_scope_mismatch')
    assert.deepEqual(service.getTaskDetail(foreign.id), foreignBefore)
  })
})

test('actual legacy-full handler neither lists nor admits task_transition', async () => {
  await withFixture(true, 'legacy-full', async ({ client, service, taskId, version, call }) => {
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'task_transition'))
    const before = service.getTaskDetail(taskId)
    const result = await call({ taskId, expectedVersion: version, action: 'claim_implementation' })
    assert.equal(result.error, true)
    assert.equal(result.text, 'Unknown tool: task_transition')
    assert.deepEqual(service.getTaskDetail(taskId), before)
  })
})

test('actual handler preserves refusal for a stored explicit summary task', async () => {
  await withFixture(true, 'worker', async ({ service, taskId, version, db, call }) => {
    // Seed the authoritative kind in the isolated fixture, not through the tool body.
    db.raw().prepare("UPDATE tasks SET metadata_json = json_set(metadata_json, '$.isSummaryTask', json('true')) WHERE id = ?").run(taskId)
    const before = service.getTaskDetail(taskId)
    const result = await call({ taskId, expectedVersion: version, action: 'claim_implementation' })
    assert.equal(result.error, true)
    assert.equal(result.body.error.code, 'summary_transition_unsupported')
    assert.deepEqual(service.getTaskDetail(taskId), before)
  })
})

for (const scenario of ['unbound', 'wrong actor', 'wrong workspace'] as const) {
  test(`task activity handler refuses ${scenario} without task mutation or attention disclosure`, async () => {
    await withFixture(scenario !== 'unbound', 'worker', async ({ client, service, taskId }) => {
      const before = service.getTaskDetail(taskId)
      const response = await client.callTool({ name: 'task_activity_ping', arguments: {
        workspaceId: scenario === 'wrong workspace' ? 'ws-foreign' : 'ws-handler', taskId,
        actorAgentId: scenario === 'wrong actor' ? 'peer' : 'handler-worker'
      } })
      const body = JSON.parse(String((response.content as { text: string }[])[0]?.text))
      assert.equal(body.ok, false)
      assert.equal(body.error, scenario === 'unbound' ? 'unbound_caller' : 'task_activity_identity_mismatch')
      assert.equal(body.channelAttention, undefined)
      assert.deepEqual(service.getTaskDetail(taskId), before)
    })
  })
}

test('task activity handler returns own instruction hint only after the real active-work gate succeeds', async ctx => {
  // Freeze Date for this test only; both instruction audiences have the same priority.
  // Advance explicitly after real assignment creation so timestamp ordering cannot tie or roll back.
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await withFixture(true, 'worker', async ({ client, service, taskId, version, call, db }) => {
    const topic = 'workspace/ws-handler/agent/handler-worker'
    const instructionsTopic = 'workspace/ws-handler/instructions'
    // The real task writer already emitted an own-agent assignment instruction during
    // fixture creation. Keep that legitimate history visible alongside the seeded direct post.
    const assignmentRows = db.raw().prepare('SELECT metadata_json FROM messages WHERE session_id = ?')
      .all(instructionsTopic) as { metadata_json: string }[]
    assert.ok(assignmentRows.some(row => {
      const metadata = JSON.parse(row.metadata_json)
      return metadata.type === 'instruction' && metadata.kind === 'assignment' && metadata.taskId === taskId &&
        metadata.audience?.some((entry: { type: string; agentId?: string }) => entry.type === 'agent' && entry.agentId === 'handler-worker')
    }), 'the existing writer must supply the matching own assignment instruction')
    ctx.mock.timers.tick(1_000)
    const now = new Date().toISOString()
    // DB-only channel history: no channel socket or terminal/native controller is started.
    db.raw().prepare(`INSERT INTO sessions (id, agent, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run('activity-history', 'system', topic, now, now)
    db.raw().prepare(`INSERT INTO messages (session_id, role, content, timestamp, metadata_json) VALUES (?, ?, ?, ?, ?)`)
      .run('activity-history', 'lead', 'Priority changed; read full instruction', now,
        JSON.stringify({ type: 'instruction', audience: [{ type: 'agent', agentId: 'handler-worker' }] }))
    const args = { workspaceId: 'ws-handler', taskId, actorAgentId: 'handler-worker' }
    const ping = async () => {
      const response = await client.callTool({ name: 'task_activity_ping', arguments: args })
      return JSON.parse(String((response.content as { text: string }[])[0]?.text))
    }
    const refused = await ping()
    assert.equal(refused.ok, false) // task is still ready; hint cannot authorize a claim.
    assert.equal(refused.channelAttention, undefined)
    const claimed = await call({ taskId, expectedVersion: version, action: 'claim_implementation' })
    assert.equal(claimed.error, false, claimed.text)
    const first = await ping()
    assert.equal(first.ok, true)
    assert.equal(first.channelAttention.readRequired, true)
    assert.deepEqual(first.channelAttention.topics, [topic, instructionsTopic])
    assert.equal(first.channelAttention.acknowledgement, 'none')
    assert.equal(service.getTaskDetail(taskId)?.status, 'in_progress')
    const second = await ping()
    assert.deepEqual(second.channelAttention, first.channelAttention)
    assert.equal((db.raw().prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get('activity-history') as { n: number }).n, 1)
    // A malformed history row must not report failure for an already successful heartbeat.
    db.raw().prepare('UPDATE messages SET metadata_json = ? WHERE session_id = ?').run('{malformed', 'activity-history')
    const unavailable = await ping()
    assert.equal(unavailable.ok, true)
    assert.equal(unavailable.channelAttention, undefined)
    assert.equal(unavailable.channelAttentionUnavailable, true)
    assert.equal(service.getTaskDetail(taskId)?.status, 'in_progress')
  })
})

for (const scenario of ['expired', 'foreign workspace', 'missing'] as const) {
  test(`task activity handler refuses a ${scenario} agent after binding without task mutation`, async () => {
    await withFixture(true, 'worker', async ({ client, service, taskId, db }) => {
      const ping = async () => {
        const response = await client.callTool({ name: 'task_activity_ping', arguments: {
          workspaceId: 'ws-handler', taskId, actorAgentId: 'handler-worker'
        } })
        return JSON.parse(String((response.content as { text: string }[])[0]?.text))
      }
      // Resolve the real persisted binding first; the ready task still refuses activity.
      assert.equal((await ping()).reason, 'task_not_in_progress')
      const before = service.getTaskDetail(taskId)
      if (scenario === 'missing') {
        db.raw().prepare('DELETE FROM agent_instances WHERE id = ?').run('handler-worker')
      } else if (scenario === 'foreign workspace') {
        db.raw().prepare('UPDATE agent_instances SET workspace_id = ? WHERE id = ?')
          .run('ws-foreign', 'handler-worker')
      } else {
        db.raw().prepare('UPDATE agent_instances SET status = ? WHERE id = ?')
          .run('expired', 'handler-worker')
      }
      const refused = await ping()
      assert.equal(refused.ok, false)
      assert.equal(refused.error, 'task_activity_identity_mismatch')
      assert.equal(refused.channelAttention, undefined)
      assert.deepEqual(service.getTaskDetail(taskId), before)
    })
  })
}

test('task activity handler retains the live-owner gate and discloses no attention on refusal', async () => {
  await withFixture(true, 'worker', async ({ client, service, taskId, version, call, db }) => {
    const claimed = await call({ taskId, expectedVersion: version, action: 'claim_implementation' })
    assert.equal(claimed.error, false, claimed.text)
    const now = new Date().toISOString()
    db.raw().prepare(`INSERT INTO agent_instances
      (id, workspace_id, family, display_name, role_json, status, session_id, registered_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('handler-peer', 'ws-handler', 'antigravity', 'Handler Peer', JSON.stringify(['dev']),
        'active', 'peer-runtime', now, now, JSON.stringify({ namespace: 'work', nonTerminal: true }))
    db.raw().prepare(`INSERT INTO sessions
      (id, agent, agent_id, workspace_id, host_id, status, started_at, last_heartbeat_at, created_at, updated_at, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('peer-runtime', 'antigravity', 'handler-peer', 'ws-handler', 'fixture-host', 'active',
        now, now, now, now, JSON.stringify({ namespace: 'work', nonTerminal: true }))
    db.raw().prepare("UPDATE tasks SET metadata_json = json_set(metadata_json, '$.assignedAgentId', ?) WHERE id = ?")
      .run('handler-peer', taskId)
    const before = service.getTaskDetail(taskId)
    const response = await client.callTool({ name: 'task_activity_ping', arguments: {
      workspaceId: 'ws-handler', taskId, actorAgentId: 'handler-worker'
    } })
    const refused = JSON.parse(String((response.content as { text: string }[])[0]?.text))
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'actor_mismatch')
    assert.equal(refused.assignedAgentId, 'handler-peer')
    assert.equal(refused.channelAttention, undefined)
    assert.deepEqual(service.getTaskDetail(taskId), before)
  })
})

test('task activity handler cannot use a transport replaced by a newer binding', async () => {
  await withFixture(true, 'worker', async ({ client, service, taskId, db }) => {
    const ping = async () => {
      const response = await client.callTool({ name: 'task_activity_ping', arguments: {
        workspaceId: 'ws-handler', taskId, actorAgentId: 'handler-worker'
      } })
      return JSON.parse(String((response.content as { text: string }[])[0]?.text))
    }
    assert.equal((await ping()).reason, 'task_not_in_progress')
    db.raw().prepare('UPDATE sessions SET mcp_transport_session_id = ? WHERE id = ?')
      .run('replacement-transport', 'fixture-runtime')
    const before = service.getTaskDetail(taskId)
    const refused = await ping()
    assert.equal(refused.ok, false)
    assert.equal(refused.error, 'unbound_caller')
    assert.equal(refused.channelAttention, undefined)
    assert.deepEqual(service.getTaskDetail(taskId), before)
  })
})
