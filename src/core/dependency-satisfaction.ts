import { isTerminalTaskStatus, type TaskStatus } from '../tasks/status.js'
import { record } from './delivery-receipt.js'
import { readStringValue } from './metadata-utils.js'

// When a dependency edge stops blocking its dependent (task b1e30014). A legacy `blocks` edge waits
// for its dependency to be done or cancelled. A `source_integrated` edge also opens on a tested
// dependency whose QA-accepted candidate the lead recorded, git-verified, as integrated into the
// target ref (`metadata.sourceIntegration`), so source work can build on accepted, integrated code
// before its delivery closes. Every reader of dependency state uses this module so the graph, task
// detail, ready queue, wake keys, promotion and recovery sweeps cannot disagree.

export const DEPENDENCY_TYPES = ['blocks', 'source_integrated'] as const
export type DependencyType = typeof DEPENDENCY_TYPES[number]

export function isDependencyType(value: string): value is DependencyType {
  return (DEPENDENCY_TYPES as readonly string[]).includes(value)
}

/** The verified integration of a tested task's accepted candidate, or false. */
export function hasVerifiedSourceIntegration(metadata: Record<string, unknown> | undefined | null): boolean {
  const integration = record(metadata?.sourceIntegration)
  const accepted = record(metadata?.acceptedCandidate)
  const candidate = readStringValue(integration?.candidateCommit)
  return Boolean(readStringValue(integration?.verifiedAt) && candidate && candidate === readStringValue(accepted?.commit))
}

export function isDependencySatisfied(
  depType: string | undefined,
  dependency: { status: TaskStatus; metadata?: Record<string, unknown> | null }
): boolean {
  if (isTerminalTaskStatus(dependency.status)) return true
  return depType === 'source_integrated' && dependency.status === 'tested' && hasVerifiedSourceIntegration(dependency.metadata)
}

/**
 * SQL for "the dependency row `p` reached through edge `d` still blocks", the negation of
 * isDependencySatisfied, for use inside `NOT EXISTS (... WHERE d.task_id = t.id AND <this>)`.
 */
export function dependencyBlocksSql(engine: 'sqlite' | 'postgres', edge = 'd', dependency = 'p'): string {
  const terminal = `${dependency}.status IN ('done', 'cancelled')`
  const verified = engine === 'sqlite'
    ? (() => {
        const json = `${dependency}.metadata_json`
        const text = (path: string) => `CASE WHEN json_valid(${json}) AND json_type(${json}, '$.${path}') = 'text' THEN json_extract(${json}, '$.${path}') END`
        return `(${text('sourceIntegration.verifiedAt')} IS NOT NULL AND ${text('sourceIntegration.candidateCommit')} = ${text('acceptedCandidate.commit')})`
      })()
    : (() => {
        const json = `codorq_try_jsonb(${dependency}.metadata_json)`
        const text = (path: string) => `CASE WHEN jsonb_typeof(${json} #> '{${path}}') = 'string' THEN ${json} #>> '{${path}}' END`
        return `(${text('sourceIntegration,verifiedAt')} IS NOT NULL AND ${text('sourceIntegration,candidateCommit')} = ${text('acceptedCandidate,commit')})`
      })()
  return `NOT (${terminal} OR (${edge}.dep_type = 'source_integrated' AND ${dependency}.status = 'tested' AND COALESCE(${verified}, false)))`
}

/** A new execution claim (ready -> in_progress) must find every dependency satisfied at write time. */
export function isDependencyGatedClaim(currentStatus: TaskStatus, nextStatus: TaskStatus): boolean {
  return currentStatus === 'ready' && nextStatus === 'in_progress'
}

export function dependencyClaimRefusal(taskId: string, openDependencyIds: string[]): Error {
  return new Error(`Task ${taskId} cannot be claimed while its dependencies are unsatisfied: ${openDependencyIds.join(', ')}.`)
}

// Callers run this inside the claim's own write transaction (task b1e30014, QA 533bcf02): a dependency
// that is reopened or loses its integration record closes the edge in every view, and the claim
// itself must not slip past it.
export function openDependencyIdsSqlite(db: { prepare(sql: string): { all(...params: unknown[]): unknown[] } }, taskId: string): string[] {
  const rows = db.prepare(`
    SELECT p.id AS id
    FROM task_dependencies d
    JOIN tasks p ON p.id = d.depends_on_task_id
    WHERE d.task_id = ? AND ${dependencyBlocksSql('sqlite')}
  `).all(taskId) as Array<{ id: string }>
  return rows.map((row) => row.id)
}

// FOR SHARE locks every dependency row, so a concurrent reopen or record change waits for this claim
// to commit, and a change committed first is what this read sees.
export async function openDependencyIdsPostgres(client: { query(sql: string, params: unknown[]): Promise<{ rows: unknown[] }> }, taskId: string): Promise<string[]> {
  const result = await client.query(`
    SELECT p.id AS id, ${dependencyBlocksSql('postgres')} AS blocks
    FROM task_dependencies d
    JOIN tasks p ON p.id = d.depends_on_task_id
    WHERE d.task_id = $1
    FOR SHARE OF p
  `, [taskId])
  return (result.rows as Array<{ id: string; blocks: boolean }>).filter((row) => row.blocks).map((row) => row.id)
}
