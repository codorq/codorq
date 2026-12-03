import type { ReviewFinding, TaskNode } from '../types.js'
import {
  applyReleaseFilter,
  type HierarchyTask,
  type ReleaseFilter,
  type ReleaseSummary
} from '../tasks/releaseHelpers.js'

// Release scope for the workspace Overview (task 857df59c). Membership comes from the task graph's
// releaseId with root inheritance (the same rule the Tasks release board uses), never from titles
// or tags, so the Overview and the Tasks board always agree about what belongs to a release.

export function hierarchyTaskFromNode(task: TaskNode): HierarchyTask {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    releaseId: task.releaseId ?? null,
    isSummaryTask: task.metadata?.isSummaryTask === true,
    summaryTaskId: typeof task.metadata?.summaryTaskId === 'string' ? task.metadata.summaryTaskId : undefined,
    parentSummaryTaskId: typeof task.metadata?.parentSummaryTaskId === 'string' ? task.metadata.parentSummaryTaskId : undefined,
    parentTaskId: typeof task.metadata?.parentTaskId === 'string' ? task.metadata.parentTaskId : undefined,
    updatedAt: task.updatedAt,
    createdAt: task.createdAt,
    metadata: task.metadata
  }
}

function validScope(raw: string | null | undefined, releases: readonly ReleaseSummary[]): ReleaseFilter | null {
  if (!raw) return null
  if (raw === 'all') return { kind: 'all' }
  if (raw === 'backlog') return { kind: 'backlog' }
  return releases.some((release) => release.id === raw) ? { kind: 'release', releaseId: raw } : null
}

/**
 * The URL wins, then the remembered per-workspace choice, then the single active release. A value
 * that names no release of this workspace (another workspace's id carried in the URL, or a release
 * that was removed) is skipped rather than turned into a remembered "All".
 */
export function resolveOverviewReleaseScope(input: {
  urlValue: string | null
  rememberedValue: string | null
  releases: readonly ReleaseSummary[]
}): ReleaseFilter {
  const fromUrl = validScope(input.urlValue, input.releases)
  if (fromUrl) return fromUrl
  const remembered = validScope(input.rememberedValue, input.releases)
  if (remembered) return remembered
  const active = input.releases.filter((release) => release.state === 'active')
  return active.length === 1 ? { kind: 'release', releaseId: active[0].id } : { kind: 'all' }
}

/** Releases the selector offers: rank order, cancelled ones only while they are the current choice. */
export function overviewReleaseOptions(releases: readonly ReleaseSummary[], scope: ReleaseFilter): ReleaseSummary[] {
  return [...releases]
    .filter((release) => release.state !== 'cancelled' || (scope.kind === 'release' && scope.releaseId === release.id))
    .sort((left, right) => left.rank - right.rank)
}

/** Ids of the tasks inside the scope; null means the entire workspace. */
export function releaseScopeTaskIds(tasks: readonly TaskNode[], scope: ReleaseFilter): Set<string> | null {
  if (scope.kind === 'all') return null
  return new Set(applyReleaseFilter(tasks.map(hierarchyTaskFromNode), scope).map((task) => task.id))
}

/**
 * Open findings on tasks inside the scope. The bootstrap carries a bounded list, so when the
 * workspace has more actionable findings than were sent the scoped figure is only a lower bound.
 */
export function scopedFindingCount(
  findings: readonly ReviewFinding[],
  taskIds: ReadonlySet<string>,
  workspaceActionableCount: number
): { count: number; lowerBound: boolean } {
  return {
    count: findings.filter((finding) => taskIds.has(finding.taskId)).length,
    lowerBound: findings.length < workspaceActionableCount
  }
}

export function releaseScopeLabel(scope: ReleaseFilter, releases: readonly ReleaseSummary[]): string {
  if (scope.kind === 'all') return 'All releases'
  if (scope.kind === 'backlog') return 'Unassigned to a release'
  return releases.find((release) => release.id === scope.releaseId)?.name || 'Release'
}
