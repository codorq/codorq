import { createHash, timingSafeEqual } from 'node:crypto'
import type { PostgresConfig } from '../../config.js'
import type { PrivateRegistryConnection } from './private-registry-config.js'

export class RegistryRouteMismatch extends Error {
  constructor() { super('core_auth_registry_route_mismatch') }
}
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0
// Exact configuration equality only, never server identity/DNS/tunnel proof.
// No URL interpretation, aliases, ambient values or secret-bearing diagnostics.
export function assertRegistryRouteParity(app: PostgresConfig, registry: PrivateRegistryConnection): void {
  if (app.url !== undefined || !nonempty(app.host) || !nonempty(app.database) ||
    !nonempty(app.user) || !nonempty(app.password) || !nonempty(app.schema) ||
    !nonempty(registry.password) || !Number.isInteger(app.port) || app.port < 1 || app.port > 65535 ||
    typeof app.ssl !== 'boolean' || app.host !== registry.host || app.port !== registry.port ||
    app.database !== registry.database || app.user !== registry.user || app.schema !== registry.schema ||
    app.ssl !== registry.ssl || (app.sslRejectUnauthorized !== false) !== registry.sslRejectUnauthorized) throw new RegistryRouteMismatch()
  const left = createHash('sha256').update(app.password).digest()
  const right = createHash('sha256').update(registry.password).digest()
  if (!timingSafeEqual(left, right)) throw new RegistryRouteMismatch()
}

// A successful lstat-style port means present; ONLY ENOENT means absent. No
// existsSync/boolean fallback can swallow an unknown or permission failure.
export function assertMarkerRegistryParity(input: { engine: string; postgres: PostgresConfig }, ports: {
  readMarker(): void
  readRegistry(): PrivateRegistryConnection
}): void {
  try { ports.readMarker() } catch (error) {
    if ((error as { code?: string })?.code === 'ENOENT') return
    throw new RegistryRouteMismatch()
  }
  if (input.engine !== 'postgres') throw new RegistryRouteMismatch()
  try { assertRegistryRouteParity(input.postgres, ports.readRegistry()) }
  catch { throw new RegistryRouteMismatch() }
}
