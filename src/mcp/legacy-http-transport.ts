import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { PostgresCredentialTransaction } from '../core/credentials/postgres-store.js'
import { enqueueLegacyHostOutput, readLegacyIdentityPolicy, withLegacyIdentityPolicy, withLegacyIdentityWrite } from '../core/credentials/legacy-context.js'
import { CoreCredentialRequiredError } from '../core/credentials/legacy-fence.js'
import { CoreOutputUncertainError } from '../core/credentials/disclosure.js'

export interface LegacyNodeHttpTransport {
  readonly sessionId?: string
  onclose?: () => void
  handleRequest(req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>
  close(): Promise<void>
}

function singleHeader(req: IncomingMessage, key: string, required = false): string | undefined {
  let count = 0
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === key) count++
  const value = req.headers[key]
  if (count > 1 || Array.isArray(value) || count !== Number(value !== undefined) || required && count !== 1) throw new CoreCredentialRequiredError()
  return typeof value === 'string' ? value : undefined
}

// Marker-scoped legacy coexistence, NOT credential authentication. This uses
// the public Web SDK so the host controls every actual Node response enqueue;
// no patching SDK private session fields and no res.write monkey-patching.
// The native listener remains owned by server.ts, never by this factory.
export async function createLegacyGuardedHttpTransport(input: {
  server: Server
  adapter: StorageAdapter
  dataDir: string
  endpoint(): URL
  sessionIdGenerator(): string
  oninitialized(sessionId: string): void
  // Classifies one inbound request and returns its fence resolver; throws to refuse it.
  requestActors(httpMethod: string, parsedBody: unknown): (tx: PostgresCredentialTransaction) => Promise<string[]>
  // Fence resolver for every output enqueue of this transport.
  outputActors(tx: PostgresCredentialTransaction): Promise<string[]>
  sseKeepAliveMs?: number
  outputFailure?(notice: { disclosure: 'possible'; reason: 'fence_or_commit_unverified' }): void
}): Promise<LegacyNodeHttpTransport> {
  const sdk = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: input.sessionIdGenerator, onsessioninitialized: input.oninitialized })
  let closed = false
  let sdkClosed = false
  const connections = new Set<ServerResponse>()
  const deleting = new Set<ServerResponse>()
  const transport: LegacyNodeHttpTransport = {
    get sessionId() { return sdk.sessionId },
    async close() {
      if (closed) return
      closed = true
      for (const connection of connections) connection.destroy()
      connections.clear()
      if (!sdkClosed) await sdk.close()
    },
    async handleRequest(req, res, parsedBody) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      let keepalive: ReturnType<typeof setInterval> | undefined
      let enqueueAttempted = false
      const disconnected = () => { void reader?.cancel().catch(() => undefined) }
      try {
        const policy = readLegacyIdentityPolicy(input.dataDir)
        const endpoint = input.endpoint()
        if (!policy || closed || sdkClosed || endpoint.protocol !== 'http:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || req.url !== endpoint.pathname || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || singleHeader(req, 'host', true) !== endpoint.host || singleHeader(req, 'authorization') !== undefined || req.headers.origin !== undefined || req.headers['x-forwarded-host'] !== undefined || req.headers['x-forwarded-proto'] !== undefined) throw new CoreCredentialRequiredError()
        const headers = new Headers()
        for (const key of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) {
          const value = singleHeader(req, key)
          if (value !== undefined) headers.set(key, value)
        }
        const requestActors = input.requestActors(req.method || 'GET', parsedBody)
        // The request policy context (not a database transaction) spans the pre-check, SDK
        // dispatch and the reader loop: the SDK calls handlers inside handleRequest, so their
        // identity writes see this policy and fence themselves. It is deactivated when the
        // response ends, so a handler that outlives it fails closed on its next fenced write.
        await withLegacyIdentityPolicy(policy, async () => {
          await withLegacyIdentityWrite(input.adapter, requestActors, async () => undefined)
          connections.add(res)
          if (req.method === 'DELETE') deleting.add(res)
          res.once('close', disconnected)
          // SDK, body and reader waits all run outside the mode-fence transaction.
          const response = await sdk.handleRequest(new Request(endpoint, { method: req.method || 'GET', headers }), { parsedBody })
          const enqueue = (write: () => void) => enqueueLegacyHostOutput(input.adapter, policy, tx => input.outputActors(tx), () => {
            if (closed || res.destroyed) throw new CoreCredentialRequiredError()
            write()
            return Promise.resolve()
          })
          reader = response.body?.getReader()
          await enqueue(() => {
            res.statusCode = response.status
            // A legacy endpoint must never claim the credential-mode response
            // marker or forward an SDK-supplied cookie/cache policy.
            for (const key of ['content-type', 'mcp-session-id', 'mcp-protocol-version', 'allow']) {
              const value = response.headers.get(key)
              if (value !== null) res.setHeader(key, value)
            }
            res.setHeader('cache-control', 'no-store, private')
            res.setHeader('pragma', 'no-cache')
            if (req.method === 'GET' && response.headers.get('content-type')?.includes('text/event-stream')) {
              enqueueAttempted = true
              res.flushHeaders()
            }
          })
          if (req.method === 'GET' && response.headers.get('content-type')?.includes('text/event-stream') && (input.sseKeepAliveMs ?? 0) > 0) {
            let busy = false
            keepalive = setInterval(() => {
              if (busy || !res.headersSent || res.destroyed || res.writableNeedDrain) return
              busy = true
              void enqueue(() => { enqueueAttempted = true; res.write(': keepalive\n\n') }).catch(() => transport.close()).finally(() => { busy = false }).catch(() => undefined)
            }, input.sseKeepAliveMs)
            keepalive.unref()
          }
          while (reader) {
            const chunk = await reader.read()
            if (chunk.done) break
            let writable = false
            await enqueue(() => { enqueueAttempted = true; writable = res.write(chunk.value) })
            if (!writable && res.writableNeedDrain !== false) await new Promise<void>((resolve, reject) => {
              const drain = () => { cleanup(); resolve() }
              const close = () => { cleanup(); reject(new CoreCredentialRequiredError()) }
              const cleanup = () => { res.off('drain', drain); res.off('close', close); res.off('error', close) }
              res.once('drain', drain); res.once('close', close); res.once('error', close)
              if (res.destroyed) close()
              else if (res.writableNeedDrain === false) drain()
            })
          }
          await enqueue(() => { enqueueAttempted = true; res.end() })
          if (req.method === 'DELETE') {
            connections.delete(res)
            deleting.delete(res)
            await transport.close()
          }
        })
      } catch (error) {
        await reader?.cancel().catch(() => undefined)
        res.destroy()
        await transport.close().catch(() => undefined)
        if (enqueueAttempted || error instanceof CoreOutputUncertainError) {
          try { input.outputFailure?.({ disclosure: 'possible', reason: 'fence_or_commit_unverified' }) } catch { /* Never re-open output after an observer failure. */ }
        }
        throw new CoreCredentialRequiredError()
      } finally {
        if (keepalive) clearInterval(keepalive)
        connections.delete(res)
        deleting.delete(res)
        res.off('close', disconnected)
        reader?.releaseLock()
      }
    }
  }
  await input.server.connect(sdk)
  const protocolClose = sdk.onclose
  sdk.onclose = () => {
    sdkClosed = true
    if (!deleting.size) closed = true
    for (const connection of connections) if (!deleting.has(connection)) connection.destroy()
    connections.clear()
    protocolClose?.()
    transport.onclose?.()
  }
  return transport
}
