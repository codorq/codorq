import { useEffect, useMemo, useRef, useState } from 'react'
import type { RuntimeLogRecord, Paged } from './types'
import { fetchJson, formatRuntimeLogPreview, formatTs } from './utils'
import { StructuredDataSummary } from './components'

type LogsResponse = Paged<RuntimeLogRecord> & { truncated?: boolean }

type LoadingPhase = 'idle' | 'fast' | 'full'
type RuntimeLogDomain = 'terminal' | 'agents' | 'scheduler' | 'tasks' | 'approvals' | 'mcp-web' | 'system'

const FAST_LIMIT = 30
const FULL_PAGE_SIZE = 150
const POLL_MS = 5000
const DETAIL_STRING_LIMIT = 240
const SECRET_KEY_PARTS = [
  'apikey',
  'accesskey',
  'secretkey',
  'privatekey',
  'clientsecret',
  'authorization',
  'auth',
  'bearer',
  'cookie',
  'credential',
  'password',
  'secret',
  'session',
  'token'
]

const DOMAIN_OPTIONS: Array<{ value: RuntimeLogDomain | ''; label: string }> = [
  { value: '', label: 'All domains' },
  { value: 'terminal', label: 'Terminal / tmux' },
  { value: 'agents', label: 'Agents' },
  { value: 'scheduler', label: 'Scheduler / wake' },
  { value: 'tasks', label: 'Tasks / workflow' },
  { value: 'approvals', label: 'Approvals / attention' },
  { value: 'mcp-web', label: 'MCP / web / errors' },
  { value: 'system', label: 'System' }
]

export function extractKnownComponents(rows: RuntimeLogRecord[]): string[] {
  const seen = new Set<string>()
  for (const row of rows) {
    if (row.component) seen.add(row.component)
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b))
}

export function describeLogsState(input: {
  rows: RuntimeLogRecord[] | null
  phase: LoadingPhase
  error: string
  truncated: boolean
}): { kind: 'error' | 'loading' | 'empty' | 'ready'; label: string } {
  if (input.error) return { kind: 'error', label: input.error }
  if (input.rows === null && input.phase !== 'idle') return { kind: 'loading', label: 'Loading recent logs…' }
  if (input.rows && input.rows.length === 0 && input.phase === 'idle') {
    return { kind: 'empty', label: 'No runtime logs match the current filters.' }
  }
  if (input.phase === 'full') return { kind: 'ready', label: 'Loading more…' }
  if (input.truncated && input.phase === 'idle') return { kind: 'ready', label: 'Showing recent matches (truncated)' }
  return { kind: 'ready', label: 'Newest first' }
}

export function classifyRuntimeLog(entry: RuntimeLogRecord): RuntimeLogDomain {
  const component = entry.component.toLowerCase()
  const event = entry.event.toLowerCase()
  const text = `${component} ${event} ${entry.message || ''}`.toLowerCase()

  if (/(tmux|pane|terminal|binding|session-controller|kill-session|reap_orphan|controller)/.test(text)) return 'terminal'
  if (/(wake|dispatch|scheduler|auto-continue|assigned-not-claimed|prestale)/.test(text)) return 'scheduler'
  if (/(agent|register|reclaim|unregister|heartbeat|liveness|identity|warm-start)/.test(text)) return 'agents'
  if (/(task|workflow|review|qa|finding|transition)/.test(text)) return 'tasks'
  if (/(approval|operator|attention|notification|channel)/.test(text)) return 'approvals'
  if (component === 'mcp' || component === 'web' || /(request|http|tool-call|server|error|failed|exception)/.test(text)) return 'mcp-web'
  return 'system'
}

export function isHighSignalRuntimeLog(entry: RuntimeLogRecord): boolean {
  const event = entry.event.toLowerCase()
  if (entry.level === 'warn' || entry.level === 'error') return true
  return /(kill-session|reaper|expire|wake|dispatch|assigned-not-claimed|assignment|approval|required|failed|failure|task-auto-promoted|transition|notification)/.test(event)
}

export function extractRuntimeLogEntities(entry: RuntimeLogRecord): Array<{ key: string; value: string }> {
  const data = entry.data || {}
  const keys = ['workspaceId', 'taskId', 'agentId', 'actorAgentId', 'sessionId', 'tmuxPane', 'paneId', 'bindingId', 'runId']
  return keys
    .map((key) => {
      const value = data[key]
      if (typeof value !== 'string' && typeof value !== 'number') return null
      const text = String(value).trim()
      return text ? { key, value: text } : null
    })
    .filter((entry): entry is { key: string; value: string } => Boolean(entry))
}

export function sanitizeRuntimeLogData(data: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(data) as Record<string, unknown>
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, 20).map(sanitizeValue)
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string' && value.length > DETAIL_STRING_LIMIT) return `${value.slice(0, DETAIL_STRING_LIMIT)}…`
    return value
  }

  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretRuntimeLogKey(key)) {
      out[key] = '[redacted]'
      continue
    }
    out[key] = sanitizeValue(raw)
  }
  return out
}

function isSecretRuntimeLogKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SECRET_KEY_PARTS.some((part) => normalized.includes(part))
}

function domainLabel(domain: RuntimeLogDomain): string {
  return DOMAIN_OPTIONS.find((option) => option.value === domain)?.label || domain
}

export function LogsTab({ namespace }: { namespace: string }) {
  const [queryDraft, setQueryDraft] = useState('')
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState('info')
  const [component, setComponent] = useState('')
  const [domain, setDomain] = useState<RuntimeLogDomain | ''>('')
  const [highSignalOnly, setHighSignalOnly] = useState(false)
  const [rows, setRows] = useState<RuntimeLogRecord[] | null>(null)
  const [total, setTotal] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState('')
  const [phase, setPhase] = useState<LoadingPhase>('idle')
  const reqIdRef = useRef(0)

  const buildParams = (extra: Record<string, string>) => {
    const params = new URLSearchParams({
      namespace,
      page: '1',
      ...extra
    })
    if (query.trim()) params.set('q', query.trim())
    if (level) params.set('level', level)
    if (component.trim()) params.set('component', component.trim())
    return params
  }

  const loadLogs = async () => {
    const reqId = reqIdRef.current + 1
    reqIdRef.current = reqId
    setError('')
    setPhase('fast')
    try {
      const fastUrl = `/api/runtime/logs?${buildParams({ pageSize: String(FAST_LIMIT), limit: String(FAST_LIMIT) }).toString()}`
      const fast = await fetchJson<LogsResponse>(fastUrl)
      if (reqIdRef.current !== reqId) return
      setRows(fast.items)
      setTotal(fast.total)
      setTruncated(Boolean(fast.truncated))
      setUpdatedAt(new Date().toISOString())
      setPhase('full')

      const fullUrl = `/api/runtime/logs?${buildParams({ pageSize: String(FULL_PAGE_SIZE) }).toString()}`
      const full = await fetchJson<LogsResponse>(fullUrl)
      if (reqIdRef.current !== reqId) return
      setRows(full.items)
      setTotal(full.total)
      setTruncated(Boolean(full.truncated))
      setUpdatedAt(new Date().toISOString())
    } catch (err) {
      if (reqIdRef.current !== reqId) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (reqIdRef.current === reqId) setPhase('idle')
    }
  }

  useEffect(() => {
    setRows(null)
    void loadLogs()
    const timer = setInterval(() => {
      void loadLogs()
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [namespace, query, level, component])

  const visibleRows = useMemo(() => {
    return (rows || []).filter((entry) => {
      if (domain && classifyRuntimeLog(entry) !== domain) return false
      if (highSignalOnly && !isHighSignalRuntimeLog(entry)) return false
      return true
    })
  }, [rows, domain, highSignalOnly])
  const domainCounts = useMemo(() => {
    const counts = new Map<RuntimeLogDomain, number>()
    for (const entry of rows || []) {
      const current = classifyRuntimeLog(entry)
      counts.set(current, (counts.get(current) || 0) + 1)
    }
    return counts
  }, [rows])
  const highSignalCount = useMemo(() => (rows || []).filter(isHighSignalRuntimeLog).length, [rows])
  const knownComponents = useMemo(() => extractKnownComponents(rows || []), [rows])
  const state = describeLogsState({ rows, phase, error, truncated })
  const isLoading = phase !== 'idle'

  return (
    <div>
      <div className="toolbar">
        <input
          placeholder="Search runtime logs"
          value={queryDraft}
          onChange={(event) => setQueryDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') setQuery(queryDraft.trim())
          }}
        />
        <select value={level} onChange={(event) => setLevel(event.target.value)}>
          <option value="">All levels</option>
          <option value="debug">debug</option>
          <option value="info">info</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
        </select>
        <input
          placeholder="Component"
          list="log-component-options"
          value={component}
          onChange={(event) => setComponent(event.target.value)}
        />
        <datalist id="log-component-options">
          {knownComponents.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        <select value={domain} onChange={(event) => setDomain(event.target.value as RuntimeLogDomain | '')}>
          {DOMAIN_OPTIONS.map((option) => (
            <option key={option.value || 'all'} value={option.value}>{option.label}</option>
          ))}
        </select>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={highSignalOnly}
            onChange={(event) => setHighSignalOnly(event.target.checked)}
          />
          Signal only
        </label>
        <button className={isLoading ? 'is-busy' : ''} onClick={() => setQuery(queryDraft.trim())} disabled={isLoading}>
          {isLoading ? 'Loading…' : 'Search'}
        </button>
        <button className="secondary" onClick={() => { setQueryDraft(''); setQuery(''); setLevel(''); setComponent(''); setDomain(''); setHighSignalOnly(false) }}>Clear</button>
        <button className={`secondary ${isLoading ? 'is-busy' : ''}`.trim()} onClick={() => void loadLogs()} disabled={isLoading}>
          {isLoading ? 'Refreshing…' : 'Refresh'}
        </button>
        <span className="muted">Newest first • updated {formatTs(updatedAt)}</span>
      </div>
      {state.kind === 'error' && <p className="danger-text">{state.label}</p>}
      <section>
        <div className="section-head-inline">
          <div>
            <h3>Runtime Logs</h3>
            <p className="muted">Structured runtime logs from the local Codorq process, with newest entries shown first.</p>
          </div>
          <div className="workspace-board-summary muted">
            <span>{visibleRows.length} shown / {total} matches{truncated ? '+' : ''}</span>
            <span>{highSignalCount} signal</span>
            <span>{namespace}</span>
            {state.kind === 'ready' && state.label !== 'Newest first' && (
              <span className="logs-state-pill">{state.label}</span>
            )}
          </div>
        </div>
        <div className="runtime-log-domain-strip" aria-label="Runtime log domain counts">
          {DOMAIN_OPTIONS.filter((option) => option.value).map((option) => (
            <button
              className={`runtime-log-domain-chip ${domain === option.value ? 'active' : ''}`.trim()}
              key={option.value}
              onClick={() => setDomain(domain === option.value ? '' : option.value)}
              type="button"
            >
              <span>{option.label}</span>
              <strong>{domainCounts.get(option.value as RuntimeLogDomain) || 0}</strong>
            </button>
          ))}
        </div>
        <div className="events-scroll logs-scroll dense-events-scroll" aria-busy={isLoading}>
          {rows === null && state.kind === 'loading' && (
            <LogsSkeleton />
          )}
          {visibleRows.map((entry, index) => {
            const logDomain = classifyRuntimeLog(entry)
            const highSignal = isHighSignalRuntimeLog(entry)
            const entities = extractRuntimeLogEntities(entry)
            const safeData = entry.data ? sanitizeRuntimeLogData(entry.data) : null
            return (
            <div className={`dense-event-row runtime-log-card runtime-log-${entry.level} runtime-log-domain-${logDomain} ${highSignal ? 'runtime-log-signal' : ''}`.trim()} key={`${entry.timestamp}-${entry.component}-${entry.event}-${index}`}>
              <div className="dense-row-main">
                <span className="dense-row-time">{formatTs(entry.timestamp)}</span>
                <span className={`status-badge status-${entry.level === 'error' ? 'blocked' : entry.level === 'warn' ? 'changes_required' : entry.level === 'info' ? 'ready' : 'draft'}`}>
                  {entry.level}
                </span>
                <span className="runtime-domain-badge">{domainLabel(logDomain)}</span>
                {highSignal && <span className="runtime-signal-badge">signal</span>}
                <span className="dense-row-component muted">{entry.component}</span>
                <span className="dense-row-text">{formatRuntimeLogPreview(entry)}</span>
              </div>
              {entities.length > 0 && (
                <div className="runtime-log-entities" aria-label="Primary log entities">
                  {entities.map((entity) => (
                    <span key={`${entity.key}:${entity.value}`} title={entity.value}>
                      {entity.key}: {entity.value}
                    </span>
                  ))}
                </div>
              )}
              {safeData && (
                <details className="runtime-log-details">
                  <summary className="muted">Details</summary>
                  <StructuredDataSummary data={safeData} />
                  <pre className="raw-json-pre">{JSON.stringify(safeData, null, 2)}</pre>
                </details>
              )}
            </div>
            )
          })}
          {state.kind === 'empty' && <p className="muted">{state.label}</p>}
          {state.kind !== 'empty' && rows && visibleRows.length === 0 && (
            <p className="muted">No runtime logs match the current domain filters.</p>
          )}
        </div>
      </section>
    </div>
  )
}

function LogsSkeleton() {
  return (
    <div className="logs-skeleton" aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <div className="logs-skeleton-row" key={i}>
          <span className="skeleton-pill" />
          <span className="skeleton-bar skeleton-bar-short" />
          <span className="skeleton-bar skeleton-bar-long" />
        </div>
      ))}
    </div>
  )
}
