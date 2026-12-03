import test from 'node:test'
import assert from 'node:assert/strict'
import type pg from 'pg'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { EngineMismatchError, type StorageAdapter } from '../src/db/adapter.js'
import type { MemoryDb } from '../src/db/index.js'
import { startMcpHttpServer } from '../src/mcp/server.js'

// The bounded ID reader is distinct from workflow-owner, list and graph queries.
function isBoundedTaskIdQuery(text: string): boolean {
  return /FROM tasks\s+t\s+WHERE t\.id LIKE \$1 \|\| '%'\s+ORDER BY t\.created_at DESC\s+LIMIT 1\s*$/i.test(text)
}

function buildFakePostgresMemoryDb(pool: pg.Pool): MemoryDb {
  const adapter = {
    engine: 'postgres' as const,
    init: async () => {},
    close: async () => {},
    requireSqlite: () => {
      throw new EngineMismatchError('sqlite', 'postgres')
    },
    requirePostgres: () => pool,
    describePostgresConnection: () => ({ host: null, port: null, database: null, user: null })
  } as unknown as StorageAdapter
  return {
    getAdapter: () => adapter,
    getEngine: () => 'postgres',
    init: async () => {},
    close: async () => {},
    raw: () => {
      throw new EngineMismatchError('sqlite', 'postgres')
    },
    pg: () => pool
  } as unknown as MemoryDb
}

test('MemoryService.getTaskDetailAsync routes delivery healthSnapshot through async graph on postgres (regression: 4d8f631b)', async () => {
  const taskId = 'task-delivery-1'
  const listId = 'work::workspace-test'
  const childId = 'task-child-1'

  const deliveryMetadata = {
    namespace: 'work',
    delivery: {
      phases: [
        { id: 'phase-1', childTaskIds: [childId] }
      ]
    }
  }

  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const fakePool = {
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params })

      if (isBoundedTaskIdQuery(text)) {
        assert.equal(params.length, 1)
        if (params[0] !== taskId) return { rows: [], rowCount: 0 }
        return {
          rows: [{
            id: taskId,
            listId,
            title: 'Delivery summary task',
            description: 'desc',
            status: 'in_progress',
            priority: 4,
            complexity: 2,
            ownerAgent: 'claude',
            tags: '',
            createdAt: '2026-05-15T10:00:00.000Z',
            updatedAt: '2026-05-15T11:00:00.000Z',
            metadataJson: JSON.stringify(deliveryMetadata),
            lastMcpSessionId: null,
            summaryTaskId: null,
            workspaceId: null,
            workflow: null,
            phase: null,
            planStatus: null,
            reviewStatus: null,
            analysisStatus: null,
            executionReady: null,
            starterSpec: null,
            starterTitle: null,
            starterRosterJson: null,
            livingBrief: null,
            wMetadataJson: null,
            wCreatedAt: null,
            wUpdatedAt: null
          }],
          rowCount: 1
        }
      }

      if (/FROM task_lists\s+WHERE id = \$1/i.test(text)) {
        return params[0] === listId
          ? { rows: [{ id: listId, title: 'Delivery task list', createdAt: '2026-05-10T00:00:00.000Z', updatedAt: '2026-05-14T00:00:00.000Z' }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }

      if (/FROM tasks(?:\s+t)?\s+WHERE (?:t\.)?list_id = \$1/i.test(text)) {
        assert.deepEqual(params, [listId])
        return {
          rows: [{
            id: childId,
            listId,
            title: 'Child task',
            description: '',
            status: 'done',
            priority: 4,
            complexity: 1,
            ownerAgent: 'claude',
            tags: '',
            createdAt: '2026-05-10T00:00:00.000Z',
            updatedAt: '2026-05-14T00:00:00.000Z',
            metadataJson: '{"namespace":"work"}',
            lastMcpSessionId: null
          }],
          rowCount: 1
        }
      }

      if (/FROM task_dependencies d\s+JOIN tasks t/.test(text)) {
        return { rows: [], rowCount: 0 }
      }

      if (/FROM summary_task_workflows\b/i.test(text) || /FROM tasks\s+WHERE id = \$1/i.test(text)) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const fakeDb = buildFakePostgresMemoryDb(fakePool)
  const service = new MemoryService(fakeDb)

  const detail = await service.getTaskDetailAsync(taskId)

  assert.ok(detail, 'expected task detail to be returned')
  assert.equal(detail!.id, taskId)
  assert.equal((detail!.metadata as any).delivery.healthSnapshot !== undefined, true, 'delivery.healthSnapshot must be computed via async graph path')
  const health = (detail!.metadata as any).delivery.healthSnapshot
  assert.equal(health.childrenTotal, 1, 'the expected child must be included in async graph health')
  assert.equal(health.childrenDone, 1)
  assert.equal(health.childrenBlocked, 0)

  assert.ok(
    queries.some((q) => /FROM task_lists\s+WHERE id = \$1/.test(q.text)),
    'expected getTaskGraphAsync to issue task_lists query (proves async path was taken)'
  )
})

test('MemoryService.getTaskDetailAsync uses async-only postgres path for plain and missing tasks', async () => {
  const taskId = 'task-plain-1'
  const listId = 'work::workspace-test'
  const queries: Array<{ text: string; params: readonly unknown[] }> = []
  const fakePool = {
    query: async (text: string, params: readonly unknown[] = []) => {
      queries.push({ text, params })

      if (isBoundedTaskIdQuery(text)) {
        assert.equal(params.length, 1)
        if (params[0] !== taskId) return { rows: [], rowCount: 0 }
        return {
          rows: [{
            id: taskId,
            listId,
            title: 'Plain task',
            description: 'desc',
            status: 'ready',
            priority: 3,
            complexity: 1,
            ownerAgent: 'claude',
            tags: '',
            createdAt: '2026-05-15T10:00:00.000Z',
            updatedAt: '2026-05-15T11:00:00.000Z',
            metadataJson: '{"namespace":"work","requiredRoles":["dev"]}',
            lastMcpSessionId: null,
            summaryTaskId: null,
            workspaceId: null,
            workflow: null,
            phase: null,
            planStatus: null,
            reviewStatus: null,
            analysisStatus: null,
            executionReady: null,
            starterSpec: null,
            starterTitle: null,
            starterRosterJson: null,
            livingBrief: null,
            wMetadataJson: null,
            wCreatedAt: null,
            wUpdatedAt: null
          }],
          rowCount: 1
        }
      }

      if (/FROM task_dependencies d\s+WHERE d\.task_id = \$1/.test(text)) {
        assert.deepEqual(params, [taskId])
        return { rows: [{ dependsOnTaskId: 'done-parent' }], rowCount: 1 }
      }
      if (/FROM task_dependencies d\s+JOIN tasks p/.test(text)) {
        assert.deepEqual(params, [taskId])
        return { rows: [{ dependsOnTaskId: 'active-parent', status: 'in_progress' }], rowCount: 1 }
      }

      if (/FROM summary_task_workflows\b/i.test(text) || /FROM tasks\s+WHERE id = \$1/i.test(text)) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const service = new MemoryService(buildFakePostgresMemoryDb(fakePool))

  const detail = await service.getTaskDetailAsync(taskId)
  assert.ok(detail)
  assert.equal(detail!.id, taskId)
  assert.deepEqual(detail!.dependsOn, ['done-parent'])
  assert.deepEqual(detail!.blockedBy, ['active-parent'])
  assert.equal(detail!.isReady, false)
  assert.equal(await service.getTaskDetailAsync('missing-task'), null)

  assert.ok(
    queries.every((query) => !/\?/.test(query.text)),
    'postgres task_get path must use postgres async queries, not sqlite placeholders'
  )
})

test('MCP task_get uses getTaskDetailAsync on postgres and returns clean null for missing tasks', async () => {
  const taskId = 'task-mcp-1'
  const listId = 'work::workspace-test'
  const fakePool = {
    query: async (text: string, params: readonly unknown[] = []) => {
      if (isBoundedTaskIdQuery(text)) {
        assert.equal(params.length, 1)
        if (params[0] !== taskId) return { rows: [], rowCount: 0 }
        return {
          rows: [{
            id: taskId,
            listId,
            title: 'MCP task',
            description: '',
            status: 'ready',
            priority: 3,
            complexity: 1,
            ownerAgent: 'claude',
            tags: '',
            createdAt: '2026-05-15T10:00:00.000Z',
            updatedAt: '2026-05-15T11:00:00.000Z',
            metadataJson: '{"namespace":"work","requiredRoles":["dev"]}',
            lastMcpSessionId: null,
            summaryTaskId: null,
            workspaceId: null,
            workflow: null,
            phase: null,
            planStatus: null,
            reviewStatus: null,
            analysisStatus: null,
            executionReady: null,
            starterSpec: null,
            starterTitle: null,
            starterRosterJson: null,
            livingBrief: null,
            wMetadataJson: null,
            wCreatedAt: null,
            wUpdatedAt: null
          }],
          rowCount: 1
        }
      }
      if (/FROM task_dependencies d\s+WHERE d\.task_id = \$1/.test(text)) {
        assert.deepEqual(params, [taskId])
        return { rows: [], rowCount: 0 }
      }
      if (/FROM task_dependencies d\s+JOIN tasks p/.test(text)) {
        assert.deepEqual(params, [taskId])
        return { rows: [], rowCount: 0 }
      }
      if (/FROM summary_task_workflows\b/i.test(text) || /FROM tasks\s+WHERE id = \$1/i.test(text)) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool
  const service = new MemoryService(buildFakePostgresMemoryDb(fakePool), {
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
  } as any)
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-postgres-task-get-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const init = await mcpRequest(base, null, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' }
    })
    const sessionId = init.sessionId
    assert.ok(sessionId)

    const found = await mcpRequest(base, sessionId, 2, 'tools/call', {
      name: 'task_get',
      arguments: { taskId }
    })
    const foundText = found.body.result.content[0].text
    const foundPayload = JSON.parse(foundText)
    const foundData = foundPayload.kind === 'inline'
      ? foundPayload.data
      : foundPayload.summary
        ? foundPayload.summary
        : foundPayload
    const foundTask = foundData.task || foundData
    assert.ok(foundData.ok)
    assert.equal(foundTask.id || foundTask.taskId, taskId)

    const missing = await mcpRequest(base, sessionId, 3, 'tools/call', {
      name: 'task_get',
      arguments: { taskId: 'missing-task' }
    })
    const missingPayload = JSON.parse(missing.body.result.content[0].text)
    const missingData = missingPayload.kind === 'inline'
      ? missingPayload.data
      : missingPayload.summary
        ? missingPayload.summary
        : missingPayload
    assert.equal(missingData.ok, false)
  } finally {
    await runtime.close()
    await service.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

async function mcpRequest(
  base: string,
  sessionId: string | null,
  id: number,
  method: string,
  params: Record<string, unknown>
): Promise<{ body: any; sessionId: string | null }> {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  const body = parseMcpResponse(text)
  assert.equal(body.error, undefined)
  return { body, sessionId: response.headers.get('mcp-session-id') || sessionId }
}

function parseMcpResponse(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '))
  return JSON.parse(dataLine ? dataLine.slice('data: '.length) : text)
}
