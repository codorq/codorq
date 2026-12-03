import { boundedCorePostgresRows, CORE_QUERY_MAX_BYTES } from './bounded-query.js'
import { currentCorePrincipal } from './execution-context.js'
import { PostgresCredentialTransaction } from './postgres-store.js'
import { CoreAuthError, type CorePrincipal, type CredentialTransaction } from './types.js'
import { parseGlobalAgentFamilyPolicy, parseWorkspaceAgentFamilyPolicy, evaluateEffectiveAgentFamilyPolicy, type EffectiveAgentFamilyPolicy, EXECUTION_AGENT_FAMILIES } from '../agent-family-policy.js'
import type { OperatorHoldRecord } from '../operator-holds.js'
import type { WorkspaceRecord } from '../workspaces.js'
import type { RuntimeSessionRecord } from '../terminal-binding-types.js'

export type BriefPolicyWorkspace = Pick<WorkspaceRecord, 'id' | 'namespace' | 'title' | 'status' | 'metadata' | 'operatorHolds'>
export type BriefOwnSession = Pick<RuntimeSessionRecord, 'sessionId' | 'agentId' | 'workspaceId' | 'status'>
export interface CoreBriefContext {
  workspace: BriefPolicyWorkspace
  ownSession: BriefOwnSession
  effectiveFamilyPolicy: EffectiveAgentFamilyPolicy
}

// Exact accepted074 SQL. No model-facing SQL, pool, schema or hydration surface.
export const CORE_BRIEF_CONTEXT_SQL = [
  `SELECT id AS "installationId", restore_generation::text AS "installationGeneration",
       format, minimum_reader AS "minimumReader"
FROM core_auth_installations WHERE id = $1 LIMIT 2`,
  `SELECT w.id AS "workspaceId", w.namespace, w.title, w.status,
 (w.metadata_json IS NULL OR w.metadata_json IS JSON OBJECT) AS "metadataValid",
 CASE WHEN w.metadata_json IS NULL THEN true
  WHEN w.metadata_json IS JSON OBJECT THEN
   (NOT (w.metadata_json::jsonb ? 'workspaceId') OR w.metadata_json::jsonb->'workspaceId' = to_jsonb($1::text))
   AND (NOT (w.metadata_json::jsonb ? 'namespace') OR w.metadata_json::jsonb->'namespace' = to_jsonb($2::text))
  ELSE false END AS "scopeValid",
 CASE WHEN w.metadata_json IS NULL THEN true
  WHEN w.metadata_json IS JSON OBJECT THEN
   (w.metadata_json::jsonb->'familyPauses' IS NULL OR w.metadata_json::jsonb->'familyPauses' = 'null'::jsonb OR jsonb_typeof(w.metadata_json::jsonb->'familyPauses') = 'object')
   AND (w.metadata_json::jsonb->'capacitySuppressions' IS NULL OR w.metadata_json::jsonb->'capacitySuppressions' = 'null'::jsonb OR jsonb_typeof(w.metadata_json::jsonb->'capacitySuppressions') = 'object')
   AND (w.metadata_json::jsonb->'agentFamilyPolicy' IS NULL OR w.metadata_json::jsonb->'agentFamilyPolicy' = 'null'::jsonb OR jsonb_typeof(w.metadata_json::jsonb->'agentFamilyPolicy') = 'object')
  ELSE false END AS "policyRootsValid",
 CASE WHEN w.metadata_json IS JSON OBJECT THEN
  jsonb_build_object(
   'agentFamilyPolicy', jsonb_build_object(
    'codex', w.metadata_json::jsonb->'agentFamilyPolicy'->'codex',
    'claude', w.metadata_json::jsonb->'agentFamilyPolicy'->'claude',
    'antigravity', w.metadata_json::jsonb->'agentFamilyPolicy'->'antigravity',
    'opencode', w.metadata_json::jsonb->'agentFamilyPolicy'->'opencode'),
   'familyPauses', jsonb_build_object($4::text, w.metadata_json::jsonb->'familyPauses'->($4::text)),
   'capacitySuppressions', jsonb_build_object(
    'family:' || $4::text, w.metadata_json::jsonb->'capacitySuppressions'->('family:' || $4::text),
    'agent:' || $3::text, w.metadata_json::jsonb->'capacitySuppressions'->('agent:' || $3::text)))
 ELSE '{}'::jsonb END AS "policyMetadata"
FROM workspaces w WHERE w.id = $1 AND w.namespace = $2 LIMIT 2`,
  `SELECT s.id AS "sessionId", s.agent_id AS "agentId", s.workspace_id AS "workspaceId", s.status
FROM sessions s JOIN agent_instances ai ON ai.id = s.agent_id AND ai.workspace_id = s.workspace_id
JOIN workspaces w ON w.id = ai.workspace_id AND w.namespace = $2
WHERE s.id = $4 AND s.agent_id = $3 AND s.workspace_id = $1
  AND ai.session_id = $4 AND ai.family = $5 AND ai.status IN ('active','idle')
  AND s.status = 'active'
LIMIT 2`,
  `SELECT CASE WHEN value IS JSON OBJECT THEN
 jsonb_build_object('codex', value::jsonb->'codex', 'claude', value::jsonb->'claude',
                    'antigravity', value::jsonb->'antigravity', 'opencode', value::jsonb->'opencode')
 ELSE '{}'::jsonb END AS "globalPolicy",
 (value IS NULL OR value IS JSON OBJECT) AS "metadataValid"
FROM schema_meta WHERE key = 'agent_family_policy:global' LIMIT 2`,
  `WITH current_members AS MATERIALIZED (
 SELECT m.workspace_id AS "workspaceId", m.group_id AS "groupId",
        g.id AS "joinedGroupId", g.archived_at AS "archivedAt"
 FROM workspace_group_members m LEFT JOIN workspace_groups g ON g.id = m.group_id
 JOIN workspaces w ON w.id = m.workspace_id AND w.namespace = $2
 WHERE m.workspace_id = $1 ORDER BY m.group_id ASC LIMIT 257
), relevant_holds AS MATERIALIZED (
 SELECT h.id, h.scope, h.scope_id AS "scopeId", h.families_json AS "familiesJson", h.state,
        h.reason, h.actor, h.created_at AS "createdAt", h.updated_at AS "updatedAt",
        h.expires_at AS "expiresAt", h.ended_at AS "endedAt", h.end_reason AS "endReason"
 FROM operator_holds h WHERE h.ended_at IS NULL AND (
  h.scope = 'runtime' OR (h.scope = 'workspace' AND h.scope_id = $1)
  OR (h.scope = 'group' AND h.scope_id IN (
   SELECT "groupId" FROM current_members WHERE "joinedGroupId" = "groupId" AND "archivedAt" IS NULL)))
 ORDER BY h.created_at ASC, h.id ASC LIMIT 257
), context_rows AS (
 SELECT 'membership'::text AS kind, m."workspaceId", m."groupId", m."joinedGroupId", m."archivedAt",
        NULL::text AS id, NULL::text AS scope, NULL::text AS "scopeId", NULL::text AS "familiesJson",
        NULL::text AS state, NULL::text AS reason, NULL::text AS actor,
        NULL::text AS "createdAt", NULL::text AS "updatedAt", NULL::text AS "expiresAt",
        NULL::text AS "endedAt", NULL::text AS "endReason"
 FROM current_members m
 UNION ALL
 SELECT 'hold'::text, $1::text, NULL::text, NULL::text, NULL::text,
        h.id, h.scope, h."scopeId", h."familiesJson", h.state, h.reason, h.actor,
        h."createdAt", h."updatedAt", h."expiresAt", h."endedAt", h."endReason"
 FROM relevant_holds h
)
SELECT kind, "workspaceId", "groupId", "joinedGroupId", "archivedAt",
       id, scope, "scopeId", "familiesJson", state, reason, actor,
       "createdAt", "updatedAt", "expiresAt", "endedAt", "endReason"
FROM context_rows
ORDER BY kind ASC, "createdAt" ASC NULLS FIRST, id ASC NULLS FIRST, "groupId" ASC NULLS FIRST
LIMIT 257`,
] as const
export const CORE_BRIEF_CONTEXT_COLUMNS = [
  ['installationId', 'installationGeneration', 'format', 'minimumReader'],
  ['workspaceId', 'namespace', 'title', 'status', 'metadataValid', 'scopeValid', 'policyRootsValid', 'policyMetadata'],
  ['sessionId', 'agentId', 'workspaceId', 'status'],
  ['globalPolicy', 'metadataValid'],
  ['kind', 'workspaceId', 'groupId', 'joinedGroupId', 'archivedAt', 'id', 'scope', 'scopeId', 'familiesJson', 'state', 'reason', 'actor', 'createdAt', 'updatedAt', 'expiresAt', 'endedAt', 'endReason']
] as const

function deny(): never { throw new CoreAuthError('policy_denied') }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) deny()
  return value as Record<string, unknown>
}
function keys(row: Record<string, unknown>, allowed: readonly string[], required = false) {
  if (Object.keys(row).some(key => !allowed.includes(key)) || required && allowed.some(key => !Object.hasOwn(row, key))) deny()
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value) deny()
  return value
}
function date(value: unknown): string {
  const result = text(value)
  if (!Number.isFinite(Date.parse(result))) deny()
  return result
}
function optionalText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string') deny()
  return value || undefined
}
function nullableObject(value: unknown): Record<string, unknown> {
  return value === null || value === undefined ? {} : record(value)
}
function policyEntries(value: unknown, mode: 'global' | 'workspace') {
  const entries = nullableObject(value)
  keys(entries, EXECUTION_AGENT_FAMILIES)
  for (const [family, raw] of Object.entries(entries)) {
    if (raw === null || raw === undefined) continue
    const entry = record(raw)
    keys(entry, ['family', mode === 'global' ? 'enabled' : 'mode', 'reason', 'updatedAt', 'updatedBy'])
    if (entry.family !== undefined && entry.family !== family) deny()
    if (mode === 'global' && entry.enabled !== undefined && typeof entry.enabled !== 'boolean') deny()
    if (mode === 'workspace' && entry.mode !== undefined && !['inherit', 'enabled', 'disabled'].includes(String(entry.mode))) deny()
    for (const key of ['reason', 'updatedAt', 'updatedBy']) if (entry[key] !== undefined && typeof entry[key] !== 'string') deny()
    if (entry.updatedAt !== undefined) date(entry.updatedAt)
  }
  return entries
}
function policyMetadata(value: unknown, principal: CorePrincipal) {
  const metadata = record(value)
  keys(metadata, ['agentFamilyPolicy', 'familyPauses', 'capacitySuppressions'])
  policyEntries(metadata.agentFamilyPolicy, 'workspace')
  const pauses = nullableObject(metadata.familyPauses)
  keys(pauses, [principal.actor.family])
  const pause = pauses[principal.actor.family]
  if (pause !== undefined && pause !== null && typeof pause !== 'boolean') {
    const entry = record(pause)
    keys(entry, ['paused', 'reason', 'until', 'updatedAt', 'updatedBy'])
    if (entry.paused !== undefined && typeof entry.paused !== 'boolean') deny()
    for (const key of ['reason', 'until', 'updatedAt', 'updatedBy']) if (entry[key] !== undefined && typeof entry[key] !== 'string') deny()
    for (const key of ['until', 'updatedAt']) if (entry[key] !== undefined) date(entry[key])
  }
  const capacities = nullableObject(metadata.capacitySuppressions)
  const familyKey = `family:${principal.actor.family}`
  const agentKey = `agent:${principal.actor.agentId}`
  keys(capacities, [familyKey, agentKey])
  for (const [key, raw] of Object.entries(capacities)) {
    if (raw === null || raw === undefined) continue
    const entry = record(raw)
    keys(entry, ['active', 'clearRequired', 'provider', 'kind', 'scope', 'family', 'agentId', 'reason', 'sourceClass', 'evidenceHash', 'detectedAt', 'nextRetryAt', 'fingerprint'])
    for (const field of ['active', 'clearRequired']) if (entry[field] !== undefined && typeof entry[field] !== 'boolean') deny()
    for (const field of ['provider', 'kind', 'scope', 'family', 'agentId', 'reason', 'sourceClass', 'evidenceHash', 'detectedAt', 'nextRetryAt', 'fingerprint']) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') deny()
    }
    for (const field of ['detectedAt', 'nextRetryAt']) if (entry[field] !== undefined) date(entry[field])
    if (entry.active === true && entry.sourceClass === 'provider_error_line') {
      for (const field of ['provider', 'kind', 'family', 'reason', 'detectedAt', 'fingerprint']) text(entry[field])
      if (entry.family !== principal.actor.family || entry.scope !== (key === agentKey ? 'agent' : 'family')) deny()
      if (entry.agentId !== undefined && entry.agentId !== principal.actor.agentId) deny()
    }
  }
  return metadata
}

// Exported strict decoder is shared with source fixtures; it does not confer authority.
export function decodeCoreBriefContext(pages: readonly (readonly unknown[])[], principal: CorePrincipal, installationGeneration: number): CoreBriefContext {
  if (pages.length !== 5 || pages.some(page => !Array.isArray(page) || page.length > 256) ||
    Buffer.byteLength(JSON.stringify(pages)) > CORE_QUERY_MAX_BYTES) deny()
  const rows = pages.map((page, index) => page.map(value => {
    const row = record(value)
    keys(row, CORE_BRIEF_CONTEXT_COLUMNS[index], true)
    return row
  }))
  if (rows.slice(0, 4).some(page => page.length !== 1)) deny()
  const [installation, workspace, session, global] = rows.slice(0, 4).map(page => page[0])
  if (installation.installationId !== principal.actor.installationId || installation.format !== 1 || installation.minimumReader !== 1 ||
    typeof installation.installationGeneration !== 'string' || !/^[1-9][0-9]*$/.test(installation.installationGeneration) ||
    !Number.isSafeInteger(installationGeneration) || String(installationGeneration) !== installation.installationGeneration) deny()
  if (workspace.workspaceId !== principal.actor.workspaceId || workspace.namespace !== principal.actor.namespace ||
    workspace.metadataValid !== true || workspace.scopeValid !== true || workspace.policyRootsValid !== true ||
    !['active', 'paused', 'draining'].includes(String(workspace.status))) deny()
  if (session.sessionId !== principal.actor.runtimeSessionId || session.agentId !== principal.actor.agentId ||
    session.workspaceId !== principal.actor.workspaceId || session.status !== 'active' || global.metadataValid !== true) deny()
  const metadata = policyMetadata(workspace.policyMetadata, principal)
  const globalEntries = policyEntries(global.globalPolicy, 'global')
  const memberIds = new Set<string>()
  const activeGroups = new Set<string>()
  const holds: OperatorHoldRecord[] = []
  const holdIds = new Set<string>()
  for (const row of rows[4]) {
    if (row.workspaceId !== principal.actor.workspaceId || !['membership', 'hold'].includes(String(row.kind))) deny()
    if (row.kind !== 'membership') continue
    const id = text(row.groupId)
    if (row.joinedGroupId !== id || memberIds.has(id)) deny()
    memberIds.add(id)
    if (row.archivedAt === null) activeGroups.add(id)
    else date(row.archivedAt)
    for (const key of CORE_BRIEF_CONTEXT_COLUMNS[4].slice(5)) if (row[key] !== null) deny()
  }
  for (const row of rows[4]) {
    if (row.kind !== 'hold') continue
    for (const key of ['groupId', 'joinedGroupId', 'archivedAt']) if (row[key] !== null) deny()
    const id = text(row.id)
    if (holdIds.has(id) || row.endedAt !== null || row.endReason !== null) deny()
    holdIds.add(id)
    const scope = row.scope
    if (scope !== 'runtime' && scope !== 'workspace' && scope !== 'group') deny()
    if (scope === 'runtime' ? row.scopeId !== null : scope === 'workspace' ? row.scopeId !== principal.actor.workspaceId : !activeGroups.has(text(row.scopeId))) deny()
    if (row.state !== 'draining' && row.state !== 'paused') deny()
    let families: string[] | null = null
    if (row.familiesJson !== null) {
      let parsed: unknown
      try { parsed = JSON.parse(text(row.familiesJson)) } catch { deny() }
      if (!Array.isArray(parsed) || parsed.some(value => typeof value !== 'string' || !value)) deny()
      families = parsed.length ? parsed.map(value => text(value)) : null
    }
    holds.push({ id, scope, scopeId: row.scopeId === null ? null : text(row.scopeId), families, state: row.state,
      reason: optionalText(row.reason), actor: text(row.actor), createdAt: date(row.createdAt), updatedAt: date(row.updatedAt),
      expiresAt: row.expiresAt === null ? undefined : date(row.expiresAt) })
  }
  return {
    workspace: { id: text(workspace.workspaceId), namespace: text(workspace.namespace), title: text(workspace.title),
      status: workspace.status as BriefPolicyWorkspace['status'], metadata, operatorHolds: holds },
    ownSession: { sessionId: text(session.sessionId), agentId: text(session.agentId), workspaceId: text(session.workspaceId), status: 'active' },
    effectiveFamilyPolicy: evaluateEffectiveAgentFamilyPolicy(parseGlobalAgentFamilyPolicy(globalEntries), parseWorkspaceAgentFamilyPolicy(metadata.agentFamilyPolicy))
  }
}

export async function readCoreBriefContext(transaction: CredentialTransaction, principal: CorePrincipal): Promise<CoreBriefContext> {
  const assertCurrent = () => {
    if (currentCorePrincipal() !== principal || principal.actor.mode !== 'core-credential' || !Number.isFinite(principal.credentialExpiresAt) || principal.credentialExpiresAt <= Date.now()) throw new CoreAuthError('authentication_required')
    if (!principal.scopes.includes('work:read')) throw new CoreAuthError('scope_denied')
  }
  assertCurrent()
  if (!(transaction instanceof PostgresCredentialTransaction)) deny()
  transaction.assertExternalFenceCurrent()
  const a = principal.actor
  const args = [[a.installationId], [a.workspaceId, a.namespace, a.agentId, a.family],
    [a.workspaceId, a.namespace, a.agentId, a.runtimeSessionId, a.family], [], [a.workspaceId, a.namespace]]
  const pages: unknown[][] = []
  for (let index = 0; index < CORE_BRIEF_CONTEXT_SQL.length; index++) {
    assertCurrent()
    pages.push(await boundedCorePostgresRows<unknown>(CORE_BRIEF_CONTEXT_SQL[index], args[index], CORE_BRIEF_CONTEXT_COLUMNS[index]))
    assertCurrent()
    if (Buffer.byteLength(JSON.stringify(pages)) > CORE_QUERY_MAX_BYTES) deny()
  }
  const result = decodeCoreBriefContext(pages, principal, transaction.installationGeneration)
  transaction.assertExternalFenceCurrent()
  assertCurrent()
  return result
}
