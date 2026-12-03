import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server as HttpServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { StorageAdapter } from '../src/db/adapter.js'
import { INSTALLATION, fakeDatabase, installation } from './support/legacy-coexistence-fixture.js'
import { currentLegacyIdentityPolicy, withLegacyIdentityWrite } from '../src/core/credentials/legacy-context.js'
import { createLegacyGuardedHttpTransport, type LegacyNodeHttpTransport } from '../src/mcp/legacy-http-transport.js'
import { classifyLegacyRequest, legacyRequestResolver } from '../src/mcp/legacy-coexistence.js'

// The guarded legacy transport under explicit coexistence (accepted fit 982bd68a + C1-C5):
// per-request classification and fence, sticky binding, and the request policy context
// spanning SDK dispatch. Fake SQL behind a fake pool, private temp marker and host fence,
// and one ephemeral 127.0.0.1 test listener. No PostgreSQL, credential or shared state.

interface Harness { url: string; calls: string[]; policies: unknown[]; later: Promise<unknown>[]; runtime: string[]; close(): Promise<void> }

async function harness(dataDir: string, adapter: StorageAdapter): Promise<Harness> {
  const calls: string[] = []
  const policies: unknown[] = []
  const later: Promise<unknown>[] = []
  const mcp = new Server({ name: 'guarded-test', version: '1' }, { capabilities: { tools: {} } })
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
  mcp.setRequestHandler(CallToolRequestSchema, async request => {
    calls.push(request.params.name)
    policies.push(currentLegacyIdentityPolicy())
    if (request.params.name === 'detached_write') {
      later.push((async () => {
        await new Promise(resolve => setTimeout(resolve, 50))
        return withLegacyIdentityWrite(adapter, async () => ['legacy-a'], async () => 'written')
      })())
    }
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const everBound = new Set<string>()
  // The server's in-memory transport -> runtime session map, set by a successful bind call.
  const runtime: string[] = []
  let transport: LegacyNodeHttpTransport | undefined
  let port = 0
  const http: HttpServer = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const parsedBody = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    try { await transport!.handleRequest(req, res, parsedBody) } catch { /* refused: the transport destroyed the response */ }
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  port = (http.address() as { port: number }).port
  transport = await createLegacyGuardedHttpTransport({
    server: mcp,
    adapter,
    dataDir,
    endpoint: () => new URL(`http://127.0.0.1:${port}/mcp`),
    sessionIdGenerator: () => 'transport-1',
    oninitialized: () => undefined,
    requestActors: (httpMethod, body) => legacyRequestResolver({
      transportId: transport?.sessionId, runtimeSessionIds: () => runtime, everBound,
      request: classifyLegacyRequest({ httpMethod, body, bound: everBound.size > 0 || runtime.length > 0 })
    }),
    outputActors: tx => legacyRequestResolver({
      transportId: transport?.sessionId, runtimeSessionIds: () => runtime, everBound,
      request: { argumentActors: [], proofTokens: [], allowEmpty: everBound.size === 0 && runtime.length === 0 }
    })(tx)
  })
  return {
    url: `http://127.0.0.1:${port}/mcp`, calls, policies, later, runtime,
    close: async () => { await transport!.close(); await new Promise(resolve => http.close(resolve)) }
  }
}

const headers = (session = true) => ({
  'content-type': 'application/json', accept: 'application/json, text/event-stream',
  ...(session ? { 'mcp-session-id': 'transport-1', 'mcp-protocol-version': '2025-03-26' } : {})
})
const send = (h: Harness, body: unknown, session = true) => fetch(h.url, { method: 'POST', headers: headers(session), body: JSON.stringify(body) })
const initialize = (h: Harness) => send(h, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, false)
const toolCall = (h: Harness, name: string, args: Record<string, unknown> = {}, id = 2) => send(h, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
// A bind tool's handler records the binding in memory and on the session row.
const bindTransport = (h: Harness, db: ReturnType<typeof fakeDatabase>, agentId = 'legacy-a') => { h.runtime.push('runtime-1'); db.state.binding = [agentId] }
const refused = async (response: Promise<Response>) => {
  const outcome = await response.then(r => r.text().then(() => r.status), () => 'destroyed')
  assert.equal(outcome, 'destroyed', 'the transport refuses by destroying the response')
}

test('unbound initialize is served under the fence with no actor; the handler sees the policy context', async () => {
  const { dataDir } = installation()
  const db = fakeDatabase()
  const h = await harness(dataDir, db.adapter)
  try {
    const init = await initialize(h)
    assert.equal(init.status, 200)
    await init.text()
    assert.ok(db.state.fences >= 2, 'the pre-check and every output enqueue each ran the fence')
    assert.ok(db.state.actorsChecked.every(actors => actors.length === 0))
    const ok = await toolCall(h, 'workspace_resolve_by_path', { projectPath: '/w' })
    assert.equal(ok.status, 200)
    await ok.text()
    assert.deepEqual(h.calls, ['workspace_resolve_by_path'])
    assert.equal((h.policies[0] as { installationId?: string })?.installationId, INSTALLATION, 'P5: SDK dispatch runs inside the request policy context')
  } finally { await h.close() }
})

test('C2: an unbound write tool is refused before dispatch', async () => {
  const { dataDir } = installation()
  const db = fakeDatabase()
  const h = await harness(dataDir, db.adapter)
  try {
    await (await initialize(h)).text()
    await refused(toolCall(h, 'task_update', { taskId: 't', actorAgentId: 'legacy-a' }))
    assert.deepEqual(h.calls, [])
  } finally { await h.close() }
})

test('C3: a bound legacy actor attributing an effect to a core-credential actor is refused before dispatch', async () => {
  const { dataDir } = installation()
  const db = fakeDatabase()
  db.state.modes.set('core-b', 'core-credential')
  const h = await harness(dataDir, db.adapter)
  try {
    await (await initialize(h)).text()
    bindTransport(h, db)
    const own = await toolCall(h, 'task_update', { taskId: 't', actorAgentId: 'legacy-a' })
    assert.equal(own.status, 200)
    await own.text()
    await refused(toolCall(h, 'task_update', { taskId: 't', actorAgentId: 'core-b' }, 3))
    assert.deepEqual(h.calls, ['task_update'])
  } finally { await h.close() }
})

test('P3: after cutover clears the binding row, the remembered actor still fences the transport', async () => {
  const { dataDir } = installation()
  const db = fakeDatabase()
  const h = await harness(dataDir, db.adapter)
  try {
    await (await initialize(h)).text()
    bindTransport(h, db)
    await (await toolCall(h, 'task_get', { taskId: 't' })).text()
    // Operator cutover: legacy-a becomes a core-credential actor and its transport row is cleared.
    db.state.modes.set('legacy-a', 'core-credential')
    db.state.binding = []
    h.runtime.length = 0
    await refused(toolCall(h, 'workspace_resolve_by_path', { projectPath: '/w' }, 3))
    assert.deepEqual(h.calls, ['task_get'])
  } finally { await h.close() }
})

test('a handler write that outlives its request context fails closed', async () => {
  const { dataDir } = installation()
  const db = fakeDatabase()
  const h = await harness(dataDir, db.adapter)
  try {
    await (await initialize(h)).text()
    bindTransport(h, db)
    const response = await toolCall(h, 'detached_write')
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(h.later.length, 1)
    await assert.rejects(h.later[0], /core_credential_required/)
  } finally { await h.close() }
})

test('a host fence generation change refuses the next request', async () => {
  const { dataDir, writeFence } = installation()
  const db = fakeDatabase()
  const h = await harness(dataDir, db.adapter)
  try {
    await (await initialize(h)).text()
    writeFence(2)
    await refused(toolCall(h, 'workspace_resolve_by_path', { projectPath: '/w' }))
    assert.deepEqual(h.calls, [])
  } finally { await h.close() }
})
