import { useState, useEffect, useRef } from 'react'
import type { MemoryEvent, MemoryOptionsResponse, SearchResult, Paged, MemoryStats, LessonRecord, WorkspaceRecord, MemoryTreeWorkspace, MemoryRecordDetail as MemoryRecordDetailType } from './types'
import { fetchJson, formatMemoryEventPreview, formatTs } from './utils'
import { StructuredDataSummary, RawJsonDetails } from './components'
import { MemoryHierarchy, type MemorySelection } from './memory/MemoryHierarchy'
import { MemoryRecordDetail } from './memory/MemoryRecordDetail'
import { asArray } from './shared/runtimeValues'
import { activeLessonCountLabel, loadMemoryOverview } from './memory/overviewState'
import { loadMemoryOptions } from './memory/optionsState'
import { memoryDateLabel, memoryLabel, memoryTopicLabel } from './memory/memoryLabels.js'
import { readWorkspaceIdFromLocation, subscribeToWorkspaceScope, writeWorkspaceIdToUrl } from './shared/workspaceScope'

export function MemoryTab({ namespace }: { namespace: string }) {
  const [activeSubTab, setActiveSubTab] = useState<'overview' | 'hierarchy' | 'search' | 'logs'>('overview')
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('')
  const [agent, setAgent] = useState('')
  const [memoryType, setMemoryType] = useState('')
  const [topic, setTopic] = useState('')
  const [days, setDays] = useState('')
  const [options, setOptions] = useState<MemoryOptionsResponse | null>(null)
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsError, setOptionsError] = useState('')
  const optionsRequestVersion = useRef(0)
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([])
  const [workspaceId, setWorkspaceId] = useState(() => readWorkspaceIdFromLocation())
  const scopeKey = JSON.stringify([namespace, workspaceId])
  const searchRequest = useRef(0)
  const [search, setSearch] = useState<{ key: string; pending: boolean; results: SearchResult[]; error?: string; info?: string } | null>(null)
  const visibleSearch = search?.key === scopeKey ? search : null
  const [logRows, setLogRows] = useState<Paged<MemoryEvent> | null>(null)
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null)
  const [logPreset, setLogPreset] = useState<'24h' | '7d' | '30d'>('24h')
  const [memoryLogsLoading, setMemoryLogsLoading] = useState(false)
  const [memoryLogsError, setMemoryLogsError] = useState('')
  
  const [stats, setStats] = useState<MemoryStats | null>(null)
  const [recentLessons, setRecentLessons] = useState<LessonRecord[]>([])
  const [loadingStats, setLoadingStats] = useState(true)
  const [statsError, setStatsError] = useState('')
  const [lessonsError, setLessonsError] = useState('')

  // Hierarchy browser states
  const [hierarchyNamespace, setHierarchyNamespace] = useState('')
  const treeKey = JSON.stringify([scopeKey, hierarchyNamespace])
  const [tree, setTree] = useState<{ key: string; workspaces: MemoryTreeWorkspace[]; error?: string } | null>(null)
  const treeRequest = useRef(0)
  const visibleTree = tree?.key === treeKey ? tree : null
  const [selection, setSelection] = useState<{ key: string; value: MemorySelection } | null>(null)
  const hierarchySelection = selection?.key === treeKey ? selection.value : null
  const recordKey = JSON.stringify([treeKey, hierarchySelection?.workspaceId, hierarchySelection?.namespace, hierarchySelection?.category, hierarchySelection?.recordId])
  const [record, setRecord] = useState<{ key: string; item: MemoryRecordDetailType | null } | null>(null)
  const selectedRecord = record?.key === recordKey ? record : null
  const workspaceTitle = workspaces.find(workspace => workspace.id === workspaceId)?.title

  useEffect(() => subscribeToWorkspaceScope(setWorkspaceId), [])

  const topTopics = asArray<{ topic: string; count: number }>(stats?.topTopics)
  const statsByScope = stats?.docs?.byScope && typeof stats.docs.byScope === 'object'
    ? stats.docs.byScope
    : {}

  const loadStats = async () => {
    setLoadingStats(true)
    const overview = await loadMemoryOverview({
      fetchStats: () => fetchJson<{ stats: MemoryStats }>(`/api/memory/stats?namespace=${encodeURIComponent(namespace)}`),
      fetchLessons: () => fetchJson<{ lessons: LessonRecord[] }>(`/api/memory/recent-lessons?namespace=${encodeURIComponent(namespace)}&limit=10`)
    })
    setStats(overview.stats)
    setStatsError(overview.statsError)
    setRecentLessons(overview.lessons)
    setLessonsError(overview.lessonsError)
    setLoadingStats(false)
  }

  const loadLogs = () => {
    setMemoryLogsLoading(true)
    const now = Date.now()
    const from = logPreset === '24h'
      ? now - 24 * 60 * 60 * 1000
      : logPreset === '7d'
        ? now - 7 * 24 * 60 * 60 * 1000
        : now - 30 * 24 * 60 * 60 * 1000

    const queryParams = new URLSearchParams({
      namespace,
      from: String(from),
      to: String(now),
      page: '1',
      pageSize: '100'
    })

    fetchJson<Paged<MemoryEvent> & { summary: Record<string, unknown> }>(`/api/memory/logs?${queryParams.toString()}`)
      .then((data) => {
        setSummary(data.summary)
        setLogRows(data)
        setMemoryLogsError('')
      })
      .catch((error) => setMemoryLogsError(error instanceof Error ? error.message : String(error)))
      .finally(() => setMemoryLogsLoading(false))
  }

  const loadTree = async () => {
    const request = ++treeRequest.current
    setTree(null)
    try {
      const params = new URLSearchParams({ namespace })
      if (workspaceId) params.set('workspaceId', workspaceId)
      if (hierarchyNamespace) params.set('memoryNamespace', hierarchyNamespace)
      const data = await fetchJson<{ workspaces: MemoryTreeWorkspace[] }>(`/api/memory/tree?${params.toString()}`)
      if (request === treeRequest.current) setTree({ key: treeKey, workspaces: data.workspaces || [] })
    } catch (error) {
      if (request === treeRequest.current) setTree({
        key: treeKey, workspaces: [], error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  const loadRecordDetail = async (sel: MemorySelection, signal: AbortSignal) => {
    if (!sel.recordId || !sel.category || !sel.namespace) return
    try {
      const params = new URLSearchParams({
        namespace,
        workspaceId: sel.workspaceId,
        memoryNamespace: sel.namespace,
        category: sel.category,
        limit: '100'
      })
      const data = await fetchJson<{ items: MemoryRecordDetailType[] }>(`/api/memory/records?${params.toString()}`, { signal })
      const found = data.items.find(item => item.id === sel.recordId)
      if (!signal.aborted) setRecord({ key: recordKey, item: found || null })
    } catch (error) {
      if (signal.aborted) return
      console.error('Failed to load memory record detail', error)
      setRecord({ key: recordKey, item: null })
    }
  }

  useEffect(() => {
    if (activeSubTab === 'overview') {
      void loadStats()
    }
    if (activeSubTab === 'logs') {
      loadLogs()
    }
  }, [namespace, activeSubTab, logPreset])

  useEffect(() => {
    if (activeSubTab === 'hierarchy') {
      void loadTree()
    }
    return () => { treeRequest.current += 1 }
  }, [namespace, activeSubTab, workspaceId, hierarchyNamespace])

  useEffect(() => {
    if (activeSubTab !== 'hierarchy' || !hierarchySelection?.recordId) return
    const controller = new AbortController()
    void loadRecordDetail(hierarchySelection, controller.signal)
    return () => controller.abort()
  }, [recordKey, activeSubTab, hierarchySelection])

  useEffect(() => {
    setSearch(null)
    return () => { searchRequest.current += 1 }
  }, [scopeKey])

  const loadOptions = async () => {
    const requestVersion = ++optionsRequestVersion.current
    setOptionsLoading(true)
    setOptionsError('')
    const result = await loadMemoryOptions(() => fetchJson<MemoryOptionsResponse>(`/api/memory/options?namespace=${encodeURIComponent(namespace)}`))
    if (requestVersion !== optionsRequestVersion.current) return
    setOptions(result.options)
    setOptionsError(result.error)
    setOptionsLoading(false)
  }

  useEffect(() => {
    // Invalidate a slow request before the new tab/namespace starts one. Without this guard, an
    // old namespace could overwrite the current filter state after navigation.
    optionsRequestVersion.current += 1
    setOptions(null)
    setOptionsError('')
    if (activeSubTab === 'hierarchy' || activeSubTab === 'search') void loadOptions()
  }, [namespace, activeSubTab])

  useEffect(() => {
    let current = true
    fetchJson<{ workspaces: WorkspaceRecord[] }>(`/api/workspaces?namespace=${encodeURIComponent(namespace)}`)
      .then(data => { if (current) setWorkspaces(data.workspaces || []) })
      .catch(() => { if (current) setWorkspaces([]) })
    return () => { current = false }
  }, [namespace])

  const runSearch = async () => {
    const request = ++searchRequest.current
    if (!query.trim()) {
      setSearch({ key: scopeKey, pending: false, results: [], info: 'Enter a query to search memory.' })
      return
    }
    setSearch({ key: scopeKey, pending: true, results: [] })
    try {
      const params = new URLSearchParams({ namespace, query: query.trim(), limit: '30' })
      if (scope) params.set('scope', scope)
      if (agent) params.set('agent', agent)
      if (memoryType) params.set('memoryType', memoryType)
      if (topic) params.set('topic', topic)
      if (days) params.set('days', days)
      if (workspaceId) params.set('workspaceId', workspaceId)
      const data = await fetchJson<{ results: SearchResult[] }>(`/api/memory/search?${params.toString()}`)
      const results = data.results || []
      if (request === searchRequest.current) setSearch({
        key: scopeKey, pending: false, results, info: results.length ? `${results.length} results` : 'No results for the selected filters.'
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (request === searchRequest.current) setSearch({ key: scopeKey, pending: false, results: [], error: message })
    }
  }

  return (
    <div className="tab-content">
      <nav className="toolbar" style={{ marginBottom: '1rem', borderBottom: '1px solid var(--console-rail)', paddingBottom: '0.5rem' }}>
        <button className={`secondary ${activeSubTab === 'overview' ? 'active' : ''}`} onClick={() => setActiveSubTab('overview')}>Overview</button>
        <button className={`secondary ${activeSubTab === 'hierarchy' ? 'active' : ''}`} onClick={() => setActiveSubTab('hierarchy')}>Browse</button>
        <button className={`secondary ${activeSubTab === 'search' ? 'active' : ''}`} onClick={() => setActiveSubTab('search')}>Search</button>
        <button className={`secondary ${activeSubTab === 'logs' ? 'active' : ''}`} onClick={() => setActiveSubTab('logs')}>Usage log</button>
      </nav>

      <p className="muted" aria-label="Memory data scope">
        {activeSubTab === 'overview'
          ? 'Global memory overview. The workspace selection applies to Browse and Search.'
          : activeSubTab === 'logs'
            ? 'Usage log across workspaces in this namespace.'
            : workspaceId
              ? `Workspace memory for ${workspaceTitle || 'the selected workspace'}`
              : 'Memory across available workspaces'}
      </p>

      {activeSubTab === 'overview' && (
        <div className="workspace-overview-grid">
          <section className="workspace-overview-section">
            <div className="section-head-inline">
              <h3>Memory Composition</h3>
              <button className={`secondary ${loadingStats ? 'is-busy' : ''}`} onClick={() => void loadStats()}>Refresh</button>
            </div>
            {stats && (
              <div className="stack-list">
                <article className="event">
                  <div className="event-head"><strong>Documents</strong></div>
                  <div style={{ fontSize: '2rem', fontWeight: 'bold', margin: '0.5rem 0' }}>{stats.docs.total}</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: '8px' }}>
                    {Object.entries(statsByScope).map(([s, count]) => (
                      <div key={s}>
                        <span className="muted" style={{ fontSize: '0.75rem' }}>{memoryLabel(s)}</span>
                        <div style={{ fontWeight: 'bold' }}>{count}</div>
                      </div>
                    ))}
                  </div>
                </article>
                <article className="event">
                  <div className="event-head"><strong>Top topics</strong></div>
                  <div className="stack-list" style={{ marginTop: '0.5rem' }}>
                    {topTopics.map((t, i) => (
                      <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: '1px solid var(--console-rail)' }}>
                        <span className="muted" title={t.topic}>{memoryTopicLabel(t.topic)}</span>
                        <strong>{t.count}</strong>
                      </div>
                    ))}
                  </div>
                </article>
              </div>
            )}
            {!stats && !loadingStats && statsError && (
              <p className="danger-text">Statistics could not be loaded: {statsError}</p>
            )}
            {!stats && !loadingStats && !statsError && <p className="muted">No statistics available.</p>}
          </section>

          <section className="workspace-overview-section">
            <div className="section-head-inline">
              <h3>Recent lessons</h3>
              {loadingStats
                ? <span className="muted-badge">Loading…</span>
                : <span className="status-badge status-done">{activeLessonCountLabel({ stats, lessons: recentLessons, lessonsError })}</span>}
            </div>
            <div className="events-scroll">
              {recentLessons.map((lesson) => {
                const date = memoryDateLabel(lesson.updatedAt)
                return (
                  <article className="event memory-insight" key={lesson.id}>
                    <div className="event-head">
                      <strong>{lesson.title}</strong>
                      <span className="status-badge status-ready_for_review">{memoryLabel(lesson.category)}</span>
                    </div>
                    <p style={{ fontSize: '0.85rem', margin: '0.5rem 0' }}>{lesson.insight}</p>
                    {(date || lesson.key) && <div className="event-meta">
                      {date && <span>{date}</span>}
                      {lesson.key && <span className="muted">{lesson.key}</span>}
                    </div>}
                  </article>
                )
              })}
              {!loadingStats && recentLessons.length === 0 && lessonsError && (
                <p className="danger-text">Lessons could not be loaded: {lessonsError}</p>
              )}
              {!loadingStats && recentLessons.length === 0 && !lessonsError && <p className="muted">No lessons recorded yet.</p>}
              {loadingStats && <p className="muted" role="status">Loading lessons…</p>}
            </div>
          </section>
        </div>
      )}

      {activeSubTab === 'hierarchy' && (
        <div className="memory-hierarchy-layout">
          <div className="memory-hierarchy-sidebar">
            {optionsLoading && <p className="muted" role="status">Loading memory filter options...</p>}
            {optionsError && (
              <p className="danger-text" role="alert">
                Memory filter options could not be loaded. <button className="secondary" onClick={() => void loadOptions()} disabled={optionsLoading}>Retry</button>
              </p>
            )}
            <div className="memory-hierarchy-controls">
              <select
                aria-label="Workspace"
                value={workspaceId}
                onChange={(event) => {
                  setWorkspaceId(event.target.value)
                  writeWorkspaceIdToUrl(event.target.value)
                }}
                style={{ flex: 1 }}
              >
                <option value="">All workspaces</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>{workspace.title || workspace.id}</option>
                ))}
              </select>
              <select value={hierarchyNamespace} onChange={(event) => setHierarchyNamespace(event.target.value)} style={{ flex: 1 }}>
                <option value="">All memory scopes</option>
                {(options?.scopes || ['repo', 'global', 'preferences', 'insights', 'lessons', 'session', 'collaboration'])
                  .map((entry) => (
                    <option key={entry} value={entry}>{entry}</option>
                  ))}
              </select>
              <button className={`secondary ${!visibleTree ? 'is-busy' : ''}`} onClick={() => void loadTree()} disabled={!visibleTree}>Refresh</button>
            </div>
            {!visibleTree ? <p className="muted" role="status">Loading memory hierarchy…</p> : visibleTree.error ? (
              <p className="danger-text" role="alert">The memory hierarchy could not be loaded. {visibleTree.error} Use Refresh to try again.</p>
            ) : (
              <MemoryHierarchy
                key={treeKey}
                workspaces={visibleTree.workspaces}
                selection={hierarchySelection ?? { workspaceId }}
                onSelect={value => setSelection({ key: treeKey, value })}
              />
            )}
          </div>
          <div>
            {hierarchySelection?.recordId && !selectedRecord ? <p className="muted" role="status">Loading record…</p> : (
              <MemoryRecordDetail record={selectedRecord?.item ?? null} />
            )}
          </div>
        </div>
      )}

      {activeSubTab === 'search' && (
        <>
          {optionsLoading && <p className="muted" role="status">Loading memory filter options...</p>}
          {optionsError && (
            <p className="danger-text" role="alert">
              Memory filter options could not be loaded. <button className="secondary" onClick={() => void loadOptions()} disabled={optionsLoading}>Retry</button>
            </p>
          )}
          <div className="toolbar">
            <input
              placeholder="Search memory"
              style={{ flex: 2 }}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  void runSearch()
                }
              }}
            />
            <select
              aria-label="Workspace"
              value={workspaceId}
              onChange={(event) => {
                setWorkspaceId(event.target.value)
                writeWorkspaceIdToUrl(event.target.value)
              }}
            >
              <option value="">All workspaces</option>
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>{workspace.title || workspace.id}</option>
              ))}
            </select>
            <select value={scope} onChange={(event) => setScope(event.target.value)}>
              <option value="">All scopes</option>
              {(options?.scopes || ['repo', 'global', 'preferences', 'insights', 'lessons', 'session', 'collaboration'])
                .map((entry) => (
                  <option key={entry} value={entry}>{entry}</option>
                ))}
            </select>
            <button className={visibleSearch?.pending ? 'is-busy' : ''} onClick={() => void runSearch()} disabled={visibleSearch?.pending}>
              {visibleSearch?.pending ? 'Searching\u2026' : 'Search'}
            </button>
          </div>
          {visibleSearch?.error && <p className="danger-text" role="alert">{visibleSearch.error}</p>}
          {visibleSearch?.info && <p className="muted" role="status">{visibleSearch.info}</p>}
          {workspaceId && (
            <p className="muted">
              Workspace-scoped search excludes repo/session memory outside the selected workspace paths. Global, preferences, and lessons memory appears only as labelled cross-workspace context.
            </p>
          )}

          <section>
            <h3>Search Results</h3>
            <div className="events-scroll">
              {visibleSearch?.results.map((item, index) => {
                const date = memoryDateLabel(item.updatedAt)
                return (
                  <article className="event" key={`${item.updatedAt}-${index}`}>
                    <div className="event-head">
                      <strong title={item.topic}>{item.topic ? memoryTopicLabel(item.topic) : item.key || item.path?.split('/').pop()}</strong>
                      <span className="status-badge status-ready_for_review">{memoryLabel(item.scope || '')}</span>
                      {item.visibility && <span className="status-badge status-ready">{memoryLabel(item.visibility)}</span>}
                    </div>
                    {item.projectPath && <div className="event-meta"><span>{item.projectPath}</span></div>}
                    {item.visibilityReason && <div className="event-meta"><span>{item.visibilityReason}</span></div>}
                    <pre className="dense-row-pre" style={{ whiteSpace: 'pre-wrap', maxHeight: '200px', overflow: 'auto', background: 'var(--console-surface-deep)', padding: '8px' }}>{item.snippet}</pre>
                    <div className="event-meta">
                      {date && <span>{date}</span>}
                      <span>Score {item.score.toFixed(2)}</span>
                    </div>
                  </article>
                )
              })}
            </div>
          </section>
        </>
      )}

      {activeSubTab === 'logs' && (
        <section>
          <div className="toolbar">
            <h3>Memory Usage Logs (Audit)</h3>
            <select value={logPreset} onChange={(event) => setLogPreset(event.target.value as '24h' | '7d' | '30d')}>
              <option value="24h">24h</option>
              <option value="7d">7d</option>
              <option value="30d">30d</option>
            </select>
            <button className={memoryLogsLoading ? 'is-busy' : ''} onClick={loadLogs} disabled={memoryLogsLoading}>
              {memoryLogsLoading ? 'Refreshing\u2026' : 'Refresh'}
            </button>
          </div>
          {summary && (
            <div style={{ marginBottom: '1rem' }}>
              <StructuredDataSummary data={summary} />
            </div>
          )}
          {memoryLogsError && (
            <p className="danger-text" role="alert">Memory activity could not be loaded: {memoryLogsError}. Use Refresh to try again.</p>
          )}
          {!memoryLogsError && !logRows && <p className="muted" role="status">Loading memory activity…</p>}
          {!memoryLogsError && logRows && logRows.items.length === 0 && <p className="muted">No memory activity in this window.</p>}
          <div className="events-scroll dense-events-scroll">
            {(memoryLogsError ? [] : logRows?.items || []).map((entry, index) => (
              <div className="dense-event-row event-memory" key={`${entry.timestamp}-${index}`}>
                <div className="dense-row-main">
                  <span className="dense-row-time">{formatTs(entry.timestamp)}</span>
                  <span className="dense-row-source">{entry.action}</span>
                  <span className="dense-row-text">{formatMemoryEventPreview(entry)}</span>
                </div>
                {entry.metadata && (
                  <div className="dense-row-details">
                    <RawJsonDetails data={entry.metadata} />
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
