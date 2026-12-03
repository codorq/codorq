import { useState, useEffect, useMemo, useCallback, useRef, useContext, type MouseEvent as ReactMouseEvent } from 'react'
import type { TaskList, TaskEvent, TaskGraphResponse, Paged, WorkspaceBootstrap, WorkspaceRecord, TaskNode, TaskIdLookupCandidate, TaskIdResolveResponse, TabId } from './types'
import { fetchJson, formatTs, isAbortError } from './utils'
import { formatTaskStatus } from './shared/status'
import { readInProgressEvidenceWindowMs } from '../../src/core/task-execution-tracking.js'
import { TaskList as TaskListView } from './tasks/TaskList'
import { TaskInspectorPanel } from './tasks/TaskInspectorPanel'
import { workspaceIdFromListId } from './tasks/taskAttention'
import { TaskTriageToolbar } from './tasks/TaskTriageToolbar'
import { ReleaseScopeBar, RELEASE_STATE_LABEL } from './tasks/ReleaseScopeBar'
import { ReleaseManagePanel } from './tasks/ReleaseManagePanel'
import { PublishReleaseScopeContext } from './shared/releaseScopeControl'
import { releaseScopeTaskIds } from './workspaces/releaseScope'
import { ReleaseHierarchyList } from './tasks/ReleaseHierarchyList'
import { ReleaseMoveBar } from './tasks/ReleaseMoveBar'
import {
  applyReleaseFilter,
  applyReleaseTriage,
  getRememberedRelease,
  parseReleaseFilter,
  readReleaseView,
  rememberRelease,
  releasesRequestUrl,
  selectableRootIds,
  serializeReleaseFilter,
  effectiveReleaseId,
  type HierarchyTask,
  type ReleaseExecutionMode,
  type ReleaseFilter,
  type ReleaseSummary
} from './tasks/releaseHelpers'

import {
  buildTaskQueryContext,
  clearAllTaskFilters,
  createDefaultTaskTriageState,
  filterAndSortTasks,
  OPEN_TASK_STATUSES,
  isTaskIdQuery,
  selectionIsOutOfView,
  taskTriageStateFromUrl,
  writeTaskTriageStateToUrl,
  type TaskTriageState
} from './tasks/taskQuery'
import { readWorkspaceIdFromLocation, subscribeToWorkspaceScope, writeWorkspaceIdToUrl } from './shared/workspaceScope'
import { selectTaskIdLookupCandidate, type TaskIdLookupState } from './tasks/taskIdLookup'
import { PageHelpLink } from './shared/PageHelpLink'

function taskIdFromRoute(route?: string): string {
  if (!route) return ''
  try {
    return decodeURIComponent(route)
  } catch {
    return route
  }
}

export function TasksTab({
  namespace,
  workspaceIds,
  route,
  view,
  viewSwitchManaged = false,
  onNavigate
}: {
  namespace: string
  workspaceIds?: ReadonlySet<string>
  route?: string
  view?: 'list' | 'releases'
  viewSwitchManaged?: boolean
  onNavigate?: (tab: TabId, route?: string, params?: URLSearchParams) => void
}) {
  const [lists, setLists] = useState<TaskList[]>([])
  const [selectedListId, setSelectedListId] = useState('')
  const [events, setEvents] = useState<TaskEvent[]>([])
  const [triageState, setTriageState] = useState(() => typeof window === 'undefined'
    ? createDefaultTaskTriageState()
    : taskTriageStateFromUrl(new URL(window.location.href)))
  const [graph, setGraph] = useState<TaskGraphResponse['graph'] | null>(null)
  const [graphAsOf, setGraphAsOf] = useState<string | undefined>()
  const [listsLoading, setListsLoading] = useState(true)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [refreshReason, setRefreshReason] = useState<'manual' | 'auto' | ''>('')
  const [refreshing, setRefreshing] = useState(false)
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(true)
  const [lastSyncedAt, setLastSyncedAt] = useState('')
  const [taskError, setTaskError] = useState('')
  const [agentMap, setAgentMap] = useState<Map<string, string>>(new Map())
  const [workspaceMetadataById, setWorkspaceMetadataById] = useState<Map<string, Record<string, unknown> | undefined> | null>(null)
  const [idLookup, setIdLookup] = useState<TaskIdLookupState | null>(null)
  const [routeLoadState, setRouteLoadState] = useState<{
    taskId: string
    status: 'loading' | 'found' | 'not_found' | 'error'
    task?: TaskNode
    message?: string
  } | null>(null)
  const [routeRetryNonce, setRouteRetryNonce] = useState(0)
  const [linkCopied, setLinkCopied] = useState(false)
  // Release planning state. The flat triage board stays exactly as it was; the release view is an
  // additional mode so an operator who never opens it sees no change (task c341d4b8).
  const [releases, setReleases] = useState<ReleaseSummary[]>([])
  const [releasesLoaded, setReleasesLoaded] = useState(false)
  const [releasesError, setReleasesError] = useState('')
  const [releaseMode, setReleaseMode] = useState(() => view === 'releases' || (view !== 'list' && typeof window !== 'undefined' && readReleaseView(window.location.search)))
  // Lazily seeded from the URL (unvalidated -- `releases` isn't loaded yet) rather than a hardcoded
  // 'all': the URL-sync effect below runs on this very first render too, and syncing 'all' back to
  // the URL before the real value was ever read would permanently erase an explicit ?release=<id>
  // (or ?release=backlog) before the default/validation effect ever gets a chance to see it.
  const [releaseFilter, setReleaseFilter] = useState<ReleaseFilter>(() => {
    if (typeof window === 'undefined') return { kind: 'all' }
    const raw = new URLSearchParams(window.location.search).get('release')
    if (!raw) return { kind: 'all' }
    if (raw === 'backlog') return { kind: 'backlog' }
    return { kind: 'release', releaseId: raw }
  })
  // 'all' and "no explicit choice yet" are indistinguishable in the URL/state alone (serializing
  // 'all' writes no `release` param). This tracks whether the operator (or a restored URL) has
  // ever explicitly settled on a filter, so a later releases refresh doesn't re-apply the fresh
  // active-release default over an explicit choice that happens to also have no URL param (AC8;
  // finding 3377fc17).
  const hasExplicitReleaseFilterRef = useRef(
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('release')
  )
  const [selectedRootIds, setSelectedRootIds] = useState<string[]>([])
  const [collapsedRootIds, setCollapsedRootIds] = useState<string[]>([])
  const [showCancelledReleases, setShowCancelledReleases] = useState(false)
  const [manageReleasesOpen, setManageReleasesOpen] = useState(false)
  const [releaseManagementError, setReleaseManagementError] = useState('')
  const [moveTargetReleaseId, setMoveTargetReleaseId] = useState<string | null>(null)
  const [moveBusy, setMoveBusy] = useState(false)
  const [moveConflict, setMoveConflict] = useState<{ message: string; staleTaskIds: string[] } | null>(null)
  const autoRefreshMs = 60000
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const notFoundHeadingRef = useRef<HTMLDivElement | null>(null)
  const listHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const originRowIdRef = useRef('')
  const listScrollTopRef = useRef(0)
  const previousRouteTaskIdRef = useRef('')
  const [pendingListFocusId, setPendingListFocusId] = useState('')

  const routeTaskId = route && route !== 'list' && route !== 'releases' ? taskIdFromRoute(route) : ''

  useEffect(() => {
    if (view === 'releases') setReleaseMode(true)
    else if (view === 'list') setReleaseMode(false)
  }, [view])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const formatAgent = (agent: { displayName: string; roles: string[] }) => `${agent.displayName} [${agent.roles.join(', ')}]`
    const recordBootstrap = (map: Map<string, string>, b: { bootstrap: WorkspaceBootstrap }) => {
      for (const agent of b.bootstrap.agents) {
        map.set(agent.id, formatAgent(agent))
      }
      if (b.bootstrap.lead) {
        map.set(b.bootstrap.lead.id, `${b.bootstrap.lead.displayName} [lead]`)
      }
    }
    const fetchWorkspaceBootstrap = async (wsId: string, map: Map<string, string>) => {
      try {
        const b = await fetchJson<{ bootstrap: WorkspaceBootstrap }>(
          `/api/workspaces/bootstrap?workspaceId=${encodeURIComponent(wsId)}&namespace=${encodeURIComponent(namespace)}`,
          { signal: controller.signal }
        )
        if (cancelled || controller.signal.aborted) return
        recordBootstrap(map, b)
      } catch (e) {
        if (cancelled || controller.signal.aborted || isAbortError(e)) return
        console.error('Failed to fetch workspace bootstrap for agent map', wsId, e)
      }
    }
    fetchJson<{ workspaces: WorkspaceRecord[] }>(
      `/api/workspaces?namespace=${encodeURIComponent(namespace)}`,
      { signal: controller.signal }
    )
      .then(async (data) => {
        if (cancelled || controller.signal.aborted) return
        const map = new Map<string, string>()
        const workspaces = data.workspaces || []
        setWorkspaceMetadataById(new Map(workspaces.map((ws) => [ws.id, ws.metadata])))
        const preferredWorkspaceId = workspaceIdFromListId(selectedListId) || readWorkspaceIdFromLocation()
        const prioritized = preferredWorkspaceId
          ? [
              ...workspaces.filter((ws) => ws.id === preferredWorkspaceId),
              ...workspaces.filter((ws) => ws.id !== preferredWorkspaceId)
            ]
          : workspaces
        if (prioritized.length === 0) {
          setAgentMap(map)
          return
        }
        // Resolve the active workspace first so its task rows and inspector show callsigns immediately.
        const [firstWs, ...restWs] = prioritized
        await fetchWorkspaceBootstrap(firstWs.id, map)
        if (cancelled || controller.signal.aborted) return
        setAgentMap(new Map(map))
        const concurrency = 4
        for (let i = 0; i < restWs.length; i += concurrency) {
          if (cancelled || controller.signal.aborted) return
          await Promise.all(restWs.slice(i, i + concurrency).map((ws) => fetchWorkspaceBootstrap(ws.id, map)))
          if (cancelled || controller.signal.aborted) return
          setAgentMap(new Map(map))
        }
      })
      .catch((error) => {
        if (cancelled || controller.signal.aborted || isAbortError(error)) return
        // Agent labels are ancillary to the task board. Keep the board usable when
        // the roster endpoint is unavailable, while still consuming the rejection.
        console.error('Failed to fetch workspace agents for task labels', error)
        setAgentMap(new Map())
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [namespace])

  useEffect(() => {
    let cancelled = false
    const query = new URLSearchParams({ namespace, pageSize: '100' })
    setListsLoading(true)
    fetchJson<Paged<TaskList> & { items: TaskList[] }>(`/api/tasks/lists?${query.toString()}`)
      .then((data) => {
        if (cancelled) return
        const items = data.items || []
        setTaskError('')
        setLists(items)
        setSelectedListId((current) => {
          if (current && items.some((list) => list.id === current)) return current
          const requestedWorkspaceId = readWorkspaceIdFromLocation()
          const requestedList = requestedWorkspaceId
            ? items.find((list) => workspaceIdFromListId(list.id) === requestedWorkspaceId)
            : undefined
          if (requestedList) return requestedList.id
          return ''
        })
      })
      .catch((error) => {
        if (cancelled) return
        setTaskError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (cancelled) return
        setListsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [namespace, refreshNonce])

  // The top-bar picker is the sole scope control: follow later changes and never silently select
  // the first workspace when the operator clears it back to All.
  useEffect(() => subscribeToWorkspaceScope((workspaceId) => {
    if (!workspaceId) {
      setSelectedListId('')
      onNavigate?.('tasks', 'tasks')
      return
    }
    setSelectedListId((current) => {
      if (workspaceIdFromListId(current) === workspaceId) return current
      return lists.find((list) => workspaceIdFromListId(list.id) === workspaceId)?.id || current
    })
  }), [lists, onNavigate])

  useEffect(() => {
    if (!selectedListId) {
      setGraph(null)
      setEvents([])
      setRefreshing(false)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    const query = new URLSearchParams({ namespace, listId: selectedListId })
    setRefreshing(true)
    fetchJson<TaskGraphResponse>(`/api/tasks/graph?${query.toString()}`, { signal: controller.signal })
      .then((data) => {
        if (cancelled) return
        setTaskError('')
        setGraph(data.graph)
        setGraphAsOf(data.metricAsOf ?? new Date().toISOString())
        setEvents(data.events || [])
        setLastSyncedAt(new Date().toISOString())
      })
      .catch((error) => {
        if (cancelled || controller.signal.aborted || isAbortError(error)) return
        setGraph(null)
        setEvents([])
        setTaskError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (cancelled) return
        setRefreshing(false)
        setRefreshReason('')
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [namespace, selectedListId, refreshNonce])

  useEffect(() => {
    if (!autoRefreshEnabled) return
    const timer = setInterval(() => {
      setRefreshReason('auto')
      setRefreshNonce((current) => current + 1)
    }, autoRefreshMs)
    return () => clearInterval(timer)
  }, [autoRefreshEnabled])

  useEffect(() => {
    const handler = () => {
      setTriageState(taskTriageStateFromUrl(new URL(window.location.href)))
    }
    window.addEventListener('popstate', handler)
    return () => window.removeEventListener('popstate', handler)
  }, [])

  useEffect(() => {
    const url = writeTaskTriageStateToUrl(new URL(window.location.href), triageState)
    window.history.replaceState(null, '', url.toString())
  }, [triageState])

  const workspaceIdForReleases = useMemo(() => workspaceIdFromListId(selectedListId), [selectedListId])
  const previousWorkspaceIdForReleasesRef = useRef(workspaceIdForReleases)

  useEffect(() => {
    // A different workspace's active release (or lack of one) is a fresh question, even if the
    // operator had already settled on an explicit filter for the previous workspace. A manual or
    // auto refresh of the SAME workspace (refreshNonce alone changing) must not reset this, or an
    // explicit "All" the operator just picked would revert to the active-release default on the
    // very next refresh tick.
    if (workspaceIdForReleases !== previousWorkspaceIdForReleasesRef.current) {
      previousWorkspaceIdForReleasesRef.current = workspaceIdForReleases
      hasExplicitReleaseFilterRef.current = false
    }
    setReleasesLoaded(false)
    setReleasesError('')
    if (!workspaceIdForReleases) {
      setReleases([])
      // Not "loaded": selectedListId itself is still resolving (e.g. right after mount, before
      // /api/tasks/lists returns), not a workspace that genuinely has zero releases. Leaving
      // releasesLoaded false here keeps the default-application effect below from running against
      // this transient empty array -- which would otherwise treat an explicit ?release=<id> as
      // unknown, downgrade it to All, and have the URL-sync effect erase it before the real
      // releases ever arrive.
      return
    }
    let cancelled = false
    const controller = new AbortController()
    setReleases([])
    fetchJson<{ releases: ReleaseSummary[] }>(releasesRequestUrl(workspaceIdForReleases), { signal: controller.signal })
      .then((response) => { if (!cancelled) { setReleases(response.releases || []); setReleasesLoaded(true) } })
      .catch((error) => {
        if (cancelled || controller.signal.aborted || isAbortError(error)) return
        setReleasesError(error instanceof Error ? error.message : String(error))
        setReleasesLoaded(true)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [workspaceIdForReleases, refreshNonce])

  useEffect(() => {
    // Applying the "no explicit choice yet" default against the transient empty array from before
    // the fetch resolves would wrongly and permanently conclude there is no active release.
    if (!releasesLoaded || releasesError) return
    if (typeof window === 'undefined') return
    const raw = new URLSearchParams(window.location.search).get('release')
    if (raw) {
      hasExplicitReleaseFilterRef.current = true
      const parsed = parseReleaseFilter(raw, releases)
      setReleaseFilter(parsed)
      rememberRelease(workspaceIdForReleases, parsed)
      return
    }
    // No explicit URL value: a fresh Releases entry (no prior choice this workspace) defaults to
    // the active release (AC8) exactly once; a later releases refresh must not re-apply this
    // default over an explicit "All" the operator picked in the meantime, since 'all' also
    // serializes to no URL param and would otherwise look identical to "never chosen".
    if (hasExplicitReleaseFilterRef.current) return
    hasExplicitReleaseFilterRef.current = true

    // Check remembered valid selection (AC2: explicit URL and remembered valid selection win)
    const remembered = getRememberedRelease(workspaceIdForReleases)
    if (remembered) {
      if (remembered === 'backlog') {
        setReleaseFilter({ kind: 'backlog' })
        return
      }
      if (remembered === 'all') {
        setReleaseFilter({ kind: 'all' })
        return
      }
      const matched = releases.find((candidate) => candidate.id === remembered)
      if (matched) {
        setReleaseFilter({ kind: 'release', releaseId: matched.id })
        return
      }
    }

    // Fallback (AC2): highest-ranked active, then first planned, then a sensible Backlog/All state
    const sorted = [...releases].sort((left, right) => left.rank - right.rank)
    const activeRelease = sorted.find((release) => release.state === 'active')
    if (activeRelease) {
      setReleaseFilter({ kind: 'release', releaseId: activeRelease.id })
      return
    }
    const plannedRelease = sorted.find((release) => release.state === 'planned')
    if (plannedRelease) {
      setReleaseFilter({ kind: 'release', releaseId: plannedRelease.id })
      return
    }
    setReleaseFilter({ kind: 'all' })
  }, [releases, releasesLoaded, releasesError, workspaceIdForReleases])

  // Browser Back/Forward changes the URL without remounting the tab, and without this the explicit
  // release the operator had navigated to (or away from) would silently keep showing whatever
  // releaseFilter last happened to be in state.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handler = () => {
      hasExplicitReleaseFilterRef.current = true
      const params = new URLSearchParams(window.location.search)
      setReleaseMode(readReleaseView(window.location.search))
      const raw = params.get('release')
      const parsed = parseReleaseFilter(raw, releases)
      setReleaseFilter(parsed)
      rememberRelease(workspaceIdForReleases, parsed)
    }
    window.addEventListener('popstate', handler)
    return () => window.removeEventListener('popstate', handler)
  }, [releases, workspaceIdForReleases])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    const serialized = serializeReleaseFilter(releaseFilter)
    if (serialized) url.searchParams.set('release', serialized)
    else if (url.searchParams.get('release') !== 'all') url.searchParams.delete('release')
    url.searchParams.set('view', releaseMode ? 'releases' : 'triage')
    window.history.replaceState(null, '', url.toString())
    if (hasExplicitReleaseFilterRef.current && workspaceIdForReleases) {
      rememberRelease(workspaceIdForReleases, releaseFilter)
    }
  }, [releaseFilter, releaseMode, workspaceIdForReleases])

  const switchReleaseView = useCallback((next: boolean) => {
    if (next === releaseMode) return
    setReleaseMode(next)
    const currentUrl = window.location.href
    onNavigate?.('tasks', next ? 'tasks/releases' : 'tasks')
    if (!onNavigate || window.location.href === currentUrl) {
      const url = new URL(window.location.href)
      url.searchParams.set('view', next ? 'releases' : 'triage')
      window.history.pushState(null, '', url.toString())
    }
  }, [releaseMode, onNavigate])

  const chooseReleaseScope = useCallback((value: string) => {
    const next: ReleaseFilter = value === 'all' ? { kind: 'all' } : value === 'backlog' ? { kind: 'backlog' } : { kind: 'release', releaseId: value }
    hasExplicitReleaseFilterRef.current = true
    const url = new URL(window.location.href)
    url.searchParams.set('release', value)
    window.history.pushState(null, '', url.toString())
    setReleaseFilter(next)
    setSelectedRootIds([])
    rememberRelease(workspaceIdForReleases, next)
  }, [workspaceIdForReleases])
  const publishReleaseScope = useContext(PublishReleaseScopeContext)
  const releaseScopeOptions = useMemo(() => [
    { value: 'all', label: 'All releases' }, { value: 'backlog', label: 'Backlog' },
    ...[...releases].sort((a, b) => a.rank - b.rank)
      .filter(release => release.state !== 'cancelled' || showCancelledReleases || (releaseFilter.kind === 'release' && releaseFilter.releaseId === release.id))
      .map(release => ({ value: release.id, label: `${release.name} · ${RELEASE_STATE_LABEL[release.state]}` }))
  ], [releases, showCancelledReleases, releaseFilter])
  useEffect(() => {
    // List rows are release-scoped too, so the selector is shown in both views; a hidden active
    // filter would leave the scope of the list unknowable.
    publishReleaseScope(!routeTaskId && workspaceIdForReleases ? {
      value: releaseFilter.kind === 'release' ? releaseFilter.releaseId : releaseFilter.kind,
      options: releasesLoaded && !releasesError ? releaseScopeOptions : [{ value: releaseFilter.kind === 'release' ? releaseFilter.releaseId : releaseFilter.kind, label: releasesError ? 'Releases unavailable' : 'Loading releases…' }],
      disabled: !releasesLoaded || Boolean(releasesError),
      onChange: chooseReleaseScope
    } : null)
  }, [publishReleaseScope, routeTaskId, workspaceIdForReleases, releaseFilter, releaseScopeOptions, releasesLoaded, releasesError, chooseReleaseScope])
  useEffect(() => () => publishReleaseScope(null), [publishReleaseScope])
  useEffect(() => { setManageReleasesOpen(false); setReleaseManagementError('') }, [workspaceIdForReleases, routeTaskId, releaseMode])

  const allTasks = useMemo<TaskNode[]>(() => (graph?.tasks || []).filter(task => !workspaceIds || workspaceIds.has(workspaceIdFromListId(task.listId) ?? '')), [graph, workspaceIds])
  const agentLabel = useCallback((id: string) => agentMap.get(id), [agentMap])
  const queryContext = useMemo(() => buildTaskQueryContext(graph, agentLabel), [agentLabel, graph])
  // The same workspace evidence window the Cockpit Stalled/Executing counts use; unknown until the
  // workspace record loads, and then the execution filter matches nothing rather than guessing.
  const executionWindowMs = useMemo(() => workspaceIdForReleases && workspaceMetadataById?.has(workspaceIdForReleases)
    ? readInProgressEvidenceWindowMs(workspaceMetadataById.get(workspaceIdForReleases))
    : undefined, [workspaceMetadataById, workspaceIdForReleases])
  const visibleTasks = useMemo(() => {
    // Resolve inherited release membership on the complete graph, before triage
    // can remove a parent. List rows, counts and selection share this same scope.
    const scopeIds = releaseScopeTaskIds(allTasks, releaseFilter)
    return filterAndSortTasks(allTasks, queryContext, triageState, Date.now(), executionWindowMs)
      .filter(task => scopeIds === null || scopeIds.has(task.id))
  }, [allTasks, queryContext, triageState, executionWindowMs, releaseFilter])
  const releaseTasks = useMemo<HierarchyTask[]>(
    () => allTasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      releaseId: (task as { releaseId?: string | null }).releaseId ?? null,
      isSummaryTask: task.metadata?.isSummaryTask === true,
      summaryTaskId: typeof task.metadata?.summaryTaskId === 'string' ? task.metadata.summaryTaskId : undefined,
      parentSummaryTaskId: typeof task.metadata?.parentSummaryTaskId === 'string' ? task.metadata.parentSummaryTaskId : undefined,
      parentTaskId: typeof task.metadata?.parentTaskId === 'string' ? task.metadata.parentTaskId : undefined,
      updatedAt: task.updatedAt,
      createdAt: task.createdAt,
      metadata: task.metadata
    })),
    [allTasks]
  )
  // An explicit status set (an Overview drilldown or a chosen status filter) lists matching leaves
  // only; the default Open triage keeps a release's completed history under its open work.
  const statusFilterIsExplicit = useMemo(() => {
    const chosen = [...triageState.statuses].sort()
    const defaults = [...OPEN_TASK_STATUSES].sort()
    return chosen.length !== defaults.length || chosen.some((status, index) => status !== defaults[index])
  }, [triageState.statuses])
  const filteredReleaseTasks = useMemo(
    () => applyReleaseFilter(
      applyReleaseTriage(releaseTasks, visibleTasks.map((task) => task.id), { leafOnly: statusFilterIsExplicit }),
      releaseFilter
    ),
    [releaseTasks, releaseFilter, statusFilterIsExplicit, visibleTasks]
  )

  const toggleSelectedRoot = useCallback((rootId: string) => {
    setSelectedRootIds((current) =>
      current.includes(rootId) ? current.filter((id) => id !== rootId) : [...current, rootId])
  }, [])
  const toggleCollapsedRoot = useCallback((rootId: string) => {
    setCollapsedRootIds((current) =>
      current.includes(rootId) ? current.filter((id) => id !== rootId) : [...current, rootId])
  }, [])

  const [reorderBusy, setReorderBusy] = useState(false)
  const [releaseModeError, setReleaseModeError] = useState('')
  const reorderReleases = useCallback(async (orderedReleaseIds: string[]) => {
    if (!workspaceIdForReleases) return
    setReorderBusy(true)
    setReleaseManagementError('')
    try {
      await fetchJson('/api/releases/reorder', {
        method: 'POST',
        body: {
          workspaceId: workspaceIdForReleases,
          orderedReleaseIds,
          expectedRevisions: Object.fromEntries(releases.map((release) => [release.id, release.revision]))
        }
      })
      setRefreshReason('manual')
      setRefreshNonce((current) => current + 1)
    } catch (error) {
      setReleaseManagementError(error instanceof Error ? error.message : String(error))
    } finally {
      setReorderBusy(false)
    }
  }, [releases, workspaceIdForReleases])

  const updateReleaseExecutionMode = useCallback(async (releaseId: string, executionMode: ReleaseExecutionMode) => {
    if (!workspaceIdForReleases) return
    const release = releases.find(candidate => candidate.id === releaseId)
    if (!release) {
      setReleaseModeError('Release data is unavailable. Reload releases before changing the mode.')
      setRefreshReason('manual')
      setRefreshNonce(current => current + 1)
      return
    }
    setReorderBusy(true)
    setReleaseManagementError('')
    try {
      await fetchJson('/api/releases/update', {
        method: 'POST',
        body: {
          releaseId,
          expectedRevision: release.revision,
          executionMode
        }
      })
      setReleaseModeError('')
      setRefreshReason('manual')
      setRefreshNonce((current) => current + 1)
    } catch (error) {
      const message = 'Release mode was not changed. Reloading releases; review the current mode before retrying.'
      setReleaseModeError(message)
      setReleaseManagementError(message)
      setRefreshReason('manual')
      setRefreshNonce(current => current + 1)
    } finally { setReorderBusy(false) }
  }, [releases, workspaceIdForReleases])


  const confirmReleaseMove = useCallback(async ({ acknowledgeActiveWork }: { acknowledgeActiveWork: boolean }) => {
    if (!workspaceIdForReleases || selectedRootIds.length === 0) return
    setMoveBusy(true)
    setMoveConflict(null)
    try {
      // expectedUpdatedAt per row is what makes a concurrent move fail loudly instead of
      // overwriting someone else's edit (RELEASE_PLANNING_V1 §5.4).
      const items = selectedRootIds.map((taskId) => ({
        taskId,
        expectedUpdatedAt: releaseTasks.find((task) => task.id === taskId)?.updatedAt
      }))
      await fetchJson('/api/tasks/release-move', {
        method: 'POST',
        body: {
          workspaceId: workspaceIdForReleases,
          targetReleaseId: moveTargetReleaseId,
          items,
          acknowledgeActiveWork
        }
      })
      setSelectedRootIds([])
      setRefreshReason('manual')
      setRefreshNonce((current) => current + 1)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const stale = message.match(/[0-9a-f-]{36}/g) || []
      setMoveConflict({
        message: /CONFLICT/i.test(message)
          ? 'This selection changed since you loaded it. Nothing was moved.'
          : message,
        staleTaskIds: stale
      })
    } finally {
      setMoveBusy(false)
    }
  }, [moveTargetReleaseId, releaseTasks, selectedRootIds, workspaceIdForReleases])

  const agentOptions = useMemo(() => {
    const options = new Map<string, string>()
    for (const facts of queryContext.factsByTaskId.values()) {
      if (facts.assignedAgentId) {
        options.set(facts.assignedAgentId, agentMap.get(facts.assignedAgentId) || facts.assignedAgentLabel)
      }
    }
    return Array.from(options, ([id, label]) => ({ id, label }))
      .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id))
  }, [agentMap, queryContext])

  const selectTask = useCallback((id: string) => {
    onNavigate?.('tasks', id ? `tasks/${encodeURIComponent(id)}` : 'tasks')
  }, [onNavigate])

  // The row that opened detail view is what Back should return focus to, so it must be captured
  // at the moment of navigating away -- afterward the list may have unmounted or re-filtered.
  const selectTaskFromRow = useCallback((id: string) => {
    originRowIdRef.current = id
    selectTask(id)
  }, [selectTask])

  const backToList = useCallback(() => {
    onNavigate?.('tasks', 'tasks')
  }, [onNavigate])

  const handleListScrollTopChange = useCallback((top: number) => {
    listScrollTopRef.current = top
  }, [])

  const navigateToTaskIdCandidate = useCallback((candidate: TaskIdLookupCandidate) => {
    setIdLookup((current) => selectTaskIdLookupCandidate(current, candidate))
    selectTask(candidate.id)
  }, [selectTask])

  // Known-ID lookup (task 5433b877): an ID-shaped query is a navigation intent across the whole
  // namespace, not a local text filter. Resolves independently of the currently loaded list and
  // active triage filters -- those are left untouched, per AC3.
  useEffect(() => {
    const query = triageState.query.trim()
    if (!isTaskIdQuery(query)) {
      setIdLookup(null)
      return
    }
    let cancelled = false
    setIdLookup({ query, status: 'loading', candidates: [] })
    const timer = setTimeout(() => {
      fetchJson<TaskIdResolveResponse>(`/api/tasks/resolve?namespace=${encodeURIComponent(namespace)}&taskId=${encodeURIComponent(query)}`)
        .then((data) => {
          if (cancelled) return
          const candidates = data.candidates || []
          if (candidates.length === 0) {
            setIdLookup({ query, status: 'not_found', candidates: [] })
            return
          }
          if (candidates.length > 1) {
            setIdLookup({ query, status: 'ambiguous', candidates })
            return
          }
          setIdLookup({ query, status: 'found', candidates })
          navigateToTaskIdCandidate(candidates[0])
        })
        .catch((error) => {
          if (cancelled) return
          setIdLookup({ query, status: 'error', candidates: [], error: error instanceof Error ? error.message : String(error) })
        })
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // navigateToTaskIdCandidate intentionally excluded: it is stable in the ways that matter here
    // (selectTask only depends on onNavigate) and including it would re-fire this fetch whenever
    // idLookup itself changes, which this effect is what sets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [namespace, triageState.query])

  // A task detail route is independent of the current list graph: that graph may be delayed,
  // filtered, stale, or unavailable. Fetch the addressed task directly so the detail route can
  // recover without guessing that an absent graph row means the task is missing.
  useEffect(() => {
    if (!routeTaskId) {
      setRouteLoadState(null)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    setRouteLoadState({ taskId: routeTaskId, status: 'loading' })
    fetchJson<{ ok: boolean; task?: TaskNode }>(`/api/tasks/get?taskId=${encodeURIComponent(routeTaskId)}`, { signal: controller.signal })
      .then((data) => {
        if (cancelled) return
        if (!data.task || data.task.id !== routeTaskId) {
          setRouteLoadState({ taskId: routeTaskId, status: 'not_found', message: `No task with ID "${routeTaskId}" was found in this namespace.` })
          return
        }
        setRouteLoadState({ taskId: routeTaskId, status: 'found', task: data.task })
        if (data.task.listId) {
          setSelectedListId(data.task.listId)
          writeWorkspaceIdToUrl(workspaceIdFromListId(data.task.listId))
        }
      })
      .catch((error) => {
        if (cancelled || controller.signal.aborted || isAbortError(error)) return
        setRouteLoadState({
          taskId: routeTaskId,
          status: 'error',
          message: error instanceof Error ? error.message : String(error)
        })
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [routeTaskId, namespace, routeRetryNonce])

  const applyTriageState = useCallback((next: TaskTriageState) => {
    setTriageState(next)
  }, [])

  const selectedTask = useMemo(
    () => allTasks.find((task) => task.id === routeTaskId)
      || (routeLoadState?.taskId === routeTaskId && routeLoadState.status === 'found' ? routeLoadState.task : null)
      || null,
    [allTasks, routeTaskId, routeLoadState]
  )
  const selectionOutOfView = allTasks.some((task) => task.id === routeTaskId)
    && selectionIsOutOfView(visibleTasks, routeTaskId)
  const activeIdLookup = idLookup && idLookup.query === triageState.query.trim() ? idLookup : null
  const workspaceId = useMemo(() => workspaceIdFromListId(selectedListId), [selectedListId])

  const initialTaskListLoading = useMemo(() => {
    if (taskError) return false
    if (listsLoading) return true
    if (lists.length > 0 && !selectedListId) return true
    if (selectedListId && !lastSyncedAt) return true
    return false
  }, [lastSyncedAt, lists.length, listsLoading, selectedListId, taskError])
  const taskListUnavailable = Boolean(taskError) && graph === null && !listsLoading
  const noWorkspaceSelected = !listsLoading && lists.length > 0 && !selectedListId

  // Focus moves to the detail heading (or the not-found notice) on navigation into detail mode, so
  // a screen reader announces the route change instead of leaving focus on a row button that just
  // left the accessibility tree.
  useEffect(() => {
    if (!routeTaskId) return
    if (!selectedTask && routeLoadState?.taskId === routeTaskId && (routeLoadState.status === 'not_found' || routeLoadState.status === 'error')) {
      notFoundHeadingRef.current?.focus()
      return
    }
    if (selectedTask) detailHeadingRef.current?.focus()
  }, [routeTaskId, selectedTask, routeLoadState])

  // Returning to the list (Back/breadcrumb/browser back) restores focus to the row that opened
  // detail view, and the scroll offset the list was at before navigating away -- TaskList itself
  // unmounts while a task is open, so both would otherwise reset. When the originating row no
  // longer matches the active filters, focus falls back to a stable list heading instead of
  // silently landing on nothing.
  useEffect(() => {
    const previousRouteTaskId = previousRouteTaskIdRef.current
    previousRouteTaskIdRef.current = routeTaskId
    if (routeTaskId) return
    if (!previousRouteTaskId) return
    const originId = originRowIdRef.current || previousRouteTaskId
    originRowIdRef.current = ''
    if (originId && visibleTasks.some((task) => task.id === originId)) {
      setPendingListFocusId(originId)
    } else {
      setPendingListFocusId('')
      listHeadingRef.current?.focus()
    }
  }, [routeTaskId, visibleTasks])

  const copyDetailLink = useCallback(() => {
    if (!navigator.clipboard) return
    void navigator.clipboard.writeText(window.location.href)
      .then(() => {
        setLinkCopied(true)
        window.setTimeout(() => setLinkCopied(false), 1400)
      })
      .catch(() => undefined)
  }, [])

  // The exact Releases-view URL for one release (or the list), keeping workspace and triage params.
  const releaseListHref = (releaseId: string | null) => {
    const url = new URL(window.location.href)
    url.hash = 'tasks'
    url.searchParams.set('view', 'releases')
    if (releaseId) url.searchParams.set('release', releaseId)
    else url.searchParams.delete('release')
    return `${url.pathname}${url.search}${url.hash}`
  }
  const isDetailRoute = Boolean(routeTaskId)
  // A task's release is inherited from its root, so the breadcrumb names the release it really
  // belongs to, not only a releaseId stored on the task itself.
  const selectedHierarchyTask = selectedTask ? releaseTasks.find((task) => task.id === selectedTask.id) : undefined
  const selectedTaskReleaseId = selectedHierarchyTask ? effectiveReleaseId(releaseTasks, selectedHierarchyTask) : null
  const selectedTaskRelease = selectedTaskReleaseId ? releases.find((release) => release.id === selectedTaskReleaseId) : undefined
  const selectionOutsideRelease = Boolean(selectedHierarchyTask && releaseFilter.kind !== 'all'
    && selectedTaskReleaseId !== (releaseFilter.kind === 'backlog' ? null : releaseFilter.releaseId))
  const openReleasePage = (releaseId: string) => {
    hasExplicitReleaseFilterRef.current = true
    setReleaseFilter({ kind: 'release', releaseId })
    setReleaseMode(true)
    backToList()
  }
  const parentTaskId = selectedTask
    ? [selectedTask.metadata?.parentSummaryTaskId, selectedTask.metadata?.summaryTaskId, selectedTask.metadata?.parentTaskId]
        .find((candidate): candidate is string => typeof candidate === 'string' && candidate !== selectedTask.id)
    : undefined
  const parentTask = parentTaskId ? allTasks.find((task) => task.id === parentTaskId) : undefined
  const breadcrumbHref = (hash: string) => {
    const url = new URL(window.location.href)
    url.hash = hash
    return `${url.pathname}${url.search}${url.hash}`
  }
  // Plain clicks stay in-app; modified clicks keep the link's own behaviour (new tab, copy).
  const followBreadcrumb = (event: ReactMouseEvent<HTMLAnchorElement>, go: () => void) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    go()
  }

  return (
    <div className="tasks-tab">
      {isDetailRoute ? (
        <div className="tasks-tab-detail">
          <div className="tasks-tab-detail-head">
            <nav className="tasks-tab-breadcrumb" aria-label="Breadcrumb">
              <ol className="tasks-tab-breadcrumb-list">
                <li>
                  {/* The list link keeps the current scope and filters: the search string is the
                      list's own state, and only the route part changes. */}
                  <a className="tasks-tab-breadcrumb-link" href={breadcrumbHref('tasks')} onClick={(event) => followBreadcrumb(event, backToList)}>
                    ← Tasks
                  </a>
                </li>
                {selectedTaskRelease && (
                  <li>
                    <a
                      className="tasks-tab-breadcrumb-link"
                      href={releaseListHref(selectedTaskRelease.id)}
                      onClick={(event) => followBreadcrumb(event, () => openReleasePage(selectedTaskRelease.id))}
                    >
                      {selectedTaskRelease.name}
                    </a>
                  </li>
                )}
                {parentTask && (
                  <li>
                    <a
                      className="tasks-tab-breadcrumb-link"
                      href={breadcrumbHref(`tasks/${encodeURIComponent(parentTask.id)}`)}
                      onClick={(event) => followBreadcrumb(event, () => onNavigate?.('tasks', `tasks/${encodeURIComponent(parentTask.id)}`))}
                    >
                      {parentTask.title}
                    </a>
                  </li>
                )}
                {selectedTask && (
                  <li>
                    <span className="tasks-tab-breadcrumb-current" aria-current="page">{selectedTask.title}</span>
                  </li>
                )}
              </ol>
            </nav>
            <div className="tasks-tab-detail-actions">
              <PageHelpLink tab="tasks" route={route} />
              {selectedTask && (
                <button type="button" className="secondary" onClick={copyDetailLink}>
                  {linkCopied ? 'Link copied' : 'Copy link'}
                </button>
              )}
            </div>
          </div>

          {!selectedTask && (!routeLoadState || routeLoadState.taskId !== routeTaskId || routeLoadState.status === 'loading') && (
            <p className="muted" role="status">Loading task…</p>
          )}

          {!selectedTask && routeLoadState?.taskId === routeTaskId && (routeLoadState.status === 'not_found' || routeLoadState.status === 'error') && (
            <div ref={notFoundHeadingRef} tabIndex={-1} className="task-inspector-out-of-view" role={routeLoadState.status === 'error' ? 'alert' : 'status'}>
              <span>{routeLoadState.status === 'error'
                ? `Could not load this task. ${routeLoadState.message || 'Check your connection and retry.'}`
                : routeLoadState.message}</span>
              {routeLoadState.status === 'error' && (
                <button type="button" onClick={() => setRouteRetryNonce((current) => current + 1)}>Retry</button>
              )}
              <button type="button" onClick={backToList}>Back to tasks</button>
            </div>
          )}

          {selectedTask && selectionOutOfView && (
            <div className="task-inspector-out-of-view" role="status">
              {selectionOutsideRelease ? <>
                <span>This task is outside the selected release scope.</span>
                <button type="button" onClick={() => chooseReleaseScope('all')}>Show all releases</button>
              </> : <>
                <span>This task does not match your current list filters.</span>
                <button type="button" onClick={() => applyTriageState(clearAllTaskFilters(triageState))}>
                  Clear filters
                </button>
              </>}
              <button type="button" onClick={backToList}>Back to filtered list</button>
            </div>
          )}

          {selectedTask && (
            <>
              {/* Visually hidden; TaskInspectorPanel already renders its own visible h4 title, this
                  is only the focus target so route changes are announced. */}
              <h3 ref={detailHeadingRef} tabIndex={-1} className="visually-hidden">
                {selectedTask.title}
              </h3>
              <TaskInspectorPanel
                task={selectedTask}
                workspaceId={workspaceIdFromListId(selectedTask.listId) || workspaceId}
                namespace={namespace}
                listId={selectedTask.listId || selectedListId || undefined}
                agentLabel={agentLabel}
                tasks={allTasks.some((task) => task.id === selectedTask.id) ? allTasks : [...allTasks, selectedTask]}
                releases={releases}
                onSelectTask={selectTask}
                onTaskUpdated={() => setRefreshNonce(value => value + 1)}
              />
            </>
          )}
        </div>
      ) : (
        <>
          <div className="toolbar">
            <label>
              Auto-refresh:
              <select
                value={autoRefreshEnabled ? 'on' : 'off'}
                onChange={(event) => setAutoRefreshEnabled(event.target.value === 'on')}
              >
                <option value="on">Every 1m</option>
                <option value="off">Paused</option>
              </select>
            </label>
            <button
              className={refreshReason === 'manual' && refreshing ? 'is-busy' : ''}
              disabled={refreshing}
              onClick={() => {
                setRefreshReason('manual')
                setRefreshNonce((current) => current + 1)
              }}
            >
              {refreshReason === 'manual' && refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            <span className="muted-badge">
              {lastSyncedAt ? `Last synced ${formatTs(lastSyncedAt)}` : 'Waiting for first sync'}
            </span>
            {refreshReason === 'auto' && refreshing && <span className="muted-badge">Background refresh…</span>}
            {taskError && <span className="danger-text">{taskError}</span>}
            {releaseModeError && <span role="alert" className="danger-text">{releaseModeError}</span>}
          </div>

          <TaskTriageToolbar
            state={triageState}
            onChange={applyTriageState}
            tasks={allTasks}
            agents={agentOptions}
            visibleCount={visibleTasks.length}
            loading={initialTaskListLoading}
            unavailable={taskListUnavailable}
          />

          <section className="tasks-tab-list-panel tasks-tab-list-panel-full">
            {/* Focus target for Back navigation when the row that opened detail view no longer
                matches the active filters, so focus lands somewhere stable instead of nothing. */}
            <h2 ref={listHeadingRef} tabIndex={-1} className="visually-hidden">Tasks</h2>
            {!viewSwitchManaged && <div className="release-mode-switch">
              <button
                type="button"
                aria-pressed={!releaseMode}
                onClick={() => switchReleaseView(false)}
              >
                Triage
              </button>
              <button
                type="button"
                aria-pressed={releaseMode}
                onClick={() => switchReleaseView(true)}
              >
                Releases
              </button>
            </div>}
            {releaseMode && !listsLoading && !selectedListId && !taskError ? (
              <p className="muted" role="status">Select a workspace above to view its tasks.</p>
            ) : releaseMode && graph === null ? (
              taskListUnavailable ? (
                <div className="task-empty-state" role="alert">
                  <p>Tasks unavailable. Retry to load the release tree and its counts.</p>
                  <button
                    type="button"
                    disabled={refreshing || listsLoading}
                    onClick={() => { setRefreshReason('manual'); setRefreshNonce((current) => current + 1) }}
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <p className="muted" role="status">Loading tasks...</p>
              )
            ) : releaseMode ? (
              <div className="release-planning">
                <ReleaseScopeBar
                  asOf={graphAsOf} releases={releases} tasks={releaseTasks} filter={releaseFilter}
                  loading={!releasesLoaded} error={releasesError}
                  onRetry={() => { setRefreshReason('manual'); setRefreshNonce(current => current + 1) }}
                  onManage={() => setManageReleasesOpen(true)}
                />
                <ReleaseManagePanel
                  open={manageReleasesOpen} onClose={() => setManageReleasesOpen(false)}
                  releases={releases} loading={!releasesLoaded} error={releasesError} mutationError={releaseManagementError}
                  onRetry={() => { setReleaseManagementError(''); setRefreshReason('manual'); setRefreshNonce(current => current + 1) }}
                  showCancelled={showCancelledReleases} onToggleCancelled={() => setShowCancelledReleases(current => !current)}
                  busy={reorderBusy} onReorder={ids => { void reorderReleases(ids) }} onUpdateExecutionMode={updateReleaseExecutionMode}
                />
                <div className="release-planning-main">
                  <ReleaseMoveBar
                    tasks={releaseTasks}
                    releases={releases}
                    selectedRootIds={selectedRootIds}
                    targetReleaseId={moveTargetReleaseId}
                    onTargetChange={setMoveTargetReleaseId}
                    onConfirm={(options) => { void confirmReleaseMove(options) }}
                    onClearSelection={() => setSelectedRootIds([])}
                    busy={moveBusy}
                    conflict={moveConflict}
                    onReload={() => { setMoveConflict(null); setRefreshReason('manual'); setRefreshNonce((current) => current + 1) }}
                  />
                  {releasesLoaded && !releasesError ? (
                    <ReleaseHierarchyList
                      listIdentity={`${selectedListId}|${JSON.stringify(releaseFilter)}|${JSON.stringify(triageState)}`}
                      tasks={filteredReleaseTasks}
                      releases={releases}
                      selectedRootIds={selectedRootIds}
                      onToggleRoot={toggleSelectedRoot}
                      collapsedRootIds={collapsedRootIds}
                      onToggleCollapsed={toggleCollapsedRoot}
                      selectedTaskId={routeTaskId}
                      returnTaskId={pendingListFocusId}
                      onSelectTask={selectTaskFromRow}
                      emptyMessage={releaseFilter.kind === 'backlog'
                        ? 'Backlog is empty: every task belongs to a release.'
                        : releaseFilter.kind === 'all' ? 'No tasks match this filter.' : 'No tasks in this release yet. Move work here from Backlog.'}
                    />
                  ) : null}
                  {releasesLoaded && !releasesError ? <p className="muted release-planning-hint">
                    {selectableRootIds(filteredReleaseTasks).length} selectable root
                    {selectableRootIds(filteredReleaseTasks).length === 1 ? ' matches' : 's match'} this filter. Children move with their summary.
                  </p> : null}
                </div>
              </div>
            ) : noWorkspaceSelected ? (
              <p className="muted" role="status">Select a workspace above to view its tasks.</p>
            ) : (
              <>
                {activeIdLookup?.status === 'not_found' && (
                  <div className="task-inspector-out-of-view" role="status">
                    <span>Task not found: no task with ID "{activeIdLookup.query}" in this namespace.</span>
                  </div>
                )}
                {activeIdLookup?.status === 'ambiguous' && (
                  <div className="task-inspector-out-of-view" role="status">
                    <span>Multiple tasks match "{activeIdLookup.query}" — pick one:</span>
                    <ul className="task-inspector-list">
                      {activeIdLookup.candidates.map((candidate) => (
                        <li key={candidate.id}>
                          <button type="button" onClick={() => navigateToTaskIdCandidate(candidate)}>
                            {candidate.title} — {candidate.id.slice(0, 8)} — {workspaceIdFromListId(candidate.listId) || candidate.listId} — {formatTaskStatus(candidate.status)}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {activeIdLookup?.status === 'error' && (
                  <div className="task-inspector-out-of-view" role="status">
                    <span>Task ID lookup failed: {activeIdLookup.error}</span>
                  </div>
                )}
                <TaskListView
                  tasks={visibleTasks}
                  selectedTaskId=""
                  onSelect={selectTaskFromRow}
                  agentLabel={agentLabel}
                  loading={initialTaskListLoading}
                  unavailable={taskListUnavailable}
                  initialScrollTop={listScrollTopRef.current}
                  onScrollTopChange={handleListScrollTopChange}
                  focusTaskId={pendingListFocusId}
                  onFocusHandled={() => setPendingListFocusId('')}
                  onFocusMissing={() => { setPendingListFocusId(''); listHeadingRef.current?.focus() }}
                />
              </>
            )}
          </section>
        </>
      )}

      {events.length > 0 && (
        <details className="tasks-tab-events">
          <summary>Recent events ({events.length})</summary>
          <ul className="task-inspector-list">
            {events.slice(0, 30).map((entry) => (
              <li key={entry.id} className="task-inspector-event">
                <div className="task-inspector-event-head">
                  <strong>{entry.eventType}</strong>
                  <span className="muted">{formatTs(entry.createdAt)}</span>
                </div>
                <div className="muted">
                  {entry.actorAgentLabel || (entry.actorAgentId ? agentMap.get(entry.actorAgentId) || entry.actorAgentId : (entry.actorAgent || 'system'))}
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
