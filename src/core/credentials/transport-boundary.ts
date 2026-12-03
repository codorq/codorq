import type { IncomingHttpHeaders } from 'node:http'
import { randomUUID } from 'node:crypto'
import { CoreCredentialAuthority } from './authority.js'
import { CoreAuthError, type CoreActor, type CorePrincipal, type CredentialTransaction, type CurrentActorPolicy, type CoreDenialReason } from './types.js'
import { authorizeCoreTool, coreToolScope, forceCoreQueryScope, type ScopedTarget } from './tool-policy.js'
import { withCoreExecution } from './execution-context.js'
import { boundedCoreResponse } from './response-bound.js'

export interface CoreTransportLease { transportId: string; bindingGeneration: number }
export interface CoreTransactionPorts {
  policy(tx: CredentialTransaction, actor: CoreActor): Promise<CurrentActorPolicy>
  resolveTarget(tx: CredentialTransaction, kind: string, id: string): Promise<ScopedTarget | null>
  // Must use the transaction's DB connection for all effects, and existing workflow,
  // assignment/SoD/release/approval gates. Returning a payload is not permission to log it.
  execute(tx: CredentialTransaction, principal: CorePrincipal, name: string, args: Record<string, unknown>): Promise<unknown>
  observerFailures?(labels: string[]): void
  denied?(surface: 'http' | 'tool' | 'protocol', reason: CoreDenialReason): Promise<void>
}

export function readCoreBearer(headers: IncomingHttpHeaders, rawHeaders: readonly string[]): string {
  let authorizations = 0
  for (let i = 0; i < rawHeaders.length; i += 2) if (rawHeaders[i].toLowerCase() === 'authorization') authorizations++
  if (authorizations !== 1 || typeof headers.authorization !== 'string') throw new CoreAuthError('authentication_required')
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(headers.authorization)
  if (!match) throw new CoreAuthError('authentication_required')
  return match[1]
}

export function assertCoreHttpAuthority(headers: IncomingHttpHeaders, supportedAuthority: string): void {
  if (headers.host !== supportedAuthority || headers.origin !== undefined || headers['x-forwarded-host'] !== undefined || headers['x-forwarded-proto'] !== undefined) throw new CoreAuthError('authentication_required')
}

// Protocol-neutral boundary shared by HTTP and a host-owned stdio connection.
// It is NOT wired to legacy handlers until the transaction ports are complete.
export class CoreTransportBoundary {
  constructor(private readonly authority: CoreCredentialAuthority, private readonly ports: CoreTransactionPorts) {}

  async initialize(secret: string, previous: CoreTransportLease | null): Promise<CoreTransportLease> {
    const transportId = randomUUID()
    const bindingGeneration = await this.authority.bind(secret, { transportId, previousTransportId: previous?.transportId ?? null, expectedGeneration: previous?.bindingGeneration ?? 0 })
    return { transportId, bindingGeneration }
  }

  async call(secret: string, lease: CoreTransportLease, name: string, args: Record<string, unknown>): Promise<unknown> {
    // Unknown/denied names cannot invoke even an injected executor.
    const scope = coreToolScope(name)
    const completed = await this.authority.withRequest({ secret, ...lease, scope }, this.ports.policy, async (tx, principal) => {
      await authorizeCoreTool(principal, name, args, (kind, id) => this.ports.resolveTarget(tx, kind, id))
      return withCoreExecution(principal, async () => boundedCoreResponse(await this.ports.execute(tx, principal, name, forceCoreQueryScope(principal, args))), name)
    })
    // withRequest has committed and released the client here. Rollback, expiry
    // and COMMIT failure never yield a packet and discard every observer.
    const failures = await completed.afterCommit()
    if (failures.length) { try { this.ports.observerFailures?.(failures) } catch { /* A committed operation must not become a rejected write. */ } }
    return completed.result
  }

  async privateProtocol<T>(secret: string, lease: CoreTransportLease, deliver: (principal: CorePrincipal) => Promise<T>): Promise<T> {
    // tools/list, resources/list, prompts/list, GET/SSE events, DELETE and stdio
    // discovery all require authentication, even when a response would be empty.
    return this.authority.withRequest({ secret, ...lease }, this.ports.policy, async (_tx, principal) => boundedCoreResponse(await deliver(principal)))
  }
}
