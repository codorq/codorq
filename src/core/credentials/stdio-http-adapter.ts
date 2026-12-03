import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { CoreAuthError, CORE_HTTP_AUTH_MODE } from './types.js'
import { readHostCredential } from './host-adapter.js'
import { writePrivateCredential } from './private-files.js'
import { assertCoreCredentialActivationReady } from './activation.js'
import { coreAdapterUrl } from './loopback-endpoint.js'
export { coreAdapterUrl } from './loopback-endpoint.js'

export function createPrivateCoreFetch(file: string, fetcher: typeof fetch = fetch): typeof fetch {
  const initial = readHostCredential(file)
  const endpoint = coreAdapterUrl(initial.serverUrl)
  let stopped = false
  return async (input, init) => {
    if (stopped) throw new CoreAuthError('authentication_required')
    try {
      const target = new URL(input instanceof Request ? input.url : String(input))
      if (target.href !== endpoint.href) throw new CoreAuthError('authentication_required')
      const credential = readHostCredential(file)
      if (credential.credentialId !== initial.credentialId || credential.serverUrl !== initial.serverUrl || credential.expiresAt <= Date.now()) throw new CoreAuthError('authentication_required')
      const headers = new Headers(input instanceof Request ? input.headers : undefined)
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
      if (headers.has('authorization') || headers.has('origin') || headers.has('x-forwarded-host') || headers.has('x-forwarded-proto')) throw new CoreAuthError('authentication_required')
      const sessionId = headers.get('mcp-session-id')
      if (sessionId && sessionId !== credential.lease?.transportId) throw new CoreAuthError('authentication_required')
      headers.set('authorization', `Bearer ${credential.secret}`)
      headers.set('x-codorq-binding-generation', String(credential.lease?.bindingGeneration ?? 0))
      if (!sessionId && credential.lease) headers.set('x-codorq-previous-session-id', credential.lease.transportId)
      else headers.delete('x-codorq-previous-session-id')
      const response = await fetcher(input, { ...init, headers, redirect: 'error', credentials: 'omit' })
      if (response.status >= 300 && response.status < 400 || response.status === 401 || response.status === 403) throw new CoreAuthError('authentication_required')
      // A legacy endpoint may ignore Authorization and return private data. Never
      // forward such a response or silently treat it as credential enforcement.
      if (response.headers.get('x-codorq-auth-mode') !== CORE_HTTP_AUTH_MODE) throw new CoreAuthError('authentication_required')
      const returnedSession = response.headers.get('mcp-session-id')
      const returnedGeneration = response.headers.get('x-codorq-binding-generation')
      if (returnedSession || returnedGeneration) {
        const generation = Number(returnedGeneration)
        const expected = (credential.lease?.bindingGeneration ?? 0) + (sessionId ? 0 : 1)
        if (!returnedSession || !returnedGeneration || !Number.isSafeInteger(generation) || generation !== expected || sessionId && returnedSession !== sessionId) throw new CoreAuthError('authentication_required')
        const current = readHostCredential(file)
        if (current.credentialId !== credential.credentialId || current.lease?.transportId !== credential.lease?.transportId || current.lease?.bindingGeneration !== credential.lease?.bindingGeneration) throw new CoreAuthError('authentication_required')
        writePrivateCredential(file, { ...credential, lease: { transportId: returnedSession, bindingGeneration: generation } })
      }
      return response
    } catch {
      stopped = true
      // Never forward raw SDK/fetch errors: they may contain private headers/URLs.
      throw new CoreAuthError('authentication_required')
    }
  }
}

export async function bridgeCoreTransports(downstream: Transport, upstream: Transport, failed: () => void): Promise<{ close(): Promise<void> }> {
  let closing: Promise<void> | undefined
  let outbound: Promise<void> = Promise.resolve()
  let inbound: Promise<void> = Promise.resolve()
  const close = () => closing ??= Promise.resolve().then(async () => { await Promise.allSettled([downstream.close(), upstream.close()]) })
  const fail = () => {
    try { failed() } catch { /* Error reporting cannot prevent transport closure. */ }
    void close()
  }
  downstream.onmessage = message => { if (!closing) outbound = outbound.then(() => closing ? undefined : upstream.send(message)).catch(fail) }
  upstream.onmessage = message => { if (!closing) inbound = inbound.then(() => closing ? undefined : downstream.send(message)).catch(fail) }
  downstream.onerror = fail
  upstream.onerror = fail
  downstream.onclose = () => { void close() }
  upstream.onclose = () => { void close() }
  try {
    await upstream.start()
    if (closing) throw new CoreAuthError('authentication_required')
    await downstream.start()
  } catch {
    fail()
    await close()
    throw new CoreAuthError('authentication_required')
  }
  return { close }
}

export async function startCoreStdioHttpAdapter(file: string): Promise<{ close(): Promise<void> }> {
  assertCoreCredentialActivationReady()
  const credential = readHostCredential(file)
  const url = coreAdapterUrl(credential.serverUrl)
  const upstream = new StreamableHTTPClientTransport(url, {
    fetch: createPrivateCoreFetch(file),
    // No blind new-session retry or OAuth flow. SSE resumption uses the same
    // verified lease; ambiguous initial binding needs private issuer recovery.
    reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 }
  })
  return bridgeCoreTransports(new StdioServerTransport(), upstream, () => { process.stderr.write('core_transport_failed\n') })
}
