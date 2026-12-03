import { CORE_QUERY_MAX_BYTES, CORE_QUERY_TIMEOUT_MS } from './bounded-query.js'
import { EXECUTION_AGENT_FAMILIES } from '../agent-family-policy.js'
import { lockOperatorPolicy } from '../../db/operator-policy-fence.js'
import { readWorkspaceFamilyPause } from '../scheduler-assignment.js'
import { AGENT_ROLES } from '../../agents.js'
import { evaluateEffectiveAgentFamilyPolicy, parseGlobalAgentFamilyPolicy, parseWorkspaceAgentFamilyPolicy } from '../agent-family-policy.js'
import { CoreAuthError, type CoreActor, type CoreCredential, type CredentialTransaction, type CurrentActorPolicy, type CoreMaterializationEvidence } from './types.js'
import { PostgresCredentialTransaction } from './postgres-store.js'

function record(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) return {}
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value
  } catch { throw new CoreAuthError('policy_denied') }
}

function postgres(tx: CredentialTransaction): PostgresCredentialTransaction {
  if (!(tx instanceof PostgresCredentialTransaction)) throw new CoreAuthError('policy_denied')
  return tx
}

// Policy admission precedes withCoreExecution. Keep this closed reader on the
// exact supplied transaction, rather than borrowing or fabricating a principal.
// Every lookup is unique: a second row is an ambiguity sentinel, never a page.
type PolicyRead = (sql: string, args: unknown[], columns: readonly string[]) => Promise<any[]>

async function createPolicyReader(tx: PostgresCredentialTransaction) {
  const query = async (sql: string, args: unknown[] = []) => {
    try { return await tx.query(sql, args) }
    catch (error) {
      if ((error as { code?: string })?.code === '57014') throw new CoreAuthError('policy_denied')
      throw error
    }
  }
  const timeout = await query(`SELECT set_config('statement_timeout',
    (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text || 'ms', true) AS configured,
    (CASE WHEN setting::bigint = 0 THEN ${CORE_QUERY_TIMEOUT_MS} ELSE LEAST(setting::bigint, ${CORE_QUERY_TIMEOUT_MS}) END)::text AS configured_ms
    FROM pg_settings WHERE name = 'statement_timeout'`)
  const milliseconds = Number(timeout.rows[0]?.configured_ms)
  if (timeout.rows.length !== 1 || !Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > CORE_QUERY_TIMEOUT_MS) throw new CoreAuthError('policy_denied')
  const read: PolicyRead = async (sql, args, columns) => {
    if (!columns.length || columns.length > 64 || columns.some(key => !/^[A-Za-z][A-Za-z0-9_]*$/.test(key))) throw new CoreAuthError('policy_denied')
    const overhead = 3 + columns.reduce((total, key) => total + Buffer.byteLength(JSON.stringify(key)) + 8, 0)
    const rawBytes = columns.map(key => `COALESCE(octet_length(c."${key}"::text)::bigint, 0)`).join(' + ')
    const result = await query(`WITH core_policy_rows AS MATERIALIZED (
      SELECT core_policy_source.* FROM (${sql}) core_policy_source LIMIT 2
    ), core_policy_budget AS (
      SELECT count(*) AS row_count, COALESCE(sum(6 * (${rawBytes}) + ${overhead}), 0) AS byte_count FROM core_policy_rows c
    ) SELECT row_count::text, byte_count::text,
      CASE WHEN row_count <= 1 AND byte_count <= ${CORE_QUERY_MAX_BYTES}
        THEN COALESCE((SELECT json_agg(c) FROM core_policy_rows c), '[]'::json)
        ELSE NULL END AS payload FROM core_policy_budget`, args)
    const row = result.rows[0]
    if (typeof row?.row_count !== 'string' || !/^\d+$/.test(row.row_count) || typeof row?.byte_count !== 'string' || !/^\d+$/.test(row.byte_count)) throw new CoreAuthError('policy_denied')
    const count = Number(row.row_count)
    const bytes = Number(row.byte_count)
    if (result.rows.length !== 1 || !Number.isSafeInteger(count) || count < 0 || count > 1 ||
      !Number.isSafeInteger(bytes) || bytes < 0 || bytes > CORE_QUERY_MAX_BYTES ||
      !Array.isArray(row.payload) || row.payload.length !== count || Buffer.byteLength(JSON.stringify(row.payload)) > CORE_QUERY_MAX_BYTES) throw new CoreAuthError('policy_denied')
    return row.payload
  }
  return { read, query }
}

// Only static, trusted columns/keys enter this projection. Preserve whole policy
// entries for the canonical interpreters, excluding unrelated root metadata.
function projectPolicyMetadata(column: string, keys: readonly string[]): string {
  return `CASE WHEN ${column} IS NULL THEN '{}' WHEN ${column} IS JSON OBJECT
    THEN json_build_object(${keys.map(key => `'${key}', ${column}::json -> '${key}'`).join(', ')})::text
    ELSE NULL END`
}

async function lockWorkspacePolicy(tx: PostgresCredentialTransaction, actor: CoreActor) {
  const { read, query } = await createPolicyReader(tx)
  // Timeout is narrowed BEFORE waiting for the shared policy fence. Current row
  // locks still serialize role/pause updates, without the service policy cache.
  await lockOperatorPolicy(query as PostgresCredentialTransaction['query'], 'read')
  const workspaces = await read(`SELECT id, namespace, status,
    ${projectPolicyMetadata('metadata_json', ['agentFamilyPolicy', 'familyPauses'])} AS metadata_json,
    (metadata_json IS NULL OR metadata_json IS JSON OBJECT) AS metadata_valid
    FROM workspaces WHERE id = $1 FOR SHARE`, [actor.workspaceId], ['id', 'namespace', 'status', 'metadata_json', 'metadata_valid'])
  const globals = await read(`SELECT ${projectPolicyMetadata('value', EXECUTION_AGENT_FAMILIES)} AS value,
    (value IS NULL OR value IS JSON OBJECT) AS metadata_valid
    FROM schema_meta WHERE key = 'agent_family_policy:global' FOR SHARE`, [], ['value', 'metadata_valid'])
  const workspace = workspaces[0]
  const global = globals[0]
  if (!workspace || workspace.namespace !== actor.namespace || workspace.metadata_valid !== true || !global || global.metadata_valid !== true) throw new CoreAuthError('policy_denied')
  const effective = evaluateEffectiveAgentFamilyPolicy(parseGlobalAgentFamilyPolicy(record(global.value)), parseWorkspaceAgentFamilyPolicy(record(workspace.metadata_json).agentFamilyPolicy))
  const family = effective[actor.family as keyof typeof effective]
  if (!family) throw new CoreAuthError('policy_denied')
  return { workspace, read, familyEnabled: family.effective === true && !readWorkspaceFamilyPause({ metadata: record(workspace.metadata_json) }, actor.family) }
}

function roles(raw: unknown): string[] {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!Array.isArray(value) || !value.length || value.some(role => typeof role !== 'string' || !(AGENT_ROLES as readonly string[]).includes(role))) throw new Error()
    return value
  } catch { throw new CoreAuthError('policy_denied') }
}

export async function readCurrentCoreActorPolicy(transaction: CredentialTransaction, actor: CoreActor): Promise<CurrentActorPolicy> {
  const tx = postgres(transaction)
  const { workspace, familyEnabled, read } = await lockWorkspacePolicy(tx, actor)
  const agent = (await read(`SELECT id, workspace_id, family, role_json, session_id, status,
    ${projectPolicyMetadata('metadata_json', ['paused'])} AS metadata_json,
    (metadata_json IS NULL OR metadata_json IS JSON OBJECT) AS metadata_valid,
    (expires_at IS NULL OR expires_at > NOW()) AS unexpired FROM agent_instances WHERE id = $1 FOR UPDATE`,
  [actor.agentId], ['id', 'workspace_id', 'family', 'role_json', 'session_id', 'status', 'metadata_json', 'metadata_valid', 'unexpired']))[0]
  const session = (await read('SELECT id, workspace_id, agent_id, status FROM sessions WHERE id = $1 FOR UPDATE', [actor.runtimeSessionId], ['id', 'workspace_id', 'agent_id', 'status']))[0]
  if (!agent || agent.metadata_valid !== true || !session) throw new CoreAuthError('policy_denied')
  return {
    workspaceId: agent.workspace_id, namespace: workspace.namespace, agentId: agent.id,
    runtimeSessionId: agent.session_id, family: agent.family, roles: roles(agent.role_json),
    active: record(agent.metadata_json).paused !== true && ['active', 'idle'].includes(agent.status) && agent.unexpired === true && session.status === 'active' && session.id === actor.runtimeSessionId && session.agent_id === actor.agentId && session.workspace_id === actor.workspaceId,
    // Paused/draining workspaces retain scoped reads and safe handoff. Existing
    // workflow guards decide whether an owned transition is permitted. Their
    // hold/group reads remain stable behind the shared operator-policy fence.
    familyEnabled, workspaceAvailable: ['active', 'paused', 'draining'].includes(workspace.status)
  }
}

// Transport CAS and runtime-session binding share the authority transaction.
// There is no public selector-only restore, implicit session revival or liveness
// touch. A reconnect keeps the actor/session and absolute credential expiry.
export async function bindCurrentCoreSession(transaction: CredentialTransaction, credential: Readonly<CoreCredential>, previousTransportId: string | null): Promise<void> {
  const tx = postgres(transaction)
  const actor = credential.actor
  const policy = await readCurrentCoreActorPolicy(tx, actor)
  if (!policy.active || !policy.familyEnabled || !policy.workspaceAvailable || policy.agentId !== actor.agentId || policy.runtimeSessionId !== actor.runtimeSessionId || policy.workspaceId !== actor.workspaceId || policy.namespace !== actor.namespace || policy.family !== actor.family || !policy.roles.some(role => credential.roleCeiling.includes(role)) || !credential.transportId) throw new CoreAuthError('policy_denied')
  const changed = await tx.query(`UPDATE sessions SET mcp_transport_session_id = $1
    WHERE id = $2 AND agent_id = $3 AND workspace_id = $4 AND status = 'active'
      AND mcp_transport_session_id IS NOT DISTINCT FROM $5 RETURNING id`, [credential.transportId, actor.runtimeSessionId, actor.agentId, actor.workspaceId, previousTransportId])
  if (changed.rowCount !== 1) throw new CoreAuthError('binding_conflict')
}

// Called only by the authenticated private issuer at activation, on the registry
// transaction. It never invokes agent_register, provider launch or terminal probes.
export async function materializeCoreSession(transaction: CredentialTransaction, credential: Readonly<CoreCredential>): Promise<CoreMaterializationEvidence> {
  const tx = postgres(transaction)
  const actor = credential.actor
  const { workspace, familyEnabled, read } = await lockWorkspacePolicy(tx, actor)
  if (!familyEnabled || workspace.status !== 'active') throw new CoreAuthError('policy_denied')
  let agent = (await read('SELECT id, workspace_id, family, role_json, session_id, metadata_json FROM agent_instances WHERE id = $1 FOR UPDATE', [actor.agentId], ['id', 'workspace_id', 'family', 'role_json', 'session_id', 'metadata_json']))[0]
  const current = await tx.getActor(actor.agentId)
  if (agent) {
    if (record(agent.metadata_json).paused === true || agent.workspace_id !== actor.workspaceId || agent.family !== actor.family || credential.roleCeiling.some(role => !roles(agent.role_json).includes(role))) throw new CoreAuthError('enrollment_denied')
    const sameCoreConversation = current?.mode === 'core-credential' && current.runtimeSessionId === actor.runtimeSessionId && agent.session_id === actor.runtimeSessionId
    if (!sameCoreConversation && !credential.issuerPermissions.takeover) throw new CoreAuthError('enrollment_denied')
  } else {
    if (!credential.issuerPermissions.createActor) throw new CoreAuthError('enrollment_denied')
    await tx.query(`INSERT INTO agent_instances (id, workspace_id, family, display_name, role_json, session_id, status, registered_at, updated_at, expires_at, metadata_json)
      VALUES ($1, $2, $3, $1, $4, $5, 'active', NOW(), NOW(), NOW() + INTERVAL '8 hours', $6)`,
    [actor.agentId, actor.workspaceId, actor.family, JSON.stringify(credential.roleCeiling), actor.runtimeSessionId, JSON.stringify({ coreIdentity: true, nonTerminal: true, terminalMode: 'none' })])
    agent = { id: actor.agentId, session_id: actor.runtimeSessionId }
  }
  const session = (await read('SELECT id, workspace_id, agent_id, metadata_json FROM sessions WHERE id = $1 FOR UPDATE', [actor.runtimeSessionId], ['id', 'workspace_id', 'agent_id', 'metadata_json']))[0]
  if (session && (session.workspace_id !== actor.workspaceId || session.agent_id !== actor.agentId)) throw new CoreAuthError('enrollment_denied')
  if (agent.session_id && agent.session_id !== actor.runtimeSessionId) {
    await tx.query("UPDATE sessions SET status = 'replaced', mcp_transport_session_id = NULL, updated_at = NOW() WHERE id = $1 AND agent_id = $2", [agent.session_id, actor.agentId])
  }
  if (session) {
    const metadata = record(session.metadata_json)
    const previousTerminalController: Record<string, unknown> = {}
    for (const key of ['primaryPaneId', 'primaryWindowIndex', 'tmuxSessionName', 'tmuxPaneId', 'tmuxWindowIndex', 'tmuxPaneIndex', 'pid', 'processStartTime']) {
      if (metadata[key] !== undefined) previousTerminalController[key] = metadata[key]
      delete metadata[key]
    }
    if (Object.keys(previousTerminalController).length) metadata.previousTerminalController = previousTerminalController
    await tx.query("UPDATE sessions SET status = 'active', pid = NULL, process_start_time = NULL, host_id = $2, metadata_json = $3, mcp_transport_session_id = NULL, updated_at = NOW(), last_heartbeat_at = NOW() WHERE id = $1", [actor.runtimeSessionId, `core:${actor.installationId}`, JSON.stringify({ ...metadata, namespace: actor.namespace, coreIdentity: true })])
  } else {
    await tx.query(`INSERT INTO sessions (id, agent, agent_id, workspace_id, host_id, status, started_at, last_heartbeat_at, created_at, updated_at, metadata_json)
      VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW(), NOW(), NOW(), $6)`, [actor.runtimeSessionId, actor.family, actor.agentId, actor.workspaceId, `core:${actor.installationId}`, JSON.stringify({ namespace: actor.namespace, coreIdentity: true })])
  }
  await tx.query("UPDATE agent_instances SET session_id = $2, status = 'active', metadata_json = $3, expires_at = NOW() + INTERVAL '8 hours', updated_at = NOW() WHERE id = $1", [actor.agentId, actor.runtimeSessionId, JSON.stringify({ ...record(agent.metadata_json), coreIdentity: true, nonTerminal: true, terminalMode: 'none' })])
  // Core-only enrollment revokes old terminal reservations as data. It never
  // touches/kills a pane or grants new terminal control from a bearer.
  await tx.query("UPDATE terminal_bindings SET status = 'replaced', updated_at = NOW() WHERE workspace_id = $1 AND agent_id = $2 AND status IN ('live', 'stale')", [actor.workspaceId, actor.agentId])
  // Never touch task assignments/claims, phase, candidate, review/QA or source actors.
  // The authority's S1 fence requires a distinct explicit recovery transaction.
  return { previousRuntimeSessionId: agent.session_id && agent.session_id !== actor.runtimeSessionId ? agent.session_id : undefined }
}
