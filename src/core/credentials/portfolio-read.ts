import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'
import { createCredentialPortfolioPostgresReader } from './portfolio-postgres.js'
import { readCredentialPortfolioSummary } from './portfolio-facts.js'

// Trusted service configuration is separate from public tool arguments. The
// caller supplies its existing canonical resolved TTL; no default lives here.
export async function readCoreCredentialPortfolio(
  input: { listId: string; workspaceId?: string; rowLimit?: number; sampleLimit?: number },
  configured: { engine: string; agentHeartbeatTtlMs: number; now?: () => number }
) {
  const principal = currentCorePrincipal()
  if (!principal) throw new CoreAuthError('authentication_required')
  if (configured.engine !== 'postgres' || !Number.isFinite(configured.agentHeartbeatTtlMs) || configured.agentHeartbeatTtlMs <= 0) throw new CoreAuthError('policy_denied')
  const scope = { listId: input.listId, workspaceId: input.workspaceId ?? principal.actor.workspaceId, namespace: principal.actor.namespace }
  if (scope.workspaceId !== principal.actor.workspaceId || scope.listId !== `${scope.namespace}::workspace-${scope.workspaceId}`) throw new CoreAuthError('scope_denied')
  const reader = createCredentialPortfolioPostgresReader({ ttlMs: configured.agentHeartbeatTtlMs, now: configured.now })
  return readCredentialPortfolioSummary(reader, scope, { rowLimit: input.rowLimit, sampleLimit: input.sampleLimit })
}
