import type pg from 'pg'
import type { PostgresConfig } from '../../config.js'

// Exact MemoryDb/PostgresAdapter trusted connection mapping, no connection effect.
export function admissionClientConfig(config: PostgresConfig): pg.ClientConfig {
  if (config.schema && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.schema)) throw new Error('core_auth_admission_schema_invalid')
  return { connectionString: config.url, host: config.url ? undefined : config.host,
    port: config.url ? undefined : config.port, user: config.url ? undefined : config.user,
    password: config.url ? undefined : config.password, database: config.url ? undefined : config.database,
    options: config.schema ? `-c search_path=${config.schema}` : undefined,
    ssl: config.ssl ? { rejectUnauthorized: config.sslRejectUnauthorized !== false } : false }
}
