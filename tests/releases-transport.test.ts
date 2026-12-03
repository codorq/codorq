import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

// Finding 2dcfc4cd: the release tools and routes carry their own error translation and audit
// side effects, so the acceptance criterion "HTTP/MCP expose consistent validation and audit
// evidence" is exercised through the real transports here, not through MemoryService directly.

const WS = 'release-transport-ws'
const OTHER_WS = 'release-transport-other'
const LIST = `work::workspace-${WS}`
const OTHER_LIST = `work::workspace-${OTHER_WS}`

async function withRuntime<T>(fn: (ctx: {
  service: MemoryService
  sqlite: import('better-sqlite3').Database
  mcp: string
  web: string
}) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-release-transport-'))
  // startWebServer reads the process configuration, so point every runtime path at the temporary
  // root for the duration of the test; otherwise its request and event loggers would write into
  // the operator's ~/.codorq (finding b1c1929e).
  const isolatedEnv: Record<string, string> = {
    CODORQ_DIR: dataDir,
    CODORQ_LOGGING_DIR: join(dataDir, 'runtime-logs'),
    CODORQ_LOGGING_CONSOLE: 'false',
    CODORQ_EVENTS_DIR: join(dataDir, 'events'),
    CODORQ_CHANNEL_SOCKET: join(dataDir, 'channel.sock')
  }
  const previousEnv = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(isolatedEnv)) {
    previousEnv.set(key, process.env[key])
    process.env[key] = value
  }
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', schedulerDisabled: true }))
  const mcpRuntime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const webRuntime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  try {
    return await fn({
      service,
      sqlite: db.getAdapter().requireSqlite(),
      mcp: `http://${mcpRuntime.host}:${mcpRuntime.port}${mcpRuntime.path}`,
      web: `http://${webRuntime.host}:${webRuntime.port}`
    })
  } finally {
    await webRuntime.close()
    await mcpRuntime.close()
    await db.close()
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connection': 'close',
      'Accept': 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await response.text()
  const dataLine = text.startsWith('event: message') ? text.split('\n').find((line) => line.startsWith('data: ')) : undefined
  const json = dataLine ? JSON.parse(dataLine.slice('data: '.length)) : JSON.parse(text)
  return { json, sessionId: response.headers.get('mcp-session-id') || sessionId }
}

async function mcpSession(base: string): Promise<{ sessionId: string; call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; payload: any }> }> {
  const initialized = await mcpCall(base, null, 1, 'initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'release-transport-test', version: '1' }
  })
  const sessionId = initialized.sessionId as string
  let nextId = 10
  return {
    sessionId,
    call: async (name, args) => {
      const response = await mcpCall(base, sessionId, nextId++, 'tools/call', { name, arguments: args })
      const result = response.json.result
      assert.ok(result, `tools/call ${name} returned no result: ${JSON.stringify(response.json)}`)
      return { isError: result.isError === true, payload: JSON.parse(result.content[0].text) }
    }
  }
}

async function httpJson(base: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'Connection': 'close' },
    body: body ? JSON.stringify(body) : undefined
  })
  return { status: response.status, body: await response.json() as any }
}

function auditCounts(sqlite: import('better-sqlite3').Database) {
  const releaseEvents = sqlite.prepare('SELECT count(*) AS n FROM release_events').get() as { n: number }
  const moveEvents = sqlite.prepare("SELECT count(*) AS n FROM task_events WHERE event_type = 'task_release_moved'").get() as { n: number }
  return { releaseEvents: releaseEvents.n, moveEvents: moveEvents.n }
}

async function seedTask(service: MemoryService, listId: string, workspaceId: string, title: string, metadata: Record<string, unknown> = {}) {
  return service.createTaskAsync({
    listId, title, status: 'ready',
    metadata: { workspaceId, acceptanceCriteria: ['ok'], testPlan: ['ok'], requiredRoles: ['dev'], ...metadata }
  })
}

test('MCP release tools: contract surface, success receipts, error envelope and audit evidence', async () => {
  await withRuntime(async ({ service, sqlite, mcp }) => {
    await service.upsertWorkspaceAsync({ id: WS, title: 'Transport', paths: ['/tmp/release-transport'] })
    await service.upsertWorkspaceAsync({ id: OTHER_WS, title: 'Other', paths: ['/tmp/release-transport-other'] })
    const summary = await seedTask(service, LIST, WS, 'Summary S', { isSummaryTask: true })
    const child = await seedTask(service, LIST, WS, 'Child', { summaryTaskId: summary.id })
    const foreign = await seedTask(service, OTHER_LIST, OTHER_WS, 'Foreign task')

    const { sessionId, call } = await mcpSession(mcp)

    // tools/list exposes the six tools with their required inputs
    const listed = await mcpCall(mcp, sessionId, 2, 'tools/list')
    const tools = new Map<string, any>(listed.json.result.tools.map((tool: any) => [tool.name, tool]))
    for (const name of ['release_create', 'release_update', 'release_reorder', 'release_list', 'release_get', 'task_release_move']) {
      assert.ok(tools.has(name), `tools/list must expose ${name}`)
    }
    assert.deepEqual(tools.get('release_create').inputSchema.required, ['workspaceId', 'name'])
    assert.deepEqual(tools.get('task_release_move').inputSchema.required, ['workspaceId', 'targetReleaseId', 'items'])

    // create
    const created = await call('release_create', { workspaceId: WS, name: 'R1', version: '0.5.0', actorAgentId: 'human' })
    assert.equal(created.isError, false)
    assert.equal(created.payload.ok, true)
    assert.equal(created.payload.release.state, 'planned')
    assert.equal(created.payload.release.rank, 1)
    const r1 = created.payload.release
    const otherRelease = await call('release_create', { workspaceId: OTHER_WS, name: 'Other R' })
    assert.equal(otherRelease.isError, false)
    assert.equal(auditCounts(sqlite).releaseEvents, 2, 'each successful create records one release event')

    // duplicate name -> structured error envelope, no audit event
    const duplicate = await call('release_create', { workspaceId: WS, name: 'r1' })
    assert.equal(duplicate.isError, true)
    assert.equal(duplicate.payload.ok, false)
    assert.equal(duplicate.payload.error.code, 'RELEASE_NAME_TAKEN')
    assert.equal(duplicate.payload.error.details.releaseId, r1.id)
    assert.equal(auditCounts(sqlite).releaseEvents, 2)

    // successful move: receipt plus one task_release_moved per member and one batch release event
    const moved = await call('task_release_move', {
      workspaceId: WS, targetReleaseId: r1.id, actorAgentId: 'human',
      items: [{ taskId: summary.id, expectedUpdatedAt: summary.updatedAt }]
    })
    assert.equal(moved.isError, false, JSON.stringify(moved.payload))
    assert.equal(moved.payload.ok, true)
    assert.deepEqual(moved.payload.moved.map((m: any) => m.taskId).sort(), [summary.id, child.id].sort())
    assert.equal(typeof moved.payload.batchId, 'string')
    let counts = auditCounts(sqlite)
    assert.equal(counts.moveEvents, 2)
    assert.equal(counts.releaseEvents, 3)
    const moveEvent = sqlite.prepare("SELECT payload_json FROM task_events WHERE event_type = 'task_release_moved' AND task_id = ?").get(child.id) as { payload_json: string }
    const payload = JSON.parse(moveEvent.payload_json)
    assert.equal(payload.to, r1.id)
    assert.equal(payload.rootTaskId, summary.id)
    assert.equal(payload.batchId, moved.payload.batchId)

    // stale expectedUpdatedAt -> conflict with the stale ids, no new audit events
    const stale = await call('task_release_move', {
      workspaceId: WS, targetReleaseId: null,
      items: [{ taskId: summary.id, expectedUpdatedAt: summary.updatedAt }]
    })
    assert.equal(stale.isError, true)
    assert.equal(stale.payload.error.code, 'RELEASE_MEMBERSHIP_CONFLICT')
    assert.equal(stale.payload.error.details.stale[0].taskId, summary.id)
    assert.deepEqual(auditCounts(sqlite), counts)

    // cross-workspace: foreign task into this workspace's release, and a foreign release as target
    const crossTask = await call('task_release_move', {
      workspaceId: WS, targetReleaseId: r1.id,
      items: [{ taskId: foreign.id, expectedUpdatedAt: foreign.updatedAt }]
    })
    assert.equal(crossTask.isError, true)
    assert.equal(crossTask.payload.error.code, 'RELEASE_CROSS_WORKSPACE')
    const summaryNow = (await service.getTaskByIdAsync(summary.id))!
    const crossRelease = await call('task_release_move', {
      workspaceId: WS, targetReleaseId: otherRelease.payload.release.id,
      items: [{ taskId: summary.id, expectedUpdatedAt: summaryNow.updatedAt }]
    })
    assert.equal(crossRelease.isError, true)
    assert.equal(crossRelease.payload.error.code, 'RELEASE_CROSS_WORKSPACE')
    assert.deepEqual(auditCounts(sqlite), counts)

    // released scope: activate, release, then any move in or out is locked
    const activated = await call('release_update', { releaseId: r1.id, expectedRevision: r1.revision, state: 'active' })
    assert.equal(activated.isError, false)
    const released = await call('release_update', { releaseId: r1.id, expectedRevision: activated.payload.release.revision, state: 'released' })
    assert.equal(released.isError, false)
    assert.equal(released.payload.release.state, 'released')
    counts = auditCounts(sqlite)
    const lockedOut = await call('task_release_move', {
      workspaceId: WS, targetReleaseId: null,
      items: [{ taskId: summary.id, expectedUpdatedAt: summaryNow.updatedAt }]
    })
    assert.equal(lockedOut.isError, true)
    assert.equal(lockedOut.payload.error.code, 'RELEASE_SCOPE_LOCKED')
    const standalone = await seedTask(service, LIST, WS, 'Late standalone')
    const lockedIn = await call('task_release_move', {
      workspaceId: WS, targetReleaseId: r1.id,
      items: [{ taskId: standalone.id, expectedUpdatedAt: standalone.updatedAt }]
    })
    assert.equal(lockedIn.isError, true)
    assert.equal(lockedIn.payload.error.code, 'RELEASE_SCOPE_LOCKED')
    assert.deepEqual(auditCounts(sqlite), counts, 'rejected moves emit no audit events')

    // stale revision on update
    const staleRevision = await call('release_update', { releaseId: r1.id, expectedRevision: 1, name: 'renamed' })
    assert.equal(staleRevision.isError, true)
    assert.equal(staleRevision.payload.error.code, 'RELEASE_REVISION_CONFLICT')

    // reads
    const listing = await call('release_list', { workspaceId: WS })
    assert.equal(listing.isError, false)
    assert.equal(listing.payload.releases.length, 1)
    assert.equal(listing.payload.releases[0].progress.leafTotal, 1)
    const got = await call('release_get', { releaseId: r1.id })
    assert.equal(got.payload.release.roots.length, 1)
    assert.equal(got.payload.release.roots[0].memberCount, 2)
    const graph = await call('task_graph', { workspaceId: WS, mode: 'lite' })
    assert.equal(graph.isError, false)
    // task_graph answers through the large-payload envelope; small graphs arrive inline
    const graphBody = graph.payload.kind === 'inline' ? graph.payload.data : graph.payload
    assert.equal(graphBody.graph.releases.length, 1)
    assert.equal(graphBody.graph.tasks.find((t: any) => t.id === child.id).releaseState, 'released')
  })
})

test('HTTP release routes: status mapping mirrors the MCP error codes and audit evidence', async () => {
  await withRuntime(async ({ service, sqlite, web }) => {
    await service.upsertWorkspaceAsync({ id: WS, title: 'Transport', paths: ['/tmp/release-transport'] })
    await service.upsertWorkspaceAsync({ id: OTHER_WS, title: 'Other', paths: ['/tmp/release-transport-other'] })
    const summary = await seedTask(service, LIST, WS, 'Summary S', { isSummaryTask: true })
    const child = await seedTask(service, LIST, WS, 'Child', { summaryTaskId: summary.id })
    const foreign = await seedTask(service, OTHER_LIST, OTHER_WS, 'Foreign task')

    // create
    const created = await httpJson(web, 'POST', '/api/releases/create', { workspaceId: WS, name: 'R1' })
    assert.equal(created.status, 200)
    assert.equal(created.body.ok, true)
    const r1 = created.body.release
    const duplicate = await httpJson(web, 'POST', '/api/releases/create', { workspaceId: WS, name: 'R1' })
    assert.equal(duplicate.status, 400)
    assert.equal(duplicate.body.error.code, 'RELEASE_NAME_TAKEN')
    const missingWorkspace = await httpJson(web, 'POST', '/api/releases/create', { workspaceId: 'nope', name: 'X' })
    assert.equal(missingWorkspace.status, 404)
    assert.equal(missingWorkspace.body.error.code, 'WORKSPACE_NOT_FOUND')
    assert.equal(auditCounts(sqlite).releaseEvents, 1)

    // successful move and its audit evidence
    const moved = await httpJson(web, 'POST', '/api/tasks/release-move', {
      workspaceId: WS, targetReleaseId: r1.id, items: [{ taskId: summary.id, expectedUpdatedAt: summary.updatedAt }]
    })
    assert.equal(moved.status, 200, JSON.stringify(moved.body))
    assert.deepEqual(moved.body.moved.map((m: any) => m.taskId).sort(), [summary.id, child.id].sort())
    const afterMove = auditCounts(sqlite)
    assert.equal(afterMove.moveEvents, 2)
    assert.equal(afterMove.releaseEvents, 2)
    const actor = sqlite.prepare("SELECT actor_agent FROM task_events WHERE event_type = 'task_release_moved' LIMIT 1").get() as { actor_agent: string }
    assert.equal(actor.actor_agent, 'human', 'HTTP writes are attributed to the human operator')

    // stale -> 409, cross-workspace -> 400, released -> 409, none of them writes audit rows
    const stale = await httpJson(web, 'POST', '/api/tasks/release-move', {
      workspaceId: WS, targetReleaseId: null, items: [{ taskId: summary.id, expectedUpdatedAt: summary.updatedAt }]
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error.code, 'RELEASE_MEMBERSHIP_CONFLICT')
    const cross = await httpJson(web, 'POST', '/api/tasks/release-move', {
      workspaceId: WS, targetReleaseId: r1.id, items: [{ taskId: foreign.id, expectedUpdatedAt: foreign.updatedAt }]
    })
    assert.equal(cross.status, 400)
    assert.equal(cross.body.error.code, 'RELEASE_CROSS_WORKSPACE')

    const activated = await httpJson(web, 'POST', '/api/releases/update', { releaseId: r1.id, expectedRevision: r1.revision, state: 'active' })
    assert.equal(activated.status, 200)
    const released = await httpJson(web, 'POST', '/api/releases/update', { releaseId: r1.id, expectedRevision: activated.body.release.revision, state: 'released' })
    assert.equal(released.status, 200)
    const counts = auditCounts(sqlite)
    const summaryNow = (await service.getTaskByIdAsync(summary.id))!
    const locked = await httpJson(web, 'POST', '/api/tasks/release-move', {
      workspaceId: WS, targetReleaseId: null, items: [{ taskId: summary.id, expectedUpdatedAt: summaryNow.updatedAt }]
    })
    assert.equal(locked.status, 409)
    assert.equal(locked.body.error.code, 'RELEASE_SCOPE_LOCKED')
    assert.deepEqual(auditCounts(sqlite), counts, 'rejected HTTP moves emit no audit events')

    const staleRevision = await httpJson(web, 'POST', '/api/releases/update', { releaseId: r1.id, expectedRevision: 1, name: 'renamed' })
    assert.equal(staleRevision.status, 409)
    assert.equal(staleRevision.body.error.code, 'RELEASE_REVISION_CONFLICT')
    const unknown = await httpJson(web, 'POST', '/api/releases/update', { releaseId: 'missing', expectedRevision: 1, name: 'x' })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error.code, 'RELEASE_NOT_FOUND')

    // reads
    const listing = await httpJson(web, 'GET', `/api/releases?workspaceId=${encodeURIComponent(WS)}`)
    assert.equal(listing.status, 200)
    assert.equal(listing.body.releases.length, 1)
    assert.equal(listing.body.releases[0].state, 'released')
    const missingParam = await httpJson(web, 'GET', '/api/releases')
    assert.equal(missingParam.status, 400)
    const graph = await httpJson(web, 'GET', `/api/tasks/graph?listId=${encodeURIComponent(LIST)}`)
    assert.equal(graph.status, 200)
    assert.equal(graph.body.graph.releases.length, 1)
    assert.equal(graph.body.graph.tasks.find((t: any) => t.id === child.id).releaseState, 'released')
  })
})
