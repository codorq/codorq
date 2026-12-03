import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * These documents are hard-wrapped markdown, so an asserted phrase routinely straddles a line break
 * or has `**` emphasis in the middle of it. Assert against normalized prose instead of writing ever
 * more forgiving regexes: this removes the failure mode at the source.
 */
function readProse(relative: string): string {
  return readFileSync(join(repoRoot, relative), 'utf-8')
    .replace(/[*`_]/g, '')
    .replace(/\s+/g, ' ')
}

/**
 * Finding 1154edc5: the cockpit request guard is not wired at the MCP HTTP boundary, and the docs
 * must not imply one shared guard. MCP's actual browser boundary is its session header, which this
 * pins so the claim in SECURITY.md cannot quietly stop being true.
 *
 * `mcp-session-id` is not a CORS-safelisted request header, so a cross-origin page cannot send it
 * without a preflight, and the missing CORS response headers fail that preflight. Everything after
 * `initialize` requires it.
 */
test('MCP tool calls are gated behind a header a cross-origin page cannot send', () => {
  const src = readFileSync(join(repoRoot, 'src/mcp/server.ts'), 'utf-8')

  assert.match(src, /firstHeader\(req\.headers\['mcp-session-id'\]\)/,
    'the POST path must read the session header')
  // The session branch is what reaches an established transport; without the header the request
  // can only be an initialize or a probe.
  assert.match(src, /if \(sessionId\)[\s\S]{0,400}transport\.handleRequest/,
    'an existing session is required to reach the transport')
  assert.match(src, /if \(!isInitializeRequest\(parsedBody\)\)/,
    'a session-less POST that is not an initialize must not fall through to tool execution')

  // The header name must stay non-safelisted. CORS safelists only these request headers.
  const CORS_SAFELISTED = ['accept', 'accept-language', 'content-language', 'content-type']
  assert.equal(CORS_SAFELISTED.includes('mcp-session-id'), false,
    'if the gate ever moved to a safelisted header the preflight boundary would vanish')
})

test('the documented boundary distinguishes the cockpit guard from the MCP one', () => {
  const security = readProse('SECURITY.md')

  // The claim must be scoped, not blanket: the guard is the cockpit's.
  assert.match(security, /Web cockpit API/, 'the guard is attributed to the cockpit API')
  assert.match(security, /MCP HTTP endpoint/, 'and MCP is described separately')
  assert.match(security, /not wired there/, 'stating plainly that the cockpit guard does not cover MCP')
  assert.match(security, /MCP validates Origin itself/i, 'and naming MCP\'s own Origin validation as its boundary')
  assert.match(security, /not a DNS-rebinding control/i, 'explaining why absent CORS is not the boundary')

  const changelog = readProse('CHANGELOG.md')
  assert.match(changelog, /Mutating Web cockpit API requests are now bounded/, 'the changelog entry is scoped to the cockpit')
  assert.doesNotMatch(changelog, /cockpit and MCP API requests/, 'and no longer claims one shared guard')
})

test('the localhost-only boundary is stated where an operator will look', () => {
  const documents = ['README.md', 'SECURITY.md', 'docs/user/GETTING_STARTED.md', 'docs/user/CONFIGURATION.md']
  for (const relative of documents) {
    const text = readProse(relative)
    assert.match(text, /localhost use only/i, `${relative} must state the supported boundary`)
    assert.match(text, /unsupported/i, `${relative} must name the unsupported deployments`)
  }

  // No document may present a reverse proxy as the way to deploy Codorq remotely.
  for (const relative of documents) {
    const text = readProse(relative)
    assert.doesNotMatch(text, /(?:use|prefer|with) an? authenticated (?:trusted )?(?:tunnel or )?(?:reverse )?proxy/i,
      `${relative} must not recommend a proxy as a supported remote deployment`)
  }

  // And SSH forwarding, where mentioned, is justified by staying loopback-local rather than by
  // being a remote mode.
  const security = readProse('SECURITY.md')
  assert.match(security, /SSH port forwarding[\s\S]{0,240}loopback-local/i)
  assert.match(security, /not authentication and not general CSRF protection/i,
    'the MCP session header must not be presented as authentication or CSRF protection')
})

async function withMcpRuntime(fn: (base: string) => Promise<void>) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    agentHeartbeatTtlMs: 300_000
  } as any)
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-cors-'))
  // Port 0 lets the kernel pick a free port inside the one listen() call, and runtime.port reports
  // what was bound. Reserving a port with a throwaway listener and closing it first left a window in
  // which a concurrent test file could take the same port (EADDRINUSE, task 980666ff).
  let runtime: Awaited<ReturnType<typeof startMcpHttpServer>>
  try {
    runtime = await startMcpHttpServer(
      service,
      { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
      { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
    )
  } catch (error) {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
    throw error
  }
  try {
    await fn(`http://${runtime.host}:${runtime.port}${runtime.path}`)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

// Complementary, not the boundary itself: the server answers no preflight permissively, so nothing
// silently grants a page cross-origin access. The actual boundary is the explicit Origin validation
// asserted below — a missing CORS layer is not a DNS-rebinding control (finding 1537ef76).
test('the running MCP server does not authorize a cross-origin preflight for the session header', async () => {
  await withMcpRuntime(async (base) => {
    const preflight = await fetch(base, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'mcp-session-id, content-type'
      }
    })

    assert.equal(preflight.headers.get('access-control-allow-origin'), null,
      'authorizing an origin here would let a page send session-bearing calls')
    assert.equal(preflight.headers.get('access-control-allow-headers'), null,
      'authorizing mcp-session-id here would remove the header gate entirely')
    assert.equal(preflight.headers.get('access-control-allow-credentials'), null)

    // A same-origin-looking preflight must not be treated as special either: the server simply has
    // no CORS layer, and that is the boundary being documented.
    const loopbackPreflight = await fetch(base, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://127.0.0.1:4173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'mcp-session-id'
      }
    })
    assert.equal(loopbackPreflight.headers.get('access-control-allow-origin'), null)
  })
})

test('an MCP POST carrying no session header cannot invoke a tool', async () => {
  await withMcpRuntime(async (base) => {
    const response = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workspace_list', arguments: {} } })
    })

    const text = await response.text()
    // Whatever the shape of the refusal, a session-less tools/call must not come back with a tool
    // result: reaching one would mean the header gate is not load-bearing.
    assert.doesNotMatch(text, /"workspaces"/, 'a session-less tools/call must not execute')
  })
})

// Finding 3b012d02: the precise new sections were added while the older blanket claims stayed put,
// so the same files both denied and described the cockpit guard. This pins the reconciliation
// across every document acceptance names, in both directions: no blanket denial of browser-origin
// protection, and no authentication claim either.
test('canonical guidance describes the browser boundary without contradicting itself', () => {
  // CONFIGURATION.md belongs in this set: it was omitted before and was the document that most
  // directly denied the checks it then went on to describe (finding fc46a4b4).
  const documents = ['SECURITY.md', 'README.md', 'docs/user/GETTING_STARTED.md', 'docs/user/CONFIGURATION.md', 'CHANGELOG.md']

  for (const relative of documents) {
    const text = readProse(relative)

    // The old wording denied browser-origin checks outright, which the implemented cockpit and MCP
    // Origin guards contradict. Denying a *permissive CORS layer* or authentication is accurate;
    // denying origin checks is not.
    assert.doesNotMatch(text, /(?:no|not|never)[^.]{0,40}browser-origin (?:access-control layer|checks?|protection)/i,
      `${relative} must not deny browser-origin checks that are implemented`)
    assert.doesNotMatch(text, /does not use CORS headers or browser-origin checks/i,
      `${relative} must not deny the origin checks it goes on to describe`)

    // And nothing may drift the other way into claiming authentication exists.
    assert.doesNotMatch(text, /provides? (?:built-in )?authentication\b(?! or)/i,
      `${relative} must not claim Codorq authenticates anyone`)
  }

  // The runtime strings an operator actually sees are part of the canonical guidance.
  const bindSafety = readProse('src/core/http-bind-safety.ts')
  assert.doesNotMatch(bindSafety, /browser-origin protection/i,
    'the emitted warning must not deny the origin guards that exist')
  assert.doesNotMatch(bindSafety, /behind an authenticated trusted tunnel or proxy/i,
    'the refusal must not recommend the unsupported proxy deployment (finding a7656b0b)')
  assert.match(bindSafety, /localhost use only/i, 'it must state the supported boundary instead')
  assert.match(bindSafety, /no authentication or authorization, and no permissive CORS layer/i)
  assert.match(bindSafety, /are not authentication/i)

  const security = readProse('SECURITY.md')
  assert.match(security, /no authentication and no authorization, and no permissive CORS layer/i)
  assert.match(security, /not authentication/i)
})

// AC6: the cockpit's request validation must not leak onto the MCP transport, where a
// protocol-valid session DELETE deliberately carries no JSON body. If the Content-Type rule ever
// reached MCP, this DELETE would start failing with 415 and MCP clients could not close sessions.
test('a protocol-valid MCP session DELETE is not broken by cockpit request validation', async () => {
  await withMcpRuntime(async (base) => {
    // No body, no Content-Type — exactly what the Streamable HTTP spec sends to end a session.
    const withoutSession = await fetch(base, { method: 'DELETE' })
    assert.notEqual(withoutSession.status, 415,
      'the cockpit Content-Type rule must not apply to the MCP transport')
    const body = await withoutSession.text()
    // It is answered by MCP's own session handling, which asks for a session id.
    assert.match(body, /missing_session_id|session/i)

    // And with a session id header it still reaches MCP's handling rather than a media-type refusal.
    const withSession = await fetch(base, {
      method: 'DELETE',
      headers: { 'mcp-session-id': 'not-a-live-session' }
    })
    assert.notEqual(withSession.status, 415)
  })
})

// Finding 1537ef76: an attacker-controlled hostname can resolve to loopback, so reasoning from
// absent CORS headers is not a DNS-rebinding control, and the Streamable HTTP transport requires
// the server to validate Origin itself. These assert the guard at every dispatch it must precede.
test('the MCP edge refuses a foreign Origin on every method, before any dispatch', async () => {
  await withMcpRuntime(async (base) => {
    const foreign = { Origin: 'https://evil.example' }

    // initialize: the pre-session path a rebinding attack would otherwise reach.
    const initialize = await fetch(base, {
      method: 'POST',
      headers: { ...foreign, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    })
    assert.equal(initialize.status, 403)
    assert.match((await initialize.json() as any).error, /not authentication/)

    // A tool call, and a session DELETE, must be refused at the same edge.
    const toolCall = await fetch(base, {
      method: 'POST',
      headers: { ...foreign, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_list', arguments: {} } })
    })
    assert.equal(toolCall.status, 403)

    const del = await fetch(base, { method: 'DELETE', headers: { ...foreign, 'mcp-session-id': 'whatever' } })
    assert.equal(del.status, 403)

    const get = await fetch(base, { method: 'GET', headers: foreign })
    assert.equal(get.status, 403, 'the idle GET capability probe is not an exemption')
  })
})

test('the MCP edge leaves non-browser clients and loopback pages alone', async () => {
  await withMcpRuntime(async (base) => {
    // No Origin at all: an ordinary MCP client over the network stack, not a browser.
    const noOrigin = await fetch(base, { method: 'GET' })
    assert.notEqual(noOrigin.status, 403, 'a client that sends no Origin must not be refused')

    for (const origin of ['http://127.0.0.1:4173', 'http://localhost:8787', 'http://[::1]:8787']) {
      const response = await fetch(base, { method: 'GET', headers: { Origin: origin } })
      assert.notEqual(response.status, 403, `${origin} is loopback and must be allowed`)
    }
  })
})

test('the MCP origin guard does not impose the cockpit content-type rule', () => {
  // Reusing the cockpit classifier here would 415 a protocol-valid header-only DELETE or GET.
  const source = readFileSync(join(repoRoot, 'src/mcp/server.ts'), 'utf-8')
  assert.match(source, /classifyMcpOriginSafety/, 'MCP uses its own origin-only guard')
  assert.doesNotMatch(source, /classifyHttpRequestSafety/, 'and never the cockpit request classifier')
})
