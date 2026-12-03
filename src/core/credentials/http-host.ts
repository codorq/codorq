import { publishOwnedCoreSession } from './http-runtime-ownership.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { CoreCredentialAuthority } from './authority.js'
import { readCoreBearer, assertCoreHttpAuthority, type CoreTransportLease } from './transport-boundary.js'
import { CoreAuthError, CORE_HTTP_AUTH_MODE, coreDenialReason, type CoreCredential, type CorePrincipal, type CredentialTransaction } from './types.js'
import { createCoreMcpRequestGuard, type CoreMcpRequestGuard, type CoreMcpGuardPorts } from '../../mcp/core-dispatch.js'
import { CoreOutputUncertainError } from './disclosure.js'

export interface CoreHttpSdkSession {
  handle(request: Request, parsedBody?: unknown): Promise<Response>
  close(): Promise<void>
}
interface Session {
  sdk: CoreHttpSdkSession
  secret: string
  lease: CoreTransportLease
  expiresAt: number
  closed: boolean
  connections: Set<ServerResponse>
}
export interface CoreHttpHostPorts extends CoreMcpGuardPorts {
  outputFailure?(notice: { disclosure: 'possible'; reason: 'fence_or_commit_unverified' }): void
  bind(tx: CredentialTransaction, credential: Readonly<CoreCredential>, previousTransportId: string | null): Promise<void>
  createSession(input: { lease: CoreTransportLease; principal: CorePrincipal; guard: CoreMcpRequestGuard }): Promise<CoreHttpSdkSession>
}

function header(req: IncomingMessage, name: string, required = false): string | undefined {
  let count = 0
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) count++
  const value = req.headers[name]
  if (count > 1 || Array.isArray(value) || required && (count !== 1 || typeof value !== 'string')) throw new CoreAuthError('authentication_required')
  return typeof value === 'string' ? value : undefined
}
function generation(value: string | undefined): number {
  if (!value || !/^(?:0|[1-9][0-9]{0,14})$/.test(value)) throw new CoreAuthError('authentication_required')
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new CoreAuthError('authentication_required')
  return number
}
function sessionId(value: string | undefined): string | undefined {
  if (value !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new CoreAuthError('authentication_required')
  return value
}
async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += next.length
    if (bytes > 65_536) throw new CoreAuthError('policy_denied')
    chunks.push(next)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new CoreAuthError('policy_denied') }
}

// No listener is created by this controller. The private launcher must provision
// the installation and pass complete ports before the gated native factory runs.
export class CoreHttpHost {
  private closing = false
  private readonly sessions = new Map<string, Session>()
  constructor(private readonly authority: CoreCredentialAuthority, private readonly ports: CoreHttpHostPorts, private readonly endpoint: URL, private readonly now: () => number = Date.now) {}

  private verify(secret: string, lease: CoreTransportLease): Promise<CorePrincipal> {
    return this.authority.withRequest({ secret, ...lease }, this.ports.policy, async (_tx, principal) => principal)
  }
  private async close(session: Session): Promise<void> {
    if (session.closed) return
    session.closed = true
    if (this.sessions.get(session.lease.transportId) === session) this.sessions.delete(session.lease.transportId)
    for (const connection of session.connections) connection.destroy()
    session.connections.clear()
    await session.sdk.close()
  }

  // Read/serialization waits happen outside SQL. Only the synchronous write into
  // the connection is made under a fresh authority fence. Backpressure never
  // keeps registry/policy locks open, and revoked buffered chunks are discarded.
  private async output(session: Session, response: Response, res: ServerResponse, method: string): Promise<void> {
    let enqueueAttempted = false
    const reader = response.body?.getReader()
    const disconnected = () => { void reader?.cancel().catch(() => undefined) }
    res.once('close', disconnected)
    try {
      await this.authority.withRequest({ secret: session.secret, ...session.lease }, this.ports.policy, async (tx, principal) => {
        if (session.closed) throw new CoreAuthError('authentication_required')
        this.authority.assertDisclosureCurrent(tx, principal)
        res.statusCode = response.status
        response.headers.forEach((value, key) => {
          if (!['content-length', 'transfer-encoding', 'connection', 'set-cookie', 'cache-control', 'pragma', 'mcp-session-id', 'x-codorq-auth-mode', 'x-codorq-binding-generation'].includes(key)) res.setHeader(key, value)
        })
        res.setHeader('mcp-session-id', session.lease.transportId)
        res.setHeader('x-codorq-auth-mode', CORE_HTTP_AUTH_MODE)
        res.setHeader('cache-control', 'no-store, private')
        res.setHeader('pragma', 'no-cache')
        res.setHeader('x-codorq-binding-generation', String(session.lease.bindingGeneration))
        if (method === 'GET' && response.headers.get('content-type')?.includes('text/event-stream')) {
          this.authority.assertDisclosureCurrent(tx, principal)
          enqueueAttempted = true
          res.flushHeaders()
        }
      })
      while (reader) {
        const chunk = await reader.read()
        if (chunk.done) break
        let writable = false
        await this.authority.withRequest({ secret: session.secret, ...session.lease }, this.ports.policy, async (tx, principal) => {
          if (session.closed || res.destroyed) throw new CoreAuthError('authentication_required')
          this.authority.assertDisclosureCurrent(tx, principal)
          enqueueAttempted = true
          writable = res.write(chunk.value)
        })
        if (!writable && res.writableNeedDrain !== false) await new Promise<void>((resolve, reject) => {
          const drain = () => { cleanup(); resolve() }
          const closed = () => { cleanup(); reject(new CoreAuthError('authentication_required')) }
          const cleanup = () => { res.off('drain', drain); res.off('close', closed); res.off('error', closed) }
          res.once('drain', drain); res.once('close', closed); res.once('error', closed)
          if (res.destroyed) closed()
          else if (res.writableNeedDrain === false) drain()
        })
      }
      await this.authority.withRequest({ secret: session.secret, ...session.lease }, this.ports.policy, async (tx, principal) => {
        if (session.closed || res.destroyed) throw new CoreAuthError('authentication_required')
        this.authority.assertDisclosureCurrent(tx, principal)
        enqueueAttempted = true
        res.end()
      })
    } catch {
      await reader?.cancel().catch(() => undefined)
      res.destroy()
      await this.close(session).catch(() => undefined)
      if (enqueueAttempted) {
        try { this.ports.outputFailure?.({ disclosure: 'possible', reason: 'fence_or_commit_unverified' }) } catch { /* Fixed diagnostic only, never permission to send. */ }
        throw new CoreOutputUncertainError('fence_or_commit_unverified')
      }
      throw new CoreAuthError('authentication_required')
    } finally { res.off('close', disconnected); reader?.releaseLock() }
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let current: Session | undefined
    res.setHeader('x-codorq-auth-mode', CORE_HTTP_AUTH_MODE)
    res.setHeader('cache-control', 'no-store, private')
    res.setHeader('pragma', 'no-cache')
    try {
      if (this.closing) throw new CoreAuthError('authentication_required')
      header(req, 'host', true)
      assertCoreHttpAuthority(req.headers, this.endpoint.host)
      const secret = readCoreBearer(req.headers, req.rawHeaders)
      // No health/probe/restore route exposes private state before admission.
      if (req.url !== this.endpoint.pathname) throw new CoreAuthError('authentication_required')
      const method = req.method?.toUpperCase() ?? ''
      if (!['POST', 'GET', 'DELETE'].includes(method)) throw new CoreAuthError('policy_denied')
      const transportId = sessionId(header(req, 'mcp-session-id'))
      const bindingGeneration = generation(header(req, 'x-codorq-binding-generation', true))
      const previousTransportId = sessionId(header(req, 'x-codorq-previous-session-id'))
      let parsed: unknown
      if (transportId) {
        if (previousTransportId || bindingGeneration === 0) throw new CoreAuthError('authentication_required')
        await this.verify(secret, { transportId, bindingGeneration })
        // Lookup only follows successful fresh credential+lease+policy validation.
        current = this.sessions.get(transportId)
        if (!current || current.closed) {
          // Use a new SDK initialize with the same private credential and the
          // prior lease CAS; never restore SDK internals from a public ID.
          res.statusCode = 409
          res.setHeader('connection', 'close')
          res.end('core_reinitialize_required')
          return
        }
        if (method === 'POST') parsed = await body(req)
      } else {
        if (method !== 'POST' || Boolean(previousTransportId) !== (bindingGeneration > 0)) throw new CoreAuthError('authentication_required')
        parsed = await body(req)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed as { method?: unknown }).method !== 'initialize') throw new CoreAuthError('policy_denied')
        if (this.closing) throw new CoreAuthError('authentication_required')
        const lease = { transportId: randomUUID(), bindingGeneration: 0 }
        lease.bindingGeneration = await this.authority.bind(secret, { transportId: lease.transportId, previousTransportId: previousTransportId ?? null, expectedGeneration: bindingGeneration }, this.ports.bind)
        const principal = await this.verify(secret, lease)
        if (this.closing) throw new CoreAuthError('authentication_required')
        const guard = createCoreMcpRequestGuard(this.authority, this.ports, () => ({ secret, lease }))
        const sdk = await this.ports.createSession({ lease, principal, guard })
        current = await publishOwnedCoreSession(() => this.closing, sdk, () => {
          const session: Session = { sdk, secret, lease, expiresAt: principal.credentialExpiresAt, closed: false, connections: new Set() }
          this.sessions.set(lease.transportId, session)
          return session
        })
        // Binding replacement fences old output immediately; close its app buffers.
        if (previousTransportId) {
          const old = this.sessions.get(previousTransportId)
          if (old) await this.close(old)
        }
      }
      const headers = new Headers()
      for (const key of ['accept', 'content-type', 'mcp-protocol-version', 'last-event-id']) {
        const value = header(req, key)
        if (value !== undefined) headers.set(key, value)
      }
      if (transportId) headers.set('mcp-session-id', transportId)
      // The SDK never receives Authorization or the private generation headers.
      const request = new Request(this.endpoint, { method, headers })
      if (this.closing || current.closed) throw new CoreAuthError('authentication_required')
      current.connections.add(res)
      const response = await current.sdk.handle(request, parsed)
      await this.output(current, response, res, method)
      if (method === 'DELETE') await this.close(current)
    } catch (error) {
      try { await this.ports.denied?.('http', coreDenialReason(error)) } catch { /* Admission stays refused; host health retains audit failure. */ }
      if (!res.headersSent && !res.destroyed) {
        res.statusCode = 401
        res.setHeader('connection', 'close')
        res.end('core_request_refused')
      } else if (!res.destroyed) res.destroy()
    } finally { current?.connections.delete(res) }
  }

  // Invoked by the host timer or revoke notification, never by a model tool.
  // Presence is not renewed and no work/action acknowledgement is recorded.
  async sweep(): Promise<void> {
    if (this.closing) return
    for (const session of [...this.sessions.values()]) {
      try {
        if (session.expiresAt <= this.now()) throw new CoreAuthError('authentication_required')
        await this.verify(session.secret, session.lease)
      } catch { await this.close(session).catch(() => undefined) }
    }
  }
  async shutdown(): Promise<void> {
    this.closing = true
    await Promise.allSettled([...this.sessions.values()].map(session => this.close(session)))
  }
}
