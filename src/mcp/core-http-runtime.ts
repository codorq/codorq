import { createServer } from 'node:http'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CoreHttpHost, type CoreHttpHostPorts } from '../core/credentials/http-host.js'
import { CoreCredentialAuthority } from '../core/credentials/authority.js'
import { bindCurrentCoreSession, readCurrentCoreActorPolicy } from '../core/credentials/postgres-policy.js'
import { resolveCorePostgresTarget } from '../core/credentials/postgres-targets.js'
import { assertCoreCredentialActivationReady } from '../core/credentials/activation.js'
import { connectOwnedCoreSdk, ownCoreHttpRuntime } from '../core/credentials/http-runtime-ownership.js'
import { coreAdapterUrl, coreAdapterPort } from '../core/credentials/loopback-endpoint.js'
import { CoreDenialAudit } from '../core/credentials/denial-audit.js'
import type { MemoryService } from '../core/service.js'
import { createConfiguredMcpServer } from './server.js'
import { bindCoreTaskWriter } from '../core/credentials/task-transition-port.js'

export function coreSdkSessionFactory(service: MemoryService, paths: { dataDir: string; memoryDir: string; longTermMemoryPath: string }): CoreHttpHostPorts['createSession'] {
  return async ({ lease, principal, guard }) => {
    // No EventStore: application replay buffers are not an authority. Reconnect
    // uses a new SDK initialize and durable credential/session CAS, preserving
    // the actor/runtime identity without mutating SDK private restore fields.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => lease.transportId })
    const server = createConfiguredMcpServer(service, paths, principal.actor.namespace, () => lease.transportId, () => new Set([lease.transportId]), { toolProfile: 'core', coreGuard: guard, isLocalTransport: true })
    await connectOwnedCoreSdk(server, transport)
    let closed = false
    return {
      handle: (request, parsedBody) => transport.handleRequest(request, { parsedBody }),
      close: async () => {
        if (closed) return
        closed = true
        await server.close()
      }
    }
  }
}

// The only native-listener factory. The incomplete feature gate runs before
// URL/config/service/listener/timer setup. Only the gated up assembly owns it.
export async function startCoreMcpHttpRuntime(input: {
  authority: CoreCredentialAuthority
  service: MemoryService
  paths: { dataDir: string; memoryDir: string; longTermMemoryPath: string }
  serverUrl: string
  effects?: { sweep(): Promise<void>; stop(): void }
  onFailure?: () => void
}): Promise<{ close(): Promise<void>; auditStatus(): 'unverified' | 'available' | 'unavailable' }> {
  assertCoreCredentialActivationReady()
  input.authority.assertExternalHostFence()
  const endpoint = coreAdapterUrl(input.serverUrl)
  const audit = new CoreDenialAudit(input.service.getAdapter().requirePostgres(), input.authority.installationId)
  await audit.check()
  const host = new CoreHttpHost(input.authority, {
    policy: readCurrentCoreActorPolicy,
    bind: bindCurrentCoreSession,
    resolveTarget: resolveCorePostgresTarget,
    taskWriter: principal => bindCoreTaskWriter(input.service, principal),
    briefReadPorts: (tx, principal) => input.service.bindCoreBriefReadPorts(tx, principal),
    denied: (surface, reason) => audit.record(surface, reason),
    createSession: coreSdkSessionFactory(input.service, input.paths)
  }, endpoint)
  const server = createServer((req, res) => { void host.handle(req, res).catch(() => { res.destroy() }) })
  const owned = await ownCoreHttpRuntime({
    listen: () => new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => { server.off('listening', ready); reject(error) }
      const ready = () => { server.off('error', failed); resolve() }
      server.once('error', failed)
      server.once('listening', ready)
      server.listen(coreAdapterPort(endpoint), endpoint.hostname.replace(/^\[|\]$/g, ''))
    }),
    stopAccept: () => new Promise<void>((resolve, reject) => {
      server.close(error => {
        if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
        else resolve()
      })
    }),
    closeConnections: () => { server.closeAllConnections(); server.closeIdleConnections() },
    onError: handler => { server.on('error', handler) },
    startSweep: tick => { const timer = setInterval(tick, 500); timer.unref(); return () => { input.effects?.stop(); clearInterval(timer) } },
    sweep: async () => { await host.sweep(); await input.effects?.sweep() },
    shutdown: () => host.shutdown(),
    failed: () => {
      console.error('[codorq][error] core_http_runtime_failed')
      process.exitCode = 1
      input.onFailure?.()
    }
  })
  return { auditStatus: () => audit.status, close: owned.close }
}
