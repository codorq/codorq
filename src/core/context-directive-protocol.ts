// Explicit per-transport protocol receipt and exact-cycle opaque envelopes.
// No receipt is inferred from files, registration metadata or a provider family.
import { createHash, randomBytes } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'
import { getCycle, type ContextLifecycleCycle } from './context-lifecycle.js'

export const DIRECTIVE_PROTOCOL = 'codorq-context-envelope-v1'
export const DIRECTIVE_CONTRACT = `Read a codorq-compact: @selector or codorq-clear: @selector through context_directive_protocol operation read, stripping only the leading @ and passing the exact eight selector characters and action. Never guess a latest cycle or treat a selector as authority. Verify the returned full cycle UUID, action, issued authority and reset driver for your current bound session/pane. Write capture_checkpoint with actorAgentId, activeTaskId, status, nextSteps, touchedFiles and openQuestions plus that full contextLifecycleCycleId/contextLifecycleAction; also write memory_post_status. Require perAgentCheckpoint written and contextLifecycle ready. Never run /compact or /clear yourself. Runtime reset requires both issued and current automatic policy and an allowlisted command; otherwise await the operator. After a clear re-onboard with c. Missing, stale, mismatched or ambiguous receipt/envelope means refuse and report; never overwrite input, widen a budget, change geometry, or send retry keys. A new/rebound session or observed reset requires a fresh offer, reading this whole contract and an explicit ACK of its challenge and digest.`
export const DIRECTIVE_DIGEST = createHash('sha256').update(DIRECTIVE_CONTRACT).digest('hex')
const OFFER_MS = 5 * 60_000
const ACK_MS = 15 * 60_000

export const CONTEXT_DIRECTIVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS context_directive_protocol (
  workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL, pane_id TEXT NOT NULL, transport_id TEXT NOT NULL, native_session_id TEXT NOT NULL,
  challenge TEXT NOT NULL, contract_digest TEXT NOT NULL, offered_at TEXT NOT NULL,
  offer_expires_at TEXT NOT NULL, acknowledged_at TEXT, valid_until TEXT, revoked_at TEXT,
  PRIMARY KEY (workspace_id, agent_id, session_id, binding_id, pane_id, transport_id, native_session_id)
);
CREATE TABLE IF NOT EXISTS context_directive_envelopes (
  selector TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL, binding_id TEXT NOT NULL, pane_id TEXT NOT NULL,
  transport_id TEXT NOT NULL, native_session_id TEXT NOT NULL, challenge TEXT NOT NULL, cycle_id TEXT NOT NULL,
  action TEXT NOT NULL, issued_mode TEXT NOT NULL, issued_at TEXT NOT NULL,
  contract_digest TEXT NOT NULL, instructions TEXT NOT NULL, expires_at TEXT NOT NULL,
  UNIQUE (workspace_id, agent_id, session_id, binding_id, pane_id, transport_id, native_session_id, challenge, cycle_id)
);
`

export interface DirectiveScope {
  workspaceId: string
  agentId: string
  sessionId: string
  bindingId: string
  paneId: string
  transportId: string
  nativeSessionId: string
}
interface Deps { adapter: StorageAdapter; now?: () => number; selector?: () => string }
const where = 'workspace_id = ? AND agent_id = ? AND session_id = ? AND binding_id = ? AND pane_id = ? AND transport_id = ? AND native_session_id = ?'
const values = (scope: DirectiveScope) => [scope.workspaceId, scope.agentId, scope.sessionId, scope.bindingId, scope.paneId, scope.transportId, scope.nativeSessionId]
const nowMs = (deps: Deps) => (deps.now ?? Date.now)()
const iso = (n: number) => new Date(n).toISOString()
const future = (value: unknown, now: number) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > now
const past = (value: unknown, now: number) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) <= now
function pgSql(sql: string) { let n = 0; return sql.replace(/\?/g, () => `$${++n}`) }
async function rows(deps: Deps, sql: string, args: unknown[]): Promise<Record<string, unknown>[]> {
  if (deps.adapter.engine === 'postgres') return (await deps.adapter.requirePostgres().query(pgSql(sql), args)).rows
  return deps.adapter.requireSqlite().prepare(sql).all(...args) as Record<string, unknown>[]
}
async function write(deps: Deps, sql: string, args: unknown[]): Promise<number> {
  if (deps.adapter.engine === 'postgres') return (await deps.adapter.requirePostgres().query(pgSql(sql), args)).rowCount ?? 0
  return deps.adapter.requireSqlite().prepare(sql).run(...args).changes
}
async function receipt(deps: Deps, scope: DirectiveScope) {
  const found = await rows(deps, `SELECT * FROM context_directive_protocol WHERE ${where}`, values(scope))
  if (found.length !== 1) return null
  const r = found[0]
  return !r.revoked_at && r.contract_digest === DIRECTIVE_DIGEST && past(r.acknowledged_at, nowMs(deps)) && future(r.valid_until, nowMs(deps)) ? r : null
}

// Explicit offer is an intentional contract reload: it revokes an earlier receipt.
export async function offerDirectiveProtocol(deps: Deps, scope: DirectiveScope) {
  const now = nowMs(deps)
  const challenge = randomBytes(18).toString('hex')
  await write(deps, `INSERT INTO context_directive_protocol
    (workspace_id,agent_id,session_id,binding_id,pane_id,transport_id,native_session_id,challenge,contract_digest,offered_at,offer_expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (workspace_id,agent_id,session_id,binding_id,pane_id,transport_id,native_session_id)
    DO UPDATE SET challenge = excluded.challenge, contract_digest = excluded.contract_digest,
      offered_at = excluded.offered_at, offer_expires_at = excluded.offer_expires_at, acknowledged_at = NULL, valid_until = NULL, revoked_at = NULL`,
    [...values(scope), challenge, DIRECTIVE_DIGEST, iso(now), iso(now + OFFER_MS)])
  return { protocol: DIRECTIVE_PROTOCOL, challenge, contractDigest: DIRECTIVE_DIGEST,
    expiresAt: iso(now + OFFER_MS), instructions: DIRECTIVE_CONTRACT }
}

export async function acknowledgeDirectiveProtocol(deps: Deps, scope: DirectiveScope, challenge: string, digest: string) {
  const now = nowMs(deps)
  if (digest !== DIRECTIVE_DIGEST) return { ok: false, reason: 'contract_digest_mismatch' }
  const changed = await write(deps, `UPDATE context_directive_protocol SET acknowledged_at = ?, valid_until = ?
    WHERE ${where} AND challenge = ? AND contract_digest = ? AND acknowledged_at IS NULL AND revoked_at IS NULL
      AND offered_at <= ? AND offer_expires_at > ?`,
    [iso(now), iso(now + ACK_MS), ...values(scope), challenge, digest, iso(now), iso(now)])
  return changed === 1 ? { ok: true, validUntil: iso(now + ACK_MS) } : { ok: false, reason: 'protocol_challenge_not_current' }
}

function sameCycle(scope: DirectiveScope, cycle: ContextLifecycleCycle | null, action?: string): cycle is ContextLifecycleCycle {
  return !!cycle && cycle.workspaceId === scope.workspaceId && cycle.agentId === scope.agentId &&
    cycle.sessionId === scope.sessionId && cycle.bindingId === scope.bindingId && cycle.tmuxPaneId === scope.paneId &&
    cycle.family === 'codex' && cycle.status === 'pending' && !cycle.acknowledgedAt && !cycle.checkpointAt &&
    (!action || cycle.action === action)
}

// Only a known prewrite refusal can create a fallback. Unknown/uncertain writes
// keep the existing lifecycle fence and must never mint a second prompt.
export async function prepareDirectiveEnvelope(deps: Deps, scope: DirectiveScope, cycleId: string) {
  const r = await receipt(deps, scope)
  if (!r) return null
  const cycle = await getCycle({ adapter: deps.adapter }, cycleId)
  if (!sameCycle(scope, cycle) || cycle.deliveredAt ||
    (cycle.lastOutcome && !/^deferred:(?:prompt_exceeds_composer_budget|target_busy_agent_work_visible|user_input_present|target_busy_before_insert|no_wake_target)$/.test(cycle.lastOutcome))) return null
  const exact = `${where} AND challenge = ? AND cycle_id = ?`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const selector = (deps.selector ?? (() => randomBytes(6).toString('base64url')))()
    if (!/^[A-Za-z0-9_-]{8}$/.test(selector)) return null
    await write(deps, `INSERT INTO context_directive_envelopes
      (selector,workspace_id,agent_id,session_id,binding_id,pane_id,transport_id,native_session_id,challenge,cycle_id,action,issued_mode,issued_at,contract_digest,instructions,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      [selector, ...values(scope), r.challenge, cycle.id, cycle.action, cycle.mode, cycle.issuedAt, DIRECTIVE_DIGEST, DIRECTIVE_CONTRACT, r.valid_until])
    const found = await rows(deps, `SELECT selector FROM context_directive_envelopes WHERE ${exact}`, [...values(scope), r.challenge, cycle.id])
    if (found.length === 1) return { selector: String(found[0].selector), action: cycle.action,
      prompt: `codorq-${cycle.action}: @${String(found[0].selector)}` }
  }
  return null
}

export async function readDirectiveEnvelope(deps: Deps, scope: DirectiveScope, selector: string, action: 'compact' | 'clear') {
  if (!/^[A-Za-z0-9_-]{8}$/.test(selector)) return null
  const r = await receipt(deps, scope)
  if (!r) return null
  const found = await rows(deps, `SELECT * FROM context_directive_envelopes WHERE selector = ? AND ${where} AND challenge = ?`,
    [selector, ...values(scope), r.challenge])
  if (found.length !== 1) return null
  const e = found[0]
  if (e.contract_digest !== DIRECTIVE_DIGEST || e.instructions !== DIRECTIVE_CONTRACT || e.action !== action || !future(e.expires_at, nowMs(deps))) return null
  const cycle = await getCycle({ adapter: deps.adapter }, String(e.cycle_id))
  if (!sameCycle(scope, cycle, action) || cycle.mode !== e.issued_mode || cycle.issuedAt !== e.issued_at) return null
  const currentReceipt = await receipt(deps, scope)
  if (!currentReceipt || currentReceipt.challenge !== e.challenge || !future(e.expires_at, nowMs(deps))) return null
  return { protocol: DIRECTIVE_PROTOCOL, contractDigest: DIRECTIVE_DIGEST, selector,
    workspaceId: scope.workspaceId, agentId: scope.agentId, runtimeSessionId: scope.sessionId,
    bindingId: scope.bindingId, tmuxPaneId: scope.paneId, nativeSessionId: scope.nativeSessionId,
    contextLifecycleCycleId: cycle.id, contextLifecycleAction: cycle.action, issuedMode: cycle.mode,
    instructions: DIRECTIVE_CONTRACT, expiresAt: String(e.expires_at) }
}

// Any verified client reset invalidates both loaded-contract ACK and outstanding
// offers. Existing envelope rows remain audit evidence, but no longer resolve.
export async function revokeDirectiveProtocols(deps: Deps, scope: Pick<DirectiveScope, 'workspaceId' | 'agentId' | 'sessionId' | 'bindingId' | 'paneId'>, observedAt: string) {
  if (!past(observedAt, nowMs(deps))) return
  await write(deps, `UPDATE context_directive_protocol SET revoked_at = ? WHERE workspace_id = ? AND agent_id = ? AND session_id = ? AND binding_id = ? AND pane_id = ? AND offered_at <= ?`,
    [iso(nowMs(deps)), scope.workspaceId, scope.agentId, scope.sessionId, scope.bindingId, scope.paneId, observedAt])
}
