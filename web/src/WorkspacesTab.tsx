import { TaskQualityActions } from './tasks/TaskQualityActions.js'
import { OperatorHoldControls } from './shared/OperatorHoldControls.js'
import { StartAgent } from './workspaces/StartAgent.js'
import { AddAgent } from './workspaces/AddAgent.js'
import { isWorkflowSummary } from './tasks/workflowGate.js'
import { FLOW_STAGES, executableLeaves, projectFlowKpis, projectTaskSnapshot, projectTaskEventMetrics, type MetricEvent } from '../../src/core/task-metrics.js'
import { readInProgressEvidenceWindowMs } from '../../src/core/task-execution-tracking.js'
import { WorkspaceReleaseReport } from './cockpit/workspace-release-report.js'
import { TaskEvidenceSummary } from './workspaces/TaskEvidenceSummary.js'
import { TaskCompletionPolicyFields } from './tasks/TaskCompletionHelp.js'
import { DEFAULT_DELIVERY_GATES, DEFAULT_DELIVERY_TARGET, completionPolicyChanges, readCompletionDraft, type CompletionPolicy, type DeliveryGate } from './tasks/taskCompletion.js'
import { SettingInfo } from './settings/SettingInfo.js'
import { LEAD_WAKE_BACKOFF_MAX_MULTIPLIER, LEAD_WAKE_FLOOR_SEC, TIMING_HELP, WORKER_WAKE_FLOOR_SEC, wakeIntervalHelp } from './settings/timingHelp.js'
import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useContext } from 'react'
import {
  AgentInstance,
  WorkspaceRecord,
  WorkspaceSummary,
  WorkspaceBootstrap,
  TaskNode,
  TaskGraphResponse,
  TaskEvent,
  ReviewFinding,
  LeadTransition,
  WorkspaceTerminalSessionView,
  TerminalAttachPlan,
  WorkflowRosterSlot,
  ExecutionAgentDraft,
  TaskStatus,
  Paged,
  TASK_STATUS_OPTIONS,
  TASK_KIND_OPTIONS,
  canTransitionTaskStatus,
  TabId,
  type WakeFloors
} from './types'
import {
  roleSatisfies,
  agentSatisfiesRequiredRoles,
  fetchJson,
  formatTs,
  humanizeStatus,
  readString,
  readStringArray,
  readTaskKind,
  readWorkflow,
  readExpectedTerminalRoster,
  csvToList,
  buildLaunchCommand,
  buildTerminalLaunchBundle,
  buildWorkspaceStartupPrompt,
  starterActionLabel,
  createExecutionAgentDraft,
  defaultExecutionRoster,
  formatTaskLabel,
  suggestExecutionAgentLabel,
  updateExecutionAgentDraft,
  copyText,
  workflowForTaskKind,
  prefillForTaskKind,
  LIVING_BRIEF_TEMPLATE
} from './utils'
import { TASK_PRIORITIES, getPriorityLabel } from './shared/priority'
import { SidePanel, useConfirm } from './components'
import { OperatorLeadConversation } from './conversation/OperatorLeadConversation'
import { activateOnEnterOrSpace, targetIsNestedInteractive } from './a11y'
import { LaunchWizard } from './launch/LaunchWizard'
import { TaskInspectorPanel as CockpitTaskInspectorPanel } from './cockpit/inspector/TaskInspectorPanel'
import { APP_VERSION } from './version'
import { MetricsCompletion, MetricsViews } from './workspaces/MetricsViews.js'
import { metricsTaskParams, REMAINING_STATUSES } from './workspaces/metrics-view.js'
import { ReleaseReport, ReleaseReportNotices } from './cockpit/release-status-report.js'
import { PROGRESS_STALE_AFTER_MS } from './cockpit/freshness.js'
import { workspaceHasLiveWork } from './workspaces/workspace-activity'
import {
  boundDashboardWorkspacePayload,
  computeInitialWorkspaceListLoading,
  createDashboardCache,
  dashboardCacheKey,
  loadWorkspaceListWithRetry
} from './workspaces/dashboardCache'
import { WORKSPACE_VIEWS, resolveHashLocation, workspaceRoute, type WorkspaceViewId } from './shared/navigation'
import { TaskBoard } from './workspaces/task-board.js'
import { useResource } from './lib/useResource'
import type { AttentionResponse, AttentionSignal } from './cockpit/types'
import { entityNavigation, navigationTarget, primaryActionRouteNavigation } from './cockpit/signal-routing'
import { getRememberedRelease, rememberRelease, serializeReleaseFilter, type ReleaseFilter } from './tasks/releaseHelpers'
import { workspaceIdFromUrl } from './shared/workspaceScope'
import { agentNameLookup } from './shared/agentNames'
import { memoryLabel } from './memory/memoryLabels.js'
import { PublishReleaseScopeContext } from './shared/releaseScopeControl'
import { LeadTransitionHistory } from './workspaces/LeadTransitionHistory'
import { LivingBriefPanel } from './workspaces/LivingBriefPanel.js'
import { BoundedItems } from './shared/boundedList'
import {
  overviewReleaseOptions,
  releaseScopeLabel,
  releaseScopeTaskIds,
  resolveOverviewReleaseScope
} from './workspaces/releaseScope'

const dashboardCache = createDashboardCache(
  typeof window === 'undefined' ? null : window.sessionStorage,
  {
    version: APP_VERSION,
    onDisabled: (error) => console.info('Dashboard cache disabled for this session; rendering live data only', error)
  }
)

const readDashboardCache = <T,>(key: string): T | null => dashboardCache.read<T>(key)
const writeDashboardCache = <T,>(key: string, data: T) => dashboardCache.write(key, data)
const removeDashboardCache = (key: string) => dashboardCache.remove(key)


export const isActiveTerminalSession = (session: WorkspaceTerminalSessionView): boolean => (
  session.sessionStatus === 'active'
)

export const filterPreferredAgents = (
  agents: AgentInstance[],
  terminalSessions: WorkspaceTerminalSessionView[],
  predicate: (agent: AgentInstance) => boolean
) => {
  const activeAgentIds = new Set(
    terminalSessions
      .filter(isActiveTerminalSession)
      .map((session) => session.agentId)
  )
  const activeMatches = agents.filter((agent) => activeAgentIds.has(agent.id) && predicate(agent))
  if (activeMatches.length > 0) return activeMatches

  const roleMatches = agents.filter(predicate)
  if (roleMatches.length > 0) return roleMatches

  const activeAgents = agents.filter((agent) => activeAgentIds.has(agent.id))
  if (activeAgents.length > 0) return activeAgents

  return agents
}

export type WorkspaceTerminalHealth = Record<WorkspaceTerminalSessionView['sessionStatus'], number> & {
  attention: WorkspaceTerminalSessionView[]
}

export const buildWorkspaceTerminalHealth = (terminalSessions: WorkspaceTerminalSessionView[]): WorkspaceTerminalHealth => {
  return terminalSessions.reduce<WorkspaceTerminalHealth>(
    (out, session) => {
      out[session.sessionStatus] += 1
      if (
        session.sessionStatus === 'stale' ||
        session.activityState === 'waiting_for_human' ||
        session.activityState === 'blocked'
      ) {
        out.attention.push(session)
      }
      return out
    },
    {
      active: 0,
      detached: 0,
      dead: 0,
      missing: 0,
      stale: 0,
      attention: []
    }
  )
}

export function TerminalLaunchDetails({ command, prompt }: { command: string; prompt: string }) {
  return (
    <details className="terminal-launch-details">
      <summary>Raw launch details</summary>
      <div className="terminal-launch-detail-grid">
        <div>
          <strong>Launch command</strong>
          <pre>{command}</pre>
        </div>
        <div>
          <strong>Startup prompt</strong>
          <pre>{prompt}</pre>
        </div>
      </div>
    </details>
  )
}

// The built-in production floors, shown until /api/config reports the running installation's.
const DEFAULT_WAKE_FLOORS: WakeFloors = { leadSec: LEAD_WAKE_FLOOR_SEC, workerSec: WORKER_WAKE_FLOOR_SEC, leadBackoffMaxMultiplier: LEAD_WAKE_BACKOFF_MAX_MULTIPLIER }
const LEAD_TRANSITION_LOAD_LIMIT = 20
// The roster's first screen shares one budget across its lists (task fdf8f1c2).
const ROSTER_AGENT_PAGE_SIZE = 4
const TERMINAL_SESSION_PAGE_SIZE = 3

// Terminal sessions start collapsed to their status counts, so a stale or dead session is still
// named on the first screen.
function sessionStatusSummary(sessions: WorkspaceTerminalSessionView[]): string {
  const counts = new Map<string, number>()
  for (const session of sessions) counts.set(session.sessionStatus, (counts.get(session.sessionStatus) || 0) + 1)
  return [...counts].map(([status, count]) => `${count} ${status}`).join(' · ')
}

type RosterActionScope = { pendingSlotIds: Set<string> }
type RosterFeedback = { scope: RosterActionScope; message: string; kind: 'status' | 'alert' }

// App owns and validates the URL workspace scope; this tab never keeps a selection of its own.
export function WorkspacesTab({ namespace, humanName, wakeFloors = DEFAULT_WAKE_FLOORS, workspaceId, view, hrefFor, onNavigate, taskBoardMode = false, embeddedRoster = false }: {
  namespace: string
  humanName: string
  projectPath?: string
  wakeFloors?: WakeFloors
  workspaceId: string
  view: WorkspaceViewId
  hrefFor?: (hash: string) => string
  onNavigate?: (tab: TabId, route?: string, params?: URLSearchParams) => void
  taskBoardMode?: boolean
  embeddedRoster?: boolean
}) {
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>(() => {
    return readDashboardCache<WorkspaceRecord[]>(dashboardCacheKey(namespace, 'workspaces')) || []
  })
  const [summaries, setSummaries] = useState<WorkspaceSummary[]>(() => {
    return readDashboardCache<WorkspaceSummary[]>(dashboardCacheKey(namespace, 'summaries')) || []
  })
  const selectedWorkspaceId = workspaceId
  const workspaceView = view
  const attention = useResource<AttentionResponse>(
    `attention:${namespace}:${selectedWorkspaceId || 'all'}`,
    () => fetchJson<AttentionResponse>(`/api/attention?${new URLSearchParams({ namespace, workspaceId: selectedWorkspaceId })}`),
    { enabled: Boolean(selectedWorkspaceId), refreshIntervalMs: 30_000 }
  )
  const findingsResource = useResource<{ namespace: string; workspaceId: string; findings: ReviewFinding[] }>(
    `open-findings:${namespace}:${selectedWorkspaceId}`,
    async () => {
      const params = new URLSearchParams({ namespace, workspaceId: selectedWorkspaceId, status: 'open', scope: 'actionable' })
      const result = await fetchJson<{ findings: ReviewFinding[] }>(`/api/reviews/findings?${params}`)
      if (!Array.isArray(result.findings)) throw new Error('Invalid findings response')
      return { namespace, workspaceId: selectedWorkspaceId, findings: result.findings }
    },
    { enabled: Boolean(selectedWorkspaceId) && (workspaceView === 'metrics' || workspaceView === 'findings'), refreshIntervalMs: 60_000, retry: 0 }
  )
  const [bootstrap, setBootstrap] = useState<WorkspaceBootstrap | null>(null)
  const [terminalSessions, setTerminalSessions] = useState<WorkspaceTerminalSessionView[]>([])
  const [workflowRoster, setWorkflowRoster] = useState<WorkflowRosterSlot[]>([])
  const [rosterAssignments, setRosterAssignments] = useState<Record<string, string>>({})
  const [graph, setGraph] = useState<TaskGraphResponse['graph'] | null>(null)
  const [events, setEvents] = useState<TaskEvent[]>([])
  const [metricContext, setMetricContext] = useState<{ key: string; asOf: string; requestedAt?: string; events?: MetricEvent[] } | null>(null)
  const currentScopeKey = `${namespace}:${selectedWorkspaceId}`
  const currentScopeRef = useRef(currentScopeKey)
  currentScopeRef.current = currentScopeKey
  const refreshGeneration = useRef(0)
  // Bootstrap, graph and metric timestamps commit together under this namespace/workspace.
  // A failed refresh may retain that snapshot, never a previous scope's data.
  const workspaceSnapshotScope = useRef('')
  const hasCurrentWorkspaceSnapshot = workspaceSnapshotScope.current === currentScopeKey &&
    Boolean(bootstrap && bootstrap.workspace.id === selectedWorkspaceId)

  const [selectedTaskId, setSelectedTaskId] = useState(() => view === 'roster' && typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('rosterSummary') || '' : '')
  // Control and Roster share this state owner. Restore the explicit URL choice without
  // remounting its model drafts, including same-view history and a newly loaded scope graph.
  useEffect(() => {
    if (workspaceView !== 'roster' || typeof window === 'undefined') return
    const reconcileRosterSummary = () => {
      const url = new URL(window.location.href)
      if (resolveHashLocation(url.hash).tab !== 'agents' || workspaceIdFromUrl(url) !== selectedWorkspaceId) return
      setSelectedTaskId(url.searchParams.get('rosterSummary') || '')
    }
    reconcileRosterSummary()
    window.addEventListener('popstate', reconcileRosterSummary)
    return () => window.removeEventListener('popstate', reconcileRosterSummary)
  }, [namespace, selectedWorkspaceId, workspaceView, graph])
  const [selectedFindingId, setSelectedFindingId] = useState('')
  const [taskModalOpen, setTaskModalOpen] = useState(false)
  const [createTaskModalOpen, setCreateTaskModalOpen] = useState(false)
  const [executionModalOpen, setExecutionModalOpen] = useState(false)
  const [findingModalOpen, setFindingModalOpen] = useState(false)
  const [statusMessage, setStatusMessage] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  // A return to the same workspace starts a new scope for async actions.
  const rosterScope = useMemo<RosterActionScope>(() => ({ pendingSlotIds: new Set() }), [namespace, selectedWorkspaceId])
  const mountedRosterScope = useRef<RosterActionScope | null>(null)
  const [rosterFeedback, setRosterFeedback] = useState<RosterFeedback | null>(null)
  const [pendingRosterSlots, setPendingRosterSlots] = useState<{ scope: RosterActionScope; ids: Set<string> } | null>(null)
  const currentRosterFeedback = rosterFeedback?.scope === rosterScope ? rosterFeedback : null
  const assigningSlots = pendingRosterSlots?.scope === rosterScope ? pendingRosterSlots.ids : null
  useLayoutEffect(() => {
    mountedRosterScope.current = rosterScope
    return () => { mountedRosterScope.current = null }
  }, [rosterScope])
  const [workspaceListError, setWorkspaceListError] = useState('')
  const [workspaceRefreshError, setWorkspaceRefreshError] = useState<{ key: string; message: string; at: string } | null>(null)
  const refreshErrorMessage = workspaceRefreshError?.key === currentScopeKey ? workspaceRefreshError.message : ''
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null)
  const [undoToast, setUndoToast] = useState<{ taskId: string; taskTitle: string; prevStatus: string; newStatus: string } | null>(null)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [refreshingWorkspace, setRefreshingWorkspace] = useState(false)
  const [showLaunchWizard, setShowLaunchWizard] = useState(false)
  // Starts true unless a still-valid cached list is already available to render immediately.
  // Starting this false unconditionally (the prior behavior) meant the very first render --
  // before this mount effect below has run at all -- read as "loaded, zero workspaces" instead
  // of "haven't fetched yet," which is exactly the reported flash to a false-empty workspace nav
  // that self-corrected once the effect actually ran (task 43ea0a4f).
  const [loadingWorkspaceList, setLoadingWorkspaceList] = useState(
    () => computeInitialWorkspaceListLoading(readDashboardCache<WorkspaceRecord[]>(dashboardCacheKey(namespace, 'workspaces')))
  )
  const [workspaceListFailed, setWorkspaceListFailed] = useState(false)
  const [workspaceListRetryNonce, setWorkspaceListRetryNonce] = useState(0)
  const [workspaceBusyAction, setWorkspaceBusyAction] = useState('')
  const [leadWakeIntervalSec, setLeadWakeIntervalSec] = useState<number>(120)
  const [workerWakeIntervalSec, setWorkerWakeIntervalSec] = useState<number>(240)
  const [leadRecoveryIntervalMin, setLeadRecoveryIntervalMin] = useState<number>(5)
  const [leadRecoveryEnabled, setLeadRecoveryEnabled] = useState<boolean>(true)
  const [routineLeadWakeEnabled, setRoutineLeadWakeEnabled] = useState<boolean>(true)
  const [routineWorkerWakeEnabled, setRoutineWorkerWakeEnabled] = useState<boolean>(true)
  const [findingForm, setFindingForm] = useState({
    taskId: '',
    authorAgentId: '',
    severity: 'medium',
    category: 'risk',
    title: '',
    detail: '',
    filePath: '',
    line: '',
    proposedFix: '',
    status: 'open'
  })
  const [qaForm, setQaForm] = useState({
    agentId: '',
    outcome: 'pass',
    executedChecks: '',
    failingChecks: '',
    notes: ''
  })
  const initialTemplate = prefillForTaskKind('development')
  const emptyTaskForm = {
    title: '',
    description: initialTemplate.summaryDescription,
    status: 'draft',
    priority: '2',
    complexity: '1',
    assignedAgentId: '',
    requiredRoles: '',
    kind: 'development',
    acceptanceCriteria: initialTemplate.acceptanceCriteria,
    testPlan: initialTemplate.testPlan,
    completionPolicy: 'git' as CompletionPolicy,
    deliveryRequires: [...DEFAULT_DELIVERY_GATES] as DeliveryGate[],
    deliveryTargetRef: DEFAULT_DELIVERY_TARGET
  }
  const [editTaskForm, setEditTaskForm] = useState(emptyTaskForm)
  const [createTaskForm, setCreateTaskForm] = useState(emptyTaskForm)
  const [executionForm, setExecutionForm] = useState({
    title: '',
    taskKind: 'development',
    spec: initialTemplate.summaryDescription,
    planningSlaSize: 'medium'
  })
  const [executionAgents, setExecutionAgents] = useState<ExecutionAgentDraft[]>([])
  const [leadTransitions, setLeadTransitions] = useState<LeadTransition[]>([])
  const [leadHistoryNames, setLeadHistoryNames] = useState<Record<string, string>>({})
  const leadHistoryName = useMemo(() => {
    const active = agentNameLookup(bootstrap?.agents)
    return (id: string) => leadHistoryNames[id] ?? active(id)
  }, [bootstrap, leadHistoryNames])
  const [agentModelDrafts, setAgentModelDrafts] = useState<Record<string, string>>({})
  const [livingBriefEdit, setLivingBriefEdit] = useState<{ scope: string; summaryId: string; draft: string } | null>(null)
  const briefSummary = bootstrap?.brief.currentSummaryTask
  const livingBriefSource = briefSummary?.id === bootstrap?.brief.livingBriefSummaryTaskId ? briefSummary : undefined
  const currentBriefEdit = livingBriefEdit?.scope === currentScopeKey && livingBriefEdit.summaryId === livingBriefSource?.id
    ? livingBriefEdit : null
  const [draggingTaskId, setDraggingTaskId] = useState('')

  useEffect(() => {
    let cancelled = false
    const cachedWorkspaces = readDashboardCache<WorkspaceRecord[]>(dashboardCacheKey(namespace, 'workspaces'))
    setLoadingWorkspaceList(computeInitialWorkspaceListLoading(cachedWorkspaces))
    setWorkspaceListFailed(false)
    setWorkspaceListError('')

    void loadWorkspaceListWithRetry<WorkspaceRecord, WorkspaceSummary>({
      // Whether there was trustworthy non-empty data for this namespace before this fetch
      // started (cache, or an earlier successful fetch this same mount). A response that comes
      // back empty while this is true is treated as suspicious -- most likely a transient
      // DB-lock/restart window -- and retried before being accepted as the new truth, instead of
      // silently clobbering good data with an empty list (task 43ea0a4f AC3).
      hadNonEmptyData: (cachedWorkspaces?.length ?? 0) > 0,
      retryDelaysMs: [500, 1500],
      fetchWorkspaces: () => fetchJson<{ workspaces: WorkspaceRecord[] }>(`/api/workspaces?namespace=${encodeURIComponent(namespace)}`),
      fetchSummaries: () => fetchJson<{ summaries: WorkspaceSummary[] }>(`/api/workspaces/summaries?namespace=${encodeURIComponent(namespace)}`)
    }).then((result) => {
      if (cancelled) return
      if (result.ok) {
        setWorkspaces(result.workspaces)
        setSummaries(result.summaries)
        setWorkspaceListError('')
        setWorkspaceListFailed(false)
        writeDashboardCache(dashboardCacheKey(namespace, 'workspaces'), result.workspaces)
        writeDashboardCache(dashboardCacheKey(namespace, 'summaries'), result.summaries)
      } else {
        // Bounded retries exhausted: report the failure explicitly rather than falling through
        // to "zero workspaces" -- an error must never look like a confirmed empty result (AC1).
        // Any previously loaded/cached workspaces stay on screen, stale but real.
        setWorkspaceListError(result.error instanceof Error ? result.error.message : String(result.error))
        setWorkspaceListFailed(true)
      }
      setLoadingWorkspaceList(false)
    })
    return () => {
      cancelled = true
    }
  }, [namespace, workspaceListRetryNonce])

  // Directory and Overview figures come from the same summaries the Cockpit polls every minute;
  // without a refresh they froze at page load (live agents read 0 here and 7 elsewhere).
  useEffect(() => {
    const timer = window.setInterval(() => {
      void fetchJson<{ summaries: WorkspaceSummary[] }>(`/api/workspaces/summaries?namespace=${encodeURIComponent(namespace)}`)
        .then((data) => {
          if (Array.isArray(data.summaries) && data.summaries.length > 0) setSummaries(data.summaries)
        })
        .catch(() => undefined)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [namespace])

  const refreshWorkspace = async (workspaceId: string) => {
    const generation = ++refreshGeneration.current
    const key = `${namespace}:${workspaceId}`
    const isCurrent = () => generation === refreshGeneration.current && currentScopeRef.current === key
    setRefreshingWorkspace(true)
    if (!workspaceId) {
      workspaceSnapshotScope.current = ''
      setWorkspaceRefreshError(null)
      setBootstrap(null)
      setGraph(null)
      setMetricContext(null)
      setTerminalSessions([])
      setWorkflowRoster([])
      setRosterAssignments({})
      setLeadTransitions([])
      setSelectedTaskId('')
      setSelectedFindingId('')
      setRefreshingWorkspace(false)
      return
    }
    const requestedAt = new Date().toISOString()
    try {
      // Sessions and lead history wait for bootstrap: a workspace it rejects gets no dependent requests.
      const bootstrapRequest = fetchJson<{ bootstrap: WorkspaceBootstrap }>(`/api/workspaces/bootstrap?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(namespace)}`)
      const graphRequest = fetchJson<TaskGraphResponse>(`/api/tasks/graph?namespace=${encodeURIComponent(namespace)}&listId=${encodeURIComponent(`${namespace}::workspace-${workspaceId}`)}&includeMetrics=true`)
      graphRequest.catch(() => undefined)
      const bootstrapData = await bootstrapRequest
      const [graphData, sessionsData, leadTransitionsData] = await Promise.all([
        graphRequest,
        fetchJson<{ sessions: WorkspaceTerminalSessionView[] }>(`/api/workspaces/sessions?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(namespace)}`),
        fetchJson<{ transitions: LeadTransition[]; agentNames?: Record<string, string> }>(`/api/workspaces/lead-transitions?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(namespace)}&limit=${LEAD_TRANSITION_LOAD_LIMIT}`)
      ])
      if (!isCurrent()) return
      workspaceSnapshotScope.current = key
      setWorkspaceRefreshError(null)
      setMetricContext({ key, asOf: graphData.metricAsOf ?? new Date().toISOString(), requestedAt, events: graphData.metricEvents })
      setBootstrap(bootstrapData.bootstrap)
      setGraph(graphData.graph)
      findingsResource.refresh()
      setEvents(graphData.events || [])
      setTerminalSessions(sessionsData.sessions || [])
      setLeadTransitions(leadTransitionsData.transitions || [])
      setLeadHistoryNames(leadTransitionsData.agentNames || {})
      writeDashboardCache(dashboardCacheKey(namespace, `ws.${workspaceId}`), boundDashboardWorkspacePayload({
        bootstrap: bootstrapData.bootstrap,
        graph: graphData.graph,
        events: graphData.events,
        sessions: sessionsData.sessions,
        transitions: leadTransitionsData.transitions
      }))
      setAgentModelDrafts(
        Object.fromEntries((sessionsData.sessions || []).map((session) => [session.agentId, session.model || '']))
      )
      const firstTaskId = graphData.graph.tasks?.[0]?.id || ''
      setSelectedTaskId((current) => {
        if (current && graphData.graph.tasks.some((task) => task.id === current)) return current
        return ''
      })
      setFindingForm((current) => ({
        ...current,
        taskId: current.taskId || firstTaskId
      }))
    } catch (error) {
      if (!isCurrent()) return
      if (workspaceSnapshotScope.current !== key) {
        setMetricContext(null)
        removeDashboardCache(dashboardCacheKey(namespace, `ws.${workspaceId}`))
        setBootstrap(null)
        setGraph(null)
        setTerminalSessions([])
        setWorkflowRoster([])
        setRosterAssignments({})
        setLeadTransitions([])
        setSelectedTaskId('')
        setSelectedFindingId('')
      }
      const detail = error instanceof Error ? error.message : String(error)
      setWorkspaceRefreshError({ key, message: `Workspace refresh failed. ${detail}`, at: requestedAt })
      throw error
    } finally {
      if (isCurrent()) setRefreshingWorkspace(false)
    }
  }

  useEffect(() => {
    if (!selectedWorkspaceId || typeof window === 'undefined') return
    const data = readDashboardCache<{
      bootstrap: WorkspaceBootstrap
      graph?: TaskGraphResponse['graph']
      events?: TaskEvent[]
      sessions?: WorkspaceTerminalSessionView[]
      transitions?: LeadTransition[]
      partial?: boolean
    }>(dashboardCacheKey(namespace, `ws.${selectedWorkspaceId}`))
    if (!data || data.bootstrap.workspace.id !== selectedWorkspaceId) return
    workspaceSnapshotScope.current = currentScopeKey
    setBootstrap(data.bootstrap)
    setGraph(data.graph || null)
    setEvents(data.events || [])
    setTerminalSessions(data.sessions || [])
    setLeadTransitions(data.transitions || [])
    setAgentModelDrafts(
      Object.fromEntries((data.sessions || []).map((session) => [session.agentId, session.model || '']))
    )
  }, [namespace, selectedWorkspaceId])

  useEffect(() => {
    setErrorMessage('')
    void refreshWorkspace(selectedWorkspaceId).catch(() => undefined)
  }, [namespace, selectedWorkspaceId])

  const wakeHelp = useMemo(() => wakeIntervalHelp(wakeFloors), [wakeFloors])
  const selectedTask = useMemo(
    () => hasCurrentWorkspaceSnapshot ? graph?.tasks.find((task) => task.id === selectedTaskId) || null : null,
    [graph, selectedTaskId, hasCurrentWorkspaceSnapshot]
  )

  const selectedFinding = useMemo(
    () => bootstrap?.reviews.openFindings.find((finding) => finding.id === selectedFindingId) || null,
    [bootstrap, selectedFindingId]
  )
  const preferredQaAgents = useMemo(
    () => filterPreferredAgents(bootstrap?.agents || [], terminalSessions, (agent) => roleSatisfies('qa', agent.roles)),
    [bootstrap, terminalSessions]
  )
  const preferredFindingAuthors = useMemo(
    () => filterPreferredAgents(bootstrap?.agents || [], terminalSessions, (agent) => agent.isLead || roleSatisfies('reviewer', agent.roles)),
    [bootstrap, terminalSessions]
  )

  useEffect(() => {
    setFindingForm((current) => {
      if (current.authorAgentId && preferredFindingAuthors.some((agent) => agent.id === current.authorAgentId)) {
        return current
      }
      return {
        ...current,
        authorAgentId: preferredFindingAuthors[0]?.id || ''
      }
    })
  }, [preferredFindingAuthors])

  useEffect(() => {
    setQaForm((current) => {
      if (current.agentId && preferredQaAgents.some((agent) => agent.id === current.agentId)) {
        return current
      }
      return {
        ...current,
        agentId: preferredQaAgents[0]?.id || ''
      }
    })
  }, [preferredQaAgents])


  const selectedTaskWorkflow = selectedTask?.workflow?.workflow || (selectedTask ? readWorkflow(selectedTask.metadata) : 'delivery')
  const selectedTaskPhase = selectedTask?.workflow?.phase || readString(selectedTask?.metadata?.phase) || (selectedTaskWorkflow === 'delivery' ? 'intake' : selectedTaskWorkflow)
  const selectedTaskIsSummary = selectedTask ? isWorkflowSummary(selectedTask, graph?.tasks || []) : false
  const expectedTerminalRoster = useMemo(() => {
    if (!selectedTask || !selectedTaskIsSummary) return []
    const phaseRoster = workflowRoster.filter((slot) => !slot.phase || slot.phase === selectedTaskPhase)
    if (phaseRoster.length > 0) {
      return phaseRoster.map((slot) => ({
        slotId: slot.id,
        label: slot.label || `${slot.family}-${slot.role}`,
        family: slot.family,
        role: slot.role,
        status: slot.status,
        assignedAgentId: slot.assignedAgentId,
        lastMatchedAt: slot.lastMatchedAt,
        intervalSec: typeof slot.intervalSec === 'number' ? String(slot.intervalSec) : undefined,
        model: slot.model,
        profile: slot.profile
      }))
    }
    return readExpectedTerminalRoster(selectedTask.metadata)
  }, [selectedTask, selectedTaskIsSummary, selectedTaskPhase, workflowRoster])
  const registeredSessionKeys = useMemo(
    () => new Set(terminalSessions.flatMap((session) => session.roles.map((role) => `${session.family}:${role}`))),
    [terminalSessions]
  )
  const missingExpectedRoster = useMemo(
    () => expectedTerminalRoster.filter((slot) => !registeredSessionKeys.has(`${slot.family}:${slot.role}`)),
    [expectedTerminalRoster, registeredSessionKeys]
  )
  const liveLeadSession = useMemo(
    () => terminalSessions.find((session) => session.isLead && isActiveTerminalSession(session)) || null,
    [terminalSessions]
  )
  const leadFailoverCandidate = useMemo(() => {
    if (liveLeadSession) return null
    const leadSlot = expectedTerminalRoster.find((slot) => slot.role === 'lead' && slot.assignedAgentId)
    if (!leadSlot?.assignedAgentId) return null
    return bootstrap?.agents.find((agent) => agent.id === leadSlot.assignedAgentId) || null
  }, [bootstrap?.agents, expectedTerminalRoster, liveLeadSession])

  useEffect(() => {
    if (!selectedTask || !selectedTaskIsSummary) {
      setWorkflowRoster([])
      setRosterAssignments({})
      return
    }
    let cancelled = false
    setWorkflowRoster([])
    setRosterAssignments({})
    const params = new URLSearchParams({
      summaryTaskId: selectedTask.id,
      phase: selectedTaskPhase,
      namespace
    })
    fetchJson<{ roster: WorkflowRosterSlot[] }>(`/api/workflows/roster?${params.toString()}`)
      .then((data) => {
        if (cancelled) return
        const roster = data.roster || []
        setWorkflowRoster(roster)
        setRosterAssignments(
          Object.fromEntries(
            roster
              .filter((slot) => slot.assignedAgentId)
              .map((slot) => [slot.id, slot.assignedAgentId as string])
          )
        )
      })
      .catch(() => {
        if (cancelled) return
        setWorkflowRoster([])
        setRosterAssignments({})
      })
    return () => { cancelled = true }
  }, [namespace, selectedTask, selectedTaskIsSummary, selectedTaskPhase])

  useEffect(() => {
    if (!selectedTask) return
    const completion = readCompletionDraft(selectedTask.metadata)
    setEditTaskForm({
      title: selectedTask.title,
      description: selectedTask.description || '',
      status: selectedTask.status,
      priority: String(selectedTask.priority),
      complexity: String(selectedTask.complexity),
      assignedAgentId: readString(selectedTask.metadata?.assignedAgentId) || '',
      requiredRoles: readStringArray(selectedTask.metadata?.requiredRoles).join(', '),
      kind: readTaskKind(selectedTask.metadata),
      acceptanceCriteria: readStringArray(selectedTask.metadata?.acceptanceCriteria).join(', '),
      testPlan: readStringArray(selectedTask.metadata?.testPlan).join(', '),
      completionPolicy: completion.completionPolicy,
      deliveryRequires: completion.deliveryRequires,
      deliveryTargetRef: completion.deliveryTargetRef
    })
    setFindingForm((current) => ({
      ...current,
      taskId: current.taskId || selectedTask.id
    }))
  }, [selectedTask])

  useEffect(() => {
    if (!selectedFinding) return
    setFindingForm({
      taskId: selectedFinding.taskId,
      authorAgentId: selectedFinding.authorAgentId,
      severity: selectedFinding.severity,
      category: selectedFinding.category,
      title: selectedFinding.title,
      detail: selectedFinding.detail,
      filePath: selectedFinding.filePath || '',
      line: selectedFinding.line ? String(selectedFinding.line) : '',
      proposedFix: selectedFinding.proposedFix || '',
      status: selectedFinding.status
    })
  }, [selectedFinding])


  const taskById = useMemo(
    () => new Map((graph?.tasks || []).map((task) => [task.id, task])),
    [graph]
  )

  // Overview release scope (task 857df59c). The choice shares ?release= and the per-workspace
  // remembered value with the Tasks release board, so a drill-down keeps the same scope.
  const [releaseScope, setReleaseScope] = useState<ReleaseFilter>({ kind: 'all' })
  const releaseScopeWorkspaceRef = useRef('')
  // The scope a Back/Forward entry recorded, keyed by the workspace that entry belongs to. A picker
  // switch carries the previous workspace's ?release= along, so only these entries and the first
  // load are read as deliberate deep links.
  const historyReleaseScopeRef = useRef<{ workspaceId: string; release: string | null } | null>(null)
  const graphReleases = useMemo(() => graph?.releases ?? [], [graph])
  const graphIsForSelectedWorkspace = Boolean(graph && hasCurrentWorkspaceSnapshot)
  const writeReleaseScopeToUrl = (scope: ReleaseFilter) => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    const serialized = serializeReleaseFilter(scope)
    url.searchParams.set('release', serialized ?? 'all')
    if (url.toString() !== window.location.href) window.history.replaceState(null, '', url.toString())
  }
  useEffect(() => {
    if (!graphIsForSelectedWorkspace || typeof window === 'undefined') return
    const sameWorkspace = releaseScopeWorkspaceRef.current === selectedWorkspaceId
    const historyEntry = historyReleaseScopeRef.current?.workspaceId === selectedWorkspaceId ? historyReleaseScopeRef.current : null
    if (historyEntry) historyReleaseScopeRef.current = null
    // A refresh keeps the current choice unless its release disappeared from this workspace; a
    // same-workspace Back/Forward was already applied by the popstate handler below.
    if (sameWorkspace && (releaseScope.kind !== 'release' || graphReleases.some((release) => release.id === releaseScope.releaseId))) return
    const isFirstResolution = releaseScopeWorkspaceRef.current === ''
    releaseScopeWorkspaceRef.current = selectedWorkspaceId
    const resolved = resolveOverviewReleaseScope({
      urlValue: historyEntry
        ? historyEntry.release || 'all'
        : isFirstResolution ? new URLSearchParams(window.location.search).get('release') : null,
      rememberedValue: sameWorkspace ? null : getRememberedRelease(selectedWorkspaceId),
      releases: graphReleases
    })
    setReleaseScope(resolved)
    writeReleaseScopeToUrl(resolved)
  }, [graphIsForSelectedWorkspace, selectedWorkspaceId, graphReleases, releaseScope])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPopState = () => {
      const url = new URL(window.location.href)
      const poppedWorkspaceId = workspaceIdFromUrl(url)
      historyReleaseScopeRef.current = poppedWorkspaceId && poppedWorkspaceId !== releaseScopeWorkspaceRef.current
        ? { workspaceId: poppedWorkspaceId, release: url.searchParams.get('release') }
        : null
      const resolved = resolveOverviewReleaseScope({
        urlValue: new URLSearchParams(window.location.search).get('release') || 'all',
        rememberedValue: null,
        releases: graphReleases
      })
      setReleaseScope(resolved)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [graphReleases])
  const chooseReleaseScope = (raw: string) => {
    const next = resolveOverviewReleaseScope({ urlValue: raw, rememberedValue: null, releases: graphReleases })
    setReleaseScope(next)
    rememberRelease(selectedWorkspaceId, next)
    writeReleaseScopeToUrl(next)
  }
  // One selection governs Overview and Board; the shell shows it beside the workspace switchers.
  const publishReleaseScope = useContext(PublishReleaseScopeContext)
  const unassignedTaskCount = useMemo(
    () => releaseScopeTaskIds(graph?.tasks || [], { kind: 'backlog' })?.size ?? 0,
    [graph]
  )
  const releaseScopeShown = (workspaceView === 'metrics' || workspaceView === 'board' || workspaceView === 'findings') && graphIsForSelectedWorkspace
  const releaseScopeValue = serializeReleaseFilter(releaseScope) ?? 'all'
  const releaseScopeOptions = useMemo(() => [
    { value: 'all', label: 'All releases' },
    ...overviewReleaseOptions(graphReleases, releaseScope).map((release) => ({
      value: release.id,
      label: `${release.name}${release.state === 'planned' ? '' : ` (${release.state})`}`
    })),
    { value: 'backlog', label: `Unassigned to a release (${unassignedTaskCount})` }
  ], [graphReleases, releaseScope, unassignedTaskCount])
  const chooseReleaseScopeRef = useRef(chooseReleaseScope)
  chooseReleaseScopeRef.current = chooseReleaseScope
  useEffect(() => {
    publishReleaseScope(releaseScopeShown
      ? { value: releaseScopeValue, options: releaseScopeOptions, onChange: (value) => chooseReleaseScopeRef.current(value) }
      : null)
  }, [publishReleaseScope, releaseScopeShown, releaseScopeValue, releaseScopeOptions])
  useEffect(() => () => publishReleaseScope(null), [publishReleaseScope])
  const scopeTaskIds = useMemo(() => releaseScopeTaskIds(graph?.tasks || [], releaseScope), [graph, releaseScope])
  const completeFindings = findingsResource.data?.namespace === namespace && findingsResource.data.workspaceId === selectedWorkspaceId && !findingsResource.error
    ? findingsResource.data.findings : undefined
  const scopedOpenFindings = completeFindings?.filter((finding) => !scopeTaskIds || scopeTaskIds.has(finding.taskId))
  const inReleaseScope = (taskId?: string) => scopeTaskIds === null || (Boolean(taskId) && scopeTaskIds.has(taskId!))
  const scopedTasks = useMemo(
    () => (scopeTaskIds ? (graph?.tasks || []).filter((task) => scopeTaskIds.has(task.id)) : graph?.tasks || []),
    [graph, scopeTaskIds]
  )
  const releaseScopeResolved = releaseScopeWorkspaceRef.current === selectedWorkspaceId &&
    (releaseScope.kind !== 'release' || graphReleases.some(release => release.id === releaseScope.releaseId))
  const scopedSnapshot = useMemo(() => {
    if (!graphIsForSelectedWorkspace || !releaseScopeResolved || metricContext?.key !== currentScopeKey || !bootstrap) return null
    // Leaves are found over the whole graph and then scoped, exactly as Progress does.
    return projectTaskSnapshot(graph?.tasks || [], readInProgressEvidenceWindowMs(bootstrap.workspace.metadata), Date.parse(metricContext.asOf), scopeTaskIds)
  }, [graphIsForSelectedWorkspace, releaseScopeResolved, metricContext, currentScopeKey, bootstrap, graph, scopeTaskIds])
  const scopedFlow = useMemo(
    () => (scopedSnapshot ? projectFlowKpis(graph?.tasks || [], scopeTaskIds) : undefined),
    [scopedSnapshot, graph, scopeTaskIds]
  )
  const scopedEventMetrics = useMemo(() => metricContext?.events && scopedSnapshot
    ? projectTaskEventMetrics(executableLeaves(graph?.tasks || []).filter(task => !scopeTaskIds || scopeTaskIds.has(task.id)), metricContext.events, Date.parse(scopedSnapshot.asOf)) : null,
  [metricContext, scopedSnapshot, graph, scopeTaskIds])
  const taskLabel = (taskId?: string) => {
    if (!taskId) return 'task'
    const task = taskById.get(taskId)
    return formatTaskLabel(taskId, {
      title: task?.title,
      displayRef: task?.displayRef
    })
  }
  const openOperatorAction = (signal: AttentionSignal) => {
    const navigation = primaryActionRouteNavigation(signal.primaryAction?.route, 'cockpit')
    navigation.params.set('workspaceId', selectedWorkspaceId)
    const target = navigationTarget(navigation)
    onNavigate?.(target.tab, target.route, target.params)
  }
  const resolveWorkspaceApproval = async (approvalId: string, status: 'approved' | 'denied') => {
    setResolvingApprovalId(approvalId)
    setErrorMessage('')
    try {
      await fetchJson('/api/operator-actions/resolve', {
        method: 'POST',
        body: { approvalId, status }
      })
      setStatusMessage(`Approval ${status}.`)
      attention.refresh()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setResolvingApprovalId(null)
    }
  }
  // The Board rail follows the same release membership as the lanes beside it.
  const boardFindings = useMemo(
    () => (bootstrap?.reviews.openFindings || []).filter((finding) => !scopeTaskIds || scopeTaskIds.has(finding.taskId)),
    [bootstrap?.reviews.openFindings, scopeTaskIds]
  )
  const boardQaResults = useMemo(
    () => (bootstrap?.qa.recentResults || []).filter((result) => !scopeTaskIds || scopeTaskIds.has(result.taskId)),
    [bootstrap?.qa.recentResults, scopeTaskIds]
  )

  const draggingTask = useMemo(
    () => graph?.tasks.find((task) => task.id === draggingTaskId) || null,
    [graph, draggingTaskId]
  )

  const { confirm, confirmDialog } = useConfirm()

  const workflow = selectedTask ? workflowForTaskKind(readTaskKind(selectedTask.metadata)) : 'delivery'
  const workflowActionLabel = selectedTask ? starterActionLabel(workflow) : 'Start Workflow'
  const workflowModalTitle = selectedTask ? `${workflowActionLabel} • ${selectedTask.title}` : workflowActionLabel

  const isRiskyTransition = (from: string, to: string): string | false => {
    if (to === 'cancelled') return `Cancel task? This cannot be undone.`
    if (from === 'ready_for_review' && to === 'ready_for_qa') return `Skip review and send straight to QA?`
    if (from === 'ready_for_qa' && to === 'done') return `Mark done without QA verification?`
    return false
  }

  const moveTaskToStatus = async (task: TaskNode, targetStatus: TaskStatus) => {
    if (!selectedWorkspaceId || task.status === targetStatus) return
    if (!canTransitionTaskStatus(task.status, targetStatus)) {
      setErrorMessage(`Invalid transition: ${humanizeStatus(task.status)} -> ${humanizeStatus(targetStatus)}`)
      setStatusMessage('')
      setDraggingTaskId('')
      return
    }
    const warning = isRiskyTransition(task.status, targetStatus)
    if (warning && !(await confirm({ title: 'Confirm transition', message: warning, confirmLabel: 'Proceed', danger: true }))) {
      setDraggingTaskId('')
      return
    }
    setStatusMessage(`Moving "${task.title}" to ${humanizeStatus(targetStatus)}...`)
    setErrorMessage('')
    try {
      await fetchJson('/api/tasks/update', {
        method: 'POST',
        body: {
          id: task.id,
          title: task.title,
          description: task.description || undefined,
          status: targetStatus,
          priority: Number(task.priority),
          complexity: Number(task.complexity),
          actorAgentId: bootstrap?.me?.id,
          metadata: task.metadata || {}
        }
      })
      await refreshWorkspace(selectedWorkspaceId)
      setSelectedTaskId(task.id)
      setStatusMessage(`Task moved to ${humanizeStatus(targetStatus)}.`)
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
      setUndoToast({ taskId: task.id, taskTitle: task.title, prevStatus: task.status, newStatus: targetStatus })
      undoTimerRef.current = setTimeout(() => setUndoToast(null), 5000)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setErrorMessage(msg)
      setStatusMessage('')
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
      setUndoToast(null)
    } finally {
      setDraggingTaskId('')
    }
  }

  const handleBoardDragStart = (taskId: string) => {
    setDraggingTaskId(taskId)
  }

  const handleBoardDragEnd = () => {
    setDraggingTaskId('')
  }

  const handleBoardDrop = async (targetStatus: TaskStatus) => {
    const task = (graph?.tasks || []).find((entry) => entry.id === draggingTaskId)
    if (!task) {
      setDraggingTaskId('')
      return
    }
    await moveTaskToStatus(task, targetStatus)
  }

  const handleUndo = async () => {
    if (!undoToast || !selectedWorkspaceId) return
    if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null }
    const { taskId, taskTitle, prevStatus } = undoToast
    setUndoToast(null)
    setStatusMessage(`Reverting "${taskTitle}"…`)
    try {
      await fetchJson('/api/tasks/update', {
        method: 'POST',
        body: {
          id: taskId,
          status: prevStatus,
          actorAgentId: bootstrap?.me?.id
        }
      })
      await refreshWorkspace(selectedWorkspaceId)
      setStatusMessage(`Reverted to ${humanizeStatus(prevStatus as TaskStatus)}.`)
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err))
      setStatusMessage('')
    }
  }

  const openTaskModal = (taskId: string) => {
    setSelectedTaskId(taskId)
    setTaskModalOpen(true)
  }

  const setWorkspaceView = (nextView: WorkspaceViewId) => {
    if (selectedWorkspaceId) onNavigate?.('workspaces', workspaceRoute(selectedWorkspaceId, nextView))
  }

  const openWorkspace = (nextWorkspaceId: string) => {
    onNavigate?.('workspaces', workspaceRoute(nextWorkspaceId))
  }

  const openCreateTaskModal = () => {
    setCreateTaskForm((current) => ({
      ...current,
      assignedAgentId: bootstrap?.lead?.id || '',
      requiredRoles: bootstrap?.lead ? 'lead' : '',
    }))
    setCreateTaskModalOpen(true)
  }

  const openExecutionModal = () => {
    if (!selectedTask) return
    const taskKind = readTaskKind(selectedTask.metadata)
    const workflow = workflowForTaskKind(taskKind)
    setExecutionForm({
      title: `${selectedTask.title} ${workflow === 'delivery' ? 'Planning' : workflow === 'review' ? 'Review' : 'Analysis'}`,
      taskKind,
      spec: selectedTask.description || '',
      planningSlaSize: 'medium'
    })
    setExecutionAgents(defaultExecutionRoster(taskKind))
    setExecutionModalOpen(true)
  }

  const openFindingModal = (findingId?: string) => {
    if (findingId) {
      setSelectedFindingId(findingId)
    } else {
      setSelectedFindingId('')
      setFindingForm({
        taskId: selectedTaskId,
        authorAgentId: bootstrap?.lead?.id || bootstrap?.agents[0]?.id || '',
        severity: 'medium',
        category: 'risk',
        title: '',
        detail: '',
        filePath: '',
        line: '',
        proposedFix: '',
        status: 'open'
      })
    }
    setFindingModalOpen(true)
  }

  const rosterScopeIsCurrent = () => mountedRosterScope.current === rosterScope
  const reportRosterAction = (message: string, kind: RosterFeedback['kind'] = 'status') => {
    if (rosterScopeIsCurrent()) setRosterFeedback(message ? { scope: rosterScope, message, kind } : null)
  }
  const reportRosterError = (error: unknown) => {
    reportRosterAction(error instanceof Error ? error.message : String(error), 'alert')
  }
  const copyRosterText = (value: string, successMessage?: string) => {
    if (!rosterScopeIsCurrent()) return
    reportRosterAction('')
    return copyText(value, status => reportRosterAction(status), error => {
      if (error) reportRosterError(error)
    }, successMessage)
  }

  const handleLeadChange = async (agentId: string | null) => {
    if (!selectedWorkspaceId) return
    reportRosterAction('Updating lead...')
    try {
      await fetchJson('/api/workspaces/lead', {
        method: 'POST',
        body: { workspaceId: selectedWorkspaceId, agentId, actorAgentId: bootstrap?.me?.id }
      })
      if (!rosterScopeIsCurrent()) return
      await refreshWorkspace(selectedWorkspaceId)
      reportRosterAction(agentId ? 'Lead updated.' : 'Lead cleared.')
    } catch (error) {
      reportRosterError(error)
    }
  }

  const attachTerminalSession = async (workspaceId: string, agentId: string, sessionId: string) => {
    reportRosterAction('Generating attachment plan...')
    try {
      const data = await fetchJson<{ plan: TerminalAttachPlan }>('/api/workspaces/sessions/plan-attach', {
        method: 'POST',
        body: { workspaceId, agentId, sessionId }
      })
      const plan = data.plan
      const spawnCmd = [plan.spawn.command, ...plan.spawn.args].join(' ')
      await copyRosterText(spawnCmd, 'Attachment command copied to clipboard.')
    } catch (error) {
      reportRosterError(error)
    }
  }

  const relaunchTerminalSession = (family: string, projectPath: string, startupPrompt: string) => {
    const bundle = buildTerminalLaunchBundle(family, projectPath, startupPrompt)
    return copyRosterText(bundle, 'Launch bundle copied to clipboard.')
  }

  const unregisterAgentInstance = async (agentId: string) => {
    if (!selectedWorkspaceId) return
    reportRosterAction('Clearing terminal session registration...')
    try {
      await fetchJson('/api/workspaces/agents/unregister', {
        method: 'POST',
        body: { agentId }
      })
      if (!rosterScopeIsCurrent()) return
      await refreshWorkspace(selectedWorkspaceId)
      reportRosterAction('Terminal session registration cleared.')
    } catch (error) {
      reportRosterError(error)
    }
  }

  const updateAgentModel = async (agentId: string) => {
    if (!selectedWorkspaceId) return
    const model = (agentModelDrafts[agentId] || '').trim()
    if (!model) {
      reportRosterError('Model name is required.')
      return
    }
    reportRosterAction('Updating agent model...')
    try {
      await fetchJson('/api/workspaces/agents/update', {
        method: 'POST',
        body: { agentId, model }
      })
      if (!rosterScopeIsCurrent()) return
      await refreshWorkspace(selectedWorkspaceId)
      reportRosterAction('Agent model updated.')
    } catch (error) {
      reportRosterError(error)
    }
  }

  const assignRosterSlot = async (slotId: string) => {
    const assignedAgentId = rosterAssignments[slotId]
    if (!selectedWorkspaceId || !slotId || !assignedAgentId || rosterScope.pendingSlotIds.has(slotId)) return
    rosterScope.pendingSlotIds.add(slotId)
    setPendingRosterSlots({ scope: rosterScope, ids: new Set(rosterScope.pendingSlotIds) })
    reportRosterAction('Assigning workflow roster slot...')
    try {
      await fetchJson('/api/workflows/roster/update', {
        method: 'POST',
        body: {
          slotId,
          assignedAgentId,
          status: 'assigned'
        }
      })
      if (!rosterScopeIsCurrent()) return
      await refreshWorkspace(selectedWorkspaceId)
      reportRosterAction('Workflow roster slot assigned.')
    } catch (error) {
      reportRosterError(error)
    } finally {
      rosterScope.pendingSlotIds.delete(slotId)
      if (rosterScopeIsCurrent()) setPendingRosterSlots({ scope: rosterScope, ids: new Set(rosterScope.pendingSlotIds) })
    }
  }

  const submitFinding = async () => {
    if (!selectedWorkspaceId || !findingForm.taskId) return
    setStatusMessage(selectedFindingId ? 'Updating review finding...' : 'Saving review finding...')
    setErrorMessage('')
    try {
      const body = {
        taskId: findingForm.taskId,
        authorAgentId: findingForm.authorAgentId,
        severity: findingForm.severity,
        category: findingForm.category,
        title: findingForm.title,
        detail: findingForm.detail,
        filePath: findingForm.filePath || undefined,
        line: findingForm.line ? Number(findingForm.line) : undefined,
        proposedFix: findingForm.proposedFix || undefined,
        status: findingForm.status
      }
      if (selectedFindingId) {
        await fetchJson('/api/reviews/findings/update', {
          method: 'POST',
          body: {
            id: selectedFindingId,
            title: body.title,
            detail: body.detail,
            proposedFix: body.proposedFix,
            status: body.status,
            filePath: body.filePath,
            line: body.line
          }
        })
      } else {
        await fetchJson('/api/reviews/findings', {
          method: 'POST',
          body: {
            workspaceId: selectedWorkspaceId,
            ...body
          }
        })
      }
      await refreshWorkspace(selectedWorkspaceId)
      setFindingModalOpen(false)
      setSelectedFindingId('')
      setStatusMessage(selectedFindingId ? 'Review finding updated.' : 'Review finding saved.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStatusMessage('')
    }
  }

  const quickUpdateFindingStatus = async (findingId: string, status: ReviewFinding['status']) => {
    setStatusMessage(`Marking finding as ${status}...`)
    setErrorMessage('')
    try {
      await fetchJson('/api/reviews/findings/update', {
        method: 'POST',
        body: { id: findingId, status }
      })
      await refreshWorkspace(selectedWorkspaceId)
      if (selectedFindingId === findingId && status !== 'open') {
        setFindingModalOpen(false)
        setSelectedFindingId('')
      }
      setStatusMessage(`Finding marked as ${status}.`)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStatusMessage('')
    }
  }

  const submitQa = async () => {
    if (!selectedWorkspaceId || !selectedTaskId) return
    setWorkspaceBusyAction('submit-qa')
    setStatusMessage('Saving QA result...')
    setErrorMessage('')
    try {
      await fetchJson('/api/qa/results', {
        method: 'POST',
        body: {
          workspaceId: selectedWorkspaceId,
          taskId: selectedTaskId,
          agentId: qaForm.agentId,
          outcome: qaForm.outcome,
          executedChecks: csvToList(qaForm.executedChecks),
          failingChecks: qaForm.failingChecks.trim() ? csvToList(qaForm.failingChecks) : undefined,
          notes: qaForm.notes || undefined
        }
      })
      await refreshWorkspace(selectedWorkspaceId)
      setQaForm((current) => ({ ...current, executedChecks: '', failingChecks: '', notes: '' }))
      setStatusMessage('QA result saved.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStatusMessage('')
    } finally {
      setWorkspaceBusyAction('')
    }
  }

  const canEditCompletionPolicy = !bootstrap?.me || bootstrap.me.isLead
  const taskMetadata: Record<string, unknown> = {
    ...(selectedTask?.metadata || {}),
    assignedAgentId: editTaskForm.assignedAgentId || undefined,
    requiredRoles: editTaskForm.requiredRoles.trim() ? csvToList(editTaskForm.requiredRoles) : [],
    kind: editTaskForm.kind,
    acceptanceCriteria: editTaskForm.acceptanceCriteria.trim() ? csvToList(editTaskForm.acceptanceCriteria) : [],
    testPlan: editTaskForm.testPlan.trim() ? csvToList(editTaskForm.testPlan) : []
  }
  if (canEditCompletionPolicy && selectedTask) {
    Object.assign(taskMetadata, completionPolicyChanges(selectedTask.metadata, editTaskForm))
  }

  const saveTask = async () => {
    if (!selectedTask) return
    setStatusMessage('Saving task update...')
    setErrorMessage('')
    try {
      await fetchJson('/api/tasks/update', {
        method: 'POST',
        body: {
          id: selectedTask.id,
          title: editTaskForm.title,
          description: editTaskForm.description || undefined,
          status: editTaskForm.status,
          priority: Number(editTaskForm.priority),
          complexity: Number(editTaskForm.complexity),
          actorAgentId: bootstrap?.me?.id,
          metadata: taskMetadata
        }
      })
      await refreshWorkspace(selectedWorkspaceId)
      setTaskModalOpen(false)
      setStatusMessage('Task updated.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStatusMessage('')
    }
  }

  const createTask = async () => {
    if (!selectedWorkspaceId) return
    setStatusMessage('Creating task...')
    setErrorMessage('')
    try {
      await fetchJson('/api/tasks/create', {
        method: 'POST',
        body: {
          workspaceId: selectedWorkspaceId,
          title: createTaskForm.title,
          description: createTaskForm.description || undefined,
          status: createTaskForm.status,
          priority: Number(createTaskForm.priority),
          complexity: Number(createTaskForm.complexity),
          kind: createTaskForm.kind,
          assignedAgentId: createTaskForm.assignedAgentId || undefined,
          requiredRoles: createTaskForm.requiredRoles.trim() ? csvToList(createTaskForm.requiredRoles) : [],
          acceptanceCriteria: createTaskForm.acceptanceCriteria.trim() ? csvToList(createTaskForm.acceptanceCriteria) : [],
          testPlan: createTaskForm.testPlan.trim() ? csvToList(createTaskForm.testPlan) : [],
          completionPolicy: createTaskForm.completionPolicy,
          deliveryPolicy: createTaskForm.completionPolicy === 'git'
            ? { repository: 'workspace', requires: createTaskForm.deliveryRequires, targetRef: createTaskForm.deliveryTargetRef.trim() || DEFAULT_DELIVERY_TARGET }
            : undefined
        }
      })
      await refreshWorkspace(selectedWorkspaceId)
      setCreateTaskModalOpen(false)
      setCreateTaskForm(emptyTaskForm)
      setStatusMessage('Task created.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStatusMessage('')
    }
  }

  useEffect(() => {
    const wsMetadata = bootstrap?.workspace?.metadata || {}
    setLeadWakeIntervalSec(typeof wsMetadata.leadWakeIntervalSec === 'number' ? wsMetadata.leadWakeIntervalSec : 120)
    setWorkerWakeIntervalSec(typeof wsMetadata.workerWakeIntervalSec === 'number' ? wsMetadata.workerWakeIntervalSec : 240)
    setLeadRecoveryIntervalMin(typeof wsMetadata.leadRecoveryIntervalMin === 'number' ? wsMetadata.leadRecoveryIntervalMin : 5)
    setLeadRecoveryEnabled(wsMetadata.leadRecoveryEnabled !== false)
    setRoutineLeadWakeEnabled(wsMetadata.routineLeadWakeEnabled !== false)
    setRoutineWorkerWakeEnabled(wsMetadata.routineWorkerWakeEnabled !== false)
  }, [bootstrap])

  const saveWorkspaceSettings = async () => {
    if (!selectedWorkspaceId) return
    setWorkspaceBusyAction('update-settings')
    setStatusMessage('Saving wake settings...')
    setErrorMessage('')
    try {
      await fetchJson('/api/workspaces/settings', {
        method: 'POST',
        body: {
          workspaceId: selectedWorkspaceId,
          leadWakeIntervalSec,
          workerWakeIntervalSec,
          leadRecoveryIntervalMin,
          leadRecoveryEnabled,
          routineLeadWakeEnabled,
          routineWorkerWakeEnabled
        }
      })
      await refreshWorkspace(selectedWorkspaceId)
      setStatusMessage('Wake settings saved.')
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStatusMessage('')
    } finally {
      setWorkspaceBusyAction('')
    }
  }

  const startWorkflowFromTask = async () => {
    if (!selectedWorkspaceId || !selectedTask) return
    const workflow = workflowForTaskKind(executionForm.taskKind)
    const agentDrafts = executionAgents
      .map((agent) => ({
        ...agent,
        label: agent.label.trim(),
        intervalSec: agent.intervalSec.trim()
      }))
      .filter((agent) => agent.label && agent.intervalSec)
    if (agentDrafts.length === 0) {
      setErrorMessage('Add at least one execution agent slot before creating the plan.')
      setStatusMessage('')
      return
    }
    setStatusMessage(`Creating ${workflow === 'delivery' ? 'planning' : workflow} package from selected task...`)
    setErrorMessage('')
    try {
      const data = await fetchJson<{ summaryTask: TaskNode; createdTasks: TaskNode[] }>('/api/workflows/start', {
        method: 'POST',
        body: {
          workspaceId: selectedWorkspaceId,
          summaryTaskId: selectedTask.id,
          workflow,
          title: executionForm.title,
          taskKind: executionForm.taskKind,
          spec: executionForm.spec,
          planningSlaSize: executionForm.planningSlaSize,
          roster: agentDrafts,
          createdBy: humanName
        }
      })
      setExecutionModalOpen(false)
      await refreshWorkspace(selectedWorkspaceId)
      setSelectedTaskId(data.summaryTask.id)
      setStatusMessage(workflow === 'delivery'
        ? `Planning package created with ${data.createdTasks.length} child task${data.createdTasks.length === 1 ? '' : 's'}. Lead and supporting agents can now refine the plan before execution.`
        : `Review package created with ${data.createdTasks.length} child task${data.createdTasks.length === 1 ? '' : 's'}. Review agents can now work from the board.`)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStatusMessage('')
    }
  }

  // Plain clicks stay in-app; modified clicks keep the link's own behaviour (new tab, copy).
  const followInApp = (event: React.MouseEvent<HTMLAnchorElement>, go: () => void) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    go()
  }
  const linkFor = (hash: string) => (hrefFor ? hrefFor(hash) : `#${hash}`)

  // A scoped drill-down opens the Tasks board with the same release and the counted statuses.
  const scopedTasksDestination = (name: string, statuses: readonly string[]) => {
    const params = (search: string) => {
      const next = metricsTaskParams(search, selectedWorkspaceId, serializeReleaseFilter(releaseScope) ?? 'all', statuses)
      return next
    }
    const search = typeof window === 'undefined' ? '' : window.location.search
    const pathname = typeof window === 'undefined' ? '/app' : window.location.pathname
    return {
      hash: 'tasks',
      href: `${pathname}?${params(search).toString()}#tasks`,
      name,
      // The scope rides on the destination entry; the Overview entry being left stays intact so
      // Back returns to exactly this view (task 6fc6d62c, D5).
      go: () => onNavigate?.('tasks', undefined, params(window.location.search))
    }
  }
  const currentViewLabel = taskBoardMode && workspaceView === 'board'
    ? 'Board'
    : WORKSPACE_VIEWS.find((entry) => entry.view === workspaceView)?.label || 'Metrics'

  const metricsCountLink = (name: string, statuses: readonly string[], value: number, label: string) => {
    const destination = scopedTasksDestination(name, statuses)
    return onNavigate ? <a data-metric={name} data-metric-value={value} href={destination.href} onClick={event => followInApp(event, destination.go)}>{value} {label}</a> : <span data-metric={name} data-metric-value={value}>{value} {label}</span>
  }
  const overviewMetricRows = scopedSnapshot && scopedFlow ? <dl className="metrics-summary-rows">
    <div><dt>Attention</dt><dd>
      {metricsCountLink('Blocked', ['blocked'], scopedFlow.blocked, 'blocked')}
      <span>{scopedSnapshot.stalled} stalled claims</span>
      {findingsResource.error ? <span role="alert" data-metric="Open Findings" data-metric-value="Unavailable">Findings unavailable <button onClick={findingsResource.refresh}>Retry findings</button></span>
        : scopedOpenFindings ? <a data-metric="Open Findings" data-metric-value={scopedOpenFindings.length} href={linkFor(workspaceRoute(selectedWorkspaceId, 'findings'))}
          onClick={event => followInApp(event, () => setWorkspaceView('findings'))}>{scopedOpenFindings.length} open findings</a> : <span data-metric="Open Findings" data-metric-value="Loading…">Loading findings…</span>}
    </dd></div>
    <div><dt>Activity</dt><dd><span data-metric="Executing" data-metric-value={scopedSnapshot.executing}>{scopedSnapshot.executing} with fresh work evidence</span>
      {metricsCountLink('In Review / QA', FLOW_STAGES.reviewQa, scopedFlow.reviewQa, 'in review / QA')}
      <span data-testid="execution-evidence">{scopedSnapshot.awaitingEvidence} awaiting first evidence · {scopedSnapshot.unobserved} unobserved claims</span>
    </dd></div>
    <div><dt>Workspace</dt><dd><a data-metric="Live Agents" data-metric-value={summaries.find(summary => summary.workspace.id === selectedWorkspaceId)?.agentCount} href={linkFor('agents')} onClick={event => followInApp(event, () => onNavigate?.('agents'))}>
      {summaries.find(summary => summary.workspace.id === selectedWorkspaceId)?.agentCount ?? 'Unavailable'} live agents</a><span>workspace-wide</span></dd></div>
    <div><dt>Activity window</dt><dd>{scopedSnapshot.evidenceWindowSeconds} s. Attention categories may overlap.</dd></div>
  </dl> : null

  return (
    <div>
      {confirmDialog}
      {!bootstrap && statusMessage && <p className="muted" role="status">{statusMessage}</p>}

      {!selectedWorkspaceId && (
        <section className="workspace-directory" aria-labelledby="workspace-directory-title">
          <header className="section-head-inline">
            <div>
              <h2 id="workspace-directory-title">Workspaces</h2>
              <p className="muted">Select a workspace to open Cockpit in its scope. Metrics and Task flow are focused secondary views.</p>
            </div>
            <div className="button-row compact-actions">
              <button className="primary" onClick={() => setShowLaunchWizard(true)}>+ Launch workspace</button>
            </div>
          </header>

          {loadingWorkspaceList ? (
            <div className="workspace-loading-panel">
              <div className="workspace-loading-spinner" aria-hidden="true" />
              <div>
                <h3>Loading workspaces…</h3>
                <p className="muted">Fetching the workspace list and summaries.</p>
              </div>
            </div>
          ) : workspaceListFailed && workspaces.length === 0 ? (
            <div className="workspace-loading-panel">
              <div>
                <h3>Could not load workspaces</h3>
                <p className="danger-text">{workspaceListError || 'The workspace list request failed after automatic retries.'}</p>
                <button onClick={() => setWorkspaceListRetryNonce((n) => n + 1)}>Retry</button>
              </div>
            </div>
          ) : workspaces.length === 0 ? (
            <p className="muted">No workspaces found in this group.</p>
          ) : (
            <ul className="workspace-directory-list">
              {workspaces.map((ws) => {
                const summary = summaries.find((entry) => entry.workspace.id === ws.id)
                const counts = summary?.taskCounts
                const working = workspaceHasLiveWork(ws, summary)
                const route = workspaceRoute(ws.id)
                return (
                  <li key={ws.id}>
                    <a className={`workspace-directory-row${working ? ' workspace-directory-row-working' : ''}`} href={linkFor(route)} onClick={(event) => followInApp(event, () => openWorkspace(ws.id))}>
                      <span className="workspace-directory-name">{ws.title}</span>
                      {working && <span className="status-badge status-in_progress">Open work</span>}
                      <span className={`status-badge status-${ws.status}`}>{ws.status}</span>
                      <span className="muted">lead {ws.leadState}</span>
                      {counts && summary && (
                        // Same definitions as the Overview tiles and Progress, over the whole workspace (task 07705243).
                        <span className="workspace-directory-counts">
                          {summary.flow ? summary.flow.leafTotal : counts.total} tasks · {summary.metrics ? `${summary.metrics.executing} executing · ${summary.metrics.stalled} stalled` : 'execution unavailable'} · {summary.flow ? summary.flow.blocked : counts.blocked} blocked · {summary.openFindingsCount} findings · {summary.agentCount} live agents
                          <span className="muted"> · all releases</span>
                        </span>
                      )}
                      {summary?.summaryTask && (
                        <span className="workspace-directory-summary muted">{summary.summaryTask.title}</span>
                      )}
                    </a>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      )}

      {selectedWorkspaceId && !hasCurrentWorkspaceSnapshot && (
        <div className="workspace-loading-panel">
          {refreshErrorMessage && !refreshingWorkspace ? (
            <div role="alert">
              <h3>Workspace unavailable</h3>
              <p className="danger-text">{refreshErrorMessage}</p>
              <button onClick={() => void refreshWorkspace(selectedWorkspaceId).catch(() => undefined)}>Retry</button>
            </div>
          ) : (
            <>
              <div className="workspace-loading-spinner" aria-hidden="true" />
              <div>
                <h3>Loading workspace…</h3>
                <p className="muted">Fetching the workspace brief, board and sessions.</p>
              </div>
            </>
          )}
        </div>
      )}
      {bootstrap && hasCurrentWorkspaceSnapshot && (
        <>
          <div className="workspace-command-shell">
            <header className="workspace-view-head">
              {embeddedRoster ? <h3>Workspace agent controls</h3> : <h2>{currentViewLabel}</h2>}
              {workspaceView === 'board' && <p className="muted">Task status lanes and workflow. {taskBoardMode ? 'Open a task to inspect its named workflow actions.' : 'Use Cockpit for progress and operator decisions.'}</p>}
              <p className="workspace-subline">
                <span>{bootstrap.workspace.status}</span>
                <span>lead {bootstrap.workspace.leadState}</span>
              </p>
            </header>

            {workspaceView === 'findings' && (
              <section aria-label="Open findings in scope">
                <p className="muted">{releaseScopeLabel(releaseScope, graphReleases)}</p>
                {!graphIsForSelectedWorkspace || !releaseScopeResolved || (!scopedOpenFindings && !findingsResource.error) ? (
                  <p role="status">Loading open findings…</p>
                ) : findingsResource.error ? (
                  <div role="alert"><p>Unable to load open findings: {String(findingsResource.error)}</p><button onClick={findingsResource.refresh}>Retry</button></div>
                ) : (
                  <>
                    <p>{scopedOpenFindings?.length} open findings</p>
                    <button onClick={findingsResource.refresh}>Refresh Open Findings</button>
                    {scopedOpenFindings?.length === 0 ? <p>No open findings in this scope.</p> : (
                      <ul>
                        {scopedOpenFindings?.map((finding) => {
                          const route = `tasks/${encodeURIComponent(finding.taskId)}`
                          const params = new URLSearchParams(window.location.search)
                          params.delete('taskId')
                          return <li key={finding.id}>
                            <strong>{finding.title}</strong> · {finding.severity} · {finding.category}
                            <p>{finding.detail}</p>
                            <a href={`/app?${params.toString()}#${route}`} onClick={(event) => followInApp(event, () => onNavigate?.('tasks', route, params))}>
                              {finding.taskTitle || taskById.get(finding.taskId)?.title || finding.taskId}
                            </a>
                          </li>
                        })}
                      </ul>
                    )}
                  </>
                )}
              </section>
            )}

            {workspaceView === 'metrics' && (
              <WorkspaceReleaseReport namespace={namespace} workspaceId={selectedWorkspaceId} releaseScope={releaseScope}
                scopeReady={graphIsForSelectedWorkspace && releaseScopeResolved}
                prefetched={{
                  bootstrap: hasCurrentWorkspaceSnapshot ? bootstrap : null,
                  graph: hasCurrentWorkspaceSnapshot ? graph : null,
                  attention: attention.data ?? null,
                  attentionError: attention.error?.message ?? attention.lastError?.message ?? null,
                  error: refreshErrorMessage || null,
                  errorAt: workspaceRefreshError?.key === currentScopeKey ? workspaceRefreshError.at : undefined,
                  asOf: metricContext?.key === currentScopeKey ? metricContext.asOf : undefined,
                  requestedAt: metricContext?.key === currentScopeKey ? metricContext.requestedAt : undefined,
                  onRetry: () => void refreshWorkspace(selectedWorkspaceId).catch(() => undefined)
                }}
                taskLink={taskId => {
                  const params = new URLSearchParams(window.location.search)
                  params.set('workspaceId', selectedWorkspaceId)
                  params.set('release', serializeReleaseFilter(releaseScope) ?? 'all')
                  const route = `tasks/${encodeURIComponent(taskId)}`
                  return { href: `/app?${params.toString()}#${route}`, onClick: () => onNavigate?.('tasks', route, params) }
                }} render={report => <MetricsViews
                  asOf={scopedSnapshot?.asOf} refreshing={refreshingWorkspace}
                  onRefresh={() => void refreshWorkspace(selectedWorkspaceId).catch(() => undefined)}
                  notices={<>
                    {refreshErrorMessage && <p role="alert">
                      {refreshErrorMessage} Last successful task data shown; it may be stale.{' '}
                      <button disabled={refreshingWorkspace} onClick={() => void refreshWorkspace(selectedWorkspaceId).catch(() => undefined)}>Retry task data</button>
                    </p>}
                    <ReleaseReportNotices {...report} />
                    {(attention.error || attention.lastError) && <p role="alert">Operator attention information unavailable. <button onClick={attention.refresh}>Retry attention</button></p>}
                    {attention.data?.signals.filter(signal => signal.workspaceId === selectedWorkspaceId && signal.requiresOperator && (!signal.taskId || inReleaseScope(signal.taskId))).map(signal =>
                      <p role="alert" key={signal.id}>{signal.requestedAction || signal.subject.label}: {signal.reason} <a href={linkFor('home/needs-you')}
                        onClick={event => followInApp(event, () => onNavigate?.('home', 'home/needs-you'))}>Open operator decisions</a></p>)}
                    {(findingsResource.error || findingsResource.lastError) && <p role="alert">Findings refresh failed. <button onClick={findingsResource.refresh}>Retry findings</button></p>}
                    <p className="muted">Findings refreshed: {findingsResource.updatedAt ? formatTs(findingsResource.updatedAt) : 'not returned'} · Delivery refreshed: {report.asOf ? formatTs(report.asOf) : 'not returned'}</p>
                  </>}
                  overview={<>
                    <MetricsCompletion flow={scopedFlow}
                      stale={Boolean(refreshErrorMessage || (scopedSnapshot && Date.now() - Date.parse(scopedSnapshot.asOf) > PROGRESS_STALE_AFTER_MS))}
                      blocked={Boolean(report.model?.operationalHolds.length || report.model?.holds.length)}
                      destination={kind => {
                        const destination = scopedTasksDestination(kind, kind === 'remaining' ? REMAINING_STATUSES : kind === 'done' ? FLOW_STAGES.done : FLOW_STAGES.tested)
                        return { ...destination, href: onNavigate ? destination.href : undefined }
                      }} />
                    {overviewMetricRows}
                    <a href={linkFor('home/feed')} onClick={event => followInApp(event, () => onNavigate?.('home', 'home/feed'))}>Lead decisions and signals in Cockpit activity</a>
                  </>}
                  delivery={<ReleaseReport {...report} hideNotices />}
                  flow={<TaskEvidenceSummary snapshot={scopedSnapshot} eventMetrics={scopedEventMetrics}
                    failed={Boolean(refreshErrorMessage || errorMessage) && !scopedSnapshot}
                    scopeLabel={releaseScopeLabel(releaseScope, graphReleases)} loading={refreshingWorkspace || !graphIsForSelectedWorkspace || !releaseScopeResolved}
                    onRetry={() => void refreshWorkspace(selectedWorkspaceId).catch(() => undefined)} />}
                />} />
            )}

            {workspaceView === 'conversation' && (
              <section className="workspace-overview-panel">
                <div className="section-head-inline">
                  <div>
                    <h3>Operator ↔ lead</h3>
                    <p className="muted">
                      What was actually said, without the tool traffic. Short-lived operational history, not memory:
                      messages are purged after 14 days or 500 per agent, whichever comes first.
                    </p>
                  </div>
                </div>
                {/* Workspace-wide, not pinned to the current lead: a lineage filter dropped earlier leads
                    and the withheld-legacy break for rows outside that lineage (QA 1a47fb2a). */}
                <OperatorLeadConversation namespace={namespace} workspaceId={selectedWorkspaceId} />
              </section>
            )}

            {workspaceView === 'roster' && (
              <div className="workspace-command-deck workspace-roster-deck">
                {currentRosterFeedback && (
                  <p role={currentRosterFeedback.kind} className={currentRosterFeedback.kind === 'alert' ? 'danger-text' : 'muted'}>
                    {currentRosterFeedback.message}
                  </p>
                )}
                <section className="workspace-roster-onboarding">
                  <div className="section-head-inline">
                    <div>
                      <h3>Agent Onboarding</h3>
                      <p className="muted">Live agents appear here after their terminal sessions connect. Planning belongs to the named delivery task; Task flow shows workspace and release status lanes.</p>
                    </div>
                  </div>
                  <nav className="roster-onboarding-nav" aria-label="Onboarding navigation">
                    {bootstrap.brief.currentSummaryTask?.id && inReleaseScope(bootstrap.brief.currentSummaryTask.id) && <a href={`/app?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(window.location.search)), workspaceId: selectedWorkspaceId }).toString()}#tasks/${encodeURIComponent(bootstrap.brief.currentSummaryTask.id)}`}
                      onClick={event => followInApp(event, () => onNavigate?.('tasks', `tasks/${encodeURIComponent(bootstrap.brief.currentSummaryTask!.id)}`, new URLSearchParams(window.location.search)))}>
                      Open delivery task: {bootstrap.brief.currentSummaryTask.title}
                    </a>}
                    <a href={`/app?${new URLSearchParams(window.location.search).toString()}#${workspaceRoute(selectedWorkspaceId, 'control')}`} onClick={event => followInApp(event, () => setWorkspaceView('control'))}>Manage agents in Control</a>
                    <a href="/docs/user/USER_MANUAL.html#terminal-session" target="_blank" rel="noreferrer">Agent connection help</a>
                  </nav>
                  <AddAgent key={`add-${bootstrap.workspace.id}`} workspaceId={bootstrap.workspace.id} onShowControl={() => setWorkspaceView('control')} />
                  <StartAgent key={bootstrap.workspace.id} prompt={buildWorkspaceStartupPrompt(bootstrap.workspace.id, bootstrap.workspace.title, 'dev', `${bootstrap.workspace.id}-dev-slot`)} />
                </section>

                <section className="workspace-agents-panel">
                  <div className="section-head-inline">
                    <div>
                      <h3>Lead assignment</h3>
                      <p className="muted">Agents operate in <strong>Presence Mode</strong> (default identity and context) or <strong>Execution Mode</strong> (explicit task-driven action).</p>
                    </div>
                    <button className="secondary" onClick={() => void handleLeadChange(null)}>Clear Lead</button>
                  </div>
                  {!liveLeadSession && leadFailoverCandidate && (
                    <div className="event">
                      <div className="event-head">
                        <strong>Lead failover suggestion</strong>
                        <span className="status-badge status-ready_for_review">recommended</span>
                      </div>
                      <p>{leadFailoverCandidate.displayName} is assigned as the fallback lead slot and has an active workspace presence.</p>
                      <div className="button-row compact-actions">
                        <button onClick={() => void handleLeadChange(leadFailoverCandidate.id)}>Promote Fallback Lead</button>
                      </div>
                    </div>
                  )}
                  <div className="agent-grid agent-grid-tight">
                    <BoundedItems identity={`agents:${bootstrap.workspace.id}`} items={bootstrap.agents} pageSize={ROSTER_AGENT_PAGE_SIZE} noun="agents" render={(agent) => (
                      <article className={`event agent-card ${agent.isLead ? 'agent-card-lead' : ''}`} key={agent.id}>
                        <div className="event-head">
                          <strong>{agent.displayName}</strong>
                          <span className={`status-badge ${agent.isLead ? 'status-done' : 'status-draft'}`}>{agent.isLead ? 'lead' : agent.status}</span>
                        </div>
                        <p>{agent.family} • {agent.roles.join(', ') || 'no roles'}</p>
                        <p className="muted">registered {formatTs(agent.registeredAt)}</p>
                        <div className="button-row compact-actions">
                          <button onClick={() => void handleLeadChange(agent.id)}>{agent.isLead ? 'Current Lead' : 'Promote Lead'}</button>
                        </div>
                      </article>
                    )} />
                  </div>
                  <LeadTransitionHistory workspaceId={bootstrap.workspace.id} transitions={leadTransitions} loadLimit={LEAD_TRANSITION_LOAD_LIMIT} agentLabel={leadHistoryName} />
                </section>

                <section className="workspace-terminal-panel">
                  <div className="section-head-inline">
                    <div>
                      <h3>Terminal Sessions</h3>
                      <p className="muted">Codorq as control plane, terminal sessions as execution plane. `active` means the session is currently linked and updating. `detached` means the session exists but no client is currently attached. `stale` means no updates for 10 minutes. `missing` means no linked session yet.</p>
                    </div>
                  </div>
                  <div className="stack-list">
                    <BoundedItems
                      identity={`terminal-sessions:${bootstrap.workspace.id}`}
                      items={terminalSessions}
                      pageSize={TERMINAL_SESSION_PAGE_SIZE}
                      initial={0}
                      noun="terminal sessions"
                      note={sessionStatusSummary(terminalSessions)}
                      render={(session) => (
                      <article className={`event terminal-session-card terminal-session-${session.sessionStatus}`} key={session.agentId}>
                        <div className="event-head">
                          <strong>{session.displayName}</strong>
                          <span className={`status-badge status-${
                            session.sessionStatus === 'active' ? 'done' : 
                            session.sessionStatus === 'detached' ? 'ready_for_review' : 
                            session.sessionStatus === 'stale' ? 'ready_for_review' : 
                            'blocked'
                          }`}>{session.sessionStatus}</span>
                        </div>
                        <p>{session.family} • {session.roles.join(', ') || 'no roles'}{session.isLead ? ' • lead' : ''}</p>
                        <p className="muted">model {session.model || 'n/a'}</p>
                        {session.activityState && session.activityState !== 'active' && (
                          <p className="muted">
                            runtime {session.activityState}
                            {session.activityReason ? ` • ${session.activityReason}` : ''}
                            {session.activityUpdatedAt ? ` • ${formatTs(session.activityUpdatedAt)}` : ''}
                          </p>
                        )}
                        <p className="muted">{session.sessionId || 'No linked session yet'}{session.hostId ? ` • host ${session.hostId}` : ''}</p>
                        <p className="muted">cwd {session.projectPath || 'n/a'} • last update {session.sessionUpdatedAt ? formatTs(session.sessionUpdatedAt) : 'n/a'}</p>
                        {session.lastMessage ? <p>{session.lastMessage}</p> : <p className="muted">No recent session message captured.</p>}
                        <div className="terminal-launch-block">
                          <span className="muted">Launch command and startup prompt are hidden by default.</span>
                          <TerminalLaunchDetails command={session.launchCommand} prompt={session.startupPrompt} />
                        </div>
                        <div className="button-row compact-actions">
                          <input
                            value={agentModelDrafts[session.agentId] || ''}
                            onChange={(event) => setAgentModelDrafts((current) => ({ ...current, [session.agentId]: event.target.value }))}
                            placeholder="Model name (e.g. gpt-5.4, gpt-5.4-mini)"
                            style={{ minWidth: '260px' }}
                          />
                          <button className="secondary" onClick={() => void updateAgentModel(session.agentId)}>Save Model</button>
                          
                          {session.sessionStatus === 'detached' && session.sessionId && (
                            <button 
                              onClick={() => void attachTerminalSession(selectedWorkspaceId, session.agentId, session.sessionId!)}
                            >
                              Attach
                            </button>
                          )}

                          {(session.sessionStatus === 'missing' || session.sessionStatus === 'dead') && (
                            <button 
                              onClick={() => void relaunchTerminalSession(session.family, session.projectPath || bootstrap.workspace.primaryPath || bootstrap.workspace.paths[0] || '.', session.startupPrompt)}
                            >
                              Relaunch
                            </button>
                          )}

                          <button
                            className="secondary"
                            onClick={() => void copyRosterText(
                              buildTerminalLaunchBundle(session.family, session.projectPath || bootstrap.workspace.primaryPath || bootstrap.workspace.paths[0] || '.', session.startupPrompt)
                            )}
                          >
                            Copy Launch Bundle
                          </button>
                          <button className="secondary" onClick={() => void copyRosterText(session.launchCommand)}>Copy Command</button>
                          <button className="secondary" onClick={() => void copyRosterText(session.startupPrompt)}>Copy Prompt</button>
                          
                          {(session.sessionStatus === 'stale' || session.sessionStatus === 'missing' || session.sessionStatus === 'dead') && (
                            <button className="secondary" onClick={() => void unregisterAgentInstance(session.agentId)}>Clear Registration</button>
                          )}
                        </div>
                      </article>
                    )} />
                    {terminalSessions.length === 0 && <p className="muted">No registered agent instances for this workspace yet.</p>}
                  </div>
                  <label className="roster-summary-picker">
                    Expected roster for summary task
                    <select value={selectedTaskIsSummary ? selectedTaskId : ''} onChange={event => {
                      const nextId = event.target.value
                      setSelectedTaskId(nextId)
                      const url = new URL(window.location.href)
                      if (nextId) url.searchParams.set('rosterSummary', nextId)
                      else url.searchParams.delete('rosterSummary')
                      window.history.replaceState(window.history.state, '', url.toString())
                    }}>
                      <option value="">Choose a summary task</option>
                      {(graph?.tasks || []).filter(task => isWorkflowSummary(task, graph?.tasks || [])).map(task => (
                        <option key={task.id} value={task.id}>{task.title}</option>
                      ))}
                    </select>
                  </label>
                  {selectedTaskIsSummary && (
                    <div className="terminal-expected-roster">
                      <div className="section-head-inline">
                        <div>
                          <h3>Expected Roster</h3>
                          <p className="muted">Expected roles for the explicitly selected task: {selectedTask?.title} (phase: {selectedTaskPhase}). These terminal roles are still expected to come online.</p>
                        </div>
                      </div>
                      <div className="stack-list">
                        {missingExpectedRoster.map((slot, index) => (
                          <article className="event terminal-session-card terminal-session-missing" key={`${slot.family}-${slot.role}-${index}`}>
                            <div className="event-head">
                              <strong>{slot.label}</strong>
                              <span className="status-badge status-blocked">expected</span>
                            </div>
                            <p>{slot.family} • {slot.role}</p>
                            <p className="muted">Not registered yet for the selected summary task.</p>
                            {slot.assignedAgentId && (
                              <p className="muted">
                                Assigned fallback: {bootstrap.agents.find((agent) => agent.id === slot.assignedAgentId)?.displayName || slot.assignedAgentId}
                              </p>
                            )}
                            <div className="terminal-launch-block">
                              <span className="muted">Launch command and startup prompt are hidden by default.</span>
                              <TerminalLaunchDetails
                                command={buildLaunchCommand(slot.family, bootstrap.workspace.primaryPath || bootstrap.workspace.paths[0] || '.')}
                                prompt={buildWorkspaceStartupPrompt(bootstrap.workspace.id, bootstrap.workspace.title, slot.role, slot.label)}
                              />
                            </div>
                            {slot.slotId && (
                              <div className="button-row compact-actions">
                                <select
                                  value={rosterAssignments[slot.slotId] || slot.assignedAgentId || ''}
                                  onChange={(event) => setRosterAssignments((current) => ({ ...current, [slot.slotId as string]: event.target.value }))}
                                >
                                  <option value="">Assign active agent…</option>
                                  {bootstrap.agents
                                    .filter((agent) => agent.status === 'active' && agent.roles.includes(slot.role))
                                    .map((agent) => (
                                      <option key={agent.id} value={agent.id}>{agent.displayName}</option>
                                    ))}
                                </select>
                                <button
                                  className={`secondary ${assigningSlots?.has(slot.slotId) ? 'is-busy' : ''}`.trim()}
                                  onClick={() => void assignRosterSlot(slot.slotId as string)}
                                  disabled={!rosterAssignments[slot.slotId] || assigningSlots?.has(slot.slotId)}
                                >
                                  {assigningSlots?.has(slot.slotId) ? 'Assigning…' : 'Assign Slot'}
                                </button>
                              </div>
                            )}
                            <div className="button-row compact-actions">
                              <button
                                className="secondary"
                                onClick={() => void copyRosterText(
                                  buildTerminalLaunchBundle(
                                    slot.family,
                                    bootstrap.workspace.primaryPath || bootstrap.workspace.paths[0] || '.',
                                    buildWorkspaceStartupPrompt(bootstrap.workspace.id, bootstrap.workspace.title, slot.role, slot.label)
                                  )
                                )}
                              >
                                Copy Launch Bundle
                              </button>
                              <button className="secondary" onClick={() => void copyRosterText(buildLaunchCommand(slot.family, bootstrap.workspace.primaryPath || bootstrap.workspace.paths[0] || '.'))}>Copy Command</button>
                              <button className="secondary" onClick={() => void copyRosterText(buildWorkspaceStartupPrompt(bootstrap.workspace.id, bootstrap.workspace.title, slot.role, slot.label))}>Copy Prompt</button>
                            </div>
                          </article>
                        ))}
                        {missingExpectedRoster.length === 0 && <p className="muted">All expected roster roles for the selected summary task are currently represented by registered terminal sessions.</p>}
                      </div>
                    </div>
                  )}
                </section>
              </div>
            )}

            {(workspaceView === 'board' || workspaceView === 'memory' || workspaceView === 'control') && (
              <div className={`workspace-command-layout workspace-${workspaceView}-layout`}>
                {workspaceView !== 'control' && <div className="workspace-main-stack">
                  {workspaceView === 'memory' && (
                    <>
                      <div className="section-head-inline">
                        <div>
                          <h3>Durable Memory & Briefs</h3>
                          <p className="muted">Workspace rules, reusable lessons and current task context.</p>
                        </div>
                      </div>
                      {livingBriefSource ? (
                        <LivingBriefPanel
                          key={`${currentScopeKey}:${livingBriefSource.id}`}
                          sourceTitle={livingBriefSource.title}
                          brief={bootstrap.brief.livingBrief}
                          editing={Boolean(currentBriefEdit)}
                          draft={currentBriefEdit?.draft || ''}
                          onEdit={() => setLivingBriefEdit({
                            scope: currentScopeKey,
                            summaryId: livingBriefSource.id,
                            draft: bootstrap.brief.livingBrief || LIVING_BRIEF_TEMPLATE
                          })}
                          onDraftChange={draft => setLivingBriefEdit(current => (
                            current?.scope === currentScopeKey && current.summaryId === livingBriefSource.id
                              ? { ...current, draft } : current
                          ))}
                          onSave={async () => {
                            const edit = currentBriefEdit
                            if (!edit || currentScopeRef.current !== edit.scope) return
                            setStatusMessage('Saving living brief...')
                            setErrorMessage('')
                            try {
                              await fetchJson(`/api/summary-task/brief?namespace=${encodeURIComponent(namespace)}`, {
                                method: 'POST',
                                body: {
                                  summaryTaskId: edit.summaryId,
                                  livingBrief: edit.draft,
                                  actor: humanName
                                }
                              })
                              setLivingBriefEdit(current => current === edit ? null : current)
                              if (currentScopeRef.current === edit.scope) {
                                await refreshWorkspace(selectedWorkspaceId)
                                if (currentScopeRef.current === edit.scope) setStatusMessage('Living brief saved.')
                              }
                            } catch (error) {
                              if (currentScopeRef.current === edit.scope) {
                                setErrorMessage(error instanceof Error ? error.message : String(error))
                                setStatusMessage('')
                              }
                            }
                          }}
                          onCancel={() => setLivingBriefEdit(null)}
                        />
                      ) : (
                        <p className="muted">No living brief from a current summary task.</p>
                      )}

                      <section className="event workspace-brief-panel">
                        <div className="event-head">
                          <strong>Workspace Brief</strong>
                          <span className="status-badge status-ready">Snapshot</span>
                        </div>
                        {bootstrap.brief.lead && <p className="muted">Lead <strong>{bootstrap.brief.lead}</strong></p>}
                        <div className="workflow-status-grid">
                          <article className="event">
                            <div className="event-head">
                              <strong>Current Summary</strong>
                              {briefSummary && <span className={`status-badge status-${briefSummary.status}`}>{memoryLabel(briefSummary.status)}</span>}
                            </div>
                            <p>{briefSummary?.title || 'No current summary task.'}</p>
                            {briefSummary?.phase && <p className="muted">{memoryLabel(briefSummary.phase)} phase</p>}
                            {briefSummary?.planStatus && <p className="muted">Plan {memoryLabel(briefSummary.planStatus).toLowerCase()}</p>}
                          </article>
                          <article className="event">
                            <div className="event-head">
                              <strong>Immediate Signals</strong>
                              <span className="status-badge status-ready_for_review">focus</span>
                            </div>
                            <p>Blockers: {bootstrap.brief.blockers?.length ?? 'Unavailable'}</p>
                            <p>Open findings: {bootstrap.brief.openFindings?.length ?? 'Unavailable'}</p>
                            <p>QA signals: {bootstrap.brief.qaSignals?.length ?? 'Unavailable'}</p>
                          </article>
                          <article className="event">
                            <div className="event-head">
                              <strong>Execution State</strong>
                              <span className={`status-badge status-${bootstrap.execution?.latestPlan?.status || 'draft'}`}>
                                {bootstrap.execution?.latestPlan?.status || 'idle'}
                              </span>
                            </div>
                            <p>Plans: {bootstrap.execution?.totalPlans ?? 0}</p>
                            <p>Active plans: {bootstrap.execution?.activePlans ?? 0}</p>
                            <p>Running plans: {bootstrap.execution?.runningPlans ?? 0}</p>
                            <p>Execution slots: {bootstrap.execution?.executionAgentCount ?? 0}</p>
                            <p>Running slots: {bootstrap.execution?.runningExecutionAgents ?? 0}</p>
                            <p>Registered agents: {bootstrap.execution?.registeredAgentCount ?? bootstrap.brief.activeAgentCount ?? 'Unavailable'}</p>
                            <p>Live terminal sessions: {bootstrap.execution?.connectedTerminalSessions ?? 'Unavailable'}</p>
                          </article>
                        </div>
                        {((bootstrap.brief.memoryHighlights?.length ?? 0) > 0 || (bootstrap.brief.blockers?.length ?? 0) > 0 || (bootstrap.brief.openFindings?.length ?? 0) > 0) && (
                          <div className="stack-list">
                            {(bootstrap.brief.blockers ?? []).map((item, index) => (
                              <article
                                className="event"
                                key={`brief-blocker-${index}`}
                                style={{ cursor: 'pointer' }}
                                onClick={() => {
                                  setSelectedTaskId(item.id)
                                  setWorkspaceView('board')
                                }}
                              >
                                <div className="event-head">
                                  <strong>Blocker</strong>
                                </div>
                                <p>{item.title}</p>
                              </article>
                            ))}
                            {(bootstrap.brief.openFindings ?? []).map((item, index) => (
                              <article className="event" key={`brief-finding-${index}`}>
                                <div className="event-head">
                                  <strong>Open Finding</strong>
                                </div>
                                <p>{item}</p>
                              </article>
                            ))}
                            {(bootstrap.brief.memoryHighlights ?? []).map((item, index) => (
                              <article className="event" key={`brief-memory-${index}`}>
                                <div className="event-head">
                                  <strong>Memory Highlight</strong>
                                </div>
                                <p>{item}</p>
                              </article>
                            ))}
                          </div>
                        )}
                        {bootstrap.brief.text && <details className="raw-json-details">
                          <summary>Startup instructions and diagnostics</summary>
                          <pre className="dense-row-pre dense-row-pre-wrap">{bootstrap.brief.text}</pre>
                        </details>}
                      </section>

                      <section className="event workspace-brief-panel">
                        <div className="event-head">
                          <strong>Role Briefs</strong>
                          <span className="status-badge status-ready_for_review">startup</span>
                        </div>
                        <div className="agent-grid agent-grid-tight">
                          {(bootstrap.roleBriefs ?? []).map((brief) => (
                            <article className="event" key={brief.role}>
                              <div className="event-head">
                                <strong>{brief.role}</strong>
                                <span className="status-badge status-draft">role</span>
                              </div>
                              <p>{brief.text}</p>
                              {(brief.immediateWork?.length ?? 0) > 0 && (
                                <p className="muted">Immediate work: {brief.immediateWork?.join('; ')}</p>
                              )}
                            </article>
                          ))}
                          {!bootstrap.roleBriefs && <p className="muted">Role briefs are unavailable for this workspace.</p>}
                          {bootstrap.roleBriefs?.length === 0 && <p className="muted">No role briefs available.</p>}
                        </div>
                      </section>

                      <section className="event workspace-brief-panel">
                        <div className="event-head">
                          <strong>Workspace Consistency</strong>
                          <span className={`status-badge ${!bootstrap.consistencyChecks ? 'status-draft' : bootstrap.consistencyChecks.length ? 'status-blocked' : 'status-done'}`}>
                            {!bootstrap.consistencyChecks ? 'unavailable' : bootstrap.consistencyChecks.length ? 'attention' : 'clean'}
                          </span>
                        </div>
                        {(bootstrap.consistencyChecks?.length ?? 0) > 0 ? (
                          <div className="stack-list">
                            {(bootstrap.consistencyChecks ?? []).map((check) => (
                              <article className={`event ${check.severity === 'high' ? 'finding-high' : ''}`} key={check.id}>
                                <div className="event-head">
                                  <strong>{check.title}</strong>
                                  <span className={`status-badge ${check.severity === 'high' ? 'status-blocked' : 'status-ready_for_review'}`}>{check.severity}</span>
                                </div>
                                <p>{check.detail}</p>
                                {check.taskId && <p className="muted">task {taskLabel(check.taskId)}</p>}
                              </article>
                            ))}
                          </div>
                        ) : (
                          <p className="muted">{bootstrap.consistencyChecks ? 'No deterministic memory consistency issues detected for this workspace.' : 'Consistency checks are unavailable for this workspace.'}</p>
                        )}
                      </section>

                      {bootstrap.agentBrief && (
                        <section className="event workspace-brief-panel">
                          <div className="event-head">
                            <strong>My Agent Brief</strong>
                            <span className="status-badge status-ready">personal</span>
                          </div>
                          <p>{bootstrap.agentBrief.text}</p>
                          {((bootstrap.agentBrief.assignedWork?.length ?? 0) > 0 || (bootstrap.agentBrief.actionableWork?.length ?? 0) > 0) && (
                            <div className="workflow-status-grid">
                              <article className="event">
                                <div className="event-head">
                                  <strong>Assigned</strong>
                                </div>
                                <p>{bootstrap.agentBrief.assignedWork ? bootstrap.agentBrief.assignedWork.join('; ') || 'None' : 'Unavailable'}</p>
                              </article>
                              <article className="event">
                                <div className="event-head">
                                  <strong>Actionable</strong>
                                </div>
                                <p>{bootstrap.agentBrief.actionableWork ? bootstrap.agentBrief.actionableWork.join('; ') || 'None' : 'Unavailable'}</p>
                              </article>
                            </div>
                          )}
                        </section>
                      )}

                      <section>
                        <h3>Workspace Paths</h3>
                        <div className="stack-list">
                          {!bootstrap.workspace.paths?.length && <p className="muted">No workspace paths available.</p>}
                          {(bootstrap.workspace.paths ?? []).map((entry) => (
                            <article className="event" key={entry}>
                              <p><strong>{entry === bootstrap.workspace.primaryPath ? 'Primary' : 'Path'}</strong></p>
                              <pre>{entry}</pre>
                            </article>
                          ))}
                        </div>
                      </section>
                    </>
                  )}

                  {workspaceView === 'board' && (
                    <>
                      <section className="workspace-board-panel">
                        <div className="section-head-inline">
                          <h3>{taskBoardMode ? 'Board' : 'Task flow'}</h3>
                          <button className="secondary" onClick={openCreateTaskModal} disabled={!selectedWorkspaceId}>New Task</button>
                        </div>
                        <TaskBoard key={selectedWorkspaceId} tasks={scopedTasks} selectedTaskId={selectedTaskId}
                          draggingTask={draggingTask}
                          agentLabel={id => bootstrap?.agents?.find(agent => agent.id === id)?.displayName || id}
                          onOpen={openTaskModal} onDragStart={handleBoardDragStart} onDragEnd={handleBoardDragEnd}
                          onDrop={status => { void handleBoardDrop(status) }} />
                      </section>

                      {!taskBoardMode && <section className="event workspace-brief-panel">
                        <div className="section-head-inline">
                          <h3>Record QA Result</h3>
                          {selectedTask && <button onClick={() => setTaskModalOpen(true)}>Edit Task</button>}
                        </div>
                        <label>
                          QA agent:
                          <select value={qaForm.agentId} onChange={(event) => setQaForm((current) => ({ ...current, agentId: event.target.value }))}>
                            <option value="">Select agent</option>
                            {preferredQaAgents.map((agent) => (
                              <option key={agent.id} value={agent.id}>{agent.displayName}</option>
                            ))}
                          </select>
                        </label>
                        <div className="form-grid">
                          <label>
                            Outcome:
                            <select value={qaForm.outcome} onChange={(event) => setQaForm((current) => ({ ...current, outcome: event.target.value }))}>
                              <option value="pass">pass</option>
                              <option value="fail">fail</option>
                            </select>
                          </label>
                          <label>
                            Selected task:
                            <input value={selectedTask?.title || ''} readOnly />
                          </label>
                        </div>
                        <label>
                          Executed checks:
                          <input value={qaForm.executedChecks} onChange={(event) => setQaForm((current) => ({ ...current, executedChecks: event.target.value }))} placeholder="unit tests, api smoke, regression" />
                        </label>
                        <label>
                          Failing checks:
                          <input value={qaForm.failingChecks} onChange={(event) => setQaForm((current) => ({ ...current, failingChecks: event.target.value }))} placeholder="optional when outcome=fail" />
                        </label>
                        <label>
                          Notes:
                          <textarea value={qaForm.notes} onChange={(event) => setQaForm((current) => ({ ...current, notes: event.target.value }))} />
                        </label>
                        <button
                          className={workspaceBusyAction === 'submit-qa' ? 'is-busy' : ''}
                          disabled={!selectedTaskId || !qaForm.agentId || !qaForm.executedChecks.trim() || workspaceBusyAction === 'submit-qa'}
                          onClick={() => void submitQa()}
                        >
                          {workspaceBusyAction === 'submit-qa' ? 'Saving…' : 'Add QA Result'}
                        </button>
                      </section>}
                    </>
                  )}
                </div>}

                {workspaceView !== 'memory' && !(taskBoardMode && workspaceView === 'board') && <aside className="workspace-intelligence-rail">
                  {workspaceView === 'board' && (
                    <details className="board-intelligence" open>
                      <summary>Findings &amp; QA <span className="muted">{boardFindings.length} open · {boardQaResults.length} recent{scopeTaskIds ? ` · ${releaseScopeLabel(releaseScope, graphReleases)}` : ''}</span></summary>
                      <div className="board-intelligence-content">
                      <section id="workspace-open-findings" tabIndex={-1} aria-labelledby="workspace-open-findings-title">
                        <h3 id="workspace-open-findings-title">Open Findings</h3>
                        <div className="events-scroll compact-scroll">
                          {boardFindings.map((finding) => (
                            <article
                              className={`event finding finding-${finding.severity}`}
                              key={finding.id}
                              role="button"
                              tabIndex={0}
                              onClick={() => openFindingModal(finding.id)}
                              onKeyDown={(event) => {
                                if (!targetIsNestedInteractive(event)) activateOnEnterOrSpace(event, () => openFindingModal(finding.id))
                              }}
                            >
                              <div className="event-head">
                                <strong>{finding.title}</strong>
                                <span className={`status-badge status-${finding.status}`}>{finding.status}</span>
                              </div>
                              <p>{finding.severity} • {finding.category} • task {finding.taskDisplayRef || taskLabel(finding.taskId)}</p>
                              <p>{finding.detail}</p>
                              <p className="muted">{finding.filePath || 'no file'}{finding.line ? `:${finding.line}` : ''}</p>
                              <div className="button-row compact-actions">
                                <button className="secondary" onClick={(event) => { event.stopPropagation(); void quickUpdateFindingStatus(finding.id, 'accepted') }}>Accept</button>
                                <button className="secondary" onClick={(event) => { event.stopPropagation(); void quickUpdateFindingStatus(finding.id, 'fixed') }}>Fixed</button>
                                <button className="secondary" onClick={(event) => { event.stopPropagation(); void quickUpdateFindingStatus(finding.id, 'rejected') }}>Reject</button>
                              </div>
                            </article>
                          ))}
                          {boardFindings.length === 0 && <p className="muted">No open findings{scopeTaskIds ? ' in this release scope' : ''}.</p>}
                        </div>
                      </section>

                      <section>
                        <h3>Recent QA</h3>
                        <div className="events-scroll compact-scroll">
                          {boardQaResults.map((result) => (
                            <article className="event event-memory" key={result.id}>
                              <div className="event-head">
                                <strong>{result.outcome}</strong>
                                <span>{formatTs(result.createdAt)}</span>
                              </div>
                              <p>task {result.taskDisplayRef || taskLabel(result.taskId)} • agent {result.agentId}</p>
                              <p>{result.executedChecks.join(' • ')}</p>
                              {result.failingChecks?.length ? <p className="danger-text">Failing: {result.failingChecks.join(' • ')}</p> : null}
                              {result.notes ? <p className="muted">{result.notes}</p> : null}
                            </article>
                          ))}
                          {boardQaResults.length === 0 && <p className="muted">{scopeTaskIds ? 'No recent QA results in this release scope.' : 'No QA results yet.'}</p>}
                        </div>
                      </section>
                      </div>
                    </details>
                  )}

                  {workspaceView === 'control' && (
                    <>
                      <section>
                        <OperatorHoldControls namespace={namespace} workspaceId={selectedWorkspaceId} />
                        <h3>Workspace Actions</h3>
                        <p className="muted">Scoped management actions for the active workspace.</p>
                        <div className="button-row compact-actions">
                          <button className="secondary" onClick={openCreateTaskModal} disabled={!selectedWorkspaceId}>New Task</button>
                        </div>
                      </section>

                      <section>
                        <h3>Wake Cadence Settings</h3>
                        <p className="muted">
                          Configure intervals to reduce wake spam. Values below this installation's floors are clamped up: lead tick min {wakeFloors.leadSec}s, worker tick min {wakeFloors.workerSec}s.
                        </p>
                        <div className="workspace-wake-switches">
                          <div className="setting-with-info">
                            <label className="workspace-wake-checkbox">
                              <input type="checkbox" checked={routineLeadWakeEnabled}
                                onChange={(e) => setRoutineLeadWakeEnabled(e.target.checked)} />
                              Routine lead wake delivery
                            </label>
                            <SettingInfo help={TIMING_HELP.routineLeadWakeEnabled} />
                          </div>
                          <div className="setting-with-info">
                            <label className="workspace-wake-checkbox">
                              <input type="checkbox" checked={routineWorkerWakeEnabled}
                                onChange={(e) => setRoutineWorkerWakeEnabled(e.target.checked)} />
                              Routine worker wake delivery
                            </label>
                            <SettingInfo help={TIMING_HELP.routineWorkerWakeEnabled} />
                          </div>
                        </div>
                        <p className="muted">
                          {routineLeadWakeEnabled && routineWorkerWakeEnabled
                            ? 'Both routine streams are on. Periodic check-ins are delivered on the cadence below.'
                            : 'Off means no periodic check-in reaches those panes. An assigned P0 is still delivered, and all task state, backlog fill and finding routing continue unchanged — this controls delivery, not what Codorq knows.'}
                        </p>
                        <div className="workspace-wake-fields">
                          <div className="workspace-wake-field">
                            <div className="workspace-wake-field-heading">
                              <label htmlFor="workspace-lead-wake">Lead Idle-Supervision Period (seconds)</label>
                              <SettingInfo help={wakeHelp.leadWakeIntervalSec} />
                            </div>
                            <input id="workspace-lead-wake" type="number" min={wakeFloors.leadSec}
                              aria-describedby="workspace-lead-wake-effective" value={leadWakeIntervalSec}
                              onChange={(e) => setLeadWakeIntervalSec(Number(e.target.value))} />
                            <p id="workspace-lead-wake-effective" className="muted">
                              Effective: {Math.max(wakeFloors.leadSec, leadWakeIntervalSec)}s (installation floor {wakeFloors.leadSec}s; forced check after two quiet periods)
                            </p>
                          </div>
                          <div className="workspace-wake-field">
                            <div className="workspace-wake-field-heading">
                              <label htmlFor="workspace-worker-wake">Worker Wake Interval (seconds)</label>
                              <SettingInfo help={wakeHelp.workerWakeIntervalSec} />
                            </div>
                            <input id="workspace-worker-wake" type="number" min={wakeFloors.workerSec}
                              aria-describedby="workspace-worker-wake-effective" value={workerWakeIntervalSec}
                              onChange={(e) => setWorkerWakeIntervalSec(Number(e.target.value))} />
                            <p id="workspace-worker-wake-effective" className="muted">
                              Effective: {Math.max(wakeFloors.workerSec, workerWakeIntervalSec)}s (installation floor {wakeFloors.workerSec}s; P0 work is exempt)
                            </p>
                          </div>
                          <div className="workspace-wake-field">
                            <div className="workspace-wake-field-heading">
                              <label htmlFor="workspace-lead-recovery">Lead Recovery Check (minutes)</label>
                              <SettingInfo help={TIMING_HELP.leadRecoveryIntervalMin} />
                            </div>
                            <input id="workspace-lead-recovery" type="number"
                              min={TIMING_HELP.leadRecoveryIntervalMin.min} max={TIMING_HELP.leadRecoveryIntervalMin.max}
                              step="1" disabled={!leadRecoveryEnabled} value={leadRecoveryIntervalMin}
                              aria-describedby="workspace-lead-recovery-effective"
                              onChange={(e) => setLeadRecoveryIntervalMin(Number(e.target.value))} />
                            <label className="workspace-wake-checkbox">
                              <input type="checkbox" checked={leadRecoveryEnabled}
                                onChange={(e) => setLeadRecoveryEnabled(e.target.checked)} />
                              Enable lead recovery
                            </label>
                            <p id="workspace-lead-recovery-effective" className="muted">
                              {leadRecoveryEnabled
                                ? `Retry an undelivered delivery milestone every ${leadRecoveryIntervalMin} min (default 5, 1-60).`
                                : 'Off: an undelivered milestone is not retried and no operator alert is raised.'}
                            </p>
                          </div>
                        </div>
                        <button
                          className={workspaceBusyAction === 'update-settings' ? 'is-busy' : ''}
                          onClick={() => void saveWorkspaceSettings()}
                          disabled={workspaceBusyAction === 'update-settings'}
                        >
                          {workspaceBusyAction === 'update-settings' ? 'Saving…' : 'Save Wake Settings'}
                        </button>
                      </section>


                    </>
                  )}
                </aside>}
              </div>
            )}
          </div>

          <SidePanel
            manageFocus
            open={taskModalOpen && Boolean(selectedTaskId)}
            title={selectedTask ? `Task • ${selectedTask.title}` : `Task • ${taskLabel(selectedTaskId)}`}
            onClose={() => setTaskModalOpen(false)}
            onSubmit={() => {
              if (selectedTask && editTaskForm.title.trim()) void saveTask()
            }}
          >
            {selectedTaskId && (
              <div className="details-grid">
                <CockpitTaskInspectorPanel
                  namespace={namespace}
                  taskId={selectedTaskId}
                  workspaceId={selectedWorkspaceId}
                />
                {selectedTask && (
                  <>
                    <TaskQualityActions key={`${selectedWorkspaceId}:${selectedTask.id}`} taskId={selectedTask.id} taskTitle={selectedTask.title}
                      workspaceId={selectedWorkspaceId} namespace={namespace} onSaved={() => { void refreshWorkspace(selectedWorkspaceId) }} />
                    <label>
                      Title:
                      <input value={editTaskForm.title} onChange={(event) => setEditTaskForm((current) => ({ ...current, title: event.target.value }))} />
                    </label>
                    <div className="form-grid">
                      <label>
                        Status:
                        <select value={editTaskForm.status} onChange={(event) => setEditTaskForm((current) => ({ ...current, status: event.target.value }))}>
                          {TASK_STATUS_OPTIONS.map((status) => (
                            <option
                              key={status}
                              value={status}
                              disabled={!canTransitionTaskStatus(selectedTask.status, status)}
                            >
                              {status}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Priority:
                        <select value={editTaskForm.priority} onChange={(event) => setEditTaskForm((current) => ({ ...current, priority: event.target.value }))}>
                          {TASK_PRIORITIES.map((p) => (
                            <option key={p.level} value={String(p.level)}>P{p.level} ({p.label})</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Complexity:
                        <input value={editTaskForm.complexity} onChange={(event) => setEditTaskForm((current) => ({ ...current, complexity: event.target.value }))} />
                      </label>
                    </div>
                    <div className="form-grid">
                      <label>
                        Kind:
                        <select value={editTaskForm.kind} onChange={(event) => {
                          const kind = event.target.value
                          const template = prefillForTaskKind(kind)
                          setEditTaskForm((current) => ({
                            ...current,
                            kind,
                            acceptanceCriteria: current.acceptanceCriteria || template.acceptanceCriteria,
                            testPlan: current.testPlan || template.testPlan
                          }))
                        }}>
                          {TASK_KIND_OPTIONS.map((kind) => (
                            <option key={kind} value={kind}>{kind}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Assigned agent:
                        <select value={editTaskForm.assignedAgentId} onChange={(event) => setEditTaskForm((current) => ({ ...current, assignedAgentId: event.target.value }))}>
                          <option value="">Unassigned</option>
                          {bootstrap.agents.map((agent) => (
                            <option key={agent.id} value={agent.id}>{agent.displayName}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <label>
                      Required roles:
                      <input value={editTaskForm.requiredRoles} onChange={(event) => setEditTaskForm((current) => ({ ...current, requiredRoles: event.target.value }))} placeholder="maintenance_dev, docs_dev, qa" />
                    </label>
                    <label>
                      Acceptance criteria:
                      <textarea value={editTaskForm.acceptanceCriteria} onChange={(event) => setEditTaskForm((current) => ({ ...current, acceptanceCriteria: event.target.value }))} placeholder="api returns 200, reviewer confirms no regressions" />
                    </label>
                    <label>
                      Test plan:
                      <textarea value={editTaskForm.testPlan} onChange={(event) => setEditTaskForm((current) => ({ ...current, testPlan: event.target.value }))} placeholder="unit tests, smoke test, manual review" />
                    </label>
                    <TaskCompletionPolicyFields
                      policy={editTaskForm.completionPolicy}
                      requires={editTaskForm.deliveryRequires}
                      targetRef={editTaskForm.deliveryTargetRef}
                      disabled={!canEditCompletionPolicy}
                      onPolicyChange={(completionPolicy) => setEditTaskForm((current) => ({ ...current, completionPolicy }))}
                      onRequiresChange={(deliveryRequires) => setEditTaskForm((current) => ({ ...current, deliveryRequires }))}
                      onTargetRefChange={(deliveryTargetRef) => setEditTaskForm((current) => ({ ...current, deliveryTargetRef }))}
                    />
                    <label>
                      Description:
                      <textarea value={editTaskForm.description} onChange={(event) => setEditTaskForm((current) => ({ ...current, description: event.target.value }))} />
                    </label>
                    <button onClick={() => void saveTask()} disabled={!editTaskForm.title.trim()}>Save Task</button>
                  </>
                )}
              </div>
            )}
          </SidePanel>

          <SidePanel
            manageFocus
            open={createTaskModalOpen}
            title="Create Task"
            onClose={() => setCreateTaskModalOpen(false)}
            onSubmit={() => {
              if (createTaskForm.title.trim()) void createTask()
            }}
          >
            <div className="details-grid">
              <div className="form-grid">
                <label>
                  Target List:
                  <input readOnly disabled value={selectedWorkspaceId ? `${namespace}::workspace-${selectedWorkspaceId}` : '(select workspace)'} />
                </label>
              </div>
              <label>
                Title:
                <input value={createTaskForm.title} onChange={(event) => setCreateTaskForm((current) => ({ ...current, title: event.target.value }))} />
              </label>
              <div className="form-grid">
                <label>
                  Status:
                  <select value={createTaskForm.status} onChange={(event) => setCreateTaskForm((current) => ({ ...current, status: event.target.value }))}>
                    <option value="draft">draft</option>
                    <option value="ready">ready</option>
                  </select>
                </label>
                <label>
                  Priority:
                  <select value={createTaskForm.priority} onChange={(event) => setCreateTaskForm((current) => ({ ...current, priority: event.target.value }))}>
                    {TASK_PRIORITIES.map((p) => (
                      <option key={p.level} value={String(p.level)}>P{p.level} ({p.label})</option>
                    ))}
                  </select>
                </label>
                <label>
                  Complexity:
                  <input value={createTaskForm.complexity} onChange={(event) => setCreateTaskForm((current) => ({ ...current, complexity: event.target.value }))} />
                </label>
              </div>
              <div className="form-grid">
                <label>
                  Kind:
                  <select value={createTaskForm.kind} onChange={(event) => {
                    const kind = event.target.value
                    const template = prefillForTaskKind(kind)
                    const prevTemplate = prefillForTaskKind(createTaskForm.kind)
                    setCreateTaskForm((current) => ({
                      ...current,
                      kind,
                      description: (current.description === prevTemplate.summaryDescription || !current.description) ? template.summaryDescription : current.description,
                      acceptanceCriteria: (current.acceptanceCriteria === prevTemplate.acceptanceCriteria || !current.acceptanceCriteria) ? template.acceptanceCriteria : current.acceptanceCriteria,
                      testPlan: (current.testPlan === prevTemplate.testPlan || !current.testPlan) ? template.testPlan : current.testPlan
                    }))
                  }}>
                    {TASK_KIND_OPTIONS.map((kind) => (
                      <option key={kind} value={kind}>{kind}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Assigned agent:
                  <select value={createTaskForm.assignedAgentId} onChange={(event) => setCreateTaskForm((current) => ({ ...current, assignedAgentId: event.target.value }))}>
                    <option value="">Unassigned</option>
                    {bootstrap.agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>{agent.displayName}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                Required roles:
                <input value={createTaskForm.requiredRoles} onChange={(event) => setCreateTaskForm((current) => ({ ...current, requiredRoles: event.target.value }))} placeholder="maintenance_dev, docs_dev, reviewer" />
              </label>
              <label>
                Acceptance criteria:
                <textarea value={createTaskForm.acceptanceCriteria} onChange={(event) => setCreateTaskForm((current) => ({ ...current, acceptanceCriteria: event.target.value }))} />
              </label>
              <label>
                Test plan:
                <textarea value={createTaskForm.testPlan} onChange={(event) => setCreateTaskForm((current) => ({ ...current, testPlan: event.target.value }))} />
              </label>
              <TaskCompletionPolicyFields
                policy={createTaskForm.completionPolicy}
                requires={createTaskForm.deliveryRequires}
                targetRef={createTaskForm.deliveryTargetRef}
                onPolicyChange={(completionPolicy) => setCreateTaskForm((current) => ({ ...current, completionPolicy }))}
                onRequiresChange={(deliveryRequires) => setCreateTaskForm((current) => ({ ...current, deliveryRequires }))}
                onTargetRefChange={(deliveryTargetRef) => setCreateTaskForm((current) => ({ ...current, deliveryTargetRef }))}
              />
              <label>
                Description:
                <textarea value={createTaskForm.description} onChange={(event) => setCreateTaskForm((current) => ({ ...current, description: event.target.value }))} />
              </label>
              <button onClick={() => void createTask()} disabled={!createTaskForm.title.trim()}>Create Task</button>
            </div>
          </SidePanel>

          <SidePanel
            open={executionModalOpen}
            title={workflowModalTitle}
            onClose={() => setExecutionModalOpen(false)}
            onSubmit={() => {
              if (selectedTask && executionForm.title.trim() && executionAgents.length > 0) {
                void startWorkflowFromTask()
              }
            }}
          >
            <div className="details-grid">
              <label>
                Package title:
                <input value={executionForm.title} onChange={(event) => setExecutionForm((current) => ({ ...current, title: event.target.value }))} />
              </label>
              <div className="form-grid">
                <label>
                  Task kind:
                  <select value={executionForm.taskKind} onChange={(event) => {
                    const kind = event.target.value
                    const template = prefillForTaskKind(kind)
                    const prevTemplate = prefillForTaskKind(executionForm.taskKind)
                    setExecutionForm((current) => ({
                      ...current,
                      taskKind: kind,
                      spec: (current.spec === prevTemplate.summaryDescription || !current.spec) ? template.summaryDescription : current.spec
                    }))
                  }}>
                    {TASK_KIND_OPTIONS.map((kind) => (
                      <option key={kind} value={kind}>{kind}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Planning SLA:
                  <select
                    value={executionForm.planningSlaSize}
                    onChange={(event) => setExecutionForm((current) => ({ ...current, planningSlaSize: event.target.value }))}
                    disabled={workflow !== 'delivery'}
                  >
                    <option value="small">small (10/20/30m)</option>
                    <option value="medium">medium (30/60/90m)</option>
                    <option value="large">large (60/120/180m)</option>
                  </select>
                  <span className="muted">Max gate times only. Plan may advance immediately when all prerequisites are done.</span>
                </label>
                <label>
                  Initial roster:
                  <span className="muted">{workflow === 'delivery'
                    ? 'Seed the planning phase with the lead and supporting review or QA roles before execution starts.'
                    : workflow === 'review'
                      ? 'Seed the review packet with the lead, reviewer, and QA perspectives you want involved.'
                      : 'Seed the analysis packet with the lead and any supporting roles needed for synthesis.'}</span>
                </label>
              </div>
              <div className="execution-agent-draft-list">
                {executionAgents.map((agent, index) => (
                  <article className="event execution-agent-draft" key={`${index}-${agent.family}-${agent.role}`}>
                    <div className="event-head">
                      <strong>Slot {index + 1}</strong>
                      <button
                        className="secondary"
                        onClick={() => setExecutionAgents((current) => current.filter((_, entryIndex) => entryIndex !== index))}
                        disabled={executionAgents.length === 1}
                      >
                        Remove
                      </button>
                    </div>
                    <div className="form-grid">
                      <label>
                        Family:
                        <select value={agent.family} onChange={(event) => {
                          const family = event.target.value as ExecutionAgentDraft['family']
                          setExecutionAgents((current) => current.map((entry, entryIndex) => entryIndex === index ? {
                            ...entry,
                            family,
                            label: suggestExecutionAgentLabel(family, entry.role, index)
                          } : entry))
                        }}>
                          <option value="codex">codex</option>
                          <option value="claude">claude</option>
                          <option value="antigravity">antigravity</option>
                        </select>
                      </label>
                      <label>
                        Role:
                        <select value={agent.role} onChange={(event) => {
                          const role = event.target.value
                          setExecutionAgents((current) => current.map((entry, entryIndex) => entryIndex === index ? {
                            ...entry,
                            role,
                            label: suggestExecutionAgentLabel(entry.family, role, index)
                          } : entry))
                        }}>
                          <option value="lead">lead</option>
                          <option value="dev">dev</option>
                          <option value="maintenance_dev">maintenance_dev</option>
                          <option value="docs_dev">docs_dev</option>
                          <option value="backend_dev">backend_dev</option>
                          <option value="frontend_dev">frontend_dev</option>
                          <option value="reviewer">reviewer</option>
                          <option value="qa">qa</option>
                        </select>
                      </label>
                    </div>
                    <div className="form-grid">
                      <label>
                        Label:
                        <input value={agent.label} onChange={(event) => updateExecutionAgentDraft(setExecutionAgents, index, 'label', event.target.value)} />
                      </label>
                      <label>
                        Interval (sec):
                        <input value={agent.intervalSec} onChange={(event) => updateExecutionAgentDraft(setExecutionAgents, index, 'intervalSec', event.target.value)} />
                      </label>
                    </div>
                    <div className="form-grid">
                      <label>
                        Model:
                        <input value={agent.model} onChange={(event) => updateExecutionAgentDraft(setExecutionAgents, index, 'model', event.target.value)} />
                      </label>
                      <label>
                        Profile:
                        <input value={agent.profile} onChange={(event) => updateExecutionAgentDraft(setExecutionAgents, index, 'profile', event.target.value)} />
                      </label>
                    </div>
                  </article>
                ))}
              </div>
              <div className="button-row compact-actions">
                <button className="secondary" onClick={() => setExecutionAgents((current) => [...current, createExecutionAgentDraft('codex', 'dev', current.length)])}>Add Dev Slot</button>
                <button className="secondary" onClick={() => setExecutionAgents((current) => [...current, createExecutionAgentDraft('codex', 'reviewer', current.length)])}>Add Reviewer Slot</button>
                <button className="secondary" onClick={() => setExecutionAgents((current) => [...current, createExecutionAgentDraft('codex', 'qa', current.length)])}>Add QA Slot</button>
              </div>
              <label>
                Context / spec:
                <textarea value={executionForm.spec} onChange={(event) => setExecutionForm((current) => ({ ...current, spec: event.target.value }))} />
              </label>
              <button onClick={() => void startWorkflowFromTask()} disabled={!selectedTask || !executionForm.title.trim() || executionAgents.length === 0}>{workflowActionLabel}</button>
            </div>
          </SidePanel>

          <SidePanel
            open={findingModalOpen}
            title={selectedFindingId ? 'Update Review Finding' : 'Create Review Finding'}
            onClose={() => {
              setFindingModalOpen(false)
              setSelectedFindingId('')
            }}
          >
            <div className="details-grid">
              <label>
                Task:
                <select value={findingForm.taskId} onChange={(event) => setFindingForm((current) => ({ ...current, taskId: event.target.value }))}>
                  <option value="">Select task</option>
                  {(graph?.tasks || []).map((task) => (
                    <option key={task.id} value={task.id}>{task.title}</option>
                  ))}
                </select>
              </label>
              <label>
                Author agent:
                <select value={findingForm.authorAgentId} onChange={(event) => setFindingForm((current) => ({ ...current, authorAgentId: event.target.value }))}>
                  <option value="">Select agent</option>
                  {preferredFindingAuthors.map((agent) => (
                    <option key={agent.id} value={agent.id}>{agent.displayName}</option>
                  ))}
                </select>
              </label>
              <div className="form-grid">
                <label>
                  Severity:
                  <select value={findingForm.severity} onChange={(event) => setFindingForm((current) => ({ ...current, severity: event.target.value }))}>
                    <option value="critical">critical</option>
                    <option value="high">high</option>
                    <option value="medium">medium</option>
                    <option value="low">low</option>
                  </select>
                </label>
                <label>
                  Category:
                  <select value={findingForm.category} onChange={(event) => setFindingForm((current) => ({ ...current, category: event.target.value }))}>
                    <option value="bug">bug</option>
                    <option value="risk">risk</option>
                    <option value="test_gap">test_gap</option>
                    <option value="design">design</option>
                    <option value="docs">docs</option>
                    <option value="security">security</option>
                  </select>
                </label>
              </div>
              <label>
                Status:
                <select value={findingForm.status} onChange={(event) => setFindingForm((current) => ({ ...current, status: event.target.value }))}>
                  <option value="open">open</option>
                  <option value="accepted">accepted</option>
                  <option value="rejected">rejected</option>
                  <option value="fixed">fixed</option>
                </select>
              </label>
              <label>
                Title:
                <input value={findingForm.title} onChange={(event) => setFindingForm((current) => ({ ...current, title: event.target.value }))} />
              </label>
              <label>
                Detail:
                <textarea value={findingForm.detail} onChange={(event) => setFindingForm((current) => ({ ...current, detail: event.target.value }))} />
              </label>
              <div className="form-grid">
                <label>
                  File path:
                  <input value={findingForm.filePath} onChange={(event) => setFindingForm((current) => ({ ...current, filePath: event.target.value }))} />
                </label>
                <label>
                  Line:
                  <input value={findingForm.line} onChange={(event) => setFindingForm((current) => ({ ...current, line: event.target.value }))} />
                </label>
              </div>
              <label>
                Proposed fix:
                <textarea value={findingForm.proposedFix} onChange={(event) => setFindingForm((current) => ({ ...current, proposedFix: event.target.value }))} />
              </label>
              <button disabled={!findingForm.taskId || !findingForm.authorAgentId || !findingForm.title.trim() || !findingForm.detail.trim()} onClick={() => void submitFinding()}>
                {selectedFindingId ? 'Update Finding' : 'Add Finding'}
              </button>
            </div>
          </SidePanel>
        </>
      )}

      {undoToast && (
        <div className="undo-toast">
          <span>Moved &ldquo;{undoToast.taskTitle}&rdquo; to {humanizeStatus(undoToast.newStatus as TaskStatus)}</span>
          <button className="secondary" onClick={() => void handleUndo()}>Undo</button>
          <button className="secondary" onClick={() => { if (undoTimerRef.current) clearTimeout(undoTimerRef.current); setUndoToast(null) }}>✕</button>
        </div>
      )}

      <LaunchWizard
        open={showLaunchWizard}
        onClose={() => setShowLaunchWizard(false)}
        onLaunched={(wsId) => { openWorkspace(wsId); setShowLaunchWizard(false) }}
      />
    </div>
  )
}
