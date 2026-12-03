import { currentPostgresTransactionQuery } from '../../db/postgres-transaction-context.js'
import { CoreAuthError, type CorePrincipal } from './types.js'

// Called only within the authenticated request transaction. This never probes a
// process, revives an identity/session or renews a credential/terminal binding.
export async function touchCoreLiveness(principal: CorePrincipal, sessionId: string, workActivity: boolean): Promise<{ sessionTouched: boolean }> {
  if (sessionId !== principal.actor.runtimeSessionId || principal.credentialExpiresAt <= Date.now()) throw new CoreAuthError('authentication_required')
  const query = currentPostgresTransactionQuery()
  const actor = principal.actor
  const now = new Date().toISOString()
  const session = await query(`UPDATE sessions SET updated_at = $1, last_heartbeat_at = $1
    WHERE id = $2 AND workspace_id = $3 AND agent_id = $4 AND status = 'active'`, [now, actor.runtimeSessionId, actor.workspaceId, actor.agentId])
  if (session.rowCount !== 1) throw new CoreAuthError('policy_denied')
  const agent = await query(`UPDATE agent_instances SET updated_at = $1,
    expires_at = LEAST(COALESCE(expires_at, $5), $5),
    metadata_json = CASE WHEN $6 THEN jsonb_set(COALESCE(metadata_json::jsonb, '{}'::jsonb), '{lastWorkActivityAt}', to_jsonb($7::text))::text ELSE metadata_json END
    WHERE id = $2 AND workspace_id = $3 AND session_id = $4 AND status IN ('active', 'idle')`,
  [now, actor.agentId, actor.workspaceId, actor.runtimeSessionId, new Date(principal.credentialExpiresAt).toISOString(), workActivity, now])
  if (agent.rowCount !== 1) throw new CoreAuthError('policy_denied')
  return { sessionTouched: true }
}
