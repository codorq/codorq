import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'

export const PORTFOLIO_OBSERVATION_MAX_AGE_MS = 180000
export const PORTFOLIO_OBSERVATION_MAX_ROSTER = 256
export type PortfolioProbeResult = 'alive' | 'dead' | 'unknown'
export interface PortfolioObservationTarget {
  agentId: string
  sessionId: string
  pid: number
  workspaceId: string
  namespace: string
}
export interface PortfolioObservation extends PortfolioObservationTarget {
  result: PortfolioProbeResult
  observedAt: number
}

// Additive private-host migration source only; never executed on import/startup.
export const PORTFOLIO_OBSERVATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS core_portfolio_observations (
  workspace_id TEXT NOT NULL, namespace TEXT NOT NULL, agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL, pid INTEGER NOT NULL CHECK (pid > 0),
  result TEXT NOT NULL CHECK (result IN ('alive', 'dead', 'unknown')),
  observed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (workspace_id, namespace, agent_id)
);`

export function probePortfolioPid(pid: number, probe: (pid: number, signal: 0) => unknown): PortfolioProbeResult {
  try { probe(pid, 0); return 'alive' } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return code === 'EPERM' ? 'alive' : code === 'ESRCH' ? 'dead' : 'unknown'
  }
}

export function isFreshPortfolioObservation(observation: PortfolioObservation | null | undefined,
  target: PortfolioObservationTarget, now: number): boolean {
  return !!observation && observation.agentId === target.agentId && observation.sessionId === target.sessionId &&
    observation.pid === target.pid && observation.workspaceId === target.workspaceId && observation.namespace === target.namespace &&
    observation.result === 'alive' && Number.isFinite(observation.observedAt) && observation.observedAt <= now &&
    observation.observedAt > now - PORTFOLIO_OBSERVATION_MAX_AGE_MS
}

// Existing host maintenance tick port, deliberately unassembled/disabled. The
// host supplies a complete scoped roster and transaction-backed writer; never a
// model tool option. All validation precedes the first probe/write.
export async function writePortfolioObservations(scope: { workspaceId: string; namespace: string },
  targets: readonly PortfolioObservationTarget[], ports: {
    probe: (pid: number, signal: 0) => unknown
    write: (observations: readonly PortfolioObservation[]) => Promise<void>
    now: () => number
  }): Promise<void> {
  const assertHost = () => { if (currentCorePrincipal()) throw new CoreAuthError('policy_denied') }
  assertHost()
  const ids = new Set<string>()
  if (!scope.workspaceId || !scope.namespace || targets.length > PORTFOLIO_OBSERVATION_MAX_ROSTER) throw new CoreAuthError('policy_denied')
  for (const target of targets) {
    if (!target.agentId || !target.sessionId || ids.has(target.agentId) || !Number.isSafeInteger(target.pid) || target.pid <= 0 ||
      target.workspaceId !== scope.workspaceId || target.namespace !== scope.namespace) throw new CoreAuthError('policy_denied')
    ids.add(target.agentId)
  }
  const observations = targets.map(target => {
    assertHost()
    const result = probePortfolioPid(target.pid, ports.probe)
    const observedAt = ports.now()
    if (!Number.isFinite(observedAt)) throw new CoreAuthError('policy_denied')
    return { ...target, result, observedAt }
  })
  assertHost()
  await ports.write(observations)
  assertHost()
}

// One existing-host transaction statement. Recheck current session/PID at write
// time as well as at read time; late observations never attach to a successor.
export const PORTFOLIO_OBSERVATION_WRITE_SQL = `
INSERT INTO core_portfolio_observations (workspace_id, namespace, agent_id, session_id, pid, result, observed_at)
SELECT x."workspaceId", x.namespace, x."agentId", x."sessionId", x.pid, x.result,
  to_timestamp(x."observedAt" / 1000.0)
FROM jsonb_to_recordset($1::jsonb) AS x("workspaceId" TEXT, namespace TEXT, "agentId" TEXT,
  "sessionId" TEXT, pid INTEGER, result TEXT, "observedAt" DOUBLE PRECISION)
JOIN agent_instances ai ON ai.id = x."agentId" AND ai.session_id = x."sessionId"
  AND ai.workspace_id = x."workspaceId" AND ai.status = 'active'
JOIN workspaces w ON w.id = x."workspaceId" AND w.namespace = x.namespace
JOIN sessions s ON s.id = ai.session_id AND s.pid = x.pid AND s.status = 'active'
  AND s.agent_id = ai.id AND s.workspace_id = ai.workspace_id
WHERE ai.metadata_json IS NULL OR (jsonb_typeof(codorq_try_jsonb(ai.metadata_json)) = 'object'
  AND (codorq_try_jsonb(ai.metadata_json)->'namespace' IS NULL
    OR codorq_try_jsonb(ai.metadata_json)->>'namespace' = x.namespace)
  AND (codorq_try_jsonb(ai.metadata_json)->'workspaceId' IS NULL
    OR codorq_try_jsonb(ai.metadata_json)->>'workspaceId' = x."workspaceId"))
ON CONFLICT (workspace_id, namespace, agent_id) DO UPDATE SET session_id = EXCLUDED.session_id,
  pid = EXCLUDED.pid, result = EXCLUDED.result, observed_at = EXCLUDED.observed_at
WHERE core_portfolio_observations.observed_at <= EXCLUDED.observed_at`

export async function observePortfolioFromHost(scope: { workspaceId: string; namespace: string },
  targets: readonly PortfolioObservationTarget[], hostQuery: (sql: string, values: unknown[]) => Promise<unknown>,
  probe: (pid: number, signal: 0) => unknown = (pid, signal) => process.kill(pid, signal),
  now: () => number = Date.now): Promise<void> {
  await writePortfolioObservations(scope, targets, { probe, now, write: async observations => {
    if (currentCorePrincipal()) throw new CoreAuthError('policy_denied')
    await hostQuery(PORTFOLIO_OBSERVATION_WRITE_SQL, [JSON.stringify(observations)])
  } })
}
