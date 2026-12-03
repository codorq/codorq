process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { describeUnknownArguments, findUnknownArguments, TASK_ARGUMENT_REPLACEMENTS } from '../src/mcp/unknown-arguments.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// An argument that errors is caught in seconds; one that vanishes is not caught at all. These are
// the four reported instances: role on task_create, handoff and agentId on task_update, and the
// typo class they all belong to (task ecae8950, defect D).

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

type Harness = {
  call: (name: string, args: Record<string, unknown>, expectError?: boolean) => Promise<any>
  service: MemoryService
  workspaceId: string
  listId: string
  agentId: string
}

async function withRuntime<T>(fn: (h: Harness) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default',
    sensitivity: 'private', semantic: semanticDisabled, schedulerDisabled: true
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-unknown-args-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  const init = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } }
    })
  })
  const sessionId = init.headers.get('mcp-session-id')
  assert.ok(sessionId, 'initialize must return an mcp-session-id')
  await init.text()

  let nextId = 2
  const call = async (name: string, args: Record<string, unknown>, expectError = false) => {
    const response = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } })
    })
    const text = await response.text()
    const line = text.split('\n').find((entry) => entry.startsWith('data: '))
    const body = JSON.parse(line ? line.slice('data: '.length) : text)
    assert.equal(body.error, undefined, JSON.stringify(body.error))
    const payload = body.result.content[0].text
    assert.equal(Boolean(body.result.isError), expectError, `${name}: ${payload}`)
    try { return JSON.parse(payload) } catch { return { raw: payload } }
  }

  const workspaceId = 'ws-unknown-args'
  service.upsertWorkspace({ id: workspaceId, title: 'Unknown args', paths: [join(tmpdir(), workspaceId)] })
  const agent = await service.registerAgentInstance({
    workspaceId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev'
  })
  try {
    return await fn({ call, service, workspaceId, listId: `work::workspace-${workspaceId}`, agentId: agent.id })
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

const errorText = (response: any) => String(response?.raw ?? response?.error?.message ?? JSON.stringify(response))

test('task_create rejects role instead of creating a task nobody can see', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId }) => {
    const response = await call('task_create', {
      listId, title: 'Role probe', status: 'draft', role: 'dev',
      metadata: { workspaceId }
    }, true)
    const message = errorText(response)
    assert.match(message, /task_create rejected unsupported argument: role/)
    assert.match(message, /metadata\.requiredRoles instead of role/)

    // Atomic: the control field from the same request must not have landed either.
    const tasks = service.getTaskGraph(listId).tasks
    assert.equal(tasks.some((t) => t.title === 'Role probe'), false, 'no task is created by a rejected call')
  })
})

test('task_update rejects handoff and agentId, and changes nothing from the same request', async () => {
  await withRuntime(async ({ call, service, listId, agentId }) => {
    const task = service.createTask({
      listId, title: 'Handoff probe', status: 'draft',
      metadata: { workspaceId: 'ws-unknown-args', requiredRoles: ['dev'] }
    })

    const handoffResponse = await call('task_update', {
      taskId: task.id, description: 'control that must not persist', handoff: 'prose that must not be echoed'
    }, true)
    const handoffMessage = errorText(handoffResponse)
    assert.match(handoffMessage, /unsupported argument: handoff/)
    assert.match(handoffMessage, /metadata\.handoff instead of handoff/)
    // The value carried task prose; an error string reaches logs and channels, so only keys travel.
    assert.doesNotMatch(handoffMessage, /must not be echoed/)

    const afterHandoff = service.getTaskDetail(task.id)
    assert.notEqual(afterHandoff?.description, 'control that must not persist', 'the control field is not persisted')

    const agentIdResponse = await call('task_update', {
      taskId: task.id, status: 'ready', agentId
    }, true)
    const agentIdMessage = errorText(agentIdResponse)
    assert.match(agentIdMessage, /unsupported argument: agentId/)
    assert.match(agentIdMessage, /actorAgentId instead of agentId/)
    assert.equal(service.getTaskDetail(task.id)?.status, 'draft', 'the status transition did not happen either')
  })
})

test('a typo is named, and the supported arguments are listed so it can be found', async () => {
  await withRuntime(async ({ call, service, listId }) => {
    const task = service.createTask({ listId, title: 'Typo probe', status: 'draft' })
    const response = await call('task_update', { taskId: task.id, assignedAgentid: 'agent-x', prioirty: 2 }, true)
    const message = errorText(response)
    assert.match(message, /unsupported arguments: assignedAgentid, prioirty/)
    assert.match(message, /Supported arguments: .*assignedAgentId/)
    assert.match(message, /Supported arguments: .*priority/)
    assert.match(message, /Nothing was changed/)
  })
})

test('every declared parameter still parses and behaves as before', async () => {
  await withRuntime(async ({ call, service, listId, workspaceId, agentId }) => {
    const created = await call('task_create', {
      listId, title: 'Declared params', status: 'draft',
      priority: 1, complexity: 2, ownerAgent: 'claude', actorAgentId: agentId, tags: ['a'],
      acceptanceCriteria: ['top-level AC'], testPlan: ['top-level TP'],
      metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: agentId }
    })
    const taskId = created.task?.id || created.id
    assert.ok(taskId, 'task_create still returns the created task')
    const detail = service.getTaskDetail(taskId)
    assert.deepEqual(detail?.metadata?.acceptanceCriteria, ['top-level AC'], 'top-level acceptanceCriteria still lands')
    assert.deepEqual(detail?.metadata?.testPlan, ['top-level TP'], 'top-level testPlan still lands')
    assert.equal(detail?.metadata?.assignedAgentId, agentId)

    // nullable assignedAgentId is a declared parameter and must keep clearing the assignment.
    await call('task_update', { taskId, assignedAgentId: null, actorAgentId: agentId, agent: 'claude' })
    assert.equal(service.getTaskDetail(taskId)?.metadata?.assignedAgentId, undefined, 'null still releases the assignment')

    // detail and assignmentRecovery are declared too, and an ordinary update still succeeds.
    const updated = await call('task_update', { taskId, title: 'Declared params renamed', detail: 'compact' })
    assert.equal(updated.ok, true)
    assert.equal(service.getTaskDetail(taskId)?.title, 'Declared params renamed')
  })
})

test('the guard itself names keys only, and knows the documented replacements', () => {
  assert.deepEqual(findUnknownArguments({ taskId: 't', role: 'dev' }, ['taskId']), ['role'])
  assert.deepEqual(findUnknownArguments(undefined, ['taskId']), [])
  assert.deepEqual(findUnknownArguments([], ['taskId']), [])
  assert.deepEqual(findUnknownArguments({ taskId: 't' }, ['taskId']), [])

  const message = describeUnknownArguments('task_update', ['agentId'], ['taskId', 'actorAgentId'])
  assert.match(message, /Use actorAgentId instead of agentId/)
  assert.match(message, /Nothing was changed/)

  // The three the acceptance criteria name explicitly, plus the shapes seen alongside them.
  assert.equal(TASK_ARGUMENT_REPLACEMENTS.role, 'metadata.requiredRoles')
  assert.equal(TASK_ARGUMENT_REPLACEMENTS.handoff, 'metadata.handoff')
  assert.equal(TASK_ARGUMENT_REPLACEMENTS.agentId, 'actorAgentId')
})
