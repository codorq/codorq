import { useState, useEffect, useMemo } from 'react'
import type {
  ExecutionPlan,
  ExecutionPlanDetail,
  ExecutionPreflightResult,
  ExecutionRun,
  ExecutionLog,
  WorkspaceRecord
} from './types'
import { TASK_KIND_OPTIONS } from './types'
import { fetchJson, formatTs, humanizeStatus } from './utils'

export function ExecutionsTab({ namespace, humanName }: { namespace: string; humanName: string }) {
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([])
  const [plans, setPlans] = useState<ExecutionPlan[]>([])
  const [selectedPlanId, setSelectedPlanId] = useState('')
  const [detail, setDetail] = useState<ExecutionPlanDetail | null>(null)
  const [runs, setRuns] = useState<ExecutionRun[]>([])
  const [selectedRunId, setSelectedRunId] = useState('')
  const [logs, setLogs] = useState<ExecutionLog[]>([])
  const [preflight, setPreflight] = useState<ExecutionPreflightResult[]>([])
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [refreshingPlans, setRefreshingPlans] = useState(false)
  const [planForm, setPlanForm] = useState({
    workspaceId: '',
    title: '',
    taskKind: 'development',
    spec: '',
    cadenceProfile: 'standard',
    worktreeStrategy: 'per-agent'
  })
  const [agentForm, setAgentForm] = useState({
    family: 'codex',
    role: 'lead',
    label: '',
    intervalSec: '120',
    model: '',
    profile: ''
  })

  const preflightByFamily = useMemo(
    () => new Map(preflight.map((entry) => [entry.family, entry])),
    [preflight]
  )

  const hasBlockingPreflight = useMemo(() => {
    if (!detail) return false
    return detail.agents.some((agent) => preflightByFamily.get(agent.family)?.overall === 'fail')
  }, [detail, preflightByFamily])

  const agentLabelById = useMemo(() => {
    const map = new Map<string, string>()
    if (!detail) return map
    for (const agent of detail.agents) {
      const label = agent.label?.trim() || `${agent.family}:${agent.role}`
      map.set(agent.id, label)
    }
    return map
  }, [detail])

  const isRunFailed = (run: ExecutionRun) =>
    run.status === 'failed' || (run.exitCode !== undefined && run.exitCode !== null && run.exitCode !== 0)
  const isRunSucceeded = (run: ExecutionRun) =>
    !isRunFailed(run) && (run.status === 'succeeded' || run.exitCode === 0)
  const isRunActive = (run: ExecutionRun) =>
    !run.endedAt && (run.status === 'running' || run.status === 'pending' || run.status === 'starting')

  const planSummary = useMemo(() => {
    if (!detail) return null
    const totalRuns = runs.length
    const failedRuns = runs.filter(isRunFailed).length
    const succeededRuns = runs.filter(isRunSucceeded).length
    const activeRuns = runs.filter(isRunActive).length
    const lastRun = runs[0] || null
    const lastFailure = runs.find(isRunFailed) || null
    const totalAgents = detail.agents.length
    const activeAgents = detail.agents.filter((agent) => agent.status === 'active' || agent.status === 'running').length
    let overall: 'idle' | 'running' | 'failing' | 'succeeded' | 'empty' = 'empty'
    if (totalAgents === 0) overall = 'empty'
    else if (activeRuns > 0) overall = 'running'
    else if (totalRuns === 0) overall = 'idle'
    else if (lastRun && isRunFailed(lastRun)) overall = 'failing'
    else if (lastRun && isRunSucceeded(lastRun)) overall = 'succeeded'
    else overall = 'idle'
    return {
      totalRuns,
      failedRuns,
      succeededRuns,
      activeRuns,
      lastRun,
      lastFailure,
      totalAgents,
      activeAgents,
      overall
    }
  }, [detail, runs])

  const refreshPlans = async (planId?: string) => {
    setRefreshingPlans(true)
    try {
      const plansData = await fetchJson<{ plans: ExecutionPlan[] }>(`/api/executions/plans?namespace=${encodeURIComponent(namespace)}`)
      setPlans(plansData.plans || [])
      const nextPlanId = planId || selectedPlanId || plansData.plans?.[0]?.id || ''
      if (nextPlanId) {
        const detailData = await fetchJson<{ detail: ExecutionPlanDetail; runs: ExecutionRun[] }>(`/api/executions/plan?namespace=${encodeURIComponent(namespace)}&planId=${encodeURIComponent(nextPlanId)}`)
        setSelectedPlanId(nextPlanId)
        setDetail(detailData.detail)
        setRuns(detailData.runs || [])
        const runId = selectedRunId && detailData.runs.some((run) => run.id === selectedRunId)
          ? selectedRunId
          : detailData.runs?.[0]?.id || ''
        setSelectedRunId(runId)
        if (runId) {
          const logsData = await fetchJson<{ logs: ExecutionLog[] }>(`/api/executions/logs?namespace=${encodeURIComponent(namespace)}&runId=${encodeURIComponent(runId)}`)
          setLogs(logsData.logs || [])
        } else {
          setLogs([])
        }
      } else {
        setDetail(null)
        setRuns([])
        setSelectedPlanId('')
        setSelectedRunId('')
        setLogs([])
      }
    } finally {
      setRefreshingPlans(false)
    }
  }

  const refreshPreflight = async () => {
    const data = await fetchJson<{ results: ExecutionPreflightResult[] }>(`/api/executions/preflight?namespace=${encodeURIComponent(namespace)}`)
    setPreflight(data.results || [])
  }

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const [workspaceData] = await Promise.all([
          fetchJson<{ workspaces: WorkspaceRecord[] }>(`/api/workspaces?namespace=${encodeURIComponent(namespace)}`)
        ])
        if (cancelled) return
        setWorkspaces(workspaceData.workspaces || [])
        setPlanForm((current) => ({
          ...current,
          workspaceId: current.workspaceId || workspaceData.workspaces?.[0]?.id || ''
        }))
        await refreshPreflight()
        await refreshPlans()
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    }
    void load()
    const timer = setInterval(() => {
      void refreshPlans()
      void refreshPreflight()
    }, 5000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [namespace])

  useEffect(() => {
    if (!selectedRunId) return
    void fetchJson<{ logs: ExecutionLog[] }>(`/api/executions/logs?namespace=${encodeURIComponent(namespace)}&runId=${encodeURIComponent(selectedRunId)}`)
      .then((data) => setLogs(data.logs || []))
      .catch(() => {})
  }, [namespace, selectedRunId])

  const createPlan = async () => {
    setStatus('Creating execution plan...')
    setError('')
    try {
      const data = await fetchJson<{ plan: ExecutionPlan }>('/api/executions/plans', {
        method: 'POST',
        body: {
          ...planForm,
          createdBy: humanName
        }
      })
      await refreshPlans(data.plan.id)
      setStatus('Execution plan created.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setStatus('')
    }
  }

  const addAgent = async () => {
    if (!selectedPlanId) return
    const familyStatus = preflightByFamily.get(agentForm.family as ExecutionPreflightResult['family'])
    if (familyStatus?.overall === 'fail') {
      setError(`Cannot add ${agentForm.family} slot: preflight is failing.`)
      setStatus('')
      return
    }
    setStatus('Adding execution agent...')
    setError('')
    try {
      await fetchJson('/api/executions/agents', {
        method: 'POST',
        body: {
          planId: selectedPlanId,
          family: agentForm.family,
          role: agentForm.role,
          label: agentForm.label || `${agentForm.family}-${agentForm.role}`,
          intervalSec: Number(agentForm.intervalSec),
          model: agentForm.model || undefined,
          profile: agentForm.profile || undefined
        }
      })
      await refreshPlans(selectedPlanId)
      setStatus('Execution agent added.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setStatus('')
    }
  }

  const controlPlan = async (action: 'start' | 'pause' | 'resume' | 'stop') => {
    if (!selectedPlanId) return
    if (action === 'start' && hasBlockingPreflight) {
      setError('Cannot start plan while one or more configured agent families have failing preflight checks.')
      setStatus('')
      return
    }
    setStatus(`${humanizeStatus(action)} plan...`)
    setError('')
    try {
      await fetchJson(`/api/executions/${action}`, {
        method: 'POST',
        body: { planId: selectedPlanId }
      })
      await refreshPlans(selectedPlanId)
      setStatus(`Plan ${action}ed.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setStatus('')
    }
  }

  const runNow = async (executionAgentId: string) => {
    setStatus('Triggering agent run...')
    setError('')
    try {
      await fetchJson('/api/executions/run-now', {
        method: 'POST',
        body: { executionAgentId }
      })
      await refreshPlans(selectedPlanId)
      setStatus('Agent run scheduled.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setStatus('')
    }
  }

  return (
    <div>
      <div className="toolbar">
        <button
          className={refreshingPlans ? 'is-busy' : ''}
          disabled={refreshingPlans}
          onClick={() => void refreshPlans(selectedPlanId)}
        >
          {refreshingPlans ? 'Refreshing…' : 'Refresh'}
        </button>
        {status && <span className="muted">{status}</span>}
        {error && <span className="danger-text">{error}</span>}
      </div>

      <div className="split">
        <section>
          <h3>Create Execution Plan</h3>
          <label>
            Workspace:
            <select value={planForm.workspaceId} onChange={(event) => setPlanForm((current) => ({ ...current, workspaceId: event.target.value }))}>
              <option value="">Select workspace</option>
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>{workspace.title}</option>
              ))}
            </select>
          </label>
          <label>
            Title:
            <input value={planForm.title} onChange={(event) => setPlanForm((current) => ({ ...current, title: event.target.value }))} />
          </label>
          <div className="form-grid">
            <label>
              Task kind:
              <select value={planForm.taskKind} onChange={(event) => setPlanForm((current) => ({ ...current, taskKind: event.target.value }))}>
                {TASK_KIND_OPTIONS.map((kind) => (
                  <option key={kind} value={kind}>{kind}</option>
                ))}
              </select>
            </label>
            <label>
              Worktree:
              <select value={planForm.worktreeStrategy} onChange={(event) => setPlanForm((current) => ({ ...current, worktreeStrategy: event.target.value }))}>
                <option value="per-agent">per-agent</option>
                <option value="shared-readonly">shared-readonly</option>
                <option value="shared-writable">shared-writable</option>
              </select>
            </label>
          </div>
          <label>
            Execution spec:
            <textarea value={planForm.spec} onChange={(event) => setPlanForm((current) => ({ ...current, spec: event.target.value }))} />
          </label>
          <button disabled={!planForm.workspaceId || !planForm.title.trim()} onClick={() => void createPlan()}>Create Plan</button>
        </section>

        <section>
          <h3>Plans</h3>
          <div className="events-scroll compact-scroll">
            {plans.map((plan) => (
              <article className={`event ${selectedPlanId === plan.id ? 'task-card-selected' : ''}`} key={plan.id} onClick={() => void refreshPlans(plan.id)}>
                <div className="event-head">
                  <strong>{plan.title}</strong>
                  <span className={`status-badge status-${plan.status}`}>{plan.status}</span>
                </div>
                <p>{plan.taskKind} • workspace {plan.workspaceId}</p>
                <p className="muted">{formatTs(plan.updatedAt)}</p>
              </article>
            ))}
            {plans.length === 0 && (
              <p className="muted">No execution plans in this namespace yet. Create one on the left.</p>
            )}
          </div>
        </section>
      </div>

      {detail && (
        <>
          <section
            className={`event ${
              planSummary?.overall === 'failing'
                ? 'finding-critical'
                : planSummary?.overall === 'running'
                  ? 'agent-card-lead'
                  : ''
            }`}
          >
            <div className="section-head-inline">
              <div>
                <h3>{detail.plan.title}</h3>
                <p className="muted">{detail.plan.taskKind} • workspace {detail.workspace?.title || detail.plan.workspaceId}</p>
              </div>
              <div className="button-row compact-actions">
                <span className={`status-badge status-${detail.plan.status}`}>{detail.plan.status}</span>
                <button onClick={() => void controlPlan('start')}>Start</button>
                <button className="secondary" onClick={() => void controlPlan('pause')}>Pause</button>
                <button className="secondary" onClick={() => void controlPlan('resume')}>Resume</button>
                <button className="secondary" onClick={() => void controlPlan('stop')}>Stop</button>
              </div>
            </div>
            {planSummary && (
              <div className="plan-summary-grid">
                <div className="plan-summary-cell">
                  <span className="muted">Outcome</span>
                  <strong>
                    {planSummary.overall === 'empty' && 'No agents configured'}
                    {planSummary.overall === 'idle' && 'Idle — no runs yet'}
                    {planSummary.overall === 'running' && `Running (${planSummary.activeRuns} active)`}
                    {planSummary.overall === 'failing' && 'Last run failed'}
                    {planSummary.overall === 'succeeded' && 'Last run succeeded'}
                  </strong>
                </div>
                <div className="plan-summary-cell">
                  <span className="muted">Agents</span>
                  <strong>{planSummary.activeAgents} / {planSummary.totalAgents} active</strong>
                </div>
                <div className="plan-summary-cell">
                  <span className="muted">Runs</span>
                  <strong>
                    {planSummary.totalRuns} total
                    {planSummary.totalRuns > 0 && ` • ${planSummary.succeededRuns} ok • ${planSummary.failedRuns} failed`}
                  </strong>
                </div>
                <div className="plan-summary-cell">
                  <span className="muted">Last run</span>
                  <strong>
                    {planSummary.lastRun
                      ? `${agentLabelById.get(planSummary.lastRun.executionAgentId) || planSummary.lastRun.executionAgentId.slice(0, 8)} • ${formatTs(planSummary.lastRun.endedAt || planSummary.lastRun.startedAt)}`
                      : 'never'}
                  </strong>
                </div>
              </div>
            )}
            {planSummary?.lastFailure && (
              <p className="danger-text">
                Last failure: {agentLabelById.get(planSummary.lastFailure.executionAgentId) || 'agent'}
                {' '}exit {planSummary.lastFailure.exitCode ?? 'n/a'}
                {planSummary.lastFailure.reason ? ` • ${planSummary.lastFailure.reason}` : ''}
                {planSummary.lastFailure.summary ? ` • ${planSummary.lastFailure.summary}` : ''}
              </p>
            )}
            {hasBlockingPreflight && (
              <p className="danger-text">One or more agent families have failing preflight checks — Start is blocked until they pass.</p>
            )}
            {detail.plan.spec ? <pre>{detail.plan.spec}</pre> : <p className="muted">No execution spec.</p>}
          </section>

          <div className="split">
            <section>
              <h3>Add Agent Slot</h3>
              <div className="form-grid">
                <label>
                  Family:
                  <select value={agentForm.family} onChange={(e) => setAgentForm(p => ({ ...p, family: e.target.value }))}>
                    <option value="codex">codex</option>
                    <option value="claude">claude</option>
                    <option value="antigravity">antigravity</option>
                  </select>
                </label>
                <label>
                  Role:
                  <select value={agentForm.role} onChange={(event) => setAgentForm((current) => ({ ...current, role: event.target.value }))}>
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
              <label>
                Label:
                <input value={agentForm.label} onChange={(event) => setAgentForm((current) => ({ ...current, label: event.target.value }))} />
              </label>
              <div className="form-grid">
                <label>
                  Interval (sec):
                  <input value={agentForm.intervalSec} onChange={(event) => setAgentForm((current) => ({ ...current, intervalSec: event.target.value }))} />
                </label>
                <label>
                  Model:
                  <input value={agentForm.model} onChange={(event) => setAgentForm((current) => ({ ...current, model: event.target.value }))} />
                </label>
              </div>
              <label>
                Profile:
                <input value={agentForm.profile} onChange={(event) => setAgentForm((current) => ({ ...current, profile: event.target.value }))} />
              </label>
              <button onClick={() => void addAgent()} disabled={!selectedPlanId}>Add Agent</button>
            </section>

            <section>
              <h3>Agent Slots</h3>
              <div className="events-scroll compact-scroll">
                {detail.agents.map((agent) => (
                  <article className="event" key={agent.id}>
                    <div className="event-head">
                      <strong>{agent.label}</strong>
                      <span className={`status-badge status-${agent.status}`}>{agent.status}</span>
                    </div>
                    <p>{agent.family} • {agent.role} • every {agent.intervalSec}s</p>
                    <p className="muted">
                      preflight {preflightByFamily.get(agent.family)?.overall || 'unknown'}
                    </p>
                    <p className="muted">next {agent.nextRunAt ? formatTs(agent.nextRunAt) : 'n/a'}</p>
                    {agent.lastSummary ? <p className="muted">{agent.lastSummary}</p> : null}
                    <div className="button-row compact-actions">
                      <button className="secondary" onClick={() => void runNow(agent.id)}>Run Now</button>
                    </div>
                  </article>
                ))}
                {detail.agents.length === 0 && (
                  <p className="muted">No agent slots yet. Add at least one slot to enable runs for this plan.</p>
                )}
              </div>
            </section>
          </div>

          <div className="split">
            <section>
              <h3>Runs</h3>
              <div className="events-scroll compact-scroll dense-events-scroll">
                {runs.map((run) => {
                  const failed = isRunFailed(run)
                  const active = isRunActive(run)
                  const rowClass = [
                    'dense-event-row',
                    failed ? 'finding-critical' : '',
                    active ? 'agent-card-lead' : '',
                    selectedRunId === run.id ? 'task-card-selected' : ''
                  ].filter(Boolean).join(' ')
                  return (
                    <div
                      className={rowClass}
                      key={run.id}
                      onClick={() => setSelectedRunId(run.id)}
                    >
                      <div className="dense-row-main">
                        <span className="dense-row-time">{formatTs(run.startedAt)}</span>
                        <span className="dense-row-source" title={run.executionAgentId}>{agentLabelById.get(run.executionAgentId) || run.executionAgentId.slice(0, 8)}</span>
                        <span className="dense-row-text">
                          <span className={`status-badge status-${run.status}`}>{run.status}</span>
                          {' '}pid {run.pid || 'n/a'} • exit {run.exitCode ?? 'n/a'}
                          {run.endedAt ? ` • ended ${formatTs(run.endedAt)}` : ''}
                          {run.reason ? ` • ${run.reason}` : ''}
                          {run.summary ? ` • ${run.summary}` : ''}
                        </span>
                      </div>
                    </div>
                  )
                })}
                {runs.length === 0 && detail.agents.length === 0 && (
                  <p className="muted">No runs — add an agent slot first.</p>
                )}
                {runs.length === 0 && detail.agents.length > 0 && (
                  <p className="muted">{detail.agents.length} agent slot{detail.agents.length === 1 ? '' : 's'} configured but no runs yet. Use Start or Run Now.</p>
                )}
              </div>
            </section>

            <section>
              <h3>Run Logs</h3>
              <div className="events-scroll compact-scroll dense-events-scroll">
                {logs.map((entry) => {
                  const newlineIdx = entry.message.indexOf('\n')
                  const previewLine = newlineIdx >= 0 ? entry.message.slice(0, newlineIdx) : entry.message
                  const isMultiLine = newlineIdx >= 0
                  return (
                    <div className={`dense-event-row ${entry.stream === 'stderr' ? 'finding-high' : entry.stream === 'event' ? 'event-channel' : 'event-memory'}`} key={entry.id}>
                      <div className="dense-row-main">
                        <span className="dense-row-time">{formatTs(entry.timestamp)}</span>
                        <span className="dense-row-source">{entry.stream}</span>
                        <span className="dense-row-text">{previewLine}</span>
                      </div>
                      {isMultiLine && (
                        <div className="dense-row-details">
                          <details className="raw-json-details">
                            <summary>[+] Full output</summary>
                            <pre className="dense-row-pre dense-row-pre-wrap">{entry.message}</pre>
                          </details>
                        </div>
                      )}
                    </div>
                  )
                })}
                {logs.length === 0 && !selectedRunId && (
                  <p className="muted">Select a run on the left to view its stdout, stderr, and event streams.</p>
                )}
                {logs.length === 0 && selectedRunId && (
                  <p className="muted">Selected run produced no logs yet.</p>
                )}
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  )
}
