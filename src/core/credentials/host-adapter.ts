import { CoreAuthError } from './types.js'
import { readPrivateCredential, writePrivateCredential } from './private-files.js'
import { CoreTransportBoundary, type CoreTransportLease } from './transport-boundary.js'

export interface HostCredential { state: 'active'; credentialId: string; secret: string; expiresAt: number; serverUrl: string; lease?: CoreTransportLease }

export function readHostCredential(file: string): HostCredential {
  const value = readPrivateCredential(file) as Partial<HostCredential> | null
  if (!value || value.state !== 'active' || typeof value.credentialId !== 'string' || typeof value.secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.secret) || typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt) || typeof value.serverUrl !== 'string') throw new CoreAuthError('authentication_required')
  if (value.lease && (typeof value.lease.transportId !== 'string' || !value.lease.transportId || !Number.isSafeInteger(value.lease.bindingGeneration) || value.lease.bindingGeneration < 1)) throw new CoreAuthError('authentication_required')
  return value as HostCredential
}

// The supported host-side adapter port owns its file and connection. Model-facing
// calls can supply only tool names/arguments; never a credential or issuer grant.
// A runnable SDK stdio/HTTP adapter is still activation-gated, not implied by this port.
export class CoreHostAdapter {
  private lease: CoreTransportLease | null = null
  private busy = false
  private stopped = false

  constructor(private readonly file: string, private readonly boundary: CoreTransportBoundary) {}

  async connect(): Promise<void> {
    if (this.busy || this.stopped) throw new CoreAuthError('binding_conflict')
    this.busy = true
    try {
      const credential = readHostCredential(this.file)
      const lease = await this.boundary.initialize(credential.secret, credential.lease ?? null)
      // If persistence fails after the server commit, stop. Blind retry could displace
      // a legitimate binding. Private reissue for the same actor is the recovery path.
      writePrivateCredential(this.file, { ...credential, lease })
      this.lease = lease
    } catch {
      this.stopped = true
      throw new CoreAuthError('authentication_required')
    } finally { this.busy = false }
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.lease || this.busy || this.stopped) throw new CoreAuthError('authentication_required')
    const credential = readHostCredential(this.file)
    return this.boundary.call(credential.secret, this.lease, name, args)
  }

  stop(): void { this.stopped = true; this.lease = null }
}
