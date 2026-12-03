import type pg from 'pg'
import { assertOutsidePostgresTransaction } from '../../db/postgres-transaction-context.js'
import type { CoreDenialReason } from './types.js'

const REASONS = new Set<CoreDenialReason>(['authentication_required', 'policy_denied', 'scope_denied', 'binding_conflict', 'enrollment_denied', 'internal_failure'])

// Fixed-cardinality minute aggregates rate-limit forensic rows without trusting
// a claimed actor, request body, session ID, bearer/digest or raw error text.
// This is a separate short write AFTER the failed effect transaction rolls back.
// Counters are aggregate evidence, not an exact per-request forensic transcript.
export class CoreDenialAudit {
  private availability: 'unverified' | 'available' | 'unavailable' = 'unverified'
  constructor(private readonly pool: pg.Pool, private readonly installationId: string) {}

  get status(): 'unverified' | 'available' | 'unavailable' { return this.availability }

  async check(): Promise<void> {
    assertOutsidePostgresTransaction()
    try {
      await this.pool.query('SELECT installation_id, surface, reason, minute, attempts, first_at, last_at FROM core_auth_denials WHERE FALSE')
      this.availability = 'available'
    } catch {
      this.availability = 'unavailable'
      throw new Error('core_denial_storage_unavailable')
    }
  }

  async record(surface: 'http' | 'tool' | 'protocol', reason: CoreDenialReason): Promise<void> {
    assertOutsidePostgresTransaction()
    if (!['http', 'tool', 'protocol'].includes(surface) || !REASONS.has(reason)) throw new Error('core_denial_classification_refused')
    try {
      await this.pool.query(`INSERT INTO core_auth_denials (installation_id, surface, reason, minute, attempts, first_at, last_at)
        VALUES ($1, $2, $3, date_trunc('minute', NOW()), 1, NOW(), NOW())
        ON CONFLICT (installation_id, surface, reason, minute)
        DO UPDATE SET attempts = CASE WHEN core_auth_denials.attempts < 2147483647 THEN core_auth_denials.attempts + 1 ELSE core_auth_denials.attempts END, last_at = NOW()`, [this.installationId, surface, reason])
      this.availability = 'available'
    } catch {
      this.availability = 'unavailable'
      throw new Error('core_denial_storage_unavailable')
    }
  }

  // Private host maintenance, outside any credential request. Retain seven days
  // of bounded aggregates; never delete registry actions or outbox evidence.
  async retain(): Promise<void> {
    assertOutsidePostgresTransaction()
    await this.pool.query("DELETE FROM core_auth_denials WHERE installation_id = $1 AND minute < NOW() - INTERVAL '7 days'", [this.installationId])
  }
}
