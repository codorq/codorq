import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createConfiguredMcpServer } from '../src/mcp/server.js'
import { compactWorkspaceMyWorkForMcp } from '../src/mcp/payload-compaction.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { ensureMemoryFiles } from '../src/memory/files.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    semantic: semanticDisabled,
    policy: 'default',
    sensitivity: 'private',
    schedulerDisabled: true,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? defaultTmuxRunner(args)
  })
  providers.set(service, provider)
  return service
}

const declarePane = (service: MemoryService, id: string, index: number, family: string) =>
  providers.get(service)!.declare({ id, session: 'tns-cursor-test', index, family })

async function recipientCursorAck(service: MemoryService, workspaceId: string, agentId: string, channelLimit: number, options: { acknowledgeCursor?: string }) {
  const agent = await service.getAgentInstanceByIdAsync(agentId)
  return service.withMcpSession('cursor-recipient', undefined, agent?.sessionId).workspaceMyWork(
    workspaceId, agentId, channelLimit, { ...options, callerVerified: true })
}

test('initial snapshot -> cursor -> no-change delta -> material changes -> next cursor', async (t) => {
  const service = await newService()
  
  await service.upsertWorkspaceAsync({
    id: 'test-ws-cursor',
    title: 'Cursor test',
    paths: ['/tmp/cursor'],
    primaryPath: '/tmp/cursor'
  })

  declarePane(service, '%900940', 940, 'antigravity')
  const agent = await service.registerAgentInstance({
    workspaceId: 'test-ws-cursor',
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'session-1',
    primaryPaneId: '%900940',
    tmuxSessionName: 'tns-cursor-test'
  })
  const agentId = agent.id

  // Start the session
  await service.startRuntimeSessionAsync({
    workspaceId: 'test-ws-cursor',
    agentId: agentId,
    sessionId: 'session-1',
    hostId: 'test-host',
    title: 'agent-1'
  })

  // Create task
  const task = await service.createTaskAsync({
    listId: 'work::workspace-test-ws-cursor',
    title: 'Test Task',
    status: 'ready',
    priority: 1,
    metadata: { 
      acceptanceCriteria: ['Test criteria'],
      testPlan: ['Test plan'],
      assignedAgentId: agentId 
    }
  })

  // Initial Snapshot
  const initial = await service.workspaceMyWork('test-ws-cursor', agentId, 10, { detail: 'compact' })
  assert.equal(initial.ok, true)
  if (!initial.ok) return
  assert.ok(initial.nextCursor, 'Expected nextCursor in initial snapshot')
  assert.equal(initial.fullResyncRequired, undefined)
  assert.equal(initial.assignedToMe.length, 1)

  // Sleep to ensure timestamp difference
  await new Promise(resolve => setTimeout(resolve, 5))

  // No-change delta
  const noChange = await service.workspaceMyWork('test-ws-cursor', agentId, 10, { detail: 'compact', cursor: initial.nextCursor })
  assert.equal(noChange.ok, true)
  if (!noChange.ok) return
  assert.equal(noChange.noChange, true)
  assert.deepEqual(noChange.changesSinceLastCheck, [])
  assert.ok(noChange.nextCursor)

  // Material change
  const updatedTask = await service.updateTaskAsync({
    id: task.id,
    status: 'in_progress',
    actorAgentId: agentId,
    metadata: { 
      acceptanceCriteria: ['Test criteria'],
      testPlan: ['Test plan'],
      assignedAgentId: agentId 
    }
  })
  
  // Next delta
  const materialChange = await service.workspaceMyWork('test-ws-cursor', agentId, 10, { detail: 'compact', cursor: noChange.nextCursor })
  assert.equal(materialChange.ok, true)
  if (!materialChange.ok) return
  assert.equal(updatedTask.status, 'in_progress', 'Task status should have updated to in_progress')
  assert.equal(materialChange.myInProgress.length, 1, 'Task should appear in myInProgress as materially changed')
  assert.equal(materialChange.assignedToMe.length, 1, 'Task should still be in assignedToMe because its updatedAt changed')

  // Invalid cursor
  const invalidCursorRes = await service.workspaceMyWork('test-ws-cursor', agentId, 10, { detail: 'compact', cursor: 'invalid_base64_or_json' })
  assert.equal(invalidCursorRes.ok, true)
  if (!invalidCursorRes.ok) return
  assert.equal(invalidCursorRes.fullResyncRequired, true)
  assert.equal(invalidCursorRes.cursorExpired, true)
})

test('two consumers advance independent cursors', async (t) => {
  const service = await newService()
  
  await service.upsertWorkspaceAsync({
    id: 'test-ws-consumers',
    title: 'Cursor test',
    paths: ['/tmp/cursor'],
    primaryPath: '/tmp/cursor'
  })

  declarePane(service, '%900001', 1, 'antigravity')
  const agent1 = await service.registerAgentInstance({
    workspaceId: 'test-ws-consumers',
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'session-1',
    primaryPaneId: '%900001',
    tmuxSessionName: 'tns-cursor-test'
  })
  
  declarePane(service, '%900002', 2, 'claude')
  const agent2 = await service.registerAgentInstance({
    workspaceId: 'test-ws-consumers',
    family: 'claude',
    roles: ['dev'],
    sessionId: 'session-2',
    primaryPaneId: '%900002',
    tmuxSessionName: 'tns-cursor-test'
  })

  await service.startRuntimeSessionAsync({ workspaceId: 'test-ws-consumers', agentId: agent1.id, sessionId: 'session-1', hostId: 'h', title: 't' })
  await service.startRuntimeSessionAsync({ workspaceId: 'test-ws-consumers', agentId: agent2.id, sessionId: 'session-2', hostId: 'h', title: 't' })

  // Agent 1 gets initial snapshot
  const initial1 = await service.workspaceMyWork('test-ws-consumers', agent1.id, 10, { detail: 'compact' })
  assert.ok(initial1.ok)
  if (!initial1.ok) return
  
  // Agent 2 attempts to use Agent 1's cursor
  const invalidUse = await service.workspaceMyWork('test-ws-consumers', agent2.id, 10, { detail: 'compact', cursor: initial1.nextCursor })
  assert.ok(invalidUse.ok)
  if (!invalidUse.ok) return
  assert.equal(invalidUse.fullResyncRequired, true, 'Agent 2 using Agent 1 cursor should force full resync')
})

test('durable cursor replays until explicitly acknowledged', async () => {
  const service = await newService()
  const workspaceId = `durable-cursor-${Date.now()}`
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Durable cursor', paths: ['/tmp/durable-cursor'] })
  const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: `${workspaceId}-session` })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${workspaceId}-session` })
  await service.createTaskAsync({
    listId: `work::workspace-${workspaceId}`,
    title: 'Event source',
    status: 'ready',
    metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })

  const logicalAgentId = (agent as any).logicalName || agent.id
  const initialCursor = Buffer.from(JSON.stringify({ v: 2, w: workspaceId, l: logicalAgentId, s: 0 })).toString('base64url')
  const first = await service.workspaceMyWork(workspaceId, agent.id, 10, { cursor: initialCursor })
  assert.ok(first.ok)
  if (!first.ok) return
  assert.ok((first.changesSinceLastCheck?.length || 0) > 0, 'ordered task events must be returned')
  assert.ok(first.nextCursor)

  const retry = await service.workspaceMyWork(workspaceId, agent.id, 10, { cursor: initialCursor })
  assert.ok(retry.ok)
  if (!retry.ok) return
  assert.deepEqual(retry.changesSinceLastCheck?.map((event) => event.id), first.changesSinceLastCheck?.map((event) => event.id), 'a dropped response must replay identically')

  const acknowledged = await recipientCursorAck(service, workspaceId, agent.id, 10, { acknowledgeCursor: first.nextCursor })
  assert.ok(acknowledged.ok)
  if (!acknowledged.ok) return
  assert.equal(acknowledged.noChange, true)
  assert.deepEqual(acknowledged.changesSinceLastCheck, [])
})

test('concurrent first registrations of distinct panes show as distinct agent ids in the change log (f79f4634)', async () => {
  const service = await newService()
  const workspaceId = `agent-change-ids-${Date.now()}-${Math.random().toString(16).slice(2)}`
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Agent change ids', paths: ['/tmp/agent-change-ids'] })
  const [first, second] = await Promise.all(['dev', 'reviewer'].map((role, index) =>
    service.registerAgentInstance({ workspaceId, family: 'claude', roles: [role], sessionId: `${workspaceId}-session-${index}` })))
  assert.notEqual(first.id, second.id)
  await service.startRuntimeSessionAsync({ workspaceId, agentId: first.id, sessionId: `${workspaceId}-session-0` })

  const logicalAgentId = (first as any).logicalName || first.id
  const fromStart = Buffer.from(JSON.stringify({ v: 2, w: workspaceId, l: logicalAgentId, s: 0 })).toString('base64url')
  const work = await service.workspaceMyWork(workspaceId, first.id, 10, { cursor: fromStart })
  assert.ok(work.ok)
  if (!work.ok) return
  const agentRows = (work.changesSinceLastCheck ?? []).filter((event) => event.type.startsWith('agent_instances.'))
  assert.ok(agentRows.length >= 2, 'both registrations are in the change log')
  assert.ok(agentRows.every((event) => typeof event.agentId === 'string'), 'every agent row names its agent')
  assert.deepEqual(new Set(agentRows.map((event) => event.agentId)), new Set([first.id, second.id]))

  const compact = compactWorkspaceMyWorkForMcp(work) as any
  const compactAgentIds = compact.changesSinceLastCheck
    .filter((row: any) => row.type.startsWith('agent_instances.'))
    .map((row: any) => row.agentId)
  assert.deepEqual(new Set(compactAgentIds), new Set([first.id, second.id]), 'the compact MCP projection keeps the agent id')
})

test('Postgres durable ledger persists an acknowledged cursor across a fresh service instance', async () => {
  const workspaceId = `durable-cursor-pg-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const config = { dbEngine: 'postgres' as const, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } }
  const db = await createTestMemoryDb(config)
  const service = new MemoryService(db, { namespace: 'work', semantic: semanticDisabled } as any)
  try {
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Durable cursor Postgres', paths: ['/tmp/durable-cursor-pg'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: `${workspaceId}-session` })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${workspaceId}-session` })
    await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Postgres event source', status: 'ready', metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    const logicalAgentId = (agent as any).logicalName || agent.id
    const cursor = Buffer.from(JSON.stringify({ v: 2, w: workspaceId, l: logicalAgentId, s: 0 })).toString('base64url')
    const first = await service.workspaceMyWork(workspaceId, agent.id, 10, { cursor })
    assert.ok(first.ok)
    if (!first.ok) return
    assert.ok(first.changesSinceLastCheck?.some((event) => event.type === 'tasks.insert'))
    await recipientCursorAck(service, workspaceId, agent.id, 10, { acknowledgeCursor: first.nextCursor })
  } finally {
    await db.close()
  }

  const reopenedDb = await createTestMemoryDb(config)
  const reopened = new MemoryService(reopenedDb, { namespace: 'work', semantic: semanticDisabled } as any)
  try {
    const agent = (await reopened.listRegisteredAgentsAsync(workspaceId))[0]!
    const afterRestart = await reopened.workspaceMyWork(workspaceId, agent.id, 10, {})
    assert.ok(afterRestart.ok)
    if (!afterRestart.ok) return
    assert.equal(
      afterRestart.changesSinceLastCheck?.some((event) => event.type === 'tasks.insert'),
      false,
      'acknowledgement must survive service restart and suppress the original task event'
    )
  } finally {
    await reopenedDb.close()
  }
})

test('durable ledger preserves delete order, same-millisecond updates, and warm-start acknowledgement identity', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', semantic: semanticDisabled } as any)
  const workspaceId = `durable-ledger-edge-${Date.now()}`
  try {
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Durable ledger edge cases', paths: ['/tmp/durable-ledger-edge'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: `${workspaceId}-first`, metadata: { displayName: 'durable-logical-agent' } })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `${workspaceId}-first` })
    const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Deletion source', status: 'ready', metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    const logicalAgentId = (agent as any).logicalName || agent.id
    const initialCursor = Buffer.from(JSON.stringify({ v: 2, w: workspaceId, l: logicalAgentId, s: 0 })).toString('base64url')
    const initial = await service.workspaceMyWork(workspaceId, agent.id, 10, { cursor: initialCursor })
    assert.ok(initial.ok)
    if (!initial.ok) return
    await recipientCursorAck(service, workspaceId, agent.id, 10, { acknowledgeCursor: initial.nextCursor })

    const raw = db.raw()
    raw.prepare('UPDATE tasks SET title = ? WHERE id = ?').run('same-ms-a', task.id)
    raw.prepare('UPDATE tasks SET title = ? WHERE id = ?').run('same-ms-b', task.id)
    raw.prepare('DELETE FROM tasks WHERE id = ?').run(task.id)
    const changes = await recipientCursorAck(service, workspaceId, agent.id, 10, { acknowledgeCursor: initial.nextCursor })
    assert.ok(changes.ok)
    if (!changes.ok) return
    const taskEvents = changes.changesSinceLastCheck?.filter((event) => event.taskId === task.id) || []
    assert.deepEqual(taskEvents.map((event) => event.type), ['tasks.update', 'tasks.update', 'tasks.delete'])
    assert.deepEqual(taskEvents.map((event) => event.sequence), [...taskEvents.map((event) => event.sequence)].sort((a, b) => a - b), 'sequence, not timestamps, orders same-millisecond mutations')

    await recipientCursorAck(service, workspaceId, agent.id, 10, { acknowledgeCursor: changes.nextCursor })
    await service.unregisterAgentInstanceAsync(agent.id, 'exit')
    const warmed = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: `${workspaceId}-second`, metadata: { warmStartFrom: agent.id, displayName: 'durable-logical-agent' } })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: warmed.id, sessionId: `${workspaceId}-second` })
    const afterWarmStart = await service.workspaceMyWork(workspaceId, warmed.id, 10, {})
    assert.ok(afterWarmStart.ok)
    if (!afterWarmStart.ok) return
    assert.equal(afterWarmStart.changesSinceLastCheck?.some((event) => event.taskId === task.id), false, 'warm start must not replay an acknowledged deleted task')
  } finally {
    await db.close()
  }
})

test('bounded periodic reconciliation detects divergence between accumulated deltas and authoritative full state', async (t) => {
  const service = await newService()
  
  await service.upsertWorkspaceAsync({
    id: 'test-ws-reconcile',
    title: 'Cursor test',
    paths: ['/tmp/cursor'],
    primaryPath: '/tmp/cursor'
  })

  declarePane(service, '%900001', 1, 'antigravity')
  const agent = await service.registerAgentInstance({
    workspaceId: 'test-ws-reconcile',
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'session-1',
    primaryPaneId: '%900001',
    tmuxSessionName: 'tns-cursor-test'
  })

  await service.startRuntimeSessionAsync({ workspaceId: 'test-ws-reconcile', agentId: agent.id, sessionId: 'session-1', hostId: 'h', title: 't' })

  // 1. Create a task
  const task1 = await service.createTaskAsync({
    listId: 'work::workspace-test-ws-reconcile',
    title: 'Task 1',
    status: 'ready',
    priority: 1,
    complexity: 1,
    metadata: { acceptanceCriteria: ['test'], testPlan: ['plan'], requiredRoles: ['dev'] }
  })

  // 2. Initial snapshot
  const initial = await service.workspaceMyWork('test-ws-reconcile', agent.id, 10, { detail: 'compact' })
  assert.ok(initial.ok)
  if (!initial.ok) return

  // Accumulate state
  let accumulatedAssigned = [...initial.assignedToMe]
  
  // 3. Create another task and assign it
  const task2 = await service.createTaskAsync({
    listId: 'work::workspace-test-ws-reconcile',
    title: 'Task 2',
    status: 'ready',
    priority: 1,
    complexity: 1,
    metadata: { acceptanceCriteria: ['test2'], testPlan: ['plan'], assignedAgentId: agent.id }
  })
  await service.updateTaskAsync({
    workspaceId: 'test-ws-reconcile',
    id: task2.id,
    metadata: {
      status: 'in_progress',
      assignedAgentId: agent.id,
      acceptanceCriteria: ['done'],
      testPlan: ['test']
    }
  })

  // 4. Fetch delta
  const delta = await service.workspaceMyWork('test-ws-reconcile', agent.id, 10, { detail: 'compact', cursor: initial.nextCursor })
  assert.ok(delta.ok)
  if (!delta.ok) return

  // Merge delta for assignedToMe
  const deltaIds = new Set(delta.assignedToMe.map(t => t.id))
  const unchangedIds = new Set(delta.assignedToMeUnchangedIds || [])
  
  // The accumulated state should be: items from delta + items from accumulated that are in unchangedIds
  accumulatedAssigned = [
    ...delta.assignedToMe,
    ...accumulatedAssigned.filter(t => unchangedIds.has(t.id))
  ]
  
  // 5. Fetch full snapshot for reconciliation
  const fullReconcile = await service.workspaceMyWork('test-ws-reconcile', agent.id, 10, { detail: 'compact', cursor: 'full' })
  assert.ok(fullReconcile.ok)
  if (!fullReconcile.ok) return
  
  // 6. Assert divergence is 0
  assert.equal(accumulatedAssigned.length, fullReconcile.assignedToMe.length, 'Accumulated count matches full count')
  const accumIds = accumulatedAssigned.map(t => t.id).sort()
  const fullIds = fullReconcile.assignedToMe.map(t => t.id).sort()
  assert.deepEqual(accumIds, fullIds, 'Accumulated IDs match authoritative full state IDs')
})
test('cursor expiry forces full resync', async (t) => {
  const service = await newService()
  
  await service.upsertWorkspaceAsync({
    id: 'test-ws-expiry',
    title: 'Cursor test',
    paths: ['/tmp/cursor'],
    primaryPath: '/tmp/cursor'
  })

  declarePane(service, '%900001', 1, 'antigravity')
  const agent = await service.registerAgentInstance({
    workspaceId: 'test-ws-expiry',
    family: 'antigravity',
    roles: ['dev'],
    sessionId: 'session-1',
    primaryPaneId: '%900001',
    tmuxSessionName: 'tns-cursor-test'
  })

  await service.startRuntimeSessionAsync({ workspaceId: 'test-ws-expiry', agentId: agent.id, sessionId: 'session-1', hostId: 'h', title: 't' })

  const initial = await service.workspaceMyWork('test-ws-expiry', agent.id, 10, { detail: 'compact' })
  assert.ok(initial.ok)

  // Fake an old cursor > 4 hours
  const oldTime = Date.now() - (5 * 60 * 60 * 1000)
  const oldCursor = Buffer.from(JSON.stringify({ t: oldTime, c: agent.id })).toString('base64')

  const expiredUse = await service.workspaceMyWork('test-ws-expiry', agent.id, 10, { detail: 'compact', cursor: oldCursor })
  assert.ok(expiredUse.ok)
  if (!expiredUse.ok) return
  assert.equal(expiredUse.fullResyncRequired, true, 'Old cursor should force full resync')
  assert.equal(expiredUse.cursorExpired, true)
})

test('MCP server session boundary resets per-agent cached cursor on register, session_start, and unregister', async (t) => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    semantic: semanticDisabled,
    policy: 'default',
    sensitivity: 'private'
  })

  await service.upsertWorkspaceAsync({
    id: 'test-ws-mcp-cursor',
    title: 'MCP Cursor Test',
    paths: ['/tmp/mcp-cursor'],
    primaryPath: '/tmp/mcp-cursor'
  })

  const originalDir = process.env.CODORQ_DIR
  const originalLogging = process.env.CODORQ_LOGGING_ENABLED
  const originalWorkspaceId = process.env.CODORQ_WORKSPACE_ID
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-cursor-test-'))
  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_LOGGING_ENABLED = 'false'
  delete process.env.CODORQ_WORKSPACE_ID
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  ensureMemoryFiles(memoryDir, longTermMemoryPath)

  const paths = {
    dataDir,
    memoryDir,
    longTermMemoryPath
  }

  const server = createConfiguredMcpServer(
    service,
    paths,
    'work',
    () => 'test-mcp-sess-1',
    () => new Set(['test-mcp-sess-1'])
  )

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} })
  await client.connect(clientTransport)

  try {
    function unpackMcpResult(res: any) {
      const text = (res.content as any)[0].text
      const parsed = JSON.parse(text)
      return parsed.kind === 'inline' ? parsed.data : parsed
    }

    // 1. Register agent
    const regRes = await client.callTool({
      name: 'agent_register',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        family: 'antigravity',
        roles: ['dev'],
        sessionId: 'sess-mcp-1',
        metadata: { nonTerminal: true }
      }
    })
    const agentData = unpackMcpResult(regRes)
    assert.equal(agentData.ok, true)
    const agentId = agentData.agentId

    // workspace_my_work refuses an unbound transport, so bind it as a real check-in does.
    await client.callTool({
      name: 'session_start',
      arguments: { workspaceId: 'test-ws-mcp-cursor', agentId, sessionId: 'sess-mcp-1' }
    })

    // 2. Create task assigned to agent
    await service.createTaskAsync({
      listId: 'work::workspace-test-ws-mcp-cursor',
      title: 'MCP Task 1',
      status: 'ready',
      priority: 1,
      complexity: 1,
      metadata: { assignedAgentId: agentId, acceptanceCriteria: ['ac'], testPlan: ['tp'] }
    })

    // 3. First workspace_my_work call without cursor -> should return initial full snapshot
    const mw1 = await client.callTool({
      name: 'workspace_my_work',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        detail: 'full'
      }
    })
    const mw1Data = unpackMcpResult(mw1)
    assert.equal(mw1Data.ok, true)
    assert.equal(mw1Data.assignedToMe.length, 1, 'First call must return full snapshot')

    // 4. Without an explicit durable acknowledgement the server must not silently
    // treat a possibly dropped response as delivered.
    const mw2 = await client.callTool({
      name: 'workspace_my_work',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        detail: 'full'
      }
    })
    const mw2Data = unpackMcpResult(mw2)
    assert.equal(mw2Data.ok, true)
    assert.equal(mw2Data.assignedToMe.length, 1, 'A response is never implicitly acknowledged by the MCP process')

    // 5. Acknowledge the delivered cursor, then explicitly request a complete
    // recovery baseline through MCP. The literal `full` must reach the service;
    // treating it as an omitted cursor would incorrectly return only the acked delta.
    const acknowledged = await client.callTool({
      name: 'workspace_my_work',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        detail: 'full',
        cursor: mw1Data.nextCursor,
        acknowledgeCursor: mw1Data.nextCursor
      }
    })
    const acknowledgedData = unpackMcpResult(acknowledged)
    assert.equal(acknowledgedData.ok, true)

    const fullResync = await client.callTool({
      name: 'workspace_my_work',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        detail: 'full',
        cursor: 'full'
      }
    })
    const fullResyncData = unpackMcpResult(fullResync)
    assert.equal(fullResyncData.ok, true)
    // `full` is the explicit baseline, not a rejected cursor: no expiry flag, complete snapshot.
    assert.equal(fullResyncData.fullResyncRequired, undefined)
    assert.equal(fullResyncData.cursorExpired, undefined)
    assert.equal(fullResyncData.assignedToMe.length, 1, 'cursor: full must bypass the acknowledged delta and return a baseline')

    // 6. Simulate session restart / re-registration for the SAME agentId
    const regRes2 = await client.callTool({
      name: 'agent_register',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        family: 'antigravity',
        roles: ['dev'],
        sessionId: 'sess-mcp-1',
        metadata: { nonTerminal: true }
      }
    })
    const reg2Data = unpackMcpResult(regRes2)
    assert.equal(reg2Data.ok, true)
    assert.equal(reg2Data.agentId, agentId, 'Re-registration reclaims the same agentId')

    // 7. Third workspace_my_work call without cursor after re-registration -> must get full snapshot!
    const mw3 = await client.callTool({
      name: 'workspace_my_work',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        detail: 'full'
      }
    })
    const mw3Data = unpackMcpResult(mw3)
    assert.equal(mw3Data.ok, true)
    assert.equal(mw3Data.assignedToMe.length, 1, 'Fresh session after registration must receive full snapshot, not delta')

    // 8. Advance cursor again with workspace_my_work
    await client.callTool({
      name: 'workspace_my_work',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        detail: 'full'
      }
    })

    // 9. session_start should clear cursor
    await client.callTool({
      name: 'session_start',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        sessionId: 'sess-mcp-3'
      }
    })
    const mw4 = await client.callTool({
      name: 'workspace_my_work',
      arguments: {
        workspaceId: 'test-ws-mcp-cursor',
        agentId,
        detail: 'full'
      }
    })
    const mw4Data = unpackMcpResult(mw4)
    assert.equal(mw4Data.ok, true)
    assert.equal(mw4Data.assignedToMe.length, 1, 'session_start must reset cached cursor for full snapshot')
  } finally {
    await client.close()
    await server.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
    if (originalDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = originalDir
    if (originalLogging === undefined) delete process.env.CODORQ_LOGGING_ENABLED
    else process.env.CODORQ_LOGGING_ENABLED = originalLogging
    if (originalWorkspaceId === undefined) delete process.env.CODORQ_WORKSPACE_ID
    else process.env.CODORQ_WORKSPACE_ID = originalWorkspaceId
  }
})

// --- Delta trimming and the server-remembered cursor (task 148298f0) -------------------------

const DELTA_WS = 'test-ws-delta-trim'

async function seedDeltaWorkspace(service: MemoryService) {
  await service.upsertWorkspaceAsync({ id: DELTA_WS, title: 'Delta trim', paths: ['/tmp/delta-trim'], primaryPath: '/tmp/delta-trim' })
  const agent = await service.registerAgentInstance({ workspaceId: DELTA_WS, family: 'claude', roles: ['dev'], sessionId: 'sess-delta-dev', metadata: { nonTerminal: true } })
  const mk = async (title: string, extra: Record<string, unknown> = {}) => service.createTaskAsync({
    listId: `work::workspace-${DELTA_WS}`,
    title,
    status: 'ready',
    priority: 1,
    complexity: 1,
    metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['done'], testPlan: ['n/a'], ...extra }
  })
  const mine = await mk('Assigned to me', { assignedAgentId: agent.id })
  const a = await mk('Pull queue A')
  const b = await mk('Pull queue B')
  const c = await mk('Pull queue C')
  return { agent, mine, a, b, c }
}

test('a valid cursor sends only changed rows, unchanged rows as ids, and a departed row through changesSinceLastCheck', async () => {
  const service = await newService()
  const { agent, mine, a, b, c } = await seedDeltaWorkspace(service)

  const baseline = await service.workspaceMyWork(DELTA_WS, agent.id, 5)
  assert.ok(baseline.ok)
  assert.equal(baseline.assignedToMe.map((t) => t.id).includes(mine.id), true)
  assert.deepEqual(new Set((baseline.readyForMyRoles.dev ?? []).map((t) => t.id)), new Set([a.id, b.id, c.id]))
  assert.ok(baseline.nextCursor)

  // Nothing happened: own work still travels whole, the pull queue travels as ids only.
  const quiet = await service.workspaceMyWork(DELTA_WS, agent.id, 5, { cursor: baseline.nextCursor })
  assert.ok(quiet.ok)
  assert.equal(quiet.noChange, true)
  assert.equal(quiet.assignedToMe.some((t) => t.id === mine.id), true, 'own actionable work is never trimmed')
  assert.deepEqual(quiet.readyForMyRoles.dev ?? [], [])
  assert.deepEqual(new Set(quiet.readyForMyRolesUnchangedIds?.dev ?? []), new Set([a.id, b.id, c.id]))
  assert.equal(quiet.cursorExpired, undefined)

  // A changed and a cancelled: A is sent in full, C only as an id, B is in neither place but
  // named by the change list with its new status.
  await service.updateTaskAsync({ id: a.id, title: 'Pull queue A (retitled)', actorAgentId: agent.id })
  await service.updateTaskAsync({ id: b.id, status: 'cancelled', actorAgentId: agent.id })
  const delta = await service.workspaceMyWork(DELTA_WS, agent.id, 5, { cursor: quiet.nextCursor })
  assert.ok(delta.ok)
  assert.equal(delta.noChange, false)
  assert.deepEqual((delta.readyForMyRoles.dev ?? []).map((t) => t.id), [a.id])
  assert.deepEqual(delta.readyForMyRolesUnchangedIds?.dev ?? [], [c.id])
  const changedTaskIds = new Set((delta.changesSinceLastCheck ?? []).map((e) => e.taskId))
  assert.equal(changedTaskIds.has(b.id), true, 'the departed row is visible through the change list')
  const bChange = (delta.changesSinceLastCheck ?? []).filter((e) => e.taskId === b.id).pop()
  assert.equal(bChange?.payload?.status, 'cancelled')
  for (const entry of delta.changesSinceLastCheck ?? []) {
    assert.deepEqual(Object.keys(entry.payload ?? {}), entry.payload ? ['status'] : [], 'ledger payloads are trimmed to the status')
  }

  // A cursor minted for another agent identity (same family, same roles) is refused with a baseline.
  const other = await service.registerAgentInstance({ workspaceId: DELTA_WS, family: 'claude', roles: ['dev'], sessionId: 'sess-delta-other', metadata: { nonTerminal: true } })
  const foreign = await service.workspaceMyWork(DELTA_WS, other.id, 5, { cursor: delta.nextCursor })
  assert.ok(foreign.ok)
  assert.equal(foreign.cursorExpired, true)
  assert.equal(foreign.fullResyncRequired, true)
  assert.equal((foreign.readyForMyRoles.dev ?? []).length, 2, 'a refused cursor still yields the complete snapshot')

  // "full" is a baseline through the same contract: complete snapshot, durable cursor, no expiry flag.
  const full = await service.workspaceMyWork(DELTA_WS, agent.id, 5, { cursor: 'full' })
  assert.ok(full.ok)
  assert.equal(full.cursorExpired, undefined)
  assert.equal((full.readyForMyRoles.dev ?? []).length, 2)
  assert.ok(full.nextCursor && full.nextCursor !== 'full')
})

test('the MCP server remembers the cursor per agent, "full" forces a baseline, and the delta is smaller', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', semantic: semanticDisabled, policy: 'default', sensitivity: 'private', schedulerDisabled: true })
  await service.upsertWorkspaceAsync({ id: DELTA_WS, title: 'Delta trim', paths: ['/tmp/delta-trim'], primaryPath: '/tmp/delta-trim' })

  const originalDir = process.env.CODORQ_DIR
  const originalLogging = process.env.CODORQ_LOGGING_ENABLED
  const originalWorkspaceId = process.env.CODORQ_WORKSPACE_ID
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-delta-test-'))
  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_LOGGING_ENABLED = 'false'
  delete process.env.CODORQ_WORKSPACE_ID
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  ensureMemoryFiles(memoryDir, longTermMemoryPath)
  const server = createConfiguredMcpServer(service, { dataDir, memoryDir, longTermMemoryPath }, 'work', () => 'test-mcp-sess-delta', () => new Set(['test-mcp-sess-delta']))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args })
    assert.notEqual(res.isError, true, JSON.stringify(res))
    const text = (res.content as any)[0].text as string
    const parsed = JSON.parse(text)
    return { data: parsed.kind === 'inline' ? parsed.data : parsed.kind === 'file-ref' ? JSON.parse(readFileSync(parsed.cachedPath, 'utf8')) : parsed, bytes: text.length }
  }

  try {
    const reg = await call('agent_register', { workspaceId: DELTA_WS, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-mcp-delta', claimLeadIfMissing: true, metadata: { nonTerminal: true } })
    const agentId = reg.data.agentId as string
    assert.equal(reg.data.isLead, true, 'the remembered-cursor path is exercised by a lead')
    // Keep the current registered session on its owning transport; a new id is a takeover.
    const started = await call('session_start', { workspaceId: DELTA_WS, agentId, sessionId: 'sess-mcp-delta' })
    assert.equal(started.data.ok, true)
    for (let index = 0; index < 6; index += 1) {
      await service.createTaskAsync({
        listId: `work::workspace-${DELTA_WS}`,
        title: `Pull queue task ${index} with a reasonably long title so the row costs something`,
        status: 'ready',
        priority: 1,
        complexity: 1,
        metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['done'], testPlan: ['n/a'] }
      })
    }

    const first = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId })
    assert.equal(first.data.ok, true)
    assert.equal(first.data.readyForMyRolesCount, 6, JSON.stringify({ dispatchability: first.data.dispatchability, keys: Object.keys(first.data) }))
    assert.ok((first.data.readyForMyRoles?.dev ?? []).length > 0, 'the first call is a baseline with rows')

    const second = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId })
    assert.equal(second.data.noChange, true, 'an omitted cursor reuses the remembered one')
    assert.deepEqual(second.data.readyForMyRoles?.dev ?? [], [])
    assert.equal((second.data.readyForMyRolesUnchangedIds?.dev ?? []).length, 6)
    assert.equal(second.data.readyForMyRolesCount, 6, 'totals stay truthful on a delta')
    assert.ok(second.bytes < first.bytes * 0.7, `delta ${second.bytes} bytes should be well under baseline ${first.bytes}`)

    // "full" is a complete snapshot even when the ledger is quiet: rows come back, no expiry flag.
    const forced = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId, cursor: 'full' })
    assert.ok((forced.data.readyForMyRoles?.dev ?? []).length > 0, '"full" returns the complete snapshot again')
    assert.equal(forced.data.cursorExpired, undefined)
    assert.equal(forced.data.fullResyncRequired, undefined)

    // The remembered cursor keeps answering deltas until a session boundary; the boundary reset
    // itself is covered by the register/session_start/unregister test above.
    const quietAgain = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId })
    assert.equal(quietAgain.data.noChange, true)

    // Exercise the actual MCP shaping and remembered lead s, not just the service page.
    // Each task insert also writes a workflow event, making this delta exceed the former25 cap.
    for (let index = 0; index < 20; index += 1) {
      await service.createTaskAsync({
        listId: `work::workspace-${DELTA_WS}`, title: `Event delivery regression ${index}`,
        status: 'ready', priority: 2, complexity: 1,
        metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['done'], testPlan: ['n/a'] }
      })
    }
    const expected = await service.workspaceMyWork(DELTA_WS, agentId, 5, { cursor: quietAgain.data.nextCursor })
    assert.ok(expected.ok)
    assert.ok((expected.changesSinceLastCheck?.length ?? 0) > 25)
    const delivered = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId })
    assert.deepEqual(delivered.data.changesSinceLastCheck.map((event: any) => event.sequence),
      expected.changesSinceLastCheck!.map((event) => event.sequence), 'every event covered by remembered s was delivered')
    assert.equal(delivered.data.nextCursor, expected.nextCursor)
    const remembered = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId })
    assert.equal(remembered.data.noChange, true, 'remembered continuation is quiet only after the full page was delivered')
    const explicit = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId, cursor: delivered.data.nextCursor })
    assert.equal(explicit.data.noChange, true)

    // A worker never gets a remembered cursor: its pull queue is what it claims from, so two plain
    // check-ins in a row both carry the full readyForMyRoles list.
    const workerReg = await call('agent_register', { workspaceId: DELTA_WS, family: 'claude', roles: ['dev'], sessionId: 'sess-mcp-delta-worker', metadata: { nonTerminal: true } })
    const workerId = workerReg.data.agentId as string
    const workerStarted = await call('session_start', { workspaceId: DELTA_WS, agentId: workerId, sessionId: 'sess-mcp-delta-worker' })
    assert.equal(workerStarted.data.ok, true)
    const workerFirst = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId: workerId })
    const workerSecond = await call('workspace_my_work', { workspaceId: DELTA_WS, agentId: workerId })
    assert.ok((workerFirst.data.readyForMyRoles?.dev ?? []).length > 0, 'a worker sees its pull queue')
    assert.ok((workerSecond.data.readyForMyRoles?.dev ?? []).length > 0, 'a worker still sees its pull queue on the next plain check-in')
    assert.equal(workerSecond.data.readyForMyRolesUnchangedIds, undefined, 'nothing is trimmed for a non-lead caller')
  } finally {
    await client.close()
    await server.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
    if (originalDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = originalDir
    if (originalLogging === undefined) delete process.env.CODORQ_LOGGING_ENABLED
    else process.env.CODORQ_LOGGING_ENABLED = originalLogging
    if (originalWorkspaceId === undefined) delete process.env.CODORQ_WORKSPACE_ID
    else process.env.CODORQ_WORKSPACE_ID = originalWorkspaceId
  }
})

test('a page cut at 100 events is flagged moreChanges and left untrimmed, and the next call drains the rest', async () => {
  const service = await newService()
  const { agent } = await seedDeltaWorkspace(service)
  const baseline = await service.workspaceMyWork(DELTA_WS, agent.id, 5)
  assert.ok(baseline.ok)

  // Each insert writes a task row and its summary workflow row, so 55 inserts produce one full
  // 100-event page and a short remainder.
  for (let index = 0; index < 55; index += 1) {
    await service.createTaskAsync({
      listId: `work::workspace-${DELTA_WS}`,
      title: `Bulk task ${index}`,
      status: 'ready',
      priority: 2,
      complexity: 1,
      metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['done'], testPlan: ['n/a'] }
    })
  }
  const first = await service.workspaceMyWork(DELTA_WS, agent.id, 5, { cursor: baseline.nextCursor })
  assert.ok(first.ok)
  assert.equal(first.moreChanges, true)
  assert.equal(first.changesSinceLastCheck?.length, 100)
  assert.equal(first.readyForMyRolesUnchangedIds, undefined, 'a truncated page never labels rows unchanged')
  assert.ok((first.readyForMyRoles.dev ?? []).length > 0, 'the snapshot stays complete')

  const rest = await service.workspaceMyWork(DELTA_WS, agent.id, 5, { cursor: first.nextCursor })
  assert.ok(rest.ok)
  assert.equal(rest.moreChanges, undefined)
  assert.ok((rest.changesSinceLastCheck?.length ?? 0) > 0 && (rest.changesSinceLastCheck?.length ?? 0) < 100)
})

test('Postgres ledger ignores liveness-only agent updates and stores a bounded payload', async () => {
  const workspaceId = `ledger-bounded-pg-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const config = { dbEngine: 'postgres' as const, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } }
  const db = await createTestMemoryDb(config)
  const service = new MemoryService(db, { namespace: 'work', semantic: semanticDisabled } as any)
  const pool = (db as any).adapter.requirePostgres()
  const countEvents = async () => Number((await pool.query('SELECT COUNT(*) AS n FROM workspace_events WHERE workspace_id = $1', [workspaceId])).rows[0].n)
  try {
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Bounded ledger Postgres', paths: ['/tmp/ledger-bounded-pg'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: `${workspaceId}-session` })
    const afterRegister = await countEvents()

    // A liveness touch is not a workspace change.
    await pool.query('UPDATE agent_instances SET updated_at = now() WHERE id = $1', [agent.id])
    assert.equal(await countEvents(), afterRegister, 'updated_at-only agent updates emit no ledger row')

    // A status transition is.
    await pool.query("UPDATE agent_instances SET status = 'idle' WHERE id = $1", [agent.id])
    assert.equal(await countEvents(), afterRegister + 1)

    const task = await service.createTaskAsync({ listId: `work::workspace-${workspaceId}`, title: 'Bounded payload', status: 'ready', metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], implementationNotes: 'a long narrative that must not be copied into the ledger' } })
    const row = (await pool.query("SELECT payload_json FROM workspace_events WHERE workspace_id = $1 AND entity_type = 'tasks' AND entity_id = $2 ORDER BY id DESC LIMIT 1", [workspaceId, task.id])).rows[0]
    assert.deepEqual(JSON.parse(row.payload_json), { status: 'ready' })
  } finally {
    await db.close()
  }
})

test('a baseline anchors its cursor at the ledger head, so the first delta after a busy history is trimmed', async () => {
  const service = await newService()
  const { agent, a } = await seedDeltaWorkspace(service)
  for (let index = 0; index < 105; index += 1) {
    await service.createTaskAsync({
      listId: `work::workspace-${DELTA_WS}`,
      title: `History task ${index}`,
      status: 'ready',
      priority: 2,
      complexity: 1,
      metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['done'], testPlan: ['n/a'] }
    })
  }
  const baseline = await service.workspaceMyWork(DELTA_WS, agent.id, 5)
  assert.ok(baseline.ok)
  assert.equal(baseline.moreChanges, undefined, 'a baseline is never a cut page')
  assert.ok((baseline.changesSinceLastCheck?.length ?? 0) <= 100, 'recent history is informational and bounded')
  assert.ok((baseline.readyForMyRoles.dev ?? []).length > 0)

  await service.updateTaskAsync({ id: a.id, title: 'Pull queue A (touched after baseline)', actorAgentId: agent.id })
  const delta = await service.workspaceMyWork(DELTA_WS, agent.id, 5, { cursor: baseline.nextCursor })
  assert.ok(delta.ok)
  assert.equal(delta.moreChanges, undefined, 'no replay of pre-baseline history')
  assert.equal(delta.noChange, false)
  assert.deepEqual(new Set((delta.changesSinceLastCheck ?? []).map((event) => event.taskId)), new Set([a.id]), 'only the post-baseline event is reported')
  assert.deepEqual((delta.readyForMyRoles.dev ?? []).map((task) => task.id), [a.id])
  const unchanged = delta.readyForMyRolesUnchangedIds?.dev ?? []
  assert.ok(unchanged.length > 0 && !unchanged.includes(a.id), 'the untouched rows of the (capped) pull queue travel as ids')
})

test('a baseline prunes ledger rows older than the retention window', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', semantic: semanticDisabled, policy: 'default', sensitivity: 'private' })
  const { agent } = await seedDeltaWorkspace(service)
  const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
  db.raw().prepare("INSERT INTO workspace_events (workspace_id, entity_type, entity_id, action, payload_json, created_at) VALUES (?, 'tasks', 'ancient', 'update', NULL, ?)")
    .run(DELTA_WS, stale)
  const count = () => Number((db.raw().prepare('SELECT COUNT(*) AS n FROM workspace_events WHERE workspace_id = ? AND created_at = ?').get(DELTA_WS, stale) as { n: number }).n)
  assert.equal(count(), 1)
  const baseline = await service.workspaceMyWork(DELTA_WS, agent.id, 5)
  assert.ok(baseline.ok)
  assert.equal(count(), 0, 'the baseline swept the stale row')
  const fresh = Number((db.raw().prepare('SELECT COUNT(*) AS n FROM workspace_events WHERE workspace_id = ?').get(DELTA_WS) as { n: number }).n)
  assert.ok(fresh > 0, 'recent rows survive the sweep')
  await db.close()
})

test('a task whose list id names a workspace with no workspaces row still writes; the ledger simply skips it', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', semantic: semanticDisabled, policy: 'default', sensitivity: 'private' })
  try {
    const task = await service.createTaskAsync({
      listId: 'work::workspace-never-registered',
      title: 'Orphan list task',
      status: 'ready',
      metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['done'], testPlan: ['n/a'] }
    })
    await service.updateTaskAsync({ id: task.id, title: 'Orphan list task (renamed)' })
    const rows = db.raw().prepare('SELECT COUNT(*) AS n FROM workspace_events WHERE workspace_id = ?').get('never-registered') as { n: number }
    assert.equal(Number(rows.n), 0, 'no ledger row is written for an unregistered workspace, and the task write is not rolled back')
  } finally {
    await db.close()
  }
})
