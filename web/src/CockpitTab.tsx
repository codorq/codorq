import { OperatorHoldControls } from './shared/OperatorHoldControls.js'
import { type MouseEvent, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { TabId, WorkspaceSummary } from './types'
import { ReleaseReport } from './cockpit/release-status-report.js'
import { projectReleaseReport } from './cockpit/release-report-model.js'
import { fetchScopeData, scopeDataKey, type ScopeData } from './cockpit/report-scope-data.js'
import { useResource } from './lib/useResource'
import { fetchJson } from './utils'
import { WorkspaceMatrix } from './cockpit/WorkspaceMatrix'
import { OperatorFeed } from './cockpit/OperatorFeed'
import { OperatorActionInbox } from './cockpit/OperatorActionInbox'
import { PlannedRestartRecoveryPanel } from './cockpit/PlannedRestartRecoveryPanel'
import { RuntimeHealthStatus } from './cockpit/RuntimeHealthStatus'
import { agentHealthLabel, attentionBandState, deriveRuntimeHealth, serviceHealthLabel } from './cockpit/runtimeHealth'
import { AllProgress, CockpitBands, ReleaseScopeHiddenNotice, type AllProgressProps, type BandState, type StaleProgress } from './cockpit/CockpitBands'
import { resourceFreshness } from './cockpit/freshness'
import {
  ACTIVITY_WINDOW_PARAM,
  executionDrilldownParams,
  flowDrilldownParams,
  parseActivityWindow,
  projectAllWorkspaceFlow,
  projectExecutionBands,
  projectReleaseKpis,
  projectSignalBands,
  serializeActivityWindow,
  type ActivityWindow
} from './cockpit/essentials'
import { buildOperatorInbox, type InboxItem } from './cockpit/operator-inbox'
import { projectFlowKpis, type FlowStage } from '../../src/core/task-metrics.js'
import { OperatorLeadConversation } from './conversation/OperatorLeadConversation'
import { workspaceRoute } from './shared/navigation'
import type { Approval, AttentionResponse, SelectedEntity } from './cockpit/types'
import { entityNavigation, navigationTarget } from './cockpit/signal-routing'
import { readInProgressEvidenceWindowMs } from '../../src/core/task-execution-tracking.js'
import { getRememberedRelease, rememberRelease, serializeReleaseFilter, type ReleaseSummary } from './tasks/releaseHelpers'
import { overviewReleaseOptions, releaseScopeLabel, releaseScopeTaskIds, resolveOverviewReleaseScope } from './workspaces/releaseScope'
import type { WorkspaceGroup } from './admin/WorkspaceGroupsPanel'
import { attentionInWorkspaceSet } from './cockpit/groupScope'
import { OperatorDecisionActions } from './cockpit/OperatorDecisionActions'
import { ApprovalHistoryPanel } from './cockpit/ApprovalHistoryPanel'
import { PublishReleaseScopeContext } from './shared/releaseScopeControl'
import {
  readWorkspaceIdFromLocation,
  subscribeToWorkspaceScope,
  writeWorkspaceIdToUrl
} from './shared/workspaceScope'

type Props = {
  namespace: string
  workspaceId?: string
  groupId?: string
  route?: string
  onNavigate: (tab: TabId, route?: string, params?: URLSearchParams) => void
}

type WorkspaceListResponse = {
  ok: boolean
  workspaces: { id: string; title: string }[]
}

type SummariesResponse = { ok: boolean; namespace: string; summaries: WorkspaceSummary[] }

// Each band's full list is its own URL (`#home/<view>`), so View all, reload and Back all work and
// the bands themselves never grow (task 9074a25f).
export const COCKPIT_VIEWS = {
  'needs-you': 'Needs you',
  'lead-queue': 'Lead is handling',
  conversation: 'Operator ↔ lead conversation',
  progress: 'Progress by workspace',
  metrics: 'Metrics',
  health: 'Health',
  board: 'Task flow',
  feed: 'Operator feed'
} as const
type CockpitView = keyof typeof COCKPIT_VIEWS

function cockpitViewFromRoute(route: string | undefined): CockpitView | null {
  return route && route in COCKPIT_VIEWS ? route as CockpitView : null
}

function readReleaseParam(): string | null {
  return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('release')
}

function readActivityWindow(): ActivityWindow {
  return parseActivityWindow(typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(ACTIVITY_WINDOW_PARAM))
}

function hashHref(hash: string, params?: URLSearchParams): string {
  if (typeof window === 'undefined') return `#${hash}`
  const url = new URL(window.location.href)
  if (params) for (const [key, value] of params.entries()) url.searchParams.set(key, value)
  url.hash = hash
  return `${url.pathname}${url.search}${url.hash}`
}


export function CockpitTab({ namespace, workspaceId, groupId, route, onNavigate }: Props) {
  const view = cockpitViewFromRoute(route)
  const [locationWorkspaceId, setLocationWorkspaceId] = useState<string | undefined>(() => readWorkspaceIdFromLocation() || undefined)
  const scopeWorkspaceId = (workspaceId ?? locationWorkspaceId) || undefined
  const groups = useResource<{ groups: WorkspaceGroup[] }>('workspace-groups', () => fetchJson('/api/workspace-groups'), { enabled: Boolean(groupId), refreshIntervalMs: 60_000 })
  const group = groups.data?.groups?.find(group => group.id === groupId && !group.archivedAt)
  const groupWorkspaceIds = useMemo(() => groupId && !scopeWorkspaceId ? new Set(group?.memberWorkspaceIds ?? []) : undefined, [groupId, group, scopeWorkspaceId])
  const groupReady = !groupId || Boolean(group) || Boolean(scopeWorkspaceId)
  const [releaseParam, setReleaseParam] = useState<string | null>(readReleaseParam)
  const [activityWindow, setActivityWindow] = useState<ActivityWindow>(readActivityWindow)

  useEffect(() => subscribeToWorkspaceScope((workspaceId) => {
    setLocationWorkspaceId(workspaceId || undefined)
    setReleaseParam(readReleaseParam())
  }), [])
  useEffect(() => {
    const onPop = () => setActivityWindow(readActivityWindow())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const chooseActivityWindow = useCallback((next: ActivityWindow) => {
    const url = new URL(window.location.href)
    url.searchParams.set(ACTIVITY_WINDOW_PARAM, serializeActivityWindow(next))
    window.history.replaceState(window.history.state, '', url.toString())
    setActivityWindow(next)
  }, [])

  const wsList = useResource<WorkspaceListResponse>(
    `cockpit-workspaces-list:${namespace}`,
    () => fetchJson<WorkspaceListResponse>(`/api/workspaces?namespace=${encodeURIComponent(namespace)}`),
    { refreshIntervalMs: 120_000 }
  )

  const attentionParams = new URLSearchParams({ namespace })
  if (scopeWorkspaceId) attentionParams.set('workspaceId', scopeWorkspaceId)
  const attention = useResource<AttentionResponse>(
    `attention:${namespace}:${scopeWorkspaceId ?? 'all'}`,
    () => fetchJson<AttentionResponse>(`/api/attention?${attentionParams.toString()}`),
    { refreshIntervalMs: 30_000 }
  )
  const [approvalsByNamespace, setApprovalsByNamespace] = useState<Record<string, ReadonlyMap<string, Approval>>>({})
  const resolvedApprovals = approvalsByNamespace[namespace]
  const recordResolvedApproval = useCallback((approval: Approval) => {
    // A successful decision is final even if a refresh still includes the pending row.
    setApprovalsByNamespace(current => ({
      ...current,
      [namespace]: new Map(current[namespace]).set(approval.id, approval)
    }))
    attention.refresh()
  }, [namespace, attention.refresh])

  const scopedAttention = useMemo(() => attentionInWorkspaceSet(attention.data, groupWorkspaceIds), [attention.data, groupWorkspaceIds])

  const scopeData = useResource<ScopeData>(
    scopeDataKey(namespace, scopeWorkspaceId ?? ''),
    () => fetchScopeData(namespace, scopeWorkspaceId!),
    { enabled: Boolean(scopeWorkspaceId), refreshIntervalMs: 30_000 }
  )
  // A response for a previously selected workspace must never be shown under the new one.
  const scoped = scopeData.data && scopeData.data.bootstrap.workspace.id === scopeWorkspaceId && scopeData.data.namespace === namespace ? scopeData.data : undefined

  const reportMembers = useMemo(() => !scopeWorkspaceId && groupReady && wsList.data
    ? wsList.data.workspaces.filter(workspace => !groupWorkspaceIds || groupWorkspaceIds.has(workspace.id)).map(workspace => workspace.id).sort()
    : [], [scopeWorkspaceId, groupReady, wsList.data, groupWorkspaceIds])
  const portfolioReportKey = `release-report:${namespace}:${JSON.stringify(reportMembers)}`
  const portfolioReport = useResource<{ key: string; scopes: ScopeData[] }>(portfolioReportKey,
    async () => ({ key: portfolioReportKey, scopes: await Promise.all(reportMembers.map(id => fetchScopeData(namespace, id))) }),
    { enabled: !scopeWorkspaceId && groupReady && Boolean(wsList.data), refreshIntervalMs: 30_000 })
  const reportScopes = scopeWorkspaceId ? scoped ? [scoped] : undefined
    : groupReady && portfolioReport.data?.key === portfolioReportKey ? portfolioReport.data.scopes : undefined
  const reportResource = scopeWorkspaceId ? scopeData : portfolioReport
  const report = useMemo(() => reportScopes ? projectReleaseReport(reportScopes.flatMap(scope => scope.graph.graph.tasks), {
    namespace, taskIds: scopeWorkspaceId && reportScopes[0] ? releaseScopeTaskIds(reportScopes[0].graph.graph.tasks,
      resolveOverviewReleaseScope({ urlValue: releaseParam, rememberedValue: getRememberedRelease(scopeWorkspaceId), releases: reportScopes[0].graph.graph.releases || [] })) : null,
    workspaceIds: new Set(reportScopes.map(scope => scope.bootstrap.workspace.id)),
    agents: reportScopes.flatMap(scope => [...scope.bootstrap.agents, ...(scope.bootstrap.lead ? [scope.bootstrap.lead] : [])]),
    operationalScopes: reportScopes, workspaces: reportScopes.map(scope => scope.bootstrap.workspace)
  }) : undefined, [reportScopes, namespace, scopeWorkspaceId, releaseParam])

  // Same key and request as the workspace matrix, so All mode shares one fetch.
  const summaries = useResource<SummariesResponse>(
    `cockpit-summaries:${namespace}`,
    () => fetchJson<SummariesResponse>(`/api/workspaces/summaries?namespace=${encodeURIComponent(namespace)}`),
    { enabled: !scopeWorkspaceId, refreshIntervalMs: 60_000 }
  )
  const summariesForNamespace = useMemo(() => summaries.data?.namespace === namespace && groupReady ? { ...summaries.data, summaries: summaries.data.summaries.filter(summary => !groupWorkspaceIds || groupWorkspaceIds.has(summary.workspace.id)) } : undefined, [summaries.data, namespace, groupReady, groupWorkspaceIds])
  const summariesAsOfMs = Date.parse(summaries.updatedAt) || Date.now()

  const workspaces = wsList.data?.workspaces ?? []
  const scopeLabel = useMemo(() => {
    if (!scopeWorkspaceId) return groupId ? `Group · ${group?.title ?? groupId}` : 'All workspaces'
    return workspaces.find((w) => w.id === scopeWorkspaceId)?.title ?? scopeWorkspaceId
  }, [scopeWorkspaceId, workspaces, groupId, group])

  const releases = useMemo<ReleaseSummary[]>(() => scoped?.graph.graph.releases ?? [], [scoped])
  const releaseScope = useMemo(
    // The same resolution as the workspace Overview (URL, then the remembered per-workspace choice,
    // then the single active release), so both pages count the same scope (task 07705243).
    () => resolveOverviewReleaseScope({ urlValue: releaseParam, rememberedValue: getRememberedRelease(scopeWorkspaceId), releases }),
    [releaseParam, releases, scopeWorkspaceId]
  )
  const releaseValue = serializeReleaseFilter(releaseScope) ?? 'all'

  // Resolve the destination's remembered/default release once its graph is ready. Store the
  // explicit result on this history entry so Back, reload and new tabs use the same scope.
  useEffect(() => {
    if (!scoped) return
    const url = new URL(window.location.href)
    if (readWorkspaceIdFromLocation() !== scopeWorkspaceId) return
    if (url.searchParams.get('release') !== releaseValue) {
      url.searchParams.set('release', releaseValue)
      window.history.replaceState(window.history.state, '', url.toString())
      setReleaseParam(releaseValue)
    }
  }, [scoped, scopeWorkspaceId, releaseValue])

  const chooseRelease = useCallback((value: string) => {
    const url = new URL(window.location.href)
    url.searchParams.set('release', value)
    // A scope edit inside one view replaces its entry rather than adding one per change.
    window.history.replaceState(window.history.state, '', url.toString())
    setReleaseParam(value)
    rememberRelease(scopeWorkspaceId, resolveOverviewReleaseScope({ urlValue: value, rememberedValue: null, releases }))
  }, [scopeWorkspaceId, releases])
  const chooseReleaseRef = useRef(chooseRelease)
  chooseReleaseRef.current = chooseRelease

  const publishReleaseScope = useContext(PublishReleaseScopeContext)
  const releaseOptions = useMemo(() => [
    { value: 'all', label: 'All releases' },
    ...overviewReleaseOptions(releases, releaseScope).map((release) => ({
      value: release.id,
      label: `${release.name}${release.state === 'planned' ? '' : ` (${release.state})`}`
    })),
    { value: 'backlog', label: 'Unassigned to a release' }
  ], [releases, releaseScope])
  useEffect(() => {
    publishReleaseScope(scoped && releases.length > 0
      ? { value: releaseValue, options: releaseOptions, onChange: (value) => chooseReleaseRef.current(value) }
      : null)
  }, [publishReleaseScope, scoped, releases.length, releaseValue, releaseOptions])
  useEffect(() => () => publishReleaseScope(null), [publishReleaseScope])

  const scopeTaskIds = useMemo(
    () => (scoped ? releaseScopeTaskIds(scoped.graph.graph.tasks, releaseScope) : null),
    [scoped, releaseScope]
  )
  const windowMs = scoped ? readInProgressEvidenceWindowMs(scoped.bootstrap.workspace.metadata) : undefined
  const asOfMs = scoped ? Date.parse(scoped.graph.metricAsOf ?? '') || Date.now() : Date.now()
  const executionBands = useMemo(
    () => (scoped && windowMs ? projectExecutionBands(scoped.graph.graph.tasks, windowMs, asOfMs, scopeTaskIds) : undefined),
    [scoped, scopeTaskIds, windowMs, asOfMs]
  )
  const releaseSnapshot = useMemo(
    () => (scoped && windowMs ? projectReleaseKpis(scoped.graph.graph.tasks, windowMs, asOfMs, scopeTaskIds) : undefined),
    [scoped, scopeTaskIds, windowMs, asOfMs]
  )
  // Leaves are found over the whole graph and then scoped, as the Tasks list does.
  const releaseFlow = useMemo(
    () => (scoped ? projectFlowKpis(scoped.graph.graph.tasks, scopeTaskIds) : undefined),
    [scoped, scopeTaskIds]
  )
  const allFlow = useMemo(() => {
    if (scopeWorkspaceId || !summariesForNamespace || !scopedAttention) return undefined
    const obligations = new Map<string, number>()
    for (const item of buildOperatorInbox({ signals: scopedAttention.signals }).actionRequired) {
      if (item.workspaceId) obligations.set(item.workspaceId, (obligations.get(item.workspaceId) ?? 0) + 1)
    }
    return projectAllWorkspaceFlow(summariesForNamespace.summaries, activityWindow, summariesAsOfMs, obligations)
  }, [scopeWorkspaceId, summariesForNamespace, scopedAttention, activityWindow, summariesAsOfMs])
  const signalBands = useMemo(
    () => (scopedAttention && groupReady && (!scopeWorkspaceId || scoped) ? projectSignalBands(scopedAttention, scopeWorkspaceId, scopeTaskIds, resolvedApprovals) : undefined),
    [scopedAttention, scopeWorkspaceId, scopeTaskIds, scoped, groupReady, resolvedApprovals]
  )

  const agentLabel = useCallback((agentId: string) => {
    const agents = scoped ? [...scoped.bootstrap.agents, ...(scoped.bootstrap.lead ? [scoped.bootstrap.lead] : [])] : []
    return agents.find((agent) => agent.id === agentId)?.displayName ?? agentId
  }, [scoped])

  // Selection opens the entity's own page; there is no persistent Inspector to fill (audit d4e8cbf2
  // section 6), so every surface's select and OPEN TASK controls navigate to an exact URL.
  const handleOpenTask = useCallback((entity: SelectedEntity) => {
    const target = navigationTarget(entityNavigation(entity, 'tasks'))
    onNavigate(target.tab, target.route, target.params)
  }, [onNavigate])
  const openTask = useCallback((taskId: string) => {
    handleOpenTask({ kind: 'task', id: taskId, workspaceId: scopeWorkspaceId })
  }, [handleOpenTask, scopeWorkspaceId])
  const openSignal = useCallback((item: InboxItem) => {
    if (item.taskId) openTask(item.taskId)
    else handleOpenTask({ kind: item.subject.kind, id: item.subject.id, workspaceId: item.workspaceId ?? scopeWorkspaceId } as SelectedEntity)
  }, [handleOpenTask, openTask, scopeWorkspaceId])
  const handleOpenWorkspace = useCallback((workspaceId: string) => {
    onNavigate('home', 'home', new URLSearchParams({ workspaceId }))
  }, [onNavigate])

  const viewLink = (target: CockpitView, label: string) => {
    const params = new URLSearchParams()
    if (scopeWorkspaceId) {
      params.set('workspaceId', scopeWorkspaceId)
      params.set('release', releaseValue)
    }
    return { label, href: hashHref(`home/${target}`, params), onClick: () => onNavigate('home', `home/${target}`, scopeWorkspaceId ? params : undefined) }
  }
  const tasksLink = (execution: 'stalled' | 'executing') => {
    if (!scopeWorkspaceId) return undefined
    const params = executionDrilldownParams(execution, scopeWorkspaceId, releaseValue)
    return { label: 'View all', href: hashHref('tasks', params), onClick: () => onNavigate('tasks', undefined, params) }
  }
  const flowLink = (workspaceId: string, release: string) => (stage: FlowStage | 'total') => {
    const params = flowDrilldownParams(stage, workspaceId, release)
    return { label: 'Open in Tasks', href: hashHref('tasks', params), onClick: () => onNavigate('tasks', undefined, params) }
  }
  const selectWorkspace = (workspaceId: string) => {
    setLocationWorkspaceId(workspaceId)
    writeWorkspaceIdToUrl(workspaceId, false)
  }
  const metricsLink = scopeWorkspaceId ? (() => {
    const params = new URLSearchParams({ workspaceId: scopeWorkspaceId })
    params.set('release', releaseValue)
    const workspaceRoute = 'home/metrics'
    return { label: 'Metrics', href: hashHref(workspaceRoute, params), onClick: () => onNavigate('home', workspaceRoute, params) }
  })() : undefined

  const deliveryMetricsLink = scopeWorkspaceId ? (() => {
    const params = new URLSearchParams(window.location.search)
    params.set('workspaceId', scopeWorkspaceId)
    params.set('release', releaseValue)
    params.set('metricsView', 'delivery')
    return { href: hashHref('home/metrics', params), onClick: () => onNavigate('home', 'home/metrics', params) }
  })() : undefined

  const effectiveAttentionError = attention.error ?? (scoped?.attentionError ? new Error(scoped.attentionError) : null)
  const signalsState: BandState = !groupReady || (scopeWorkspaceId && !scoped)
    ? (scopeData.error ? 'error' : 'loading')
    : attentionBandState(scopedAttention, effectiveAttentionError, attention.isFetching)
  // Obligations outside the window come from attention, so both must load before All progress shows.
  const allProgressState: BandState = allFlow ? 'ready' : summaries.error || attention.error ? 'error' : 'loading'
  const retryAllProgress = () => { summaries.refresh(); attention.refresh() }
  const renderMs = Date.now()
  // A failure stays visible while the next refresh is in flight (lastError), until a success.
  const staleAllSources = allFlow ? [summaries, attention].filter(resource =>
    resourceFreshness({ hasData: true, error: resource.error ?? resource.lastError, updatedAt: resource.updatedAt, nowMs: renderMs }) === 'stale') : []
  const oldestStale = staleAllSources.reduce<typeof staleAllSources[number] | undefined>((oldest, resource) =>
    !oldest || (Date.parse(resource.updatedAt) || 0) < (Date.parse(oldest.updatedAt) || 0) ? resource : oldest, undefined)
  const allProgress: AllProgressProps = {
    state: allProgressState,
    data: allFlow,
    asOf: allFlow ? new Date(summariesAsOfMs).toISOString() : undefined,
    error: summaries.error?.message ?? attention.error?.message,
    onRetry: retryAllProgress,
    stale: oldestStale ? {
      lastSuccessAt: oldestStale.updatedAt,
      error: staleAllSources.map(resource => (resource.error ?? resource.lastError)?.message).find(Boolean),
      onRetry: retryAllProgress
    } : undefined,
    window: activityWindow,
    onWindowChange: chooseActivityWindow,
    rowLink: (workspaceId, stage) => flowLink(workspaceId, 'all')(stage),
    onOpenWorkspace: selectWorkspace,
    viewAll: viewLink('progress', 'View all')
  }
  const scopeState: BandState | 'unscoped' = !scopeWorkspaceId ? 'unscoped' : scoped ? 'ready' : scopeData.error ? 'error' : 'loading'
  const scopeFailure = scopeData.error ?? scopeData.lastError
  const releaseStale: StaleProgress | undefined = scoped && resourceFreshness({ hasData: true, error: scopeFailure, updatedAt: scopeData.updatedAt, nowMs: renderMs }) === 'stale'
    ? { lastSuccessAt: scopeData.updatedAt, error: scopeFailure?.message, onRetry: scopeData.refresh }
    : undefined
  const reportTaskLink = (taskId: string) => {
    const params = new URLSearchParams(window.location.search)
    if (scopeWorkspaceId) { params.set('workspaceId', scopeWorkspaceId); params.set('release', releaseValue) }
    const route = `tasks/${encodeURIComponent(taskId)}`
    return { href: hashHref(route, params), onClick: () => onNavigate('tasks', route, params) }
  }
  const reportError = reportResource.error || (!scopeWorkspaceId ? wsList.error || groups.error : null)
  const reportView = (full: boolean) => <ReleaseReport full={full} model={report}
    state={resourceFreshness({ hasData: Boolean(report), error: reportError ?? (report ? reportResource.lastError : null), updatedAt: reportResource.updatedAt, nowMs: renderMs })} error={(reportError ?? reportResource.lastError)?.message}
    asOf={reportResource.updatedAt} scopeLabel={scopeWorkspaceId ? `${scopeLabel} · ${releaseScopeLabel(releaseScope, releases)}` : scopeLabel}
    onRetry={() => { reportResource.refresh(); if (!scopeWorkspaceId) { wsList.refresh(); groups.refresh() } }} taskLink={reportTaskLink}
    fullLink={deliveryMetricsLink || viewLink('progress', 'Metrics')} />

  const runtimeHealth = deriveRuntimeHealth({ data: groupReady ? scopedAttention : undefined, error: effectiveAttentionError, nowMs: Date.now() })
  const scopedTaskTitle = (taskId: string) => scoped?.graph.graph.tasks.find((task) => task.id === taskId)?.title

  // The header keeps only a compact health signal; full diagnostics, Recheck and agent recovery live
  // in the Health view. An actionable incident stays visible from every other Cockpit view.
  const healthIncident = runtimeHealth.service.state === 'unreachable' || runtimeHealth.service.state === 'stale' || runtimeHealth.agents.state === 'attention'
  const healthSummary = `Runtime: ${serviceHealthLabel(runtimeHealth.service.state)} · Agents: ${agentHealthLabel(runtimeHealth.agents)}`
  const openHealth = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onNavigate('home', 'home/health')
  }
  const header = (
    <div className="cockpit-header-strip">
      <div className="cockpit-header-scope">
        {/* Read-only: scope is changed from the global picker in the app header, not here. */}
        <span className="muted cockpit-header-scope-label">{scopeLabel}</span>
      </div>
      {view !== 'health' && (
        <a className={`cockpit-health-summary${healthIncident ? ' cockpit-runtime-degraded' : ' muted'}`} href={hashHref('home/health')} onClick={openHealth}>
          {healthSummary}{healthIncident ? ' · Review in Health' : ''}
        </a>
      )}
    </div>
  )
  const healthDetails = (
    <RuntimeHealthStatus
      presentation="page"
      namespace={namespace}
      health={runtimeHealth}
      scopeLabel={scopeLabel}
      nowMs={Date.now()}
      checking={attention.isFetching}
      onRecheck={attention.refresh}
      onRetirementRefresh={() => { attention.refresh(); scopeData.refresh() }}
      onInspectAgent={(signal) => handleOpenTask({ kind: 'agent', id: signal.subject.id, workspaceId: signal.workspaceId } as SelectedEntity)}
      taskTitle={scopedTaskTitle}
    />
  )

  if (view) {
    return (
      <div className="cockpit-root">
        {header}
        <div className="cockpit-view-header">
          <a
            className="cockpit-view-back"
            href={hashHref('home')}
            onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onNavigate('home') }}
          >
            ← Cockpit
          </a>
          <h2 className="cockpit-view-title" tabIndex={-1}>{COCKPIT_VIEWS[view]}</h2>
        </div>
        {!groupReady ? (
          <p role={groups.error || groups.data ? 'alert' : 'status'}>{groups.error ? `Group unavailable: ${groups.error.message}` : groups.data ? 'This group is missing or archived. Choose another group.' : 'Loading group scope…'}</p>
        ) : view === 'health' ? healthDetails : (view === 'needs-you' || view === 'lead-queue') && scopeWorkspaceId && !scoped ? (
          // The release scope needs the workspace graph; an unscoped list here would contradict the band.
          // Approvals do not: an explicit "All releases" keeps the whole panel, and a linked approval
          // stays reachable under any release, so neither waits for the graph (task 143f9a3e).
          <>
            {scopeData.error
              ? <p className="cockpit-band-state" role="alert">Scope unavailable: {scopeData.error.message}. <button type="button" onClick={scopeData.refresh}>Retry</button></p>
              : <p className="muted" role="status">Loading this scope…</p>}
            {view === 'needs-you' && <ApprovalHistoryPanel
              namespace={namespace}
              scopeWorkspaceId={scopeWorkspaceId}
              scopeWorkspaceIds={groupWorkspaceIds}
              linkedOnly={releaseParam !== 'all'}
              resolvedApprovals={resolvedApprovals}
              onApprovalResolved={recordResolvedApproval}
            />}
          </>
        ) : view === 'needs-you' || view === 'lead-queue' ? (
          <OperatorActionInbox
            namespace={namespace}
            scopeWorkspaceId={scopeWorkspaceId}
            scopeWorkspaceIds={groupWorkspaceIds}
            onSelect={handleOpenTask}
            onOpenTask={handleOpenTask}
            onNavigate={onNavigate}
            focus={{ kind: view === 'needs-you' ? 'operator' : 'lead', scopeTaskIds }}
            resolvedApprovals={resolvedApprovals}
            onApprovalResolved={recordResolvedApproval}
          />
        ) : view === 'progress' || view === 'metrics' || view === 'board' ? (
          scopeWorkspaceId
            ? <p className="muted">Progress by workspace compares all workspaces. <button type="button" className="link-button" onClick={() => writeWorkspaceIdToUrl(undefined, false)}>Show all workspaces</button></p>
            : <><AllProgress progress={allProgress} nowMs={summariesAsOfMs} bounded={false} />{view !== 'board' && reportView(true)}</>
        ) : view === 'feed' ? (
          <OperatorFeed
            namespace={namespace}
            scopeWorkspaceId={scopeWorkspaceId}
            scopeWorkspaceIds={groupWorkspaceIds}
            onSelect={handleOpenTask}
            onOpenTask={handleOpenTask}
            onNavigate={onNavigate}
          />
        ) : scopeWorkspaceId ? (
          <OperatorLeadConversation namespace={namespace} workspaceId={scopeWorkspaceId} />
        ) : (
          <p className="muted">Select a workspace to read its operator ↔ lead conversation.</p>
        )}
      </div>
    )
  }

  return (
    <div className="cockpit-root">
      {header}
      <h2 className="cockpit-page-title" tabIndex={-1}>Cockpit</h2>
      {healthIncident && (
        <p className="cockpit-band-state cockpit-runtime-degraded" role="status">
          {healthSummary}. <a href={hashHref('home/health')} onClick={openHealth}>See the details in Health</a>
        </p>
      )}
      <OperatorHoldControls namespace={namespace} groupId={groupId} />

      {scopeWorkspaceId && <PlannedRestartRecoveryPanel namespace={namespace} workspaceId={scopeWorkspaceId} />}

      {!groupReady && <p role={groups.error || groups.data ? 'alert' : 'status'}>{groups.error ? `Group unavailable: ${groups.error.message}` : groups.data ? 'This group is missing or archived. Choose another group.' : 'Loading group scope…'}</p>}
      <CockpitBands
        progressReport={groupReady ? reportView(false) : undefined}
        releaseScoped={Boolean(scopeTaskIds)}
        nowMs={asOfMs}
        signals={{ state: signalsState, bands: signalBands, error: effectiveAttentionError?.message, onRetry: () => { attention.refresh(); scopeData.refresh() } }}
        execution={{
          state: scopeState,
          bands: executionBands,
          windowMs,
          error: scopeData.error?.message,
          onRetry: scopeData.refresh,
          stalledViewAll: tasksLink('stalled'),
          executingViewAll: tasksLink('executing')
        }}
        release={{
          state: scopeState,
          label: scoped ? releaseScopeLabel(releaseScope, releases) : '',
          snapshot: releaseSnapshot,
          metricsViewAll: metricsLink,
          flow: releaseFlow,
          flowLink: scopeWorkspaceId ? flowLink(scopeWorkspaceId, releaseValue) : undefined,
          stale: releaseStale,
          activeReleaseNames: releases.filter((item) => item.state === 'active').map((item) => item.name)
        }}
        allProgress={scopeWorkspaceId ? undefined : allProgress}
        lead={{
          displayName: scoped?.bootstrap.lead?.displayName,
          leadState: scoped?.bootstrap.workspace.leadState,
          conversation: scopeWorkspaceId ? (() => {
            const hash = workspaceRoute(scopeWorkspaceId, 'conversation')
            return { label: 'Conversation', href: hashHref(hash), onClick: () => onNavigate('workspaces', hash) }
          })() : undefined
        }}
        needsYouViewAll={viewLink('needs-you', 'View all')}
        leadViewAll={viewLink('lead-queue', 'View all')}
        agentLabel={agentLabel}
        onOpenSignal={openSignal}
        renderSignalAction={(item) => <OperatorDecisionActions item={item} onOpen={() => openSignal(item)} onResolved={recordResolvedApproval} />}
        onOpenTask={openTask}
        needsYouNotice={signalBands?.hiddenOutOfScope ? (
          <ReleaseScopeHiddenNotice count={signalBands.hiddenOutOfScope} onShowAll={() => chooseRelease('all')} />
        ) : null}
      />

      <nav className="cockpit-secondary-links muted" aria-label="Cockpit history">
        <a href={hashHref('home/feed')} onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onNavigate('home', 'home/feed') }}>Operator feed</a>
        <a href={hashHref('events')} onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onNavigate('events') }}>Events</a>
      </nav>

      {scopeWorkspaceId ? (
        <div className="cockpit-grid-matrix cockpit-scope-footer muted" data-testid="cockpit-scoped-footer">
          <span>Showing only {scopeLabel}.</span>
          <span>Change workspace using the top workspace picker.</span>
        </div>
      ) : groupReady ? (
        <div className="cockpit-grid-matrix">
          <WorkspaceMatrix
            workspaceIds={groupWorkspaceIds}
            scopeLabel={groupId ? scopeLabel : undefined}
            namespace={namespace}
            selectedWorkspaceId={scopeWorkspaceId}
            attention={scopedAttention}
            onOpenWorkspace={handleOpenWorkspace}
          />
        </div>
      ) : null}
    </div>
  )
}
