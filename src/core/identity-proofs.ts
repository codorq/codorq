import { createHash, randomBytes } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'
import { withLegacyIdentityWrite } from './credentials/legacy-context.js'

// Single-use proofs that let an adopted pane (identity established by the SessionStart hook, no
// agent_register call) bind its MCP transport through identity_adopt. Only the sha256 of the
// token is stored, so a database read never yields a usable proof.

export const IDENTITY_PROOF_TTL_MS = 15 * 60 * 1000

export type IdentityProofErrorCode = 'identity_proof_invalid' | 'identity_proof_expired' | 'identity_proof_consumed'

export interface IdentityProofRecord {
  workspaceId: string
  agentId: string
  runtimeSessionId: string
  tmuxPaneId: string
  createdAt: string
  expiresAt: string
  consumedAt?: string
}

export function hashIdentityProofToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export async function insertIdentityProof(
  adapter: StorageAdapter,
  input: { workspaceId: string; agentId: string; runtimeSessionId: string; tmuxPaneId: string; now?: Date }
): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString('base64url')
  const now = input.now ?? new Date()
  const createdAt = now.toISOString()
  const expiresAt = new Date(now.getTime() + IDENTITY_PROOF_TTL_MS).toISOString()
  const params = [hashIdentityProofToken(token), input.workspaceId, input.agentId, input.runtimeSessionId, input.tmuxPaneId, createdAt, expiresAt]
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(`
      INSERT INTO identity_proofs (token_hash, workspace_id, agent_id, runtime_session_id, tmux_pane_id, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(...params)
  } else {
    await adapter.requirePostgres().query(`
      INSERT INTO identity_proofs (token_hash, workspace_id, agent_id, runtime_session_id, tmux_pane_id, created_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, params)
  }
  return { token, expiresAt }
}

interface IdentityProofRow {
  workspace_id: string
  agent_id: string
  runtime_session_id: string
  tmux_pane_id: string
  created_at: string
  expires_at: string
  consumed_at: string | null
}

function toRecord(row: IdentityProofRow): IdentityProofRecord {
  return {
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    runtimeSessionId: row.runtime_session_id,
    tmuxPaneId: row.tmux_pane_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at ?? undefined
  }
}

// One conditional UPDATE is the whole consume: agent and workspace are part of the predicate so a
// mismatched caller cannot burn someone else's proof, and of two concurrent consumers only the one
// whose UPDATE matched a still-unconsumed row gets it back.
export async function consumeIdentityProof(
  adapter: StorageAdapter,
  input: { token: string; workspaceId: string; agentId: string; now?: Date }
): Promise<{ ok: true; proof: IdentityProofRecord } | { ok: false; code: IdentityProofErrorCode }> {
  const hash = hashIdentityProofToken(input.token)
  const now = (input.now ?? new Date()).toISOString()
  const columns = 'workspace_id, agent_id, runtime_session_id, tmux_pane_id, created_at, expires_at, consumed_at'
  let consumed: IdentityProofRow | undefined
  let existing: IdentityProofRow | undefined
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    consumed = db.prepare(`
      UPDATE identity_proofs SET consumed_at = ?
      WHERE token_hash = ? AND workspace_id = ? AND agent_id = ? AND consumed_at IS NULL AND expires_at > ?
      RETURNING ${columns}
    `).get(now, hash, input.workspaceId, input.agentId, now) as IdentityProofRow | undefined
    if (!consumed) {
      existing = db.prepare(`SELECT ${columns} FROM identity_proofs WHERE token_hash = ?`).get(hash) as IdentityProofRow | undefined
    }
  } else {
    const pool = adapter.requirePostgres()
    // Under a legacy coexistence request this consume runs inside the mode fence, naming both
    // the claimed agent and the agent the proof row stores; outside one it runs unchanged.
    await withLegacyIdentityWrite(adapter, async tx => {
      const stored = await tx.query<{ agentId: string }>('SELECT agent_id AS "agentId" FROM identity_proofs WHERE token_hash = $1', [hash])
      return [...new Set([input.agentId, ...stored.rows.map(row => row.agentId)])]
    }, async () => {
      const res = await pool.query(`
        UPDATE identity_proofs SET consumed_at = $1
        WHERE token_hash = $2 AND workspace_id = $3 AND agent_id = $4 AND consumed_at IS NULL AND expires_at > $1
        RETURNING ${columns}
      `, [now, hash, input.workspaceId, input.agentId])
      consumed = res.rows[0] as IdentityProofRow | undefined
      if (!consumed) {
        const lookup = await pool.query(`SELECT ${columns} FROM identity_proofs WHERE token_hash = $1`, [hash])
        existing = lookup.rows[0] as IdentityProofRow | undefined
      }
    })
  }
  if (consumed) return { ok: true, proof: toRecord(consumed) }
  if (!existing || existing.workspace_id !== input.workspaceId || existing.agent_id !== input.agentId) {
    return { ok: false, code: 'identity_proof_invalid' }
  }
  if (existing.consumed_at) return { ok: false, code: 'identity_proof_consumed' }
  return { ok: false, code: 'identity_proof_expired' }
}
