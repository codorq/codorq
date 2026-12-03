import * as React from 'react'
import type { TaskGraphResponse, WorkspaceBootstrap } from '../types.js'
import type { FamilyAvailabilityView } from '../admin/family-availability-types.js'
import type { AttentionResponse } from './types.js'
import { useResource } from '../lib/useResource.js'
import { releaseScopeLabel, releaseScopeTaskIds } from '../workspaces/releaseScope.js'
import type { ReleaseFilter } from '../tasks/releaseHelpers.js'
import { agentNameLookup } from '../shared/agentNames.js'
import {
  familyAvailabilityKey,
  fetchFamilyAvailability,
  fetchScopeData,
  fetchWorkspaceGraphScope,
  scopeDataKey,
  workspaceGraphDataKey,
  type ScopeData,
  type WorkspaceGraphScopeData
} from './report-scope-data.js'
import { projectReleaseReport } from './release-report-model.js'
import { ReleaseReport, type ReleaseReportProps } from './release-status-report.js'
import { resourceFreshness } from './freshness.js'

export type PrefetchedWorkspaceReleaseData = {
  bootstrap?: WorkspaceBootstrap | null
  graph?: TaskGraphResponse['graph'] | null
  attention?: AttentionResponse | null
  attentionError?: string | null
  error?: string | null
  errorAt?: string
  asOf?: string
  requestedAt?: string
  onRetry?: () => void
}

function parseTimestamp(value?: string): number | undefined {
  if (!value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function WorkspaceReleaseReport({ namespace, workspaceId, releaseScope, scopeReady, prefetched, taskLink, render }: {
  namespace: string
  workspaceId: string
  releaseScope: ReleaseFilter
  scopeReady: boolean
  prefetched?: PrefetchedWorkspaceReleaseData
  taskLink: ReleaseReportProps['taskLink']
  render?: (props: ReleaseReportProps) => React.ReactNode
}) {
  const hasPrefetched = Boolean(
    prefetched?.bootstrap &&
    prefetched.bootstrap.workspace.id === workspaceId &&
    prefetched.graph &&
    Array.isArray(prefetched.graph.tasks)
  )
  const scopeResource = useResource<ScopeData>(
    scopeDataKey(namespace, workspaceId),
    () => fetchScopeData(namespace, workspaceId),
    { enabled: !hasPrefetched, refreshIntervalMs: 30_000 }
  )
  const graphResource = useResource<WorkspaceGraphScopeData>(
    workspaceGraphDataKey(namespace, workspaceId),
    () => fetchWorkspaceGraphScope(namespace, workspaceId),
    { enabled: hasPrefetched, skipInitialFetch: true, refreshIntervalMs: 30_000 }
  )
  const familiesResource = useResource<FamilyAvailabilityView>(
    familyAvailabilityKey(namespace, workspaceId),
    () => fetchFamilyAvailability(namespace, workspaceId),
    { enabled: hasPrefetched, refreshIntervalMs: 30_000 }
  )

  const unprefetchedData = !hasPrefetched && scopeResource.data?.bootstrap.workspace.id === workspaceId && scopeResource.data.namespace === namespace
    ? scopeResource.data
    : undefined
  const graphData = hasPrefetched && graphResource.data?.bootstrap.workspace.id === workspaceId && graphResource.data.namespace === namespace
    ? graphResource.data
    : undefined
  const familiesData = hasPrefetched && familiesResource.data?.workspaceId === workspaceId
    ? familiesResource.data
    : undefined

  const prefetchedUpdatedMs = parseTimestamp(prefetched?.asOf)
  const prefetchedRequestMs = parseTimestamp(prefetched?.requestedAt) ?? prefetchedUpdatedMs
  const graphRequestMs = graphData ? parseTimestamp(graphResource.requestedAt || graphData.requestedAt || graphResource.updatedAt) : undefined
  const graphSnapshotAsOf = graphData?.graph.metricAsOf
  const graphSnapshotMs = parseTimestamp(graphSnapshotAsOf)
  // Order by server graph snapshot timestamp (metricAsOf) rather than browser fetch completion time
  // so a poll whose bootstrap finishes after a newer parent refresh cannot revert newer counts.
  const useGraphResourceData = Boolean(
    graphData && (
      graphSnapshotMs !== undefined
        ? prefetchedUpdatedMs === undefined || graphSnapshotMs >= prefetchedUpdatedMs
        : prefetchedUpdatedMs === undefined
    )
  )

  const data = !hasPrefetched
    ? unprefetchedData
    : familiesData
      ? {
          ...(useGraphResourceData
            ? graphData!
            : {
                namespace,
                bootstrap: prefetched!.bootstrap!,
                graph: { graph: prefetched!.graph! }
              }),
          families: familiesData,
          attention: prefetched?.attention ?? null,
          attentionError: prefetched?.attentionError ?? null
        }
      : undefined

  const agents = data ? [...data.bootstrap.agents, ...(data.bootstrap.lead ? [data.bootstrap.lead] : [])] : []
  const model = data && scopeReady ? projectReleaseReport(data.graph.graph.tasks, {
    namespace, operationalScopes: [data], taskIds: releaseScopeTaskIds(data.graph.graph.tasks, releaseScope),
    agents, workspaces: [data.bootstrap.workspace]
  }) : undefined

  const graphErrorRaw = graphResource.error ?? graphResource.lastError
  const graphErrorRequestedAt = (graphErrorRaw as (Error & { requestedAt?: string }) | null)?.requestedAt
  const graphErrorMs = parseTimestamp(graphResource.lastErrorRequestedAt || graphErrorRequestedAt || graphResource.lastErrorAt)
  const activeGraphResourceError = hasPrefetched && graphErrorRaw && (
    prefetchedRequestMs === undefined ||
    graphErrorMs === undefined ||
    graphErrorMs >= prefetchedRequestMs
  ) ? graphErrorRaw : null

  const prefetchedErrorMs = parseTimestamp(prefetched?.errorAt)
  // Compare browser-clock request timestamps (requestedAt/updatedAt vs errorAt) so an earlier
  // stalled poll cannot hide a later parent failure and server/browser clock skew cannot invert recovery.
  const prefetchedGraphError = hasPrefetched && prefetched?.error && !(
    useGraphResourceData &&
    graphRequestMs !== undefined &&
    (prefetchedErrorMs === undefined || graphRequestMs > prefetchedErrorMs)
  ) ? new Error(prefetched.error) : null

  const familiesError = hasPrefetched ? (familiesResource.error ?? (familiesData ? familiesResource.lastError : null)) : null
  const activeGraphFailure = activeGraphResourceError ?? prefetchedGraphError
  const scopeError = !hasPrefetched ? (scopeResource.error ?? (model ? scopeResource.lastError : null)) : null
  const activeError = !hasPrefetched ? scopeError : (activeGraphFailure ?? familiesError)

  const asOf = !hasPrefetched
    ? (unprefetchedData ? (unprefetchedData.graph.metricAsOf || scopeResource.updatedAt) : '')
    : (useGraphResourceData ? (graphSnapshotAsOf || graphResource.updatedAt) : (prefetched?.asOf || ''))

  const onRetry = () => {
    if (!hasPrefetched) {
      scopeResource.refresh()
      return
    }
    const retryPrefetched = Boolean(prefetchedGraphError && prefetched?.onRetry)
    if (retryPrefetched) prefetched!.onRetry!()
    if (activeGraphResourceError) graphResource.refresh()
    if (familiesError) familiesResource.refresh()
    if (!retryPrefetched && !activeGraphResourceError && !familiesError) {
      graphResource.refresh()
      familiesResource.refresh()
    }
  }

  const props: ReleaseReportProps = {
    full: true,
    model,
    state: resourceFreshness({
      hasData: Boolean(model),
      error: activeError,
      updatedAt: asOf,
      nowMs: Date.now()
    }),
    error: activeError?.message,
    asOf,
    scopeLabel: releaseScopeLabel(releaseScope, data?.graph.graph.releases || []),
    agentLabel: agentNameLookup(agents),
    onRetry,
    taskLink
  }
  return render ? <>{render(props)}</> : <ReleaseReport {...props} />
}
