import { useEffect, useRef, useState } from 'react'
import type { NamespaceAgentEntry, ReviewFinding, QaResult } from '../types'
import { csvToList, fetchJson } from '../utils'

type Props = { taskId: string; taskTitle: string; workspaceId: string; namespace: string; onSaved?: () => void }

// Mount with a task/workspace key: drafts and asynchronous responses stay with their named task.
export function TaskQualityActions({ taskId, taskTitle, workspaceId, namespace, onSaved }: Props) {
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [agents, setAgents] = useState<NamespaceAgentEntry[]>([])
  const [findings, setFindings] = useState<ReviewFinding[]>([])
  const [results, setResults] = useState<QaResult[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [qa, setQa] = useState({ agentId: '', outcome: 'pass', checks: '', failures: '', notes: '' })
  const [findingId, setFindingId] = useState('')
  const [finding, setFinding] = useState({ authorAgentId: '', title: '', detail: '', status: 'open', severity: 'medium', category: 'bug', filePath: '', line: '', proposedFix: '' })
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    Promise.all([
      fetchJson<{ agents?: NamespaceAgentEntry[] }>(`/api/workspaces/agents?namespace=${encodeURIComponent(namespace)}`),
      fetchJson<{ findings?: ReviewFinding[] }>(`/api/reviews/findings?workspaceId=${encodeURIComponent(workspaceId)}&taskId=${encodeURIComponent(taskId)}&scope=raw&namespace=${encodeURIComponent(namespace)}`),
      fetchJson<{ results?: QaResult[] }>(`/api/qa/results?workspaceId=${encodeURIComponent(workspaceId)}&taskId=${encodeURIComponent(taskId)}&limit=20&namespace=${encodeURIComponent(namespace)}`)
    ]).then(([a, f, q]) => {
      if (cancelled) return
      setAgents((a.agents || []).filter(agent => agent.workspaceId === workspaceId && !agent.paused && (agent.status === 'active' || agent.status === 'idle')))
      setResults((q.results || []).filter(item => item.taskId === taskId && item.workspaceId === workspaceId))
      setFindings((f.findings || []).filter(item => item.taskId === taskId && item.workspaceId === workspaceId))
    }).catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [namespace, workspaceId, taskId, revision])

  const save = async (path: string, body: Record<string, unknown>, message: string, reset: () => void) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await fetchJson(`${path}?namespace=${encodeURIComponent(namespace)}`, { method: 'POST', body })
      if (!mounted.current) return
      reset()
      setNotice(message)
      setRevision(value => value + 1)
      onSaved?.()
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    } finally { if (mounted.current) setBusy(false) }
  }
  const qaAgents = agents.filter(agent => agent.roles.includes('qa'))
  const reviewers = agents.filter(agent => agent.isLead || agent.roles.includes('reviewer'))
  const chooseFinding = (id: string) => {
    setFindingId(id)
    const selected = findings.find(item => item.id === id)
    setFinding(selected
      ? { authorAgentId: selected.authorAgentId, title: selected.title, detail: selected.detail, status: selected.status, severity: selected.severity, category: selected.category, filePath: selected.filePath || '', line: selected.line ? String(selected.line) : '', proposedFix: selected.proposedFix || '' }
      : { authorAgentId: '', title: '', detail: '', status: 'open', severity: 'medium', category: 'bug', filePath: '', line: '', proposedFix: '' })
    setError('')
    setNotice('')
  }

  return (
    <section className="task-inspector-section task-quality-actions" aria-label="Task quality actions" onKeyDown={event => {
      // The Board drawer's command-submit edits the task. Quality controls must never trigger it.
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) event.stopPropagation()
    }}>
      <h4>Quality actions</h4>
      <p>{taskTitle} <code>{taskId}</code></p>
      {loading && <p className="muted" role="status">Loading quality actions…</p>}
      {error && <p className="danger-text" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <details>
        <summary>Record QA Result</summary>
        <fieldset disabled={busy || loading}>
          <label>QA agent
            <select value={qa.agentId} onChange={event => setQa({ ...qa, agentId: event.target.value })}>
              <option value="">Select QA agent</option>
              {qaAgents.map(agent => <option key={agent.id} value={agent.id}>{agent.displayName}</option>)}
            </select>
          </label>
          {!loading && qaAgents.length === 0 && <p className="muted">No available QA agent in this workspace.</p>}
          <label>Outcome
            <select value={qa.outcome} onChange={event => setQa({ ...qa, outcome: event.target.value })}>
              <option value="pass">pass</option><option value="fail">fail</option>
            </select>
          </label>
          <label>Executed checks<input value={qa.checks} onChange={event => setQa({ ...qa, checks: event.target.value })} placeholder="unit tests, API smoke" /></label>
          <label>Failing checks<input value={qa.failures} onChange={event => setQa({ ...qa, failures: event.target.value })} /></label>
          <label>Notes<textarea value={qa.notes} onChange={event => setQa({ ...qa, notes: event.target.value })} /></label>
          <button type="button" disabled={busy || loading || !qaAgents.some(agent => agent.id === qa.agentId) || csvToList(qa.checks).length === 0}
            onClick={() => void save('/api/qa/results', {
              workspaceId, taskId, agentId: qa.agentId, outcome: qa.outcome,
              executedChecks: csvToList(qa.checks), failingChecks: qa.failures.trim() ? csvToList(qa.failures) : undefined,
              notes: qa.notes || undefined
            }, 'QA result saved.', () => setQa({ ...qa, checks: '', failures: '', notes: '' }))}>
            {busy ? 'Saving…' : 'Add QA Result'}
          </button>
        </fieldset>
      </details>
      {results[0] && <p className="muted" aria-label="Latest task QA result">Latest QA: {results[0].outcome} · {results[0].agentId} · {results[0].executedChecks.join(', ')}</p>}
      <details>
        <summary>Record or update finding</summary>
        <fieldset disabled={busy || loading}>
          <label>Finding
            <select value={findingId} onChange={event => chooseFinding(event.target.value)}>
              <option value="">New finding</option>
              {findings.map(item => <option key={item.id} value={item.id}>{item.title} ({item.status})</option>)}
            </select>
          </label>
          {!findingId && <>
            <label>Finding author<select value={finding.authorAgentId} onChange={event => setFinding({ ...finding, authorAgentId: event.target.value })}>
              <option value="">Select reviewer</option>
              {reviewers.map(agent => <option key={agent.id} value={agent.id}>{agent.displayName}</option>)}
            </select></label>
            <label>Severity<select value={finding.severity} onChange={event => setFinding({ ...finding, severity: event.target.value })}>
              {['low', 'medium', 'high', 'critical'].map(value => <option key={value}>{value}</option>)}
            </select></label>
            <label>Category<select value={finding.category} onChange={event => setFinding({ ...finding, category: event.target.value })}>
              {['bug', 'risk', 'test_gap', 'design', 'docs', 'security'].map(value => <option key={value}>{value}</option>)}
            </select></label>
          </>}
          <label>Finding title<input value={finding.title} onChange={event => setFinding({ ...finding, title: event.target.value })} /></label>
          <label>Finding detail<textarea value={finding.detail} onChange={event => setFinding({ ...finding, detail: event.target.value })} /></label>
          <label>File path<input value={finding.filePath} onChange={event => setFinding({ ...finding, filePath: event.target.value })} /></label>
          <label>Line<input type="number" min="1" value={finding.line} onChange={event => setFinding({ ...finding, line: event.target.value })} /></label>
          <label>Proposed fix<textarea value={finding.proposedFix} onChange={event => setFinding({ ...finding, proposedFix: event.target.value })} /></label>
          <label>Finding status<select value={finding.status} onChange={event => setFinding({ ...finding, status: event.target.value })}>
            {['open', 'accepted', 'fixed', 'rejected'].map(value => <option key={value}>{value}</option>)}
          </select></label>
          <button type="button" disabled={busy || loading || !finding.title.trim() || !finding.detail.trim() || (!findingId && !reviewers.some(agent => agent.id === finding.authorAgentId))}
            onClick={() => void save(findingId ? '/api/reviews/findings/update' : '/api/reviews/findings', findingId
              ? { id: findingId, title: finding.title, detail: finding.detail, status: finding.status, filePath: finding.filePath || undefined, line: finding.line ? Number(finding.line) : undefined, proposedFix: finding.proposedFix || undefined }
              : { workspaceId, taskId, ...finding, filePath: finding.filePath || undefined, line: finding.line ? Number(finding.line) : undefined, proposedFix: finding.proposedFix || undefined }, 'Finding saved.', () => chooseFinding(''))}>
            {busy ? 'Saving…' : findingId ? 'Update Finding' : 'Add Finding'}
          </button>
        </fieldset>
      </details>
    </section>
  )
}
