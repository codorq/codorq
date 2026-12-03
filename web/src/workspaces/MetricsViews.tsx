import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import type { FlowKpis } from '../../../src/core/task-metrics.js'
import { METRICS_VIEWS, metricsViewParams, readMetricsView, type MetricsView } from './metrics-view.js'
import { resourceFreshness } from '../cockpit/freshness.js'
import { formatTs } from '../utils.js'

type Destination = { href?: string; go: () => void }
export function MetricsCompletion({ flow, destination, blocked = false, stale = false }: {
  flow: FlowKpis | undefined
  destination: (kind: 'done' | 'remaining' | 'tested') => Destination
  blocked?: boolean
  stale?: boolean
}) {
  const count = (kind: 'done' | 'remaining' | 'tested', label: string) => {
    const link = destination(kind)
    return link.href ? <a href={link.href} onClick={event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      event.preventDefault()
      link.go()
    }}>{label}</a> : <span>{label}</span>
  }
  return <section className="metrics-completion" aria-label="Recorded task completion" data-metric="Tasks" data-metric-value={flow?.leafTotal}>
    <h3>Completion</h3>
    {!flow ? <p role="status">Completion data unavailable.</p> : !flow.leafTotal ? <p>No tasks in this scope.</p> : <>
      <div className="metrics-count-row">
        <strong>{count('done', `${flow.done} / ${flow.leafTotal} complete`)} · {flow.donePercent}%</strong>
        {count('remaining', `${flow.leafTotal - flow.done} remaining`)}
      </div>
      <progress max={flow.leafTotal} value={flow.done} aria-label={`${flow.done} of ${flow.leafTotal} tasks recorded complete, ${flow.donePercent}%`} />
      <p>{count('tested', `${flow.tested} tested, awaiting delivery`)}</p>
    </>}
    <details><summary>How completion is counted</summary>
      <p>Recorded task completion, including non-Git results. Cancelled tasks and containers are excluded. Tested tasks remain until recorded complete. Historical receipts do not prove installation, deployment or the currently running version.</p>
    </details>
    <div className="metrics-estimate">
      <h3>Completion estimate</h3>
      <p>{stale ? 'Unavailable: task data is stale.' : !flow ? 'Unavailable: task data has not been returned.'
        : !flow.leafTotal ? 'Unavailable: no tasks in this scope.' : flow.leafTotal === flow.done ? 'All tasks recorded complete. Delivery verification remains separate.'
          : blocked || flow.blocked > 0 ? 'Blocked; finish estimate unavailable.' : 'Unavailable: reliable completion pace and blocker clearance are not established.'}</p>
      <details><summary>Why no finish date?</summary><p>Current data does not establish comparable throughput, complete history and future capacity. Cycle duration and live agent counts cannot establish a finish date.</p></details>
    </div>
  </section>
}

export function MetricsViews({ notices, overview, delivery, flow, asOf, refreshing, onRefresh }: {
  notices: React.ReactNode
  overview: React.ReactNode
  delivery: React.ReactNode
  flow: React.ReactNode
  asOf?: string
  refreshing: boolean
  onRefresh: () => void
}) {
  const [view, setView] = useState<MetricsView>(() => readMetricsView(typeof window === 'undefined' ? '' : window.location.search))
  const tabs = useRef<Array<HTMLButtonElement | null>>([])
  useEffect(() => {
    const restore = () => setView(readMetricsView(window.location.search))
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])
  const choose = (next: MetricsView) => {
    const url = new URL(window.location.href)
    // Arrow keys select automatically. Enter/click on that selected tab is a no-op,
    // including before React has committed the preceding selection.
    if (readMetricsView(url.search) === next) return
    url.search = metricsViewParams(url.search, next).toString()
    window.history.pushState(null, '', url)
    setView(next)
    window.dispatchEvent(new window.PopStateEvent('popstate'))
  }
  const stale = resourceFreshness({ hasData: Boolean(asOf), updatedAt: asOf ?? '', nowMs: Date.now() }) === 'stale'
  return <section className="workspace-metrics" aria-label="Metrics content views">
    <div className="metrics-count-row"><span className="muted">Task data: {asOf ? formatTs(asOf) : 'not returned'}</span>
      <button type="button" disabled={refreshing} onClick={onRefresh}>{refreshing ? 'Refreshing…' : 'Refresh task data'}</button>
    </div>
    {stale && <p role="alert">Task data is stale. Refresh before relying on these counts.</p>}
    {notices}
    <div role="tablist" aria-label="Metrics views" className="metrics-tabs">
      {METRICS_VIEWS.map((tab, index) => <button key={tab.id} type="button" role="tab" id={`metrics-tab-${tab.id}`}
        aria-controls={`metrics-panel-${tab.id}`} aria-selected={view === tab.id} tabIndex={view === tab.id ? 0 : -1}
        ref={element => { tabs.current[index] = element }} onClick={() => choose(tab.id)} onKeyDown={event => {
          const next = event.key === 'ArrowRight' ? (index + 1) % 3 : event.key === 'ArrowLeft' ? (index + 2) % 3
            : event.key === 'Home' ? 0 : event.key === 'End' ? 2 : undefined
          if (next === undefined) return
          event.preventDefault()
          choose(METRICS_VIEWS[next].id)
          tabs.current[next]?.focus()
        }}>{tab.label}</button>)}
    </div>
    {METRICS_VIEWS.map(tab => <div key={tab.id} role="tabpanel" id={`metrics-panel-${tab.id}`} aria-labelledby={`metrics-tab-${tab.id}`}
      hidden={view !== tab.id} tabIndex={0}>
      {tab.id === 'overview' ? overview : tab.id === 'delivery' ? delivery : flow}
    </div>)}
  </section>
}
