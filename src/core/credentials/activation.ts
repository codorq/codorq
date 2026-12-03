import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { CoreAuthError, CORE_AUTH_FORMAT } from './types.js'
import { readPrivateCredential } from './private-files.js'
import { readLegacyIdentityPolicy } from './legacy-context.js'

// Deliberately false until transactional service effects, scoped memory, core-only
// enrollment/check-in and the old-reader launch boundary have independent review.
// An additive registry is not the completed credential feature.
export const CORE_CREDENTIAL_ACTIVATION_READY = false

export function assertCoreCredentialActivationReady(): never {
  throw new CoreAuthError('credential_feature_incomplete')
}

// Entry points without the fenced legacy transport (stdio `mcp`, standalone `mcp-http`)
// must not serve an installation that carries any reader marker, coexistence included.
export function assertNoCoreReaderMarker(dataDir: string): void {
  try { lstatSync(join(dataDir, 'core-auth', 'reader.json')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
  }
  throw new CoreAuthError('credential_feature_incomplete')
}

export function assertCoreCredentialReader(dataDir: string): void {
  const marker = join(dataDir, 'core-auth', 'reader.json')
  try { lstatSync(marker) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const value = readPrivateCredential(marker) as Record<string, unknown>
  if (value.format !== CORE_AUTH_FORMAT || typeof value.minimumReader !== 'number' || value.minimumReader > CORE_AUTH_FORMAT || value.requireCredentials !== false) {
    // Even a recognized required-auth installation is unavailable in this dark build.
    // Never downgrade to an unauthenticated HTTP or native stdio service.
    throw new CoreAuthError('credential_feature_incomplete')
  }
  // A recognized coexistence marker still needs a fresh independent active
  // host fence. Refuse pending repair before normal app/DB initialization.
  try { if (!readLegacyIdentityPolicy(dataDir)) throw new Error() }
  catch { throw new CoreAuthError('credential_feature_incomplete') }
}
