import { useEffect, useState } from 'react'
import type { ExecutionPreflightResult } from './types'
import { fetchJson, formatTs } from './utils'

type PreflightResponse = {
  results: ExecutionPreflightResult[]
  refreshing: boolean
  stale: boolean
  lastError?: string
}

export function ExecutionEnvironmentTab({ namespace }: { namespace: string }) {
  const [results, setResults] = useState<ExecutionPreflightResult[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')

  const refresh = async () => {
    setRefreshing(true)
    setError('')
    try {
      const data = await fetchJson<PreflightResponse>(`/api/executions/preflight?namespace=${encodeURIComponent(namespace)}`)
      const nextResults = data.results || []
      setResults(nextResults)
      setReady(!data.refreshing && !data.lastError && nextResults.length > 0 && nextResults.every((result) => result.overall === 'pass'))
      setStatus(data.refreshing
        ? 'Execution environment refresh is running in the background.'
        : data.lastError
          ? `Showing the last known execution environment: ${data.lastError}`
          : 'Execution environment refreshed.')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setStatus('')
    } finally {
      setRefreshing(false)
    }
  }

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 5000)
    return () => clearInterval(timer)
  }, [namespace])

  return (
    <div>
      <div className="toolbar">
        <button
          className={refreshing ? 'is-busy' : ''}
          disabled={refreshing}
          onClick={() => void refresh()}
        >
          {refreshing ? 'Running…' : 'Refresh environment'}
        </button>
        {status && <span className="muted" role="status">{status}</span>}
        {error && <span className="danger-text" role="alert">{error}</span>}
        {ready && !error && (
          <span className="muted">Next: <a href="/docs/user/QUICK_START.md">Quick Start (Markdown)</a> · <a href="/docs/user/QUICK_START.html">offline interactive guide</a></span>
        )}
      </div>

      <section>
        <div className="section-head-inline">
          <div>
            <h2>Execution Environment</h2>
            <p className="muted">Preflight checks for binary availability, config, auth, and Codorq MCP visibility.</p>
          </div>
        </div>
        <div className="agent-grid agent-grid-tight">
          {results.map((entry) => (
            <article
              className={`event agent-card ${
                entry.overall === 'fail'
                  ? 'finding-critical'
                  : entry.overall === 'warn'
                    ? 'finding-medium'
                    : 'agent-card-lead'
              }`}
              key={entry.family}
            >
              <div className="event-head">
                <strong>{entry.family}</strong>
                <span className={`status-badge status-${entry.overall === 'fail' ? 'blocked' : entry.overall === 'warn' ? 'ready_for_review' : 'done'}`}>{entry.overall}</span>
              </div>
              <p>{entry.binaryPath || 'binary not found'}</p>
              <p className="muted">checked {formatTs(entry.checkedAt)}</p>
              <div className="stack-list">
                {entry.checks.map((check) => (
                  <article className="event" key={`${entry.family}-${check.key}`}>
                    <div className="event-head">
                      <strong>{check.label}</strong>
                      <span className={`status-badge status-${check.status === 'fail' ? 'blocked' : check.status === 'warn' ? 'ready_for_review' : 'done'}`}>{check.status}</span>
                    </div>
                    <p className="muted">{check.detail}</p>
                  </article>
                ))}
              </div>
            </article>
          ))}
          {results.length === 0 && !error && (
            <p className="muted">No preflight results yet. Refresh environment to check codex, claude, and antigravity binaries.</p>
          )}
        </div>
      </section>
    </div>
  )
}
