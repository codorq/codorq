import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { readPrivateCredential } from './private-files.js'
import { readPrivateCoreHostPolicy } from './private-issuer.js'
import { CoreAuthError } from './types.js'

// One explicit raw-registry route. No environment/default endpoint, connection
// URL overrides or arbitrary libpq options in the trusted private contract.
export const privateRegistryConnectionSchema = z.object({
  host: z.string().min(1).max(1000), port: z.number().int().min(1).max(65535),
  database: z.string().min(1).max(200), user: z.string().min(1).max(200),
  // A nonempty explicit password also excludes node-postgres/libpq password
  // environment/pgpass fallback. Passwordless route provisioning is not exposed.
  password: z.string().min(1).max(4096), schema: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/i),
  ssl: z.boolean(), sslRejectUnauthorized: z.boolean()
}).strict()

export type PrivateRegistryConnection = z.infer<typeof privateRegistryConnectionSchema>
export function readPrivateCoreDatabaseConfigAt(hostDir: string): PrivateRegistryConnection {
  try {
    if (!isAbsolute(hostDir)) throw new Error()
    return privateRegistryConnectionSchema.parse(readPrivateCredential(join(hostDir, 'registry.json')))
  } catch { throw new CoreAuthError('enrollment_denied') }
}
export function readPrivateCoreDatabaseConfig(dataDir: string): z.infer<typeof privateRegistryConnectionSchema> {
  try {
    const policy = readPrivateCoreHostPolicy(dataDir)
    // Pre-provisioned beside independent host state, outside restorable data.
    // This reader never creates configuration or appoints its own issuer.
    return readPrivateCoreDatabaseConfigAt(dirname(policy.hostFenceFile))
  } catch { throw new CoreAuthError('enrollment_denied') }
}
