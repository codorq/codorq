import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, chmodSync, mkdirSync, symlinkSync, statSync, unlinkSync, rmdirSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CoreCredentialAuthority } from '../src/core/credentials/authority.js'
import { credentialDigest } from '../src/core/credentials/authority.js'
import { PrivateCredentialIssuer, readPrivateIssuerDescriptor, authenticatePrivateIssuerRequest } from '../src/core/credentials/private-issuer.js'
import { registerPrivateIssuerCommand } from '../src/core/credentials/issuer-command.js'
import { Command } from 'commander'
import { CORE_TOOL_POLICY } from '../src/core/credentials/tool-policy.js'
import { CoreTransportBoundary, readCoreBearer, assertCoreHttpAuthority } from '../src/core/credentials/transport-boundary.js'
import { CoreHostAdapter } from '../src/core/credentials/host-adapter.js'
import { writePrivateCredential, readPrivateCredential } from '../src/core/credentials/private-files.js'
import { assertCoreCredentialActivationReady, assertCoreCredentialReader, CORE_CREDENTIAL_ACTIVATION_READY } from '../src/core/credentials/activation.js'
import { CREDENTIAL_TTL_MS, ENROLLMENT_TTL_MS, type CoreActor, type CoreCredential, type CredentialStore, type CredentialTransaction, type CurrentActorPolicy, type Enrollment } from '../src/core/credentials/types.js'
import { PostgresCredentialStore } from '../src/core/credentials/postgres-store.js'
import { currentCorePrincipal, deferCoreCommitObserver } from '../src/core/credentials/execution-context.js'
import { createCoreMcpRequestGuard } from '../src/mcp/core-dispatch.js'
import { CoreHttpHost } from '../src/core/credentials/http-host.js'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { coreSdkSessionFactory, startCoreMcpHttpRuntime } from '../src/mcp/core-http-runtime.js'
import { coreBriefDependencies } from '../src/core/credentials/briefs.js'
import { assertOutsidePostgresTransaction } from '../src/db/postgres-transaction-context.js'
import { CORE_MAX_RESULT_BYTES } from '../src/core/credentials/response-bound.js'

// Deliberately not the product's SQLite adapter. Deterministic injected transaction
// semantics test the contract without pretending to prove PostgreSQL locking behavior.
class TestStore implements CredentialStore {
  state = { installationGeneration: 1, actors: {} as Record<string, CoreActor>, credentials: {} as Record<string, CoreCredential>, enrollments: {} as Record<string, Enrollment>, audit: [] as unknown[] }
  private tail: Promise<unknown> = Promise.resolve()
  failCommit = false
  hostGeneration = 1
  beforeActorRead: () => Promise<void> = async () => undefined
  transaction<T>(operation: (tx: CredentialTransaction) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const state = structuredClone(this.state)
      const result = await operation({
        get installationGeneration() { return state.installationGeneration },
        assertExternalFenceCurrent: () => { if (this.hostGeneration !== state.installationGeneration) throw new Error('core_auth_reader_refused') },
        advanceInstallationGeneration: async next => { if (next !== state.installationGeneration + 1) throw new Error('invalid synthetic installation generation'); state.installationGeneration = next },
        getActor: async id => { await this.beforeActorRead(); return state.actors[id] ?? null },
        putActor: async actor => { state.actors[actor.agentId] = structuredClone(actor) },
        getCredential: async hash => Object.values(state.credentials).find(x => x.tokenHash === hash) ?? null,
        getCredentialById: async id => state.credentials[id] ?? null,
        putCredential: async credential => { state.credentials[credential.id] = structuredClone(credential) },
        getEnrollment: async hash => state.enrollments[hash] ?? null,
        putEnrollment: async enrollment => { state.enrollments[enrollment.tokenHash] = structuredClone(enrollment) },
        audit: async event => { state.audit.push(structuredClone(event)) }
      })
      if (this.failCommit) throw new Error('synthetic COMMIT failure')
      this.state = state
      return result
    })
    this.tail = run.catch(() => undefined)
    return run
  }
}

const actor: CoreActor = { installationId: 'test-installation', workspaceId: 'workspace-a', namespace: 'work', agentId: 'actor-a', runtimeSessionId: 'logical-session-a', family: 'codex', generation: 1, mode: 'core-credential' }
function fixture() {
  const store = new TestStore()
  let now = 1_000_000
  let policy: CurrentActorPolicy = { ...actor, roles: ['dev', 'reviewer', 'qa'], active: true, familyEnabled: true, workspaceAvailable: true }
  const authority = new CoreCredentialAuthority(store, actor.installationId, () => now)
  const readPolicy = async () => policy
  const executed: string[] = []
  const executorArgs: Record<string, unknown>[] = []
  const boundary = new CoreTransportBoundary(authority, { policy: readPolicy, resolveTarget: async (_tx, _kind, id) => id.startsWith('foreign') ? { workspaceId: 'workspace-b', namespace: 'work' } : { workspaceId: actor.workspaceId, namespace: actor.namespace }, execute: async (_tx, _principal, name, args) => { executed.push(name); executorArgs.push(args); return { ok: true } } })
  const enroll = async (generation = 1) => authority.prepareEnrollment({ actor: { ...actor, generation }, scopes: ['work:read', 'task:write', 'self:write', 'review:write', 'qa:write', 'channel:read', 'channel:write', 'continuation:write'], roleCeiling: ['dev', 'reviewer', 'qa'], issuer: 'private-test-operator' })
  const issue = async () => {
    const credential = await authority.consumeEnrollment((await enroll()).secret)
    await authority.activateCredential(credential.credentialId, async () => undefined)
    return credential
  }
  return { store, authority, boundary, enroll, issue, executed, executorArgs, readPolicy, advance: (ms: number) => { now += ms }, setPolicy: (input: Partial<CurrentActorPolicy>) => { policy = { ...policy, ...input } } }
}

class CapturedHttpResponse extends EventEmitter {
  statusCode = 200
  headersSent = false
  destroyed = false
  ended = false
  headers = new Map<string, string>()
  chunks: Buffer[] = []
  onWrite?: () => boolean
  onFlush?: () => void
  setHeader(name: string, value: unknown) { this.headers.set(name.toLowerCase(), String(value)) }
  flushHeaders() { this.headersSent = true; this.onFlush?.() }
  write(chunk: unknown) { this.headersSent = true; this.chunks.push(Buffer.from(chunk as any)); return this.onWrite?.() ?? true }
  end(chunk?: unknown) { if (chunk) this.chunks.push(Buffer.from(String(chunk))); this.headersSent = true; this.ended = true }
  destroy() { this.destroyed = true; this.emit('close') }
  get text() { return Buffer.concat(this.chunks).toString('utf8') }
}

function coreHttpRequest(secret: string, method = 'POST', lease?: { transportId: string; bindingGeneration: number }, initialize = !lease, payload?: unknown) {
  const headers = { host: '127.0.0.1:9876', authorization: `Bearer ${secret}`, 'x-codorq-binding-generation': String(lease?.bindingGeneration ?? 0), ...(lease && !initialize ? { 'mcp-session-id': lease.transportId } : {}), ...(lease && initialize ? { 'x-codorq-previous-session-id': lease.transportId } : {}), accept: 'application/json, text/event-stream', 'content-type': 'application/json' }
  const request = Readable.from(method === 'POST' ? [Buffer.from(JSON.stringify(payload ?? { jsonrpc: '2.0', id: 1, method: initialize ? 'initialize' : 'tools/list', params: {} }))] : []) as any
  Object.assign(request, { method, url: '/core/mcp', headers, rawHeaders: Object.entries(headers).flatMap(([key, value]) => [key, value]) })
  return request
}

test('HTTP admission precedes lookup/SDK; restart reinitializes by credential CAS without changing actor or absolute expiry', async () => {
  const f = fixture()
  const issued = await f.issue()
  let created = 0
  let handled = 0
  let closed = 0
  const denials: string[] = []
  const ports = { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => null, bind: async () => undefined, denied: async (surface: string, reason: string) => { assertOutsidePostgresTransaction(); denials.push(`${surface}:${reason}`) }, createSession: async ({ lease }: any) => {
    created++
    return { handle: async (request: Request) => {
      handled++
      assert.equal(request.headers.get('authorization'), null)
      assert.equal(request.headers.get('x-codorq-binding-generation'), null)
      return new Response('private SDK fixture', { headers: { 'mcp-session-id': lease.transportId } })
    }, close: async () => { closed++ } }
  } }
  const endpoint = new URL('http://127.0.0.1:9876/core/mcp')
  const host = new CoreHttpHost(f.authority, ports, endpoint, () => 1_000_000)
  const invalid = new CapturedHttpResponse()
  await host.handle(coreHttpRequest('a'.repeat(43)), invalid as any)
  assert.equal(invalid.statusCode, 401)
  assert.deepEqual(denials, ['http:authentication_required'])
  assert.equal(created, 0)
  const initial = new CapturedHttpResponse()
  await host.handle(coreHttpRequest(issued.secret), initial as any)
  assert.equal(initial.text, 'private SDK fixture')
  assert.equal(initial.headers.get('x-codorq-auth-mode'), 'core-credential-v1')
  assert.equal(initial.headers.get('cache-control'), 'no-store, private')
  const lease = { transportId: initial.headers.get('mcp-session-id')!, bindingGeneration: Number(initial.headers.get('x-codorq-binding-generation')) }
  assert.equal(lease.bindingGeneration, 1)
  const before = structuredClone(f.store.state.credentials[issued.credentialId])
  const stale = new CapturedHttpResponse()
  await host.handle(coreHttpRequest(issued.secret, 'GET', { ...lease, bindingGeneration: 2 }), stale as any)
  assert.equal(stale.statusCode, 401)
  assert.equal(handled, 1)
  const duplicate = coreHttpRequest(issued.secret, 'GET', lease)
  duplicate.rawHeaders.push('Authorization', `Bearer ${issued.secret}`)
  await host.handle(duplicate, new CapturedHttpResponse() as any)
  assert.equal(handled, 1)
  const afterRestart = new CoreHttpHost(f.authority, ports, endpoint, () => 1_000_000)
  const missing = new CapturedHttpResponse()
  await afterRestart.handle(coreHttpRequest(issued.secret, 'POST', lease), missing as any)
  assert.equal(missing.statusCode, 409)
  assert.equal(created, 1)
  const reinitialized = new CapturedHttpResponse()
  await afterRestart.handle(coreHttpRequest(issued.secret, 'POST', lease, true), reinitialized as any)
  assert.equal(Number(reinitialized.headers.get('x-codorq-binding-generation')), 2)
  const after = f.store.state.credentials[issued.credentialId]
  assert.deepEqual(after.actor, before.actor)
  assert.equal(after.expiresAt, before.expiresAt)
  const old = new CapturedHttpResponse()
  await host.handle(coreHttpRequest(issued.secret, 'GET', lease), old as any)
  assert.equal(old.statusCode, 401)
  await host.sweep()
  assert.equal(closed, 1)
  await afterRestart.shutdown()
  assert.equal(closed, 2)
})

test('runtime-session binding callback failure rolls back credential transport CAS and audit', async () => {
  const f = fixture()
  const issued = await f.issue()
  const before = structuredClone(f.store.state)
  await assert.rejects(f.authority.bind(issued.secret, { transportId: 'proposed', previousTransportId: null, expectedGeneration: 0 }, async () => { throw new Error('synthetic session CAS conflict') }), /synthetic session CAS conflict/)
  assert.deepEqual(f.store.state, before)
})

test('private installation revoke fences old active/pending credentials and enrollment without changing actor provenance', async () => {
  const f = fixture()
  const issued = await f.issue()
  const lease = await f.boundary.initialize(issued.secret, null)
  const pending = await f.authority.consumeEnrollment((await f.enroll(2)).secret)
  const unconsumed = await f.enroll(2)
  const actorBefore = structuredClone(f.store.state.actors[actor.agentId])
  let hostGeneration = 1
  assert.equal(await f.authority.revokeInstallation(async next => { hostGeneration = next }), 2)
  assert.equal(hostGeneration, 2)
  assert.deepEqual(f.store.state.actors[actor.agentId], actorBefore)
  await assert.rejects(f.boundary.call(issued.secret, lease, 'workspace_my_work', {}), /authentication_required/)
  await assert.rejects(f.authority.activateCredential(pending.credentialId, async () => undefined), /enrollment_denied/)
  await assert.rejects(f.authority.consumeEnrollment(unconsumed.secret), /enrollment_denied/)
  const fresh = await f.authority.consumeEnrollment((await f.enroll(2)).secret)
  await f.authority.activateCredential(fresh.credentialId, async () => undefined)
  const newLease = await f.boundary.initialize(fresh.secret, null)
  assert.deepEqual(await f.boundary.call(fresh.secret, newLease, 'workspace_my_work', {}), { ok: true })
  const beforeFailure = structuredClone(f.store.state)
  await assert.rejects(f.authority.revokeInstallation(async () => { throw new Error('synthetic host-fence fsync failure') }), /synthetic host-fence fsync failure/)
  assert.deepEqual(f.store.state, beforeFailure)
})

test('first legacy enrollment also requires explicit claim recovery when locked materialization replaces its session', async () => {
  const f = fixture()
  const pending = await f.authority.consumeEnrollment((await f.enroll()).secret)
  await f.authority.activateCredential(pending.credentialId, async () => ({ previousRuntimeSessionId: 'locked-legacy-predecessor-session' }))
  const lease = await f.boundary.initialize(pending.secret, null)
  assert.equal(f.store.state.actors[actor.agentId].claimRecoveryRequired, true)
  assert.equal(f.store.state.actors[actor.agentId].previousRuntimeSessionId, 'locked-legacy-predecessor-session')
  await assert.rejects(f.boundary.call(pending.secret, lease, 'task_update', { taskId: 'task-a', status: 'in_progress' }), /policy_denied/)
  assert.deepEqual(await f.boundary.call(pending.secret, lease, 'workspace_my_work', {}), { ok: true })
})

test('core GET SSE flushes freshly authenticated headers before waiting and revocation closes the owned empty stream', { timeout: 2000 }, async () => {
  const f = fixture()
  const issued = await f.issue()
  const host = new CoreHttpHost(f.authority, { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => null, bind: async () => undefined, createSession: async () => ({ handle: async (request: Request) => request.method === 'GET' ? new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }) : new Response('synthetic initialize'), close: async () => undefined }) }, new URL('http://127.0.0.1:9876/core/mcp'), () => 1_000_000)
  const init = new CapturedHttpResponse()
  await host.handle(coreHttpRequest(issued.secret), init as any)
  const lease = { transportId: init.headers.get('mcp-session-id')!, bindingGeneration: Number(init.headers.get('x-codorq-binding-generation')) }
  const res = new CapturedHttpResponse()
  let flushed!: () => void
  const headers = new Promise<void>(resolve => { flushed = resolve })
  res.onFlush = () => { flushed() }
  const pending = host.handle(coreHttpRequest(issued.secret, 'GET', lease), res as any)
  await headers
  assert.equal(res.headersSent, true)
  assert.equal(res.ended, false)
  await f.authority.revoke({ credentialId: issued.credentialId })
  await host.sweep()
  await pending
  assert.equal(res.destroyed, true)
  assert.equal(res.chunks.length, 0)
  await host.shutdown()
})

test('HTTP rechecks host generation after suspended actor lookup immediately before private chunk enqueue', { timeout: 2000 }, async () => {
  const f = fixture()
  const issued = await f.issue()
  let prepared = false
  let actorReads = 0
  let enter!: () => void
  let resume!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const proceed = new Promise<void>(resolve => { resume = resolve })
  f.store.beforeActorRead = async () => {
    if (prepared && ++actorReads === 3) { enter(); await proceed }
  }
  const host = new CoreHttpHost(f.authority, { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => null, bind: async () => undefined, createSession: async () => ({ handle: async () => { prepared = true; return new Response('must-never-disclose synthetic private body') }, close: async () => undefined }) }, new URL('http://127.0.0.1:9876/core/mcp'), () => 1_000_000)
  const res = new CapturedHttpResponse()
  const output = host.handle(coreHttpRequest(issued.secret), res as any)
  await entered
  f.store.hostGeneration = 2
  resume()
  await output
  assert.equal(res.chunks.length, 0)
  assert.equal(res.destroyed, true)
  await host.shutdown()
})

test('HTTP COMMIT failure after private enqueue closes output and records possible disclosure', async () => {
  const f = fixture()
  const issued = await f.issue()
  const notices: unknown[] = []
  const host = new CoreHttpHost(f.authority, { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => null, bind: async () => undefined, outputFailure: notice => { assertOutsidePostgresTransaction(); notices.push(notice) }, createSession: async () => ({ handle: async () => new Response('already enqueued synthetic private chunk'), close: async () => undefined }) }, new URL('http://127.0.0.1:9876/core/mcp'), () => 1_000_000)
  const res = new CapturedHttpResponse()
  res.onWrite = () => { f.store.failCommit = true; return true }
  await host.handle(coreHttpRequest(issued.secret), res as any)
  assert.match(res.text, /already enqueued/)
  assert.equal(res.destroyed, true)
  assert.deepEqual(notices, [{ disclosure: 'possible', reason: 'fence_or_commit_unverified' }])
  await host.shutdown()
})

test('HTTP output releases SQL before backpressure and discards buffered private chunks after revocation', async () => {
  const f = fixture()
  const issued = await f.issue()
  let closed = false
  const host = new CoreHttpHost(f.authority, { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => null, bind: async () => undefined, createSession: async () => ({
    handle: async () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('authorized first chunk'))
      controller.enqueue(new TextEncoder().encode('must-discard private buffered chunk'))
      controller.close()
    } })), close: async () => { closed = true }
  }) }, new URL('http://127.0.0.1:9876/core/mcp'), () => 1_000_000)
  const res = new CapturedHttpResponse()
  let first!: () => void
  const wrote = new Promise<void>(resolve => { first = resolve })
  res.onWrite = () => { first(); return false }
  const pending = host.handle(coreHttpRequest(issued.secret), res as any)
  await wrote
  // This would hang if the output path kept the credential transaction lock
  // while waiting for the connection to drain.
  await f.authority.revoke({ credentialId: issued.credentialId })
  await host.sweep()
  await pending
  assert.equal(res.text, 'authorized first chunk')
  assert.equal(res.destroyed, true)
  assert.equal(closed, true)
  await host.shutdown()
})

test('real SDK web-standard transport initializes and guards private calls through in-memory Node request/response ports', async () => {
  const f = fixture()
  const issued = await f.issue()
  const dataDir = mkdtempSync(join(tmpdir(), 'core-real-sdk-host-'))
  const service = new Proxy({}, { get: (_target, key) => key === 'getAdapter'
    ? () => ({ engine: 'postgres', requirePostgres: () => ({ query: () => { throw new Error('Unexpected SQL outside injected auth port') } }) })
    : () => { throw new Error(`Unexpected service call ${String(key)}`) } })
  const original = process.env.CODORQ_LOGGING_ENABLED
  process.env.CODORQ_LOGGING_ENABLED = 'false'
  const host = new CoreHttpHost(f.authority, {
    briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('writer not used by SDK subset fixture') },
    policy: f.readPolicy, resolveTarget: async () => null, bind: async () => undefined,
    createSession: coreSdkSessionFactory(service as any, { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') })
  }, new URL('http://127.0.0.1:9876/core/mcp'), () => 1_000_000)
  try {
    const initial = new CapturedHttpResponse()
    await host.handle(coreHttpRequest(issued.secret, 'POST', undefined, true, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'injected-client', version: '1' } } }), initial as any)
    assert.equal(initial.statusCode, 200)
    assert.match(initial.text, /serverInfo/)
    const lease = { transportId: initial.headers.get('mcp-session-id')!, bindingGeneration: Number(initial.headers.get('x-codorq-binding-generation')) }
    const list = new CapturedHttpResponse()
    await host.handle(coreHttpRequest(issued.secret, 'POST', lease), list as any)
    assert.equal(list.statusCode, 200)
    assert.match(list.text, /"name":"workspace_my_work"/)
    assert.equal(list.text.includes(issued.secret), false)
    const denied = new CapturedHttpResponse()
    await host.handle(coreHttpRequest(issued.secret, 'POST', lease, false, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'session_attach', arguments: { agentId: actor.agentId } } }), denied as any)
    assert.match(denied.text, /core_request_refused/)
    let requestId = 10
    const send = async (method: string, params: unknown = {}) => {
      const response = new CapturedHttpResponse()
      await host.handle(coreHttpRequest(issued.secret, 'POST', lease, false, { jsonrpc: '2.0', id: requestId++, method, params }), response as any)
      return response
    }
    for (const method of ['resources/list', 'prompts/list', 'logging/setLevel']) {
      const response = await send(method, method === 'logging/setLevel' ? { level: 'info' } : {})
      assert.equal(response.statusCode, 200)
      assert.equal(response.text.includes('core_request_refused'), false)
    }
    const confirmed = await send('tools/call', { name: 'agent_register', arguments: { workspaceId: actor.workspaceId, agentId: actor.agentId } })
    assert.match(confirmed.text, /confirmed/)
    for (const name of ['workspace_my_work', 'unknown-private-tool']) {
      const refused = await send('tools/call', { name, arguments: { workspaceId: actor.workspaceId, agentId: actor.agentId } })
      assert.match(refused.text, /core_request_refused/)
    }
    const capability = await send('tools/call', { name: 'codorq_capabilities', arguments: {} })
    assert.equal(capability.text.includes('core_request_refused'), false)
    const unknownProtocol = await send('resources/read', { uri: 'private://unported' })
    assert.match(unknownProtocol.text, /error/)
    await f.authority.revoke({ credentialId: issued.credentialId })
    const revoked = new CapturedHttpResponse()
    await host.handle(coreHttpRequest(issued.secret, 'GET', lease), revoked as any)
    assert.equal(revoked.statusCode, 401)
    assert.equal(revoked.text.includes('workspace_my_work'), false)
    const revokedCapabilities = await send('tools/call', { name: 'codorq_capabilities', arguments: {} })
    assert.equal(revokedCapabilities.statusCode, 401)
    assert.equal(revokedCapabilities.text.includes('task_transition'), false)

    await assert.rejects(startCoreMcpHttpRuntime({} as any), /credential_feature_incomplete/)
  } finally {
    await host.shutdown()
    if (original === undefined) delete process.env.CODORQ_LOGGING_ENABLED
    else process.env.CODORQ_LOGGING_ENABLED = original
  }
})

test('core brief dependency adapter refuses before reading legacy dependencies or principal', () => {
  let effects = 0
  const untouched = () => { effects++; throw new Error('Unexpected brief adapter effect') }
  const base: Parameters<typeof coreBriefDependencies>[0] = new Proxy(Object.create(null), { get: untouched })
  const principal: Parameters<typeof coreBriefDependencies>[1] = new Proxy(Object.create(null), { get: untouched })
  assert.throws(() => coreBriefDependencies(base, principal), { name: 'CoreAuthError', message: 'credential_feature_incomplete' })
  assert.equal(effects, 0)
})

test('core observers run after commit, discard on execution/expiry failure and cannot ACK through detached context', async () => {
  const f = fixture()
  const issued = await f.issue()
  const lease = await f.boundary.initialize(issued.secret, null)
  const observed: string[] = []
  let fail = false, expire = false
  let detach!: () => Promise<unknown>
  const boundary = new CoreTransportBoundary(f.authority, {
    policy: f.readPolicy, resolveTarget: async () => null,
    execute: async (tx, principal) => {
      const before = observed.length
      assert.equal(currentCorePrincipal(), principal)
      await tx.audit({ action: 'synthetic-effect', at: 1 })
      deferCoreCommitObserver('observe', () => {
        assert.equal(currentCorePrincipal(), undefined)
        assert.ok(f.store.state.audit.some((row: any) => row.action === 'synthetic-effect'))
        observed.push('committed')
      })
      // A promise born in this execution retains the closed context after return.
      let resume!: () => void
      const waiting = new Promise<void>(resolve => { resume = resolve })
      const detached = waiting.then(() => currentCorePrincipal())
      detach = () => { resume(); return detached }
      assert.equal(observed.length, before)
      if (fail) throw new Error('synthetic failure')
      if (expire) f.advance(CREDENTIAL_TTL_MS)
      return { ok: true }
    }
  })
  await boundary.call(issued.secret, lease, 'workspace_my_work', { agentId: actor.agentId })
  assert.deepEqual(observed, ['committed'])
  await assert.rejects(detach(), /authentication_required/)
  fail = true
  await assert.rejects(boundary.call(issued.secret, lease, 'workspace_my_work', {}), /synthetic failure/)
  fail = false
  await assert.rejects(detach(), /authentication_required/)
  assert.equal(f.store.state.audit.filter((row: any) => row.action === 'synthetic-effect').length, 1)
  f.store.failCommit = true
  await assert.rejects(boundary.call(issued.secret, lease, 'workspace_my_work', {}), /synthetic COMMIT failure/)
  await assert.rejects(detach(), /authentication_required/)
  f.store.failCommit = false
  assert.equal(f.store.state.audit.filter((row: any) => row.action === 'synthetic-effect').length, 1)
  expire = true
  await assert.rejects(boundary.call(issued.secret, lease, 'workspace_my_work', {}), /authentication_required/)
  await assert.rejects(detach(), /authentication_required/)
  assert.deepEqual(observed, ['committed'])
})

test('actual guard port authenticates discovery, scopes typed dispatch and rolls back error payload observers', async () => {
  const f = fixture()
  const issued = await f.issue()
  const lease = await f.boundary.initialize(issued.secret, null)
  const denials: string[] = []
  const guard = createCoreMcpRequestGuard(f.authority, { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => ({ workspaceId: actor.workspaceId, namespace: actor.namespace }), denied: async (surface, reason) => { assertOutsidePostgresTransaction(); assert.equal(currentCorePrincipal(), undefined); denials.push(`${surface}:${reason}`) } }, () => ({ secret: issued.secret, lease }))
  let invoked = 0
  let observed = 0
  const call = (name: string, args: Record<string, unknown>, fail = false) => guard.tool({ method: 'tools/call', params: { name, arguments: args } }, async request => {
    invoked++
    assert.equal(currentCorePrincipal()!.actor.agentId, actor.agentId)
    assert.equal(request.params.arguments!.actorAgentId, actor.agentId)
    if (name === 'task_update') assert.equal(request.params.arguments!.namespace, undefined)
    deferCoreCommitObserver('synthetic', () => { observed++ })
    return { isError: fail, content: [] }
  })
  assert.equal((await call('task_update', { taskId: 'task-a', actorAgentId: actor.agentId, status: 'in_progress' })).isError, false)
  assert.equal(observed, 1)
  assert.equal((await call('task_update', { taskId: 'task-a', actorAgentId: actor.agentId, status: 'in_progress' }, true)).isError, true)
  assert.equal(observed, 1)
  assert.equal((await call('task_update', { taskId: 'task-a', actorAgentId: 'foreign-actor' })).isError, true)
  assert.equal((await call('session_attach', { agentId: actor.agentId })).isError, true)
  assert.equal(invoked, 2)
  assert.deepEqual(await guard.protocol('resources/list', () => ({ resources: [] })), { resources: [] })
  await f.authority.revoke({ credentialId: issued.credentialId })
  let leaked = false
  await assert.rejects(guard.protocol('tools/list', () => { leaked = true; return { tools: [] } }), /authentication_required/)
  assert.equal(leaked, false)
  assert.equal((await call('workspace_my_work', { actorAgentId: actor.agentId })).isError, true)
  assert.ok(denials.includes('tool:policy_denied'))
  assert.ok(denials.includes('tool:scope_denied'))
  assert.ok(denials.includes('protocol:authentication_required'))
  assert.equal(JSON.stringify(denials).includes(issued.secret), false)
})

test('oversized core guard result discards observers with a fixed retry instruction', async () => {
  const f = fixture()
  const issued = await f.issue()
  const lease = await f.boundary.initialize(issued.secret, null)
  const before = structuredClone(f.store.state)
  let observed = 0
  const guard = createCoreMcpRequestGuard(f.authority, { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => ({ workspaceId: actor.workspaceId, namespace: actor.namespace }) }, () => ({ secret: issued.secret, lease }))
  const result = await guard.tool({ method: 'tools/call', params: { name: 'task_update', arguments: { taskId: 'task-a' } } }, async () => {
    deferCoreCommitObserver('oversized-mutation', () => { observed++ })
    return { content: [{ type: 'text', text: '💡'.repeat(CORE_MAX_RESULT_BYTES / 4) }] }
  })
  assert.equal(result.isError, true)
  assert.match((result.content as any[])[0].text, /^core_response_too_large:/)
  assert.deepEqual(f.store.state, before)
  assert.equal(observed, 0)
})

test('core tool/protocol results are bounded snapshots before commit observers can mutate reused objects', async () => {
  const f = fixture()
  const issued = await f.issue()
  const lease = await f.boundary.initialize(issued.secret, null)
  const reused = { items: ['authorized result'] }
  const boundary = new CoreTransportBoundary(f.authority, { policy: f.readPolicy, resolveTarget: async () => null, execute: async tx => {
    await tx.audit({ action: 'bounded-result', at: 1 })
    deferCoreCommitObserver('mutate-reused-result', () => { reused.items.push('x'.repeat(CORE_MAX_RESULT_BYTES)) })
    return reused
  } })
  assert.deepEqual(await boundary.call(issued.secret, lease, 'workspace_my_work', {}), { items: ['authorized result'] })
  assert.equal(reused.items.length, 2)
  const before = structuredClone(f.store.state)
  await assert.rejects(boundary.call(issued.secret, lease, 'workspace_my_work', {}), /core_response_too_large/)
  assert.deepEqual(f.store.state, before, 'domain audit write before the oversized result rolls back')
  assert.equal(reused.items.length, 2, 'failed result does not flush its observer')
  await assert.rejects(boundary.privateProtocol(issued.secret, lease, async () => ({ data: 'x'.repeat(CORE_MAX_RESULT_BYTES) })), /core_response_too_large/)
  assert.deepEqual(f.store.state, before)
})

test('private enrollment is one-use, digest-only and scoped to an installation', async () => {
  const f = fixture()
  const grant = await f.enroll()
  const results = await Promise.allSettled([f.authority.consumeEnrollment(grant.secret), f.authority.consumeEnrollment(grant.secret)])
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1)
  const credential = results.find(x => x.status === 'fulfilled') as PromiseFulfilledResult<{ secret: string }>
  const stored = JSON.stringify(f.store.state)
  assert.ok(!stored.includes(grant.secret))
  assert.ok(!stored.includes(credential.value.secret))
  const foreign = new CoreCredentialAuthority(f.store, 'foreign-installation')
  await assert.rejects(foreign.bind(credential.value.secret, { transportId: 'foreign', previousTransportId: null, expectedGeneration: 0 }), /authentication_required/)
  await assert.rejects(f.authority.prepareEnrollment({ actor: { ...actor, workspaceId: 'other', generation: 2 }, scopes: ['work:read'], roleCeiling: ['dev'], issuer: 'operator' }), /enrollment_denied/)
})

test('expired enrollment and operator/lead scope requests cannot create credentials', async () => {
  const f = fixture()
  const grant = await f.enroll()
  f.advance(ENROLLMENT_TTL_MS)
  await assert.rejects(f.authority.consumeEnrollment(grant.secret), /enrollment_denied/)
  await assert.rejects(f.authority.prepareEnrollment({ actor, scopes: ['work:read'], roleCeiling: ['lead'], issuer: 'operator' }), /enrollment_denied/)
  assert.equal(Object.keys(f.store.state.credentials).length, 0)
})

test('public IDs, copied session headers and stale transports do not authenticate', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  await assert.rejects(f.boundary.call(actor.agentId, lease, 'task_get', { taskId: 'own' }), /authentication_required/)
  await assert.rejects(f.boundary.call(credential.secret, { ...lease, transportId: 'copied-public-id' }, 'task_get', { taskId: 'own' }), /authentication_required/)
  const outcomes = await Promise.allSettled([f.boundary.initialize(credential.secret, lease), f.boundary.initialize(credential.secret, lease)])
  assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1)
  await assert.rejects(f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' }), /authentication_required/)
  assert.deepEqual(f.executed, [])
})

test('malformed persisted lifetime and actor records fail closed before executor effects', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  const record = f.store.state.credentials[credential.credentialId]
  const expiresAt = record.expiresAt
  delete (record as Partial<CoreCredential>).expiresAt
  await assert.rejects(f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' }), /authentication_required/)
  f.store.state.credentials[credential.credentialId].expiresAt = expiresAt
  f.store.state.actors[actor.agentId].agentId = 'foreign-actor'
  await assert.rejects(f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' }), /authentication_required/)
  assert.deepEqual(f.executed, [])
})

test('cross-workspace, namespace, actor and authoritative target mismatch have no executor effects', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  for (const args of [{ taskId: 'foreign-task' }, { taskId: 'own', workspaceId: 'workspace-b' }, { taskId: 'own', namespace: 'other' }, { taskId: 'own', actorAgentId: 'actor-b' }, { taskId: 'own', operatorOverride: true }, { listId: 'foreign-list' }, { activeTaskId: 'foreign-checkpoint' }, { projectPath: '/other-project' }, { metadata: { workspaceId: 'workspace-b' } }, { metadata: { parentTaskId: 'foreign-parent' } }, { assignedAgentId: 'foreign-agent' }]) {
    await assert.rejects(f.boundary.call(credential.secret, lease, 'task_update', args), /scope_denied/)
  }
  await assert.rejects(f.boundary.call(credential.secret, lease, 'qa_result_add', { taskId: 'own', agentId: 'actor-b' }), /scope_denied/)
  assert.deepEqual(f.executed, [])
})

test('no-terminal core request works; every terminal/enrollment/admin direct call is denied', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  assert.deepEqual(await f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' }), { ok: true })
  for (const name of ['session_attach', 'session_plan_attach', 'workspace_agent_prompt', 'context_lifecycle_resolve', 'session_start', 'identity_adopt', 'approval_resolve', 'workspace_claim_lead', 'agent_capacity_clear', 'unknown']) {
    await assert.rejects(f.boundary.call(credential.secret, lease, name, {}), /scope_denied/)
  }
  assert.deepEqual(f.executed, ['task_get'])
})

test('credential agent_register only confirms current issued identity, never calls legacy enrollment or elevates roles/model', async () => {
  const f = fixture()
  const issued = await f.issue()
  const lease = await f.boundary.initialize(issued.secret, null)
  const guard = createCoreMcpRequestGuard(f.authority, { briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') }, taskWriter: () => { throw new Error('J2 writer not supplied by this fixture') }, policy: f.readPolicy, resolveTarget: async () => null }, () => ({ secret: issued.secret, lease }))
  let legacyCalls = 0
  const call = (args: Record<string, unknown>) => guard.tool({ method: 'tools/call', params: { name: 'agent_register', arguments: args } }, async () => { legacyCalls++; throw new Error('legacy enrollment must not run') })
  const before = structuredClone(f.store.state)
  const result = await call({ agentId: actor.agentId, workspaceId: actor.workspaceId, sessionId: actor.runtimeSessionId, family: actor.family, roles: ['dev'] })
  const payload = JSON.parse((result.content as any[])[0].text)
  assert.equal(payload.confirmed, true)
  assert.equal(payload.agentId, actor.agentId)
  assert.deepEqual(f.store.state, before)
  for (const args of [{ agentId: 'foreign' }, { sessionId: 'foreign' }, { roles: ['lead'] }, { model: 'claimed-model' }, { metadata: { warmStartFrom: actor.agentId } }, { claimLeadIfMissing: true }, { projectPath: '/untrusted' }]) {
    assert.equal((await call(args)).isError, true)
  }
  assert.equal(legacyCalls, 0)
  f.setPolicy({ roles: [] })
  assert.equal((await call({ roles: ['dev'] })).isError, true)
})

test('omitted query selectors are forced to the authenticated scope before execution', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  for (const name of ['task_ready', 'task_graph', 'task_list_by_status', 'channel_read', 'review_finding_list', 'qa_result_list']) await f.boundary.call(credential.secret, lease, name, {})
  assert.equal(f.executorArgs.length, 6)
  for (const args of f.executorArgs) {
    assert.equal(args.workspaceId, actor.workspaceId)
    assert.equal(args.namespace, actor.namespace)
  }
  // Current-role check-in can confirm/reduce authorized roles; a profile hint
  // does not grant the removed QA role or operator capacity-clear authority.
  f.setPolicy({ roles: ['dev'] })
  await f.boundary.call(credential.secret, lease, 'agent_update', { agentId: actor.agentId, roles: ['dev'] })
  await f.boundary.call(credential.secret, lease, 'agent_update', { agentId: actor.agentId, metadata: { activityState: 'active', activityReason: 'working' } })
  await assert.rejects(f.boundary.call(credential.secret, lease, 'agent_update', { agentId: actor.agentId, roles: ['qa'], profile: 'qa' }), /policy_denied/)
  for (const args of [{ model: 'unverified-higher-capability-model' }, { metadata: { model: 'unverified' } }, { metadata: { worktreePath: '/foreign-worktree' } }]) await assert.rejects(f.boundary.call(credential.secret, lease, 'agent_update', { agentId: actor.agentId, ...args }), /policy_denied/)
})

test('live roles and family/workspace policy apply on every request without self-renewal', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  f.setPolicy({ roles: ['dev'] })
  let roles: readonly string[] = []
  await f.authority.withRequest({ secret: credential.secret, ...lease }, f.readPolicy, async (_tx, principal) => { roles = principal.roles })
  assert.deepEqual(roles, ['dev'])
  await assert.rejects(f.boundary.call(credential.secret, lease, 'qa_result_add', { taskId: 'own', agentId: actor.agentId }), /policy_denied/)
  await assert.rejects(f.boundary.call(credential.secret, lease, 'agent_update', { agentId: actor.agentId, roles: ['qa'] }), /policy_denied/)
  for (const value of [{ familyEnabled: false }, { active: false }, { workspaceAvailable: false }]) {
    f.setPolicy({ familyEnabled: true, active: true, workspaceAvailable: true, ...value })
    await assert.rejects(f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' }), /policy_denied/)
  }
  f.setPolicy({ familyEnabled: true, active: true, workspaceAvailable: true })
  f.advance(CREDENTIAL_TTL_MS)
  await assert.rejects(f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' }), /authentication_required/)
  assert.equal(Object.keys(f.store.state.credentials).length, 1)
})

test('request transaction serializes against revocation; revoked protocol output is refused', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  let started!: () => void
  let resume!: () => void
  const entering = new Promise<void>(resolve => { started = resolve })
  const barrier = new Promise<void>(resolve => { resume = resolve })
  const order: string[] = []
  const write = f.authority.withRequest({ secret: credential.secret, ...lease }, f.readPolicy, async () => { started(); await barrier; order.push('write') })
  await entering
  const revoke = f.authority.revoke({ credentialId: credential.credentialId }).then(() => { order.push('revoke') })
  resume()
  await Promise.all([write, revoke])
  assert.deepEqual(order, ['write', 'revoke'])
  let output = false
  await assert.rejects(f.boundary.privateProtocol(credential.secret, lease, async () => { output = true }), /authentication_required/)
  assert.equal(output, false)
})

test('private reissue advances authority generation and fences all previous transports', async () => {
  const f = fixture()
  const first = await f.issue()
  const lease = await f.boundary.initialize(first.secret, null)
  const successor = await f.authority.consumeEnrollment((await f.enroll(2)).secret)
  await f.authority.activateCredential(successor.credentialId, async () => undefined)
  await assert.rejects(f.boundary.call(first.secret, lease, 'task_get', { taskId: 'own' }), /authentication_required/)
  const newLease = await f.boundary.initialize(successor.secret, null)
  await f.authority.revoke({ agentId: actor.agentId })
  await assert.rejects(f.boundary.call(successor.secret, newLease, 'task_get', { taskId: 'own' }), /authentication_required/)
})

test('pending rotation does not authenticate or revoke its predecessor until atomic activation', async () => {
  const f = fixture()
  const first = await f.issue()
  const firstLease = await f.boundary.initialize(first.secret, null)
  const pending = await f.authority.consumeEnrollment((await f.enroll(2)).secret)
  await assert.rejects(f.boundary.initialize(pending.secret, null), /authentication_required/)
  await f.boundary.call(first.secret, firstLease, 'task_get', { taskId: 'own' })
  await assert.rejects(f.authority.activateCredential(pending.credentialId, async () => { throw new Error('activation failed') }), /activation failed/)
  await f.boundary.call(first.secret, firstLease, 'task_get', { taskId: 'own' })
  assert.equal(f.store.state.actors[actor.agentId].generation, 1)
  await f.authority.activateCredential(pending.credentialId, async () => undefined)
  await assert.rejects(f.boundary.call(first.secret, firstLease, 'task_get', { taskId: 'own' }), /authentication_required/)
  const newLease = await f.boundary.initialize(pending.secret, null)
  await f.boundary.call(pending.secret, newLease, 'task_get', { taskId: 'own' })
})

test('private issuer authenticates capabilities, delivers secrets only to private files, and revokes by public ID', async () => {
  const f = fixture()
  const directory = mkdtempSync(join(tmpdir(), 'core-issuer-owned-'))
  chmodSync(directory, 0o700)
  const capability = 'B'.repeat(43)
  const config = { installationId: actor.installationId, issuerId: 'private-test-operator', capabilityHash: credentialDigest(capability), credentialDirectory: directory, serverUrl: 'http://127.0.0.1:8787/mcp' }
  let materialized = 0
  const issuer = new PrivateCredentialIssuer(f.authority, config, async tx => {
    materialized++
    await tx.audit({ action: 'synthetic_session_materialized', at: 1 })
  })
  const request = { operation: 'prepare', capability, actor: { ...actor, mode: undefined }, scopes: ['work:read'], roleCeiling: ['dev'], permissions: { createActor: true, takeover: false } }
  delete (request.actor as Partial<CoreActor>).mode
  assert.throws(() => authenticatePrivateIssuerRequest({ ...request, capability: 'C'.repeat(43) }, config), /enrollment_denied/)
  assert.equal(Object.keys(f.store.state.enrollments).length, 0)
  const grantReceipt = await issuer.execute(request)
  const grant = readPrivateCredential(grantReceipt.privateFile!) as { secret: string }
  const receipt = await issuer.execute({ operation: 'issue', capability, enrollmentSecret: grant.secret })
  const credential = readPrivateCredential(receipt.privateFile!) as { secret: string; state: string }
  assert.equal(credential.state, 'active')
  assert.equal(materialized, 1)
  assert.ok(!JSON.stringify(receipt).includes(credential.secret))
  assert.ok(!JSON.stringify(receipt).includes(capability))
  assert.ok(!JSON.stringify(f.store.state).includes(credential.secret))
  const lease = await f.boundary.initialize(credential.secret, null)
  await issuer.execute({ operation: 'revoke', capability, credentialId: receipt.credentialId })
  await assert.rejects(f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' }), /authentication_required/)
  unlinkSync(grantReceipt.privateFile!)
  unlinkSync(receipt.privateFile!)
  rmdirSync(directory)
})

test('private issuer descriptor is bounded and disabled CLI refuses before opening config or database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'core-issuer-fd-'))
  chmodSync(directory, 0o700)
  const file = join(directory, 'request.json')
  writePrivateCredential(file, { operation: 'synthetic-request' })
  const fd = openSync(file, 'r')
  try { assert.deepEqual(readPrivateIssuerDescriptor(fd), { operation: 'synthetic-request' }) } finally { closeSync(fd) }
  assert.throws(() => readPrivateIssuerDescriptor(0), /enrollment_denied/)
  const program = new Command().exitOverride()
  let opened = false
  registerPrivateIssuerCommand(program, { load: () => { opened = true; throw new Error('must not open') }, print: () => { throw new Error('must not print') } })
  await assert.rejects(program.parseAsync(['node', 'test', 'core-credential', '--request-fd', '3']), /credential_feature_incomplete/)
  assert.equal(opened, false)
  unlinkSync(file)
  rmdirSync(directory)
})

test('successor session requires explicit transactional claim recovery; renewal cannot clear the fence', async () => {
  const f = fixture()
  await f.issue()
  const successorActor = { ...actor, generation: 2, runtimeSessionId: 'logical-session-successor', claimRecoveryRequired: false }
  const grant = await f.authority.prepareEnrollment({ actor: successorActor, scopes: ['work:read', 'task:write'], roleCeiling: ['dev'], issuer: 'private-test-operator' })
  const credential = await f.authority.consumeEnrollment(grant.secret)
  await f.authority.activateCredential(credential.credentialId, async () => undefined)
  f.setPolicy({ runtimeSessionId: successorActor.runtimeSessionId })
  const lease = await f.boundary.initialize(credential.secret, null)
  await f.boundary.call(credential.secret, lease, 'task_get', { taskId: 'own' })
  await assert.rejects(f.boundary.call(credential.secret, lease, 'task_update', { taskId: 'own', status: 'in_progress' }), /policy_denied/)
  assert.equal(f.store.state.actors[actor.agentId].previousRuntimeSessionId, actor.runtimeSessionId)
  await assert.rejects(f.authority.recoverClaims(actor.agentId, async () => { throw new Error('claim denied') }), /claim denied/)
  assert.equal(f.store.state.actors[actor.agentId].claimRecoveryRequired, true)
  const renewGrant = await f.authority.prepareEnrollment({ actor: { ...successorActor, generation: 3 }, scopes: ['work:read', 'task:write'], roleCeiling: ['dev'], issuer: 'private-test-operator' })
  const renewal = await f.authority.consumeEnrollment(renewGrant.secret)
  await f.authority.activateCredential(renewal.credentialId, async () => undefined)
  const renewalLease = await f.boundary.initialize(renewal.secret, null)
  await assert.rejects(f.boundary.call(renewal.secret, renewalLease, 'task_update', { taskId: 'own', status: 'in_progress' }), /policy_denied/)
  let recoveryCalls = 0
  await f.authority.recoverClaims(actor.agentId, async (tx, current) => {
    assert.equal(current.previousRuntimeSessionId, actor.runtimeSessionId)
    recoveryCalls++
    return { recoveryId: '00000000-0000-4000-8000-000000000001', manifestHash: '0'.repeat(64), claimCount: 0, installationGeneration: tx.installationGeneration, actorGeneration: current.generation, fromRuntimeSessionId: current.previousRuntimeSessionId!, toRuntimeSessionId: current.runtimeSessionId }
  })
  assert.equal(recoveryCalls, 1)
  await f.boundary.call(renewal.secret, renewalLease, 'task_update', { taskId: 'own', status: 'in_progress' })
  const recoveryReceipt = structuredClone(f.store.state.actors[actor.agentId].lastClaimRecovery)
  const afterRecovery = await f.authority.prepareEnrollment({ actor: { ...successorActor, generation: 4 }, scopes: ['work:read', 'task:write'], roleCeiling: ['dev'], issuer: 'private-test-operator' })
  const renewedAgain = await f.authority.consumeEnrollment(afterRecovery.secret)
  await f.authority.activateCredential(renewedAgain.credentialId, async () => undefined)
  assert.deepEqual(f.store.state.actors[actor.agentId].lastClaimRecovery, recoveryReceipt)
  assert.notEqual(f.store.state.actors[actor.agentId].claimRecoveryRequired, true)
})

test('long transaction expiry rolls back registry mutations and audit', async () => {
  const f = fixture()
  const credential = await f.issue()
  const lease = await f.boundary.initialize(credential.secret, null)
  const before = structuredClone(f.store.state)
  await assert.rejects(f.authority.withRequest({ secret: credential.secret, ...lease }, f.readPolicy, async tx => {
    await tx.audit({ action: 'test_write', at: 1 })
    f.advance(CREDENTIAL_TTL_MS)
  }), /authentication_required/)
  assert.deepEqual(f.store.state, before)
})

test('entire baseline manifest is classified and new unknown tools are denied', () => {
  const source = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8')
  const transition = readFileSync(new URL('../src/mcp/task-transition.ts', import.meta.url), 'utf8')
  const region = (text: string, start: string, end: string): string => {
    const a = text.indexOf(start)
    const b = text.indexOf(end, a)
    assert.ok(a >= 0 && b > a, `registration source boundary missing: ${start}`)
    return text.slice(a, b)
  }
  const registered = [
    ...region(source, 'const listTools = () => {', 'return response').matchAll(/\bname: '([a-z_]+)'/g),
    ...region(source, 'const capabilitiesTool = {', 'function mcpRegistrationDescriptors()').matchAll(/\bname: '([a-z_]+)'/g),
    ...region(transition, 'export const taskTransitionTool = {', 'export class TaskTransitionRefusal').matchAll(/\bname: '([a-z_]+)'/g)
  ].map(match => match[1]).sort()
  assert.equal(new Set(registered).size, registered.length)
  assert.deepEqual(Object.keys(CORE_TOOL_POLICY).sort(), registered)
  assert.equal(CORE_CREDENTIAL_ACTIVATION_READY, false)
  assert.throws(assertCoreCredentialActivationReady, /credential_feature_incomplete/)
})

test('HTTP credential parsing refuses duplicate headers, session-only auth, browser and forwarded authorities', () => {
  const synthetic = 'A'.repeat(43)
  assert.equal(readCoreBearer({ authorization: `Bearer ${synthetic}` }, ['Authorization', `Bearer ${synthetic}`]), synthetic)
  assert.throws(() => readCoreBearer({ 'mcp-session-id': 'id' }, ['Mcp-Session-Id', 'id']), /authentication_required/)
  assert.throws(() => readCoreBearer({ authorization: `Bearer ${synthetic}` }, ['Authorization', `Bearer ${synthetic}`, 'authorization', `Bearer ${synthetic}`]), /authentication_required/)
  assertCoreHttpAuthority({ host: '127.0.0.1:8787' }, '127.0.0.1:8787')
  for (const headers of [{ host: 'evil.example' }, { host: '127.0.0.1:8787', origin: 'http://127.0.0.1' }, { host: '127.0.0.1:8787', 'x-forwarded-host': 'elsewhere' }]) assert.throws(() => assertCoreHttpAuthority(headers, '127.0.0.1:8787'), /authentication_required/)
})

test('private files and host adapter keep synthetic credentials outside model arguments', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'core-auth-owned-'))
  chmodSync(directory, 0o700)
  const file = join(directory, 'credential.json')
  const f = fixture()
  const credential = await f.issue()
  writePrivateCredential(file, { ...credential, state: 'active', serverUrl: 'http://127.0.0.1:8787/mcp' })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const adapter = new CoreHostAdapter(file, f.boundary)
  await adapter.connect()
  await adapter.call('task_get', { taskId: 'own' })
  assert.deepEqual(f.executed, ['task_get'])
  chmodSync(file, 0o644)
  assert.throws(() => readPrivateCredential(file), /core_auth_unsafe_file/)
  chmodSync(file, 0o600)
  const link = join(directory, 'link.json')
  symlinkSync(file, link)
  assert.throws(() => readPrivateCredential(link))
  assert.throws(() => writePrivateCredential(link, credential), /core_auth_unsafe_file/)
  adapter.stop()
  await assert.rejects(adapter.call('task_get', {}), /authentication_required/)
  // Only these exact successful test-owned files are removed. Never bundle even
  // synthetic bearer files as review evidence; preserve the TAP outcomes instead.
  unlinkSync(link)
  unlinkSync(file)
  rmdirSync(directory)
})

test('required-auth marker cannot enable this incomplete candidate or fall back to legacy', () => {
  const directory = mkdtempSync(join(tmpdir(), 'core-auth-reader-'))
  assertCoreCredentialReader(directory)
  mkdirSync(join(directory, 'core-auth'), { mode: 0o700 })
  writePrivateCredential(join(directory, 'core-auth', 'reader.json'), { format: 1, minimumReader: 1, requireCredentials: true })
  assert.throws(() => assertCoreCredentialReader(directory), /credential_feature_incomplete/)
})

test('PostgreSQL injected client uses one lock/transaction, rolls back failure and releases connection', async () => {
  const calls: string[] = []
  const client = { query: async (sql: string) => { calls.push(sql); return sql.includes("set_config('statement_timeout'") ? { rows: [{ configured_ms: '1000' }], rowCount: 1 } : sql.includes('core_registry_rows AS MATERIALIZED') ? { rows: [{ row_count: '0', byte_count: '0', payload: [] }], rowCount: 1 } : sql.startsWith('SELECT format') ? { rowCount: 1, rows: [{ format: 1, minimum_reader: 1, restore_generation: 1 }] } : { rowCount: 0, rows: [] } }, release: () => { calls.push('RELEASE') } }
  const store = new PostgresCredentialStore({ connect: async () => client } as any, actor.installationId)
  await assert.rejects(store.transaction(async tx => { await tx.getActor(actor.agentId); throw new Error('injected failure') }), /injected failure/)
  assert.equal(calls[0], 'BEGIN ISOLATION LEVEL READ COMMITTED')
  assert.match(calls[1], /set_config/)
  assert.ok(calls[2].endsWith('FOR UPDATE'))
  assert.equal(calls.at(-2), 'ROLLBACK')
  assert.equal(calls.at(-1), 'RELEASE')
  assert.ok(!calls.includes('COMMIT'))
})
