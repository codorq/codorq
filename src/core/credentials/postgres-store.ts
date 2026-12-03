import type pg from 'pg'
import { PORTFOLIO_OBSERVATION_SCHEMA } from './portfolio-observations.js'
import { currentPostgresTransactionQuery, withPostgresTransactionClient } from '../../db/postgres-transaction-context.js'
import { CoreAuthError, type CoreActor, type CoreCredential, type CredentialStore, type CredentialTransaction, type Enrollment } from './types.js'
import { CORE_QUERY_MAX_BYTES, CORE_QUERY_TIMEOUT_MS } from './bounded-query.js'

// Registry admission precedes the policy reader and any core principal. A
// transaction-local cap must cover the installation fence as well as records.
async function narrowRegistryTimeout(query: (sql: string) => Promise<pg.QueryResult>): Promise<void> {
  try {
    const result = await query(`SELECT set_config('statement_timeout',
      (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text || 'ms', true) AS configured,
      (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text AS configured_ms
      FROM pg_settings WHERE name = 'statement_timeout'`)
    const raw = result.rows[0]?.configured_ms
    const milliseconds = Number(raw)
    if (result.rows.length !== 1 || typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > CORE_QUERY_TIMEOUT_MS) throw new CoreAuthError('authentication_required')
  } catch (error) {
    if ((error as { code?: string })?.code === '57014') throw new CoreAuthError('authentication_required')
    throw error
  }
}

// Additive, explicitly installed by the future private issuer. Not a startup migration:
// importing or using the legacy runtime never opens/changes the credential registry.
export const CORE_CREDENTIAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS core_auth_installations (
  id TEXT PRIMARY KEY, format INTEGER NOT NULL, minimum_reader INTEGER NOT NULL,
  require_credentials BOOLEAN NOT NULL DEFAULT FALSE, restore_generation BIGINT NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS core_auth_actors (
  installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  agent_id TEXT NOT NULL, record JSONB NOT NULL,
  PRIMARY KEY (installation_id, agent_id)
);
CREATE TABLE IF NOT EXISTS core_auth_enrollments (
  installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  token_hash TEXT NOT NULL, id TEXT NOT NULL, record JSONB NOT NULL,
  PRIMARY KEY (installation_id, token_hash), UNIQUE (installation_id, id)
);
CREATE TABLE IF NOT EXISTS core_auth_credentials (
  installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  token_hash TEXT NOT NULL, id TEXT NOT NULL, record JSONB NOT NULL,
  PRIMARY KEY (installation_id, token_hash), UNIQUE (installation_id, id)
);
CREATE TABLE IF NOT EXISTS core_auth_audit (
  sequence BIGSERIAL PRIMARY KEY, installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  event JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS core_auth_denials (
  installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  surface TEXT NOT NULL CHECK (surface IN ('http', 'tool', 'protocol')),
  reason TEXT NOT NULL CHECK (reason IN ('authentication_required', 'policy_denied', 'scope_denied', 'binding_conflict', 'enrollment_denied', 'internal_failure')),
  minute TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL CHECK (attempts > 0),
  first_at TIMESTAMPTZ NOT NULL, last_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (installation_id, surface, reason, minute)
);
CREATE TABLE IF NOT EXISTS core_auth_outbox (
  id TEXT PRIMARY KEY, installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), namespace TEXT NOT NULL, actor_id TEXT NOT NULL,
  actor_generation BIGINT NOT NULL, credential_id TEXT NOT NULL, payload JSONB NOT NULL,
  content_hash TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('queued', 'in_flight', 'persisted', 'delivered', 'failed')), queued_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), attempt_id TEXT, lease_until TIMESTAMPTZ,
  retry_at TIMESTAMPTZ NOT NULL, persisted_at TIMESTAMPTZ, delivered_at TIMESTAMPTZ, last_error TEXT,
  FOREIGN KEY (installation_id, credential_id) REFERENCES core_auth_credentials(installation_id, id)
);
CREATE TABLE IF NOT EXISTS core_auth_outbox_attempts (
  effect_id TEXT NOT NULL REFERENCES core_auth_outbox(id), attempt_id TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL, finished_at TIMESTAMPTZ, state TEXT NOT NULL,
  error TEXT, PRIMARY KEY (effect_id, attempt_id)
);
CREATE TABLE IF NOT EXISTS core_auth_channel_messages (
  sequence BIGSERIAL PRIMARY KEY, effect_id TEXT NOT NULL UNIQUE REFERENCES core_auth_outbox(id),
  installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), namespace TEXT NOT NULL, actor_id TEXT NOT NULL,
  topic TEXT NOT NULL, intent_queued_at TIMESTAMPTZ NOT NULL, payload JSONB NOT NULL, content_hash TEXT NOT NULL,
  persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_core_auth_channel_scope ON core_auth_channel_messages(installation_id, workspace_id, namespace, sequence DESC);
CREATE TABLE IF NOT EXISTS core_auth_memory_objects (
  installation_id TEXT NOT NULL REFERENCES core_auth_installations(id), id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), namespace TEXT NOT NULL,
  author_agent_id TEXT NOT NULL, origin_session_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('capture', 'document', 'candidate')),
  content TEXT NOT NULL, content_hash TEXT NOT NULL, ownership_hash TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0), created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (installation_id, id)
);
CREATE TABLE IF NOT EXISTS core_auth_memory_versions (
  installation_id TEXT NOT NULL, object_id TEXT NOT NULL, version INTEGER NOT NULL,
  content TEXT NOT NULL, content_hash TEXT NOT NULL, ownership_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (installation_id, object_id, version),
  FOREIGN KEY (installation_id, object_id) REFERENCES core_auth_memory_objects(installation_id, id)
);
CREATE TABLE IF NOT EXISTS core_auth_checkpoints (
  installation_id TEXT NOT NULL REFERENCES core_auth_installations(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), namespace TEXT NOT NULL,
  agent_id TEXT NOT NULL, record_id TEXT NOT NULL UNIQUE,
  origin_session_id TEXT NOT NULL, actor_generation BIGINT NOT NULL, credential_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('session_end', 'pre_compact', 'stale_recovery', 'manual_clear', 'context_overflow', 'operator')),
  payload JSONB NOT NULL, content_hash TEXT NOT NULL, ownership_hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (installation_id, workspace_id, namespace, agent_id)
);${PORTFOLIO_OBSERVATION_SCHEMA}
`

export class PostgresCredentialTransaction implements CredentialTransaction {
  readonly query: pg.PoolClient['query']
  private readTimeout?: Promise<void>
  constructor(private readonly installationId: string, private readonly mode: 'request' | 'authority' = 'authority', private generation = 1, private readonly assertHostGeneration?: (expected: number) => void) {
    this.query = currentPostgresTransactionQuery()
  }
  get installationGeneration(): number { return this.generation }
  assertExternalFenceCurrent(): void {
    if (!this.assertHostGeneration) throw new Error('core_auth_reader_refused')
    this.assertHostGeneration(this.generation)
  }
  async advanceInstallationGeneration(next: number): Promise<void> {
    this.assertAuthorityChange()
    if (!Number.isSafeInteger(next) || next !== this.generation + 1) throw new Error('core_auth_restore_generation_refused')
    const result = await this.query('UPDATE core_auth_installations SET restore_generation = $2 WHERE id = $1 AND restore_generation = $3 RETURNING id', [this.installationId, next, this.generation])
    if (result.rowCount !== 1) throw new Error('core_auth_restore_generation_refused')
    this.generation = next
  }

  private async read<T>(table: string, key: string, value: string): Promise<T | null> {
    // The table/key pairs below are closed, internal constants. Preserve the
    // complete record (including recovery/issuer state), never a partial actor.
    // Direct private transactions also narrow before their first record lock.
    await (this.readTimeout ??= narrowRegistryTimeout(sql => this.query(sql)))
    const lock = this.mode === 'request' ? 'FOR SHARE' : 'FOR UPDATE'
    let result
    try {
      result = await this.query(`WITH core_registry_rows AS MATERIALIZED (
        SELECT record FROM ${table} WHERE installation_id = $1 AND ${key} = $2 LIMIT 2 ${lock}
      ), core_registry_budget AS (
        SELECT count(*) AS row_count,
          COALESCE(sum(6 * octet_length(c.record::text)::bigint + 32), 0) AS byte_count FROM core_registry_rows c
      ) SELECT row_count::text, byte_count::text,
        CASE WHEN row_count <= 1 AND byte_count <= ${CORE_QUERY_MAX_BYTES}
          THEN COALESCE((SELECT json_agg(c) FROM core_registry_rows c), '[]'::json)
          ELSE NULL END AS payload FROM core_registry_budget`, [this.installationId, value])
    } catch (error) {
      if ((error as { code?: string })?.code === '57014') throw new CoreAuthError('authentication_required')
      throw error
    }
    const row = result.rows[0]
    if (result.rows.length !== 1 || typeof row?.row_count !== 'string' || !/^\d+$/.test(row.row_count) || typeof row?.byte_count !== 'string' || !/^\d+$/.test(row.byte_count)) throw new CoreAuthError('authentication_required')
    const count = Number(row.row_count)
    const bytes = Number(row.byte_count)
    if (!Number.isSafeInteger(count) || count < 0 || count > 1 || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > CORE_QUERY_MAX_BYTES ||
      !Array.isArray(row.payload) || row.payload.length !== count || Buffer.byteLength(JSON.stringify(row.payload)) > CORE_QUERY_MAX_BYTES ||
      row.payload.some((entry: unknown) => !entry || typeof entry !== 'object' || Array.isArray(entry) || !Object.hasOwn(entry, 'record'))) throw new CoreAuthError('authentication_required')
    return row.payload[0]?.record ?? null
  }
  getActor(agentId: string): Promise<CoreActor | null> { return this.read('core_auth_actors', 'agent_id', agentId) }
  getEnrollment(hash: string): Promise<Enrollment | null> { return this.read('core_auth_enrollments', 'token_hash', hash) }
  getCredential(hash: string): Promise<CoreCredential | null> { return this.read('core_auth_credentials', 'token_hash', hash) }
  getCredentialById(id: string): Promise<CoreCredential | null> { return this.read('core_auth_credentials', 'id', id) }

  async putActor(actor: CoreActor): Promise<void> {
    this.assertAuthorityChange()
    await this.query(`INSERT INTO core_auth_actors (installation_id, agent_id, record) VALUES ($1, $2, $3::jsonb)
      ON CONFLICT (installation_id, agent_id) DO UPDATE SET record = EXCLUDED.record`, [this.installationId, actor.agentId, JSON.stringify(actor)])
  }
  async putEnrollment(enrollment: Enrollment): Promise<void> {
    this.assertAuthorityChange()
    await this.query(`INSERT INTO core_auth_enrollments (installation_id, token_hash, id, record) VALUES ($1, $2, $3, $4::jsonb)
      ON CONFLICT (installation_id, token_hash) DO UPDATE SET record = EXCLUDED.record`, [this.installationId, enrollment.tokenHash, enrollment.id, JSON.stringify(enrollment)])
  }
  async putCredential(credential: CoreCredential): Promise<void> {
    this.assertAuthorityChange()
    await this.query(`INSERT INTO core_auth_credentials (installation_id, token_hash, id, record) VALUES ($1, $2, $3, $4::jsonb)
      ON CONFLICT (installation_id, token_hash) DO UPDATE SET record = EXCLUDED.record`, [this.installationId, credential.tokenHash, credential.id, JSON.stringify(credential)])
  }
  async audit(event: Parameters<CredentialTransaction['audit']>[0]): Promise<void> {
    await this.query('INSERT INTO core_auth_audit (installation_id, event) VALUES ($1, $2::jsonb)', [this.installationId, JSON.stringify(event)])
  }
  private assertAuthorityChange(): void {
    if (this.mode !== 'authority') throw new Error('core_auth_authority_change_required')
  }
}

export class PostgresCredentialStore implements CredentialStore {
  constructor(private readonly pool: pg.Pool, readonly installationId: string, private readonly expectedGeneration = 1, private readonly readHostGeneration?: () => number) {}

  get hostFenceConfigured(): boolean { return typeof this.readHostGeneration === 'function' }
  private hostGeneration(): number { return this.readHostGeneration ? this.readHostGeneration() : this.expectedGeneration }

  async transaction<T>(operation: (tx: PostgresCredentialTransaction) => Promise<T>, mode: 'request' | 'authority' = 'authority'): Promise<T> {
    // A trusted external host fence is checked afresh, not cached from a backup
    // alongside the database. Production provisioning must supply this port.
    if (!Number.isSafeInteger(this.expectedGeneration) || this.expectedGeneration < 1 || this.hostGeneration() !== this.expectedGeneration) throw new Error('core_auth_reader_refused')
    const client = await this.pool.connect()
    let failed = false
    try {
      // Fresh reads after each authority/policy/domain fence require statement
      // snapshots. Do not inherit a server/user REPEATABLE READ default, whose
      // earlier installation SELECT could hide a later scheduler/policy commit.
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      await narrowRegistryTimeout(sql => client.query(sql))
      // Different actors' ordinary requests share the installation fence. Only
      // enrollment/rotation/revoke changes take it exclusively. Effects still
      // use the same connection; this is not a single-writer request queue.
      const lock = mode === 'request' ? 'FOR SHARE' : 'FOR UPDATE'
      const installation = await client.query(`SELECT format, minimum_reader, restore_generation FROM core_auth_installations WHERE id = $1 ${lock}`, [this.installationId])
      if (installation.rows.length !== 1 || installation.rowCount !== 1 || installation.rows[0]?.format !== 1 || installation.rows[0]?.minimum_reader !== 1 || Number(installation.rows[0]?.restore_generation) !== this.expectedGeneration || this.hostGeneration() !== this.expectedGeneration) throw new Error('core_auth_reader_refused')
      const completed = await withPostgresTransactionClient(this.pool, client, async () => {
        const tx = new PostgresCredentialTransaction(this.installationId, mode, this.expectedGeneration, expected => {
          if (this.hostGeneration() !== expected) throw new Error('core_auth_reader_refused')
        })
        const result = await operation(tx)
        return { result, generation: tx.installationGeneration }
      })
      if (this.hostGeneration() !== completed.generation) throw new Error('core_auth_reader_refused')
      await client.query('COMMIT')
      return completed.result
    } catch (error) {
      try { await client.query('ROLLBACK') } catch { failed = true }
      if ((error as { code?: string })?.code === '57014') throw new CoreAuthError('authentication_required')
      throw error
    } finally {
      client.release(failed)
    }
  }
}
