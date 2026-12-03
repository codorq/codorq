import { z } from 'zod'
import { TaskStatusSchema } from '../../tasks/status.js'
import { compactTaskListItem } from '../../mcp/payload-compaction.js'
import { boundedCorePostgresRows } from './bounded-query.js'
import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'

// Same public arguments/default/cap as task_list_by_status. This closed reader
// produces its public compact page, never a partial full TaskRecord.
const inputSchema = z.object({
  workspaceId: z.string().min(1),
  status: TaskStatusSchema,
  limit: z.number().int().positive().max(200).optional(),
  assignedAgentId: z.string().min(1).optional()
})

function metadataScope(alias: 'l' | 't'): string {
  const json = `${alias}.metadata_json::json`
  return `(CASE WHEN ${alias}.metadata_json IS NULL THEN true
    WHEN ${alias}.metadata_json IS JSON OBJECT THEN
      (${json} -> 'workspaceId' IS NULL OR (json_typeof(${json} -> 'workspaceId') = 'string' AND ${json} ->> 'workspaceId' = w.id))
      AND (${json} -> 'namespace' IS NULL OR (json_typeof(${json} -> 'namespace') = 'string' AND ${json} ->> 'namespace' = w.namespace))
    ELSE false END)`
}

export async function readCoreTaskStatusListForMcp(args: Record<string, unknown>) {
  const principal = currentCorePrincipal()
  if (!principal) throw new CoreAuthError('authentication_required')
  const input = inputSchema.parse(args)
  if (input.workspaceId !== principal.actor.workspaceId || args.namespace !== undefined && args.namespace !== principal.actor.namespace) throw new CoreAuthError('scope_denied')
  const listId = `${principal.actor.namespace}::workspace-${principal.actor.workspaceId}`
  const scopeArgs = [listId, principal.actor.workspaceId, principal.actor.namespace]
  const ownership = 'l.id = $1 AND w.id = $2 AND w.namespace = $3'
  const join = "JOIN workspaces w ON l.id = w.namespace || '::workspace-' || w.id"
  const target = await boundedCorePostgresRows<{ id: string }>(`/* core_status_target */
    SELECT l.id FROM task_lists l ${join} WHERE ${ownership} AND ${metadataScope('l')}`, scopeArgs, ['id'])
  if (target.length !== 1 || target[0].id !== listId) throw new CoreAuthError('scope_denied')
  const limit = input.limit ?? 50
  const stringMetadata = (key: 'kind' | 'assignedAgentId') => `CASE WHEN t.metadata_json IS JSON OBJECT
    THEN CASE WHEN json_typeof(t.metadata_json::json -> '${key}') = 'string' THEN t.metadata_json::json ->> '${key}' END END`
  type Row = { id: string; listId: string; title: string; status: string; priority: number; complexity: number; updatedAt: string; kind: string | null; assignedAgentId: string | null; ownerAgent: string | null; scopeValid: boolean }
  const rows = await boundedCorePostgresRows<Row>(`/* core_status_rows */
    SELECT t.id, t.list_id AS "listId", t.title, t.status, t.priority, t.complexity,
      to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt",
      t.owner_agent AS "ownerAgent", ${stringMetadata('kind')} AS kind,
      ${stringMetadata('assignedAgentId')} AS "assignedAgentId",
      (${metadataScope('l')} AND ${metadataScope('t')}) AS "scopeValid"
    FROM tasks t JOIN task_lists l ON l.id = t.list_id ${join}
    WHERE ${ownership} AND t.status = $4 AND ($5::text IS NULL OR
      CASE WHEN t.metadata_json IS JSON OBJECT THEN t.metadata_json::jsonb ->> 'assignedAgentId' END = $5)
    ORDER BY t.updated_at DESC LIMIT $6`, [...scopeArgs, input.status, input.assignedAgentId ?? null, limit + 1],
  ['id', 'listId', 'title', 'status', 'priority', 'complexity', 'updatedAt', 'ownerAgent', 'kind', 'assignedAgentId', 'scopeValid'])
  if (rows.length > limit + 1 || rows.some(row => row.listId !== listId || row.status !== input.status || row.scopeValid !== true)) throw new CoreAuthError('scope_denied')
  return { ok: true, workspaceId: input.workspaceId, status: input.status,
    items: rows.slice(0, limit).map(row => compactTaskListItem({ ...row, ownerAgent: row.ownerAgent || undefined })),
    truncated: rows.length > limit }
}
