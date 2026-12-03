import {
  buildPortfolioTaskItem,
  buildTaskGraphPortfolioSummaryFromFacts,
  isArchivedGraphTask,
  isParkedBacklogTask,
  isTaskGraphSummaryCandidate,
  taskGraphSummaryTaskId,
  type PortfolioFacts
} from '../task-graph-portfolio.js'
import { readStringValue } from '../metadata-utils.js'
import type { TaskGraphNode } from '../service.js'

// Closed semantic projection, never a partial TaskRecord or TaskGraph. The
// trusted reader must compute dependency satisfaction before projecting counts.
export interface CredentialPortfolioRow extends Pick<TaskGraphNode, 'id' | 'title' | 'status' | 'priority' | 'updatedAt'> {
  // Absent remains absent; present-empty remains {} for canonical workflow
  // defaults. The SQL adapter must project only these presentation fields.
  metadata?: Partial<Record<'parentSummaryTaskId' | 'summaryTaskId' | 'parentTaskId' |
    'isSummaryTask' | 'delivery' | 'backlogDecision' | 'portfolio' |
    'assignedAgentId' | 'staleAssignmentEscalation', unknown>>
  listId: string
  unsatisfiedDependencyCount: number
}

export interface CredentialPortfolioScope {
  listId: string
  workspaceId: string
  namespace: string
}

export interface CredentialPortfolioSnapshot extends CredentialPortfolioScope {
  snapshotId: string
  taskCount: number
  // Complete current roster in this same transaction/snapshot, not a top-k page.
  roster: Array<{ id: string; status: string; isLive: boolean }>
}

export interface CredentialPortfolioPage {
  snapshotId: string
  offset: number
  rows: CredentialPortfolioRow[]
}

export interface CredentialPortfolioReader {
  // Implementation must use the authenticated credential transaction. No
  // detached pool or ambient workspace reader is an acceptable implementation.
  snapshot(scope: CredentialPortfolioScope): Promise<CredentialPortfolioSnapshot>
  page(snapshot: CredentialPortfolioSnapshot, offset: number, limit: number): Promise<CredentialPortfolioPage>
}

function invalid(): never {
  throw new Error('credential_portfolio_incomplete_projection')
}

// The cap is a fail-closed work bound, never silent clipping of the universe.
export const CREDENTIAL_PORTFOLIO_MAX_TASKS = 65536
const PAGE_SIZE = 128

export async function readCredentialPortfolioFacts(
  reader: CredentialPortfolioReader,
  scope: CredentialPortfolioScope
): Promise<PortfolioFacts> {
  if (!scope.workspaceId || !scope.namespace || scope.listId !== `${scope.namespace}::workspace-${scope.workspaceId}`) invalid()
  const snapshot = await reader.snapshot(scope)
  if (snapshot.listId !== scope.listId || snapshot.workspaceId !== scope.workspaceId || snapshot.namespace !== scope.namespace ||
    !snapshot.snapshotId || !Number.isSafeInteger(snapshot.taskCount) || snapshot.taskCount < 0 || snapshot.taskCount > CREDENTIAL_PORTFOLIO_MAX_TASKS) invalid()
  const live = new Set<string>()
  const rosterIds = new Set<string>()
  for (const agent of snapshot.roster) {
    if (!agent.id || rosterIds.has(agent.id) || typeof agent.isLive !== 'boolean') invalid()
    rosterIds.add(agent.id)
    if (agent.status === 'active' && agent.isLive) live.add(agent.id)
  }
  const rows: CredentialPortfolioRow[] = []
  const ids = new Set<string>()
  // Read one sentinel beyond the declared count to reject a lying/truncated
  // count. All pages are retained until the entire selected universe is proven.
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await reader.page(snapshot, offset, PAGE_SIZE)
    if (page.snapshotId !== snapshot.snapshotId || page.offset !== offset || page.rows.length > PAGE_SIZE) invalid()
    for (const row of page.rows) {
      if (!row.id || row.listId !== scope.listId || ids.has(row.id) ||
        !Number.isSafeInteger(row.unsatisfiedDependencyCount) || row.unsatisfiedDependencyCount < 0) invalid()
      ids.add(row.id)
      rows.push(row)
      if (rows.length > snapshot.taskCount) invalid()
    }
    if (page.rows.length < PAGE_SIZE) break
  }
  if (rows.length !== snapshot.taskCount) invalid()
  const byId = new Map(rows.map(row => [row.id, row]))
  const parents = new Set(rows.map(taskGraphSummaryTaskId).filter((id): id is string => id !== undefined))
  return { tasks: rows.map(row => {
    const assigned = readStringValue(row.metadata?.assignedAgentId)
    return {
      id: row.id, title: row.title, status: row.status, priority: row.priority, updatedAt: row.updatedAt,
      summaryParentId: taskGraphSummaryTaskId(row),
      summaryCandidate: isTaskGraphSummaryCandidate(row, parents),
      parked: isParkedBacklogTask(row), archived: isArchivedGraphTask(row),
      blocked: row.status === 'blocked' || row.unsatisfiedDependencyCount > 0,
      staleAssigned: Boolean(assigned) && !live.has(assigned!),
      item: buildPortfolioTaskItem(row, byId)
    }
  }) }
}

export async function readCredentialPortfolioSummary(
  reader: CredentialPortfolioReader,
  scope: CredentialPortfolioScope,
  limits: { rowLimit?: number; sampleLimit?: number } = {}
) {
  const facts = await readCredentialPortfolioFacts(reader, scope)
  return buildTaskGraphPortfolioSummaryFromFacts(facts, { ...scope, ...limits })
}
