import { z } from 'zod'
import { currentCorePrincipal } from './execution-context.js'
import { CoreAuthError } from './types.js'
import { boundedCorePostgresRows } from './bounded-query.js'
import { ReviewFindingCreateInputSchema } from '../findings.js'
import type { WorkspaceMyWorkFindingItem, WorkspaceMyWorkQaItem } from '../workspace-view.js'

function coreFindingReadNamespace(workspaceId: string): string | undefined {
  const principal = currentCorePrincipal()
  if (principal && workspaceId !== principal.actor.workspaceId) throw new CoreAuthError('scope_denied')
  return principal?.actor.namespace
}

// Collection reads have no single target for the MCP resolver to authorize.
// Prove each row's canonical task/list/workspace relationship in SQL, including
// conflicting persisted scope hints, before constructing private result rows.
function coreFindingReadPredicate(table: 'review_findings' | 'qa_results', namespaceParameter: string, actionable = false): string {
  const metadata = (alias: 't' | 'l') => `(${alias}.metadata_json IS NULL OR (
    jsonb_typeof(${alias}.metadata_json::jsonb) = 'object'
    AND (NOT (${alias}.metadata_json::jsonb ? 'workspaceId') OR ${alias}.metadata_json::jsonb -> 'workspaceId' = to_jsonb($1::text))
    AND (NOT (${alias}.metadata_json::jsonb ? 'namespace') OR ${alias}.metadata_json::jsonb -> 'namespace' = to_jsonb(${namespaceParameter}::text))
  ))`
  return `AND EXISTS (SELECT 1 FROM tasks t JOIN task_lists l ON l.id = t.list_id
    JOIN workspaces w ON l.id = w.namespace || '::workspace-' || w.id
    WHERE t.id = ${table}.task_id AND w.id = $1 AND w.namespace = ${namespaceParameter}
      ${actionable ? "AND t.status NOT IN ('done', 'cancelled')" : ''}
      AND ${metadata('t')} AND ${metadata('l')})`
}

const coreSummaryInput = z.object({
  workspaceId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  detail: z.literal('summary').optional()
})

function summaryCounter(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new CoreAuthError('policy_denied')
  const count = Number(value)
  if (!Number.isSafeInteger(count)) throw new CoreAuthError('policy_denied')
  return count
}

function summaryTotal(rows: { totalCount: string }[], cap = 25): number {
  const count = rows.length ? summaryCounter(rows[0].totalCount) : 0
  if (rows.length !== Math.min(count, cap) || rows.some(row => summaryCounter(row.totalCount) !== count)) throw new CoreAuthError('policy_denied')
  return count
}

// Credential summaries have the existing count + first-25 contract. Project
// only those fields in SQL, so large bodies never enter the client just to be
// discarded. Counts and the page use one snapshot and the same scope predicate.
async function readCoreFindingSummaryPage(name: 'review_finding_list' | 'qa_result_list', args: Record<string, unknown>, cap: 3 | 8 | 10 | 25, actionable = false) {
  const namespace = coreFindingReadNamespace(String(args.workspaceId))
  if (namespace === undefined) throw new CoreAuthError('authentication_required')
  if (name === 'review_finding_list') {
    const input = coreSummaryInput.extend({ status: ReviewFindingCreateInputSchema.shape.status }).parse(args)
    type Row = { id: string; taskId: string; severity: 'critical' | 'high' | 'medium' | 'low'; category: 'bug' | 'risk' | 'test_gap' | 'design' | 'docs' | 'security'; status: 'open' | 'accepted' | 'rejected' | 'fixed'; title: string; authorAgentId: string; updatedAt: string; blocking: number | boolean | null } & { totalCount: string }
    const rows = await boundedCorePostgresRows<Row>(`
      SELECT id, task_id AS "taskId", severity, category, status, title, author_agent_id AS "authorAgentId",
        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt", blocking,
        (count(*) OVER ())::text AS "totalCount"
      FROM review_findings WHERE workspace_id = $1
        ${coreFindingReadPredicate('review_findings', '$2', actionable)}
        AND ($3::text IS NULL OR task_id = $3) AND ($4::text IS NULL OR status = $4)
      ORDER BY updated_at DESC LIMIT ${cap}`, [input.workspaceId, namespace, input.taskId ?? null, input.status ?? null],
    ['id', 'taskId', 'severity', 'category', 'status', 'title', 'authorAgentId', 'updatedAt', 'blocking', 'totalCount'])
    return { ok: true as const, count: summaryTotal(rows, cap), findings: rows.map(row => ({
      id: row.id, taskId: row.taskId, severity: row.severity, category: row.category, status: row.status,
      title: row.title, authorAgentId: row.authorAgentId, updatedAt: row.updatedAt,
      blocking: row.blocking === null || row.blocking === undefined ? null : Boolean(row.blocking)
    })) }
  }
  const input = coreSummaryInput.extend({ limit: z.number().int().positive().max(500).optional() }).parse(args)
  // Match the legacy mapper: malformed/non-array JSON yields no checks, and
  // non-string array elements do not contribute. PostgreSQL 16+ is required.
  const checksCount = (column: 'executed_checks_json' | 'failing_checks_json') => `(SELECT count(*)::text
    FROM json_array_elements((CASE WHEN ${column} IS JSON ARRAY THEN ${column} ELSE '[]' END)::json)
    WHERE json_typeof(value) = 'string')`
  type Row = { id: string; taskId: string; agentId: string; outcome: 'pass' | 'fail'; createdAt: string } & { totalCount: string; executedChecksCount: string; failingChecksCount: string }
  const rows = await boundedCorePostgresRows<Row>(`
    SELECT id, task_id AS "taskId", agent_id AS "agentId", outcome,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      LEAST(count(*) OVER (), $4::bigint)::text AS "totalCount",
      ${checksCount('executed_checks_json')} AS "executedChecksCount",
      ${checksCount('failing_checks_json')} AS "failingChecksCount"
    FROM qa_results WHERE workspace_id = $1
      ${coreFindingReadPredicate('qa_results', '$2')}
      AND ($3::text IS NULL OR task_id = $3)
    ORDER BY created_at DESC LIMIT LEAST($4::bigint, ${cap})`, [input.workspaceId, namespace, input.taskId ?? null, input.limit ?? 100],
  ['id', 'taskId', 'agentId', 'outcome', 'createdAt', 'totalCount', 'executedChecksCount', 'failingChecksCount'])
  const count = summaryTotal(rows, Math.min(cap, input.limit ?? 100))
  if (count > (input.limit ?? 100)) throw new CoreAuthError('policy_denied')
  return { ok: true as const, count, results: rows.map(row => ({
    id: row.id, taskId: row.taskId, agentId: row.agentId, outcome: row.outcome, createdAt: row.createdAt,
    executedChecksCount: summaryCounter(row.executedChecksCount), failingChecksCount: summaryCounter(row.failingChecksCount)
  })) }
}

// The public summary contract remains count + first 25. Internal check-ins use
// the same scope/count/row budget, with their existing smaller display caps.
export async function readCoreFindingSummary(name: 'review_finding_list' | 'qa_result_list', args: Record<string, unknown>): Promise<unknown> {
  return readCoreFindingSummaryPage(name, args, 25)
}

export interface MyWorkFindingSignals {
  openFindings: WorkspaceMyWorkFindingItem[]
  recentResults: WorkspaceMyWorkQaItem[]
  openFindingsTotal: number
  recentResultsTotal: number
}

export async function readCoreMyWorkFindingSignals(workspaceId: string, options: { detail: 'compact' | 'full'; includeRecentResults: boolean }): Promise<MyWorkFindingSignals> {
  const namespace = coreFindingReadNamespace(workspaceId)
  if (namespace === undefined) throw new CoreAuthError('authentication_required')
  if (!options || !['compact', 'full'].includes(options.detail) || typeof options.includeRecentResults !== 'boolean') throw new CoreAuthError('policy_denied')
  const finding = await readCoreFindingSummaryPage('review_finding_list', { workspaceId, status: 'open' }, options.detail === 'compact' ? 3 : 10, true)
  if (!finding.findings) throw new CoreAuthError('policy_denied')
  let recentResults: WorkspaceMyWorkQaItem[] = []
  let recentResultsTotal: number
  if (options.includeRecentResults) {
    const qa = await readCoreFindingSummaryPage('qa_result_list', { workspaceId, limit: 100 }, options.detail === 'compact' ? 3 : 8)
    if (!qa.results) throw new CoreAuthError('policy_denied')
    recentResults = qa.results
    recentResultsTotal = qa.count
  } else {
    // Compact check-ins still report the existing min(total, 100) count, but
    // need no QA row, check strings/counts or notes to do so.
    const rows = await boundedCorePostgresRows<{ totalCount: string }>(`
      SELECT LEAST(count(*), 100)::text AS "totalCount"
      FROM qa_results WHERE workspace_id = $1
        ${coreFindingReadPredicate('qa_results', '$2')}`, [workspaceId, namespace], ['totalCount'])
    if (rows.length !== 1) throw new CoreAuthError('policy_denied')
    recentResultsTotal = summaryCounter(rows[0].totalCount)
    if (recentResultsTotal > 100) throw new CoreAuthError('policy_denied')
  }
  return {
    openFindings: finding.findings.map(({ blocking: _blocking, ...item }) => item),
    recentResults,
    openFindingsTotal: finding.count,
    recentResultsTotal
  }
}

