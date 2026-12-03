import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { loadConfig } from '../src/config.js'
import { MemoryService } from '../src/core/service.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createConfiguredMcpServer, startMcpHttpServer } from '../src/mcp/server.js'
import { taskTransitionTool } from '../src/mcp/task-transition.js'
import {
  ToolProfileError,
  buildToolCatalogue,
  parseToolProfileQuery,
  selectProfileTools,
  type ToolDescriptor
} from '../src/mcp/tool-profiles.js'
import { createTestMemoryDb } from './support/memory-db.js'

// loadConfig() inside the server resolves its data and log directories from the environment and
// falls back to the real ~/.codorq, and MemoryService mirrors task and agent files under its own
// dataDir. Both are pinned to the owned fixture directory, so nothing here depends on the caller
// having overridden HOME.
const FIXTURE_ENV_KEYS = ['CODORQ_DIR', 'CODORQ_LOGGING_ENABLED', 'CODORQ_EVENTS_ENABLED', 'CODORQ_WATCH_ENABLED'] as const

async function withRuntime(fn: (base: string, service: MemoryService) => Promise<void>) {
  const envBackup = Object.fromEntries(FIXTURE_ENV_KEYS.map((key) => [key, process.env[key]]))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let dataDir: string | undefined
  let runtime: Awaited<ReturnType<typeof startMcpHttpServer>> | undefined
  try {
    dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-profile-'))
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_LOGGING_ENABLED = 'false'
    process.env.CODORQ_EVENTS_ENABLED = 'false'
    process.env.CODORQ_WATCH_ENABLED = 'false'
    const resolved = loadConfig()
    assert.equal(resolved.dataDir, dataDir, 'server config must resolve inside the owned fixture directory')
    assert.equal(resolved.logging.enabled, false, 'runtime logging must not write during the fixture')

    db = await createTestMemoryDb()
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      dataDir,
      semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
      agentHeartbeatTtlMs: 300_000
    })
    runtime = await startMcpHttpServer(
      service,
      { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
      { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
    )
    await fn(`http://${runtime.host}:${runtime.port}${runtime.path}`, service)
  } finally {
    try {
      await runtime?.close()
    } finally {
      try {
        await db?.close()
      } finally {
        try {
          if (dataDir) rmSync(dataDir, { recursive: true, force: true })
        } finally {
          for (const [key, value] of Object.entries(envBackup)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
        }
      }
    }
  }
}

interface McpReply {
  status: number
  json: any
  sessionId: string | null
}

async function post(url: string, sessionId: string | null, id: number, method: string, params: unknown = {}): Promise<McpReply> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  const dataLine = text.startsWith('event: message') ? text.split('\n').find((line) => line.startsWith('data: ')) : undefined
  const json = dataLine ? JSON.parse(dataLine.replace('data: ', '')) : JSON.parse(text)
  return { status: res.status, json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

const INITIALIZE = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } }

async function open(url: string): Promise<string> {
  const reply = await post(url, null, 1, 'initialize', INITIALIZE)
  assert.equal(reply.status, 200)
  assert.ok(reply.sessionId, 'initialize must create a session')
  return reply.sessionId as string
}

async function listTools(url: string, sessionId: string): Promise<ToolDescriptor[]> {
  const reply = await post(url, sessionId, 2, 'tools/list')
  return reply.json.result.tools as ToolDescriptor[]
}

async function listNames(url: string, sessionId: string): Promise<string[]> {
  return (await listTools(url, sessionId)).map((tool) => tool.name)
}

function callText(reply: McpReply): string {
  return String(reply.json.result.content[0].text)
}

// Independent expectation of the legacy manifest: the names, in source order, that the
// listTools region of server.ts declares. The test only reads the file.
function sourceManifestNames(): string[] {
  const source = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8')
  const start = source.indexOf('const listTools = () => {')
  const end = source.indexOf('return response', start)
  assert.ok(start > 0 && end > start, 'listTools region not found')
  return [...source.slice(start, end).matchAll(/^ {6}name: '([a-z_]+)'/gm)].map((match) => match[1])
}

test('profile query: omitted is undefined, one known value parses, repeated/empty/unknown fail', () => {
  assert.equal(parseToolProfileQuery(new URLSearchParams('')), undefined)
  assert.equal(parseToolProfileQuery(new URLSearchParams('profile=worker')), 'worker')
  for (const query of ['profile=worker&profile=worker', 'profile=', 'profile=nope', 'profile=Worker']) {
    assert.throws(
      () => parseToolProfileQuery(new URLSearchParams(query)),
      (error: unknown) => error instanceof ToolProfileError && error.code === 'unknown_tool_profile',
      query
    )
  }
})

test('legacy-full: implicit and explicit lists are the full source manifest with whole descriptors', async () => {
  await withRuntime(async (base) => {
    const implicit = await listTools(base, await open(base))
    const explicitUrl = `${base}?profile=legacy-full`
    const explicit = await listTools(explicitUrl, await open(explicitUrl))

    assert.deepEqual(implicit.map((tool) => tool.name), sourceManifestNames(), 'names and order equal the source manifest')
    assert.deepEqual(explicit, implicit, 'whole descriptors, not only names, are identical')
    for (const tool of implicit) {
      assert.equal(typeof tool.description, 'string', tool.name)
      assert.equal((tool.inputSchema as { type?: unknown }).type, 'object', tool.name)
    }
  })
})

test('opt-in profiles list task_transition exactly once and capabilities matches every descriptor', async () => {
  await withRuntime(async (base) => {
    const legacy = await listTools(base, await open(base))
    const explicitLegacy = await listTools(`${base}?profile=legacy-full`, await open(`${base}?profile=legacy-full`))
    assert.deepEqual(legacy.find(tool => tool.name === 'context_directive_protocol')?.inputSchema, {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' }, operation: { type: 'string', enum: ['offer', 'ack', 'read'] },
        challenge: { type: 'string' }, contractDigest: { type: 'string' },
        selector: { type: 'string' }, action: { type: 'string', enum: ['compact', 'clear'] }
      },
      required: ['workspaceId', 'operation'], additionalProperties: false
    })
    assert.deepEqual(legacy.find(tool => tool.name === 'task_release_held_qa_claim')?.inputSchema, {
      type: 'object',
      properties: { taskId: { type: 'string' }, workspaceId: { type: 'string' }, expectedVersion: { type: 'string' }, reason: { type: 'string' } },
      required: ['taskId', 'workspaceId', 'expectedVersion', 'reason']
    })
    assert.deepEqual(legacy.map(tool => tool.name), sourceManifestNames(), 'default legacy names and order remain the source manifest')
    assert.deepEqual(explicitLegacy, legacy, 'explicit legacy-full preserves every descriptor and its order')
    assert.ok(!legacy.some((tool) => tool.name === 'task_transition'), 'legacy-full omits the opt-in adapter')
    for (const tool of legacy) {
      assert.equal(typeof tool.description, 'string', tool.name)
      assert.equal((tool.inputSchema as { type?: unknown }).type, 'object', tool.name)
    }

    for (const profile of ['core', 'identity', 'worker', 'reviewer', 'qa', 'lead', 'memory', 'task-authoring', 'release'] as const) {
      const url = `${base}?profile=${profile}`
      const session = await open(url)
      const profiled = await listTools(url, session)
      const discovery = profiled.at(-1) as ToolDescriptor
      assert.equal(discovery.name, 'codorq_capabilities', `${profile} appends the discovery tool last`)
      const transitions = profiled.filter(tool => tool.name === 'task_transition')
      assert.equal(transitions.length, 1, `${profile} lists task_transition exactly once`)
      assert.deepEqual(transitions[0], taskTransitionTool, `${profile} lists the accepted descriptor unchanged`)
      if (profile === 'core') assert.equal(profiled.length, 26, 'core exposes all 26 contracted descriptors')

      const catalogue = buildToolCatalogue([...legacy, taskTransitionTool, discovery])
      assert.deepEqual(profiled, selectProfileTools(catalogue, profile), `${profile} descriptors equal the selected legacy descriptors plus discovery`)
      assert.ok(profiled.length < legacy.length, `${profile} must hide tools from discovery`)

      const capabilityTools: { name: string; inputSchema: unknown }[] = []
      const seenCursors = new Set<string>()
      let cursor: string | undefined
      let pageCount = 0
      for (let pageIndex = 0; pageIndex < 2; pageIndex += 1) {
        const capabilitiesReply = await post(url, session, 3, 'tools/call', {
          name: 'codorq_capabilities',
          arguments: { limit: 50, includeSchemas: true, ...(cursor ? { cursor } : {}) }
        })
        const page = JSON.parse(callText(capabilitiesReply)) as {
          tools: { name: string; inputSchema: unknown }[]
          nextCursor?: string
        }
        pageCount += 1
        assert.ok(page.tools.length <= 50, `${profile} capability page stays within the API page limit`)
        capabilityTools.push(...page.tools)
        cursor = page.nextCursor
        if (cursor === undefined) break
        assert.ok(!seenCursors.has(cursor), `${profile} capability cursor does not repeat`)
        seenCursors.add(cursor)
        assert.equal(pageIndex, 0, `${profile} discovery stays within the two-page fixture bound`)
      }
      assert.ok(pageCount >= 1 && pageCount <= 2, `${profile} capability page count stays bounded`)
      assert.equal(cursor, undefined, `${profile} capability pagination terminates within two pages`)
      const capabilityNames = capabilityTools.map(tool => tool.name)
      assert.equal(new Set(capabilityNames).size, capabilityNames.length, `${profile} capability pages contain no duplicate tools`)
      assert.deepEqual(capabilityNames, profiled.map(tool => tool.name), `${profile} discovery matches its tools/list response`)
      for (const tool of capabilityTools) {
        assert.deepEqual(tool.inputSchema, profiled.find(entry => entry.name === tool.name)?.inputSchema, `${profile} discovery schema matches ${tool.name}`)
      }
    }
  })
})

test('invalid, duplicated or empty profile query is rejected 400 before any session exists', async () => {
  await withRuntime(async (base) => {
    for (const query of ['profile=nope', 'profile=worker&profile=worker', 'profile=']) {
      const reply = await post(`${base}?${query}`, null, 1, 'initialize', INITIALIZE)
      assert.equal(reply.status, 400, query)
      assert.equal(reply.json.error.data.code, 'unknown_tool_profile', query)
      assert.equal(reply.sessionId, null, `${query} must not create a session`)
    }
  })
})

test('known session pins its profile: omitted query inherits, a different explicit profile is rejected', async () => {
  await withRuntime(async (base) => {
    const url = `${base}?profile=worker`
    const sessionId = await open(url)
    const pinned = await listNames(url, sessionId)
    assert.deepEqual(await listNames(base, sessionId), pinned, 'omitted query inherits the pin')
    const mismatch = await post(`${base}?profile=reviewer`, sessionId, 3, 'tools/list')
    assert.equal(mismatch.status, 400)
    assert.equal(mismatch.json.error.data.code, 'tool_profile_mismatch')
    assert.deepEqual(await listNames(url, sessionId), pinned, 'the pin survives a rejected switch')
  })
})

test('missing server-side session restores with the request profile, or legacy-full when omitted', async () => {
  await withRuntime(async (base) => {
    const legacy = await listNames(base, await open(base))
    const workerUrl = `${base}?profile=worker`
    const workerNames = await listNames(workerUrl, await open(workerUrl))

    assert.deepEqual(await listNames(workerUrl, randomUUID()), workerNames)
    assert.deepEqual(await listNames(base, randomUUID()), legacy)
  })
})

test('discovery is not authorization: hidden tools dispatch to the same handler and refusal in worker and legacy sessions', async () => {
  await withRuntime(async (base, service) => {
    const workerUrl = `${base}?profile=worker`
    const workerSession = await open(workerUrl)
    const legacySession = await open(base)
    const hidden = await listNames(workerUrl, workerSession)
    assert.ok(!hidden.includes('workspace_brief_get'), 'workspace_brief_get is homed in lead')
    assert.ok(!hidden.includes('agent_unregister'), 'agent_unregister is homed in lead')

    // Public hidden tool: no caller guard, so the known handler result is the proof it dispatched.
    const workspaceId = 'ws-profile-wiring'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: [`/tmp/${workspaceId}`] })
    const brief = { name: 'workspace_brief_get', arguments: { workspaceId } }
    const missing = { name: 'workspace_brief_get', arguments: { workspaceId: 'no-such-workspace' } }
    for (const [label, args] of [['existing', brief], ['missing', missing]] as const) {
      const viaLegacy = JSON.parse(callText(await post(base, legacySession, 3, 'tools/call', args)))
      const viaWorker = JSON.parse(callText(await post(workerUrl, workerSession, 3, 'tools/call', args)))
      assert.deepEqual(viaWorker, viaLegacy, `${label} workspace result is identical`)
      assert.equal(viaWorker.ok, label === 'existing', `${label} workspace gives the handler's own result, not Unknown tool`)
    }

    // Registered hidden guarded tool: an unbound transport must be refused by the handler's own
    // caller check, with the exact existing code, identically in both sessions.
    const registered = await post(base, legacySession, 4, 'tools/call', {
      name: 'agent_register',
      arguments: { family: 'claude', workspaceId, roles: ['dev'], sessionId: 'sess-profile-wiring-target', metadata: { nonTerminal: true } }
    })
    const payload = JSON.parse(callText(registered))
    const targetId = payload.kind === 'file-ref'
      ? payload.summary.agentId
      : (payload.data?.agentId || payload.agentId || payload.data?.agent?.id || payload.agent?.id || payload.id)
    assert.ok(targetId, 'agent_register returned a target agent id')

    const unbound = { name: 'agent_unregister', arguments: { agentId: targetId, reason: 'operator' } }
    const unboundWorker = callText(await post(workerUrl, await open(workerUrl), 5, 'tools/call', unbound))
    const unboundLegacy = callText(await post(base, await open(base), 5, 'tools/call', unbound))
    assert.match(unboundLegacy, /agent_unregister refused \(unbound_caller\)/)
    assert.equal(unboundWorker, unboundLegacy)
    assert.notEqual((await service.getAgentInstanceByIdAsync(targetId))?.status, 'expired', 'the refused call changed nothing')
  })
})

const CAPABILITIES_SCHEMA = {
  type: 'object',
  properties: {
    cursor: { type: 'string', minLength: 1 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
    includeSchemas: { type: 'boolean' }
  },
  additionalProperties: false
}

test('profiled sessions list and answer codorq_capabilities; legacy-full neither lists nor serves it', async () => {
  await withRuntime(async (base) => {
    const url = `${base}?profile=reviewer`
    const session = await open(url)
    const listed = await listTools(url, session)
    const discovery = listed.find((tool) => tool.name === 'codorq_capabilities')
    assert.ok(discovery, 'reviewer lists codorq_capabilities')
    assert.deepEqual(discovery.inputSchema, CAPABILITIES_SCHEMA)

    const reply = await post(url, session, 3, 'tools/call', { name: 'codorq_capabilities', arguments: { limit: 50, includeSchemas: true } })
    assert.notEqual(reply.json.result.isError, true)
    const page = JSON.parse(callText(reply))
    assert.equal(page.nextCursor, undefined, 'the reviewer profile fits one page of 50')
    assert.deepEqual(page.tools.map((tool: { name: string }) => tool.name), listed.map((tool) => tool.name), 'discovery matches tools/list, itself included')
    for (const tool of page.tools as { name: string; inputSchema: unknown }[]) {
      assert.deepEqual(tool.inputSchema, listed.find((entry) => entry.name === tool.name)?.inputSchema, tool.name)
    }

    const legacySession = await open(base)
    assert.ok(!(await listNames(base, legacySession)).includes('codorq_capabilities'))
    const legacyCall = await post(base, legacySession, 4, 'tools/call', { name: 'codorq_capabilities', arguments: {} })
    assert.match(callText(legacyCall), /Unknown tool: codorq_capabilities/)
  })
})

test('capabilities input and cursor errors are typed, and a cursor from another profile session is refused', async () => {
  await withRuntime(async (base) => {
    const leadUrl = `${base}?profile=lead`
    const leadSession = await open(leadUrl)
    const first = JSON.parse(callText(await post(leadUrl, leadSession, 3, 'tools/call', { name: 'codorq_capabilities', arguments: { limit: 5 } })))
    assert.ok(first.nextCursor, 'the lead profile has more than one page of 5')

    const reviewerUrl = `${base}?profile=reviewer`
    const reviewerSession = await open(reviewerUrl)
    const refusals = [
      [{ cursor: first.nextCursor }, 'invalid_cursor'],
      [{ profile: 'lead' }, 'invalid_capabilities_input'],
      [{ limit: 51 }, 'invalid_capabilities_input']
    ] as const
    for (const [args, code] of refusals) {
      const reply = await post(reviewerUrl, reviewerSession, 4, 'tools/call', { name: 'codorq_capabilities', arguments: args })
      assert.equal(reply.json.result.isError, true, code)
      assert.equal(JSON.parse(callText(reply)).error.code, code)
    }
    const next = JSON.parse(callText(await post(leadUrl, leadSession, 5, 'tools/call', { name: 'codorq_capabilities', arguments: { limit: 5, cursor: first.nextCursor } })))
    assert.equal(next.tools.length, 5, 'the cursor still pages its own profile')
  })
})

test('a capabilities call reads no service, session or actor state', async () => {
  const envBackup = Object.fromEntries(FIXTURE_ENV_KEYS.map((key) => [key, process.env[key]]))
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-capabilities-'))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let client: Client | undefined
  try {
    process.env.CODORQ_DIR = dataDir
    process.env.CODORQ_LOGGING_ENABLED = 'false'
    process.env.CODORQ_EVENTS_ENABLED = 'false'
    process.env.CODORQ_WATCH_ENABLED = 'false'
    db = await createTestMemoryDb()
    const real = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      dataDir,
      semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
      agentHeartbeatTtlMs: 300_000
    })
    let armed = false
    const touched: string[] = []
    const service = new Proxy(real, {
      get(target, key, receiver) {
        if (armed) touched.push(`service.${String(key)}`)
        return Reflect.get(target, key, receiver)
      }
    })
    const server = createConfiguredMcpServer(
      service,
      { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
      'work',
      () => {
        if (armed) touched.push('getSessionId')
        return 'sess-capabilities'
      },
      () => {
        if (armed) touched.push('getActiveSessionIds')
        return new Set(['sess-capabilities'])
      },
      { toolProfile: 'qa' }
    )
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} })
    await client.connect(clientTransport)

    armed = true
    const result = await client.callTool({ name: 'codorq_capabilities', arguments: { limit: 50 } })
    armed = false
    assert.deepEqual(touched, [], 'the call reached no service method, session id or session set')
    const page = JSON.parse(String((result.content as { text: string }[])[0].text))
    assert.ok(page.tools.some((tool: { name: string }) => tool.name === 'codorq_capabilities'))
  } finally {
    try {
      await client?.close()
    } finally {
      try {
        await db?.close()
      } finally {
        try {
          rmSync(dataDir, { recursive: true, force: true })
        } finally {
          for (const [key, value] of Object.entries(envBackup)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
        }
      }
    }
  }
})

test('stdio mcp command parses --profile before opening the app context and reads no environment variable', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const start = source.indexOf(".command('mcp')")
  const end = source.indexOf(".command('mcp-http')", start)
  assert.ok(start > 0 && end > start, 'mcp command region not found')
  const region = source.slice(start, end)
  assert.match(region, /\.option\('--profile <id>'/)
  assert.ok(region.indexOf('parseToolProfileId') > 0 && region.indexOf('parseToolProfileId') < region.indexOf('openAppContext'))
  assert.doesNotMatch(region, /process\.env/)
})
