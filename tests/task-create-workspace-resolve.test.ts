import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { partialMemoryConfig } from './support/memory-db.js'

async function withRuntime<T>(fn: (base: string, service: MemoryService) => Promise<T>): Promise<T> {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-task-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir, longTermMemoryPath },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    return await fn(base, service)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function initMcp(base: string) {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    })
  })
  return res.headers.get('mcp-session-id')!
}

async function mcpCall(base: string, sid: string, id: number, method: string, params: unknown) {
  const res = await fetch(base, {
    method: 'POST',
    // Under full-suite load the work between two calls can outlast the server's 5s
    // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid, connection: 'close' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: method, arguments: params } })
  })
  const text = await res.text()
  const line = text.split('\n').find(l => l.startsWith('data: '))
  if (!line) throw new Error(`Invalid MCP response: ${text}`)
  return JSON.parse(line.slice('data: '.length))
}

test('task_create: metadata.workspaceId (no top-level listId) resolves to workspace list', async (t) => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'test-ws', title: 'Test WS', paths: ['/tmp/test-ws'] })

    const sid = await initMcp(base)

    await t.test('task lands in work::workspace-test-ws when only metadata.workspaceId is provided', async () => {
      const res = await mcpCall(base, sid, 2, 'task_create', {
        title: 'Workspace-scoped task',
        status: 'draft',
        metadata: {
          workspaceId: 'test-ws',
          requiredRoles: ['dev']
        }
      })
      assert.ok(!res.result.isError, `Expected success, got: ${JSON.stringify(res.result)}`)
      const data = JSON.parse(res.result.content[0].text)
      assert.equal(data.listId, 'work::workspace-test-ws')
      assert.equal(data.task.listId, 'work::workspace-test-ws')
    })

    await t.test('task lands in work::workspace-test-ws when top-level workspaceId is provided', async () => {
      const res = await mcpCall(base, sid, 3, 'task_create', {
        title: 'Top-level workspaceId task',
        workspaceId: 'test-ws',
        status: 'draft'
      })
      assert.ok(!res.result.isError, `Expected success, got: ${JSON.stringify(res.result)}`)
      const data = JSON.parse(res.result.content[0].text)
      assert.equal(data.listId, 'work::workspace-test-ws')
    })

    await t.test('task_create with conflicting explicit listId and metadata.workspaceId is rejected', async () => {
      const res = await mcpCall(base, sid, 4, 'task_create', {
        title: 'Conflicting task',
        listId: 'work::repo-other',
        status: 'draft',
        metadata: { workspaceId: 'test-ws' }
      })
      assert.ok(res.result.isError, 'Expected error for list/workspace mismatch')
      assert.match(res.result.content[0].text, /Task list mismatch/)
    })

    await t.test('task_create without workspace context falls back to default list', async () => {
      const res = await mcpCall(base, sid, 5, 'task_create', {
        title: 'No-context task',
        status: 'draft',
        namespace: 'work'
      })
      assert.ok(!res.result.isError, `Expected success, got: ${JSON.stringify(res.result)}`)
      const data = JSON.parse(res.result.content[0].text)
      assert.equal(data.listId, 'work::default')
    })

    await t.test('task_create response always includes resolved listId', async () => {
      const res = await mcpCall(base, sid, 6, 'task_create', {
        title: 'ListId transparency task',
        workspaceId: 'test-ws',
        status: 'draft'
      })
      assert.ok(!res.result.isError)
      const data = JSON.parse(res.result.content[0].text)
      assert.ok('listId' in data, 'response must include listId field')
    })
  })
})

// Task a36c7bdd. Resolving the list was never the problem: the task landed in the right workspace
// list and carried no metadata.workspaceId, which is the only place the role-ready scheduler looks.
// It returned before candidate selection, silently, so an unassigned ready task sat idle until a
// lead patched the metadata by hand.
test('task_create persists the workspace scope the scheduler reads', async (t) => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'scope-ws', title: 'Scope WS', paths: ['/tmp/scope-ws'] })
    const sid = await initMcp(base)

    await t.test('a top-level workspaceId is stored in metadata, not only used to pick the list', async () => {
      const res = await mcpCall(base, sid, 20, 'task_create', {
        title: 'Top-level scope task',
        workspaceId: 'scope-ws',
        status: 'ready',
        acceptanceCriteria: ['the scheduler can read this task\'s workspace scope'],
        testPlan: ['create through MCP, read metadata back'],
        metadata: { requiredRoles: ['dev'] }
      })
      assert.ok(!res.result.isError, `Expected success, got: ${JSON.stringify(res.result)}`)
      const data = JSON.parse(res.result.content[0].text)
      assert.equal(data.listId, 'work::workspace-scope-ws')
      assert.equal(
        data.task.metadata.workspaceId,
        'scope-ws',
        'the scheduler reads metadata.workspaceId; a task without it is never dispatched'
      )
    })

    await t.test('an explicit workspace list id alone is enough to derive the scope', async () => {
      const res = await mcpCall(base, sid, 21, 'task_create', {
        title: 'List-scoped task',
        listId: 'work::workspace-scope-ws',
        status: 'ready',
        acceptanceCriteria: ['the list id alone carries the scope'],
        testPlan: ['create through MCP, read metadata back'],
        metadata: { requiredRoles: ['dev'] }
      })
      assert.ok(!res.result.isError, `Expected success, got: ${JSON.stringify(res.result)}`)
      assert.equal(JSON.parse(res.result.content[0].text).task.metadata.workspaceId, 'scope-ws')
    })

    await t.test('a non-workspace list is left unscoped rather than given a made-up workspace', async () => {
      const res = await mcpCall(base, sid, 22, 'task_create', {
        title: 'Plain list task',
        status: 'draft',
        namespace: 'work'
      })
      assert.ok(!res.result.isError, `Expected success, got: ${JSON.stringify(res.result)}`)
      const data = JSON.parse(res.result.content[0].text)
      assert.equal(data.listId, 'work::default')
      assert.equal(data.task.metadata?.workspaceId, undefined)
    })

    await t.test('a metadata workspaceId that disagrees with the list is still rejected', async () => {
      const res = await mcpCall(base, sid, 23, 'task_create', {
        title: 'Cross-workspace task',
        listId: 'work::workspace-scope-ws',
        status: 'draft',
        metadata: { workspaceId: 'some-other-ws' }
      })
      assert.ok(res.result.isError, 'deriving the scope must not open a cross-workspace route')
      assert.match(res.result.content[0].text, /Task list mismatch/)
    })
  })
})

// AC3: a legacy task that predates the scope fix must not vanish from the scheduler in silence.
test('an unscoped ready task is reported, not silently skipped, by role-ready dispatch', async () => {
  const warnings: Array<{ event: string; payload: Record<string, unknown> }> = []
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, {
    namespace: 'work',
    runtimeLogger: {
      debug: () => {},
      info: () => {},
      warn: (_scope: string, event: string, payload?: Record<string, unknown>) => {
        warnings.push({ event, payload: payload || {} })
      },
      error: () => {}
    }
  } as any)
  try {
    // A plain list carries no workspace in its id, so nothing can be derived: exactly the shape
    // that used to hit `if (!workspaceId) return` and leave a ready task sitting with no trace.
    const task = await service.createTaskAsync({
      listId: 'work::default',
      title: 'Legacy unscoped ready task',
      status: 'ready',
      metadata: {
        requiredRoles: ['dev'],
        acceptanceCriteria: ['the scheduler says why it cannot route this'],
        testPlan: ['create it and read the runtime log']
      }
    })
    assert.equal(task.metadata?.workspaceId, undefined, 'the fixture must stay unscoped to be the legacy case')

    await new Promise((resolve) => setTimeout(resolve, 50))
    const skipped = warnings.find((entry) => entry.event === 'role-ready-wake-skipped-unscoped-task')
    assert.ok(skipped, `expected a durable diagnostic, saw events: ${warnings.map((w) => w.event).join(', ') || 'none'}`)
    assert.equal(skipped.payload.taskId, task.id)
    assert.equal(skipped.payload.listId, 'work::default')
    assert.match(String(skipped.payload.requiredAction), /metadata\.workspaceId|workspace task list/)
  } finally {
    await db.close()
  }
})

// Finding 11821541: the scoped metadata reached the persistence and the assignment instruction but
// not the two actor guards, which bail out when they see no workspaceId. So a create with a
// top-level workspaceId and an assignedAgentId was persisted with a real scope while agent
// existence and workspace membership were never checked - and because the instruction now carries
// the real workspace instead of the inert 'default', the unvalidated assignment reached a live
// queue. The guards must see the same derived scope the row is saved with.
test('a create that derives its scope still validates the assignee against that workspace', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, { namespace: 'work' } as any)
  try {
    service.upsertWorkspace({ id: 'guard-ws', title: 'Guard WS', paths: ['/tmp/guard-ws'] })
    service.upsertWorkspace({ id: 'other-ws', title: 'Other WS', paths: ['/tmp/other-ws'] })
    const foreignAgent = await service.registerAgentInstance({
      workspaceId: 'other-ws', family: 'claude', roles: ['dev'], sessionId: 'sess-other-ws'
    })

    await assert.rejects(
      () => service.createTaskAsync({
        listId: 'work::workspace-guard-ws',
        title: 'Assigned across workspaces',
        status: 'ready',
        metadata: {
          requiredRoles: ['dev'],
          assignedAgentId: foreignAgent.id,
          acceptanceCriteria: ['the guard sees the derived scope'],
          testPlan: ['create with a foreign assignee and expect a rejection']
        }
      }),
      /workspace|assign/i,
      'an assignee from another workspace must be refused, not silently accepted'
    )
  } finally {
    await db.close()
  }
})
